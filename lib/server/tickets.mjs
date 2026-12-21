// lib/server/tickets.mjs: Bootstrapping from host Paraclete metadata, ticket CRUD, email
// ingestion & threading, agent triage/draft/note operations, policy-gated outbound replies,
// and Paraclete VM intake wakeups (`(default)/intake`).

import { recordAuditEvent, newTraceId } from './audit.mjs';
import { ConflictError } from './firestore.mjs';
import { DEFAULT_POLICIES, evaluatePolicies } from './policies.mjs';
import {
  BOUNCE_LOCAL,
  NO_REPLY_LOCAL,
  detectAuthenticatedVoicemailSpamFalsePositive,
  detectRelayedGroupDmarcFalsePositive,
  extractEmail,
  isGroupHeaderMatch,
  matchInboxForMessage,
  parseVoicemailRelay,
  resolveEffectiveSender,
} from './dwd-gmail.mjs';

const SYSTEM_ACTOR = Object.freeze({ type: 'system', id: 'support-desk', email: 'support-desk', authMethod: 'internal', role: 'admin' });

const domainOf = (email) => {
  const s = String(email || '').trim().toLowerCase();
  const idx = s.lastIndexOf('@');
  return idx >= 0 ? s.slice(idx + 1) : '';
};

const ACTION_LABELS = Object.freeze({
  customer_email: 'Inbound email',
  customer_reply: 'Customer reply',
  ai_triage: 'Triaged by AI',
  draft_saved: 'Reply draft prepared',
  outbound_reply: 'Team reply sent',
  internal_note: 'Internal note added',
  assigned: 'Assigned',
  unassigned: 'Unassigned',
  status_changed: 'Status updated',
});

/** Deterministically derives structured `{ at, scope, type, label, actorEmail, actorName, actorType }` for any ticket. */
export function deriveTicketLastAction(ticket = {}) {
  const existing = ticket?.lastAction;
  if (existing?.at && (existing?.scope === 'external' || existing?.scope === 'internal')) {
    return {
      at: existing.at,
      scope: existing.scope,
      type: existing.type || 'customer_email',
      label: existing.label || ACTION_LABELS[existing.type] || 'Activity',
      actorEmail: existing.actorEmail || '',
      actorName: existing.actorName || existing.actorEmail || '',
      actorType: existing.actorType || (existing.scope === 'external' ? 'customer' : 'human'),
    };
  }

  const candidates = [];
  const baseAt = ticket.lastMessageAt || ticket.createdAt;
  if (baseAt) {
    const teamWasLast = ticket.status === 'waiting_on_customer'
      && ticket.sla?.firstRespondedAt
      && ticket.sla.firstRespondedAt >= (ticket.lastMessageAt || '');
    candidates.push(teamWasLast
      ? {
          at: ticket.sla.firstRespondedAt,
          scope: 'internal',
          type: 'outbound_reply',
          label: 'Team reply sent',
          actorEmail: ticket.inboxAddress || '',
          actorName: 'Support Team',
          actorType: 'human',
        }
      : {
          at: baseAt,
          scope: 'external',
          type: 'customer_email',
          label: 'Inbound email',
          actorEmail: ticket.requester?.email || '',
          actorName: ticket.requester?.name || ticket.requester?.email || 'Customer',
          actorType: 'customer',
        });
  }
  if (ticket.aiTriage?.classifiedAt) {
    candidates.push({
      at: ticket.aiTriage.classifiedAt,
      scope: 'internal',
      type: 'ai_triage',
      label: 'Triaged by AI',
      actorEmail: ticket.aiTriage.classifiedBy || '',
      actorName: ticket.aiTriage.classifiedBy || 'AI Agent',
      actorType: 'agent',
    });
  }
  if (ticket.activeDraft?.updatedAt) {
    candidates.push({
      at: ticket.activeDraft.updatedAt,
      scope: 'internal',
      type: 'draft_saved',
      label: `Draft rev ${ticket.activeDraft.revision || 1} prepared`,
      actorEmail: ticket.activeDraft.generatedBy || '',
      actorName: ticket.activeDraft.generatedBy || 'AI Agent',
      actorType: 'agent',
    });
  }
  if (ticket.status === 'resolved' && ticket.sla?.resolvedAt) {
    candidates.push({
      at: ticket.sla.resolvedAt,
      scope: 'internal',
      type: 'status_changed',
      label: 'Marked resolved',
      actorEmail: '',
      actorName: 'Support Team',
      actorType: 'human',
    });
  }

  if (!candidates.length) {
    const fallbackAt = ticket.updatedAt || ticket.createdAt || new Date().toISOString();
    return {
      at: fallbackAt,
      scope: 'external',
      type: 'customer_email',
      label: 'Inbound email',
      actorEmail: ticket.requester?.email || '',
      actorName: ticket.requester?.name || ticket.requester?.email || 'Customer',
      actorType: 'customer',
    };
  }

  candidates.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  return candidates[0];
}

const INACTIVE_STATUSES = new Set(['resolved', 'spam_quarantine']);

/** Computes dynamic SLA fields (setting `breached: true` when firstResponseDueAt has elapsed without a reply). Pure. */
export function computeTicketSla(ticket = {}, nowMs = Date.now()) {
  const sla = ticket?.sla;
  if (!sla || typeof sla !== 'object') return sla;
  const dueMs = Date.parse(sla.firstResponseDueAt || '');
  const isOverdue = !INACTIVE_STATUSES.has(ticket.status)
    && !sla.firstRespondedAt
    && Number.isFinite(dueMs)
    && nowMs > dueMs;
  const breached = Boolean(sla.breached || isOverdue);
  if (breached === Boolean(sla.breached)) return sla;
  return { ...sla, breached };
}

/** Strips bulky draft prose and internal Firestore metadata from list rows when `detail=compact`. Pure. */
export function compactTicketForList(ticket) {
  if (!ticket || typeof ticket !== 'object') return ticket;
  const out = {};
  for (const [k, v] of Object.entries(ticket)) {
    if (k === 'activeDraft' || k === '_name' || k === '_updateTime') continue;
    out[k] = v;
  }
  const hasDraft = Boolean(ticket.activeDraft || ticket.hasDraft);
  out.hasDraft = hasDraft;
  if (hasDraft) {
    out.draftRevision = ticket.activeDraft?.revision ?? ticket.draftRevision ?? 1;
    out.draftUpdatedAt = ticket.activeDraft?.updatedAt ?? ticket.draftUpdatedAt ?? null;
  }
  return out;
}

/** Enriches a stored ticket with normalized `lastAction`, `lastActionAt`, `ageMs`, `ticketAgeMs`, and live `sla.breached`. Pure. */
export function enrichTicketForView(ticket, nowMs = Date.now()) {
  if (!ticket) return ticket;
  const lastAction = deriveTicketLastAction(ticket);
  const lastActionAt = lastAction?.at || ticket.lastMessageAt || ticket.createdAt || new Date(nowMs).toISOString();
  const actionMs = Date.parse(lastActionAt);
  const createdMs = Date.parse(ticket.createdAt || lastActionAt);
  const ageMs = Number.isFinite(actionMs) ? Math.max(0, nowMs - actionMs) : 0;
  const ticketAgeMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : ageMs;
  const sla = computeTicketSla(ticket, nowMs);
  return {
    ...ticket,
    ...(sla ? { sla } : {}),
    lastAction,
    lastActionAt,
    ageMs,
    ticketAgeMs,
  };
}

/** Persists `sla.breached = true` onto active overdue tickets so stored Firestore records stay accurate. */
export async function refreshSlaBreaches(ctx) {
  const nowMs = ctx.now();
  const nowIso = new Date(nowMs).toISOString();
  const all = await ctx.db.listCollection('tickets', { pageSize: 500 });
  let updated = 0;
  for (const t of all) {
    if (INACTIVE_STATUSES.has(t.status) || t.sla?.breached || t.sla?.firstRespondedAt) continue;
    const dueMs = Date.parse(t.sla?.firstResponseDueAt || '');
    if (!Number.isFinite(dueMs) || nowMs <= dueMs) continue;
    await ctx.db.patchFields(`tickets/${t.id}`, {
      sla: { ...t.sla, breached: true },
      updatedAt: nowIso,
    }).catch(() => {});
    updated += 1;
  }
  return updated;
}

const SYSTEM_TICKET_COUNTER = 'counters/tickets';

async function nextTicketNumber(db, nowMs = Date.now()) {
  for (let i = 0; i < 6; i += 1) {
    const cur = await db.read(SYSTEM_TICKET_COUNTER);
    const next = (cur?.seq || 1000) + 1;
    const payload = { seq: next, updatedAt: new Date(nowMs).toISOString() };
    try {
      if (cur?._updateTime) await db.updateIfUnmodified(SYSTEM_TICKET_COUNTER, payload, cur._updateTime);
      else await db.createOnly(SYSTEM_TICKET_COUNTER, payload);
      return `TKT-${next}`;
    } catch (err) {
      if (err instanceof ConflictError && i < 5) continue;
      throw err;
    }
  }
  return `TKT-${nowMs % 100000}`;
}

/**
 * Discovers the host Paraclete workspace account, Send-As aliases, admin users, and support docs,
 * then idempotently initializes `org_settings/default`, `security_policies`, and `inboxes`.
 */
export async function ensureBootstrapped(ctx, { force = false } = {}) {
  const { db, defaultDb, workspace } = ctx;
  const existingOrg = await db.read('org_settings/default');
  if (existingOrg?.bootstrappedAt && !force) {
    const syncPatch = {};
    if (ctx.config?.agentName && existingOrg.agentName !== ctx.config.agentName) {
      syncPatch.agentName = ctx.config.agentName;
    }
    if (ctx.config?.agentDashboardUrl && existingOrg.agentDashboardUrl !== ctx.config.agentDashboardUrl) {
      syncPatch.agentDashboardUrl = ctx.config.agentDashboardUrl;
    }
    if (Object.keys(syncPatch).length) {
      await db.patchFields('org_settings/default', syncPatch).catch(() => {});
      return { ...existingOrg, ...syncPatch };
    }
    return existingOrg;
  }

  const [agentInst, wsAccount, supportProject, defaultUsers] = await Promise.all([
    defaultDb.read('agent/instance').catch(() => null),
    defaultDb.read('config/workspace_account').catch(() => null),
    defaultDb.read('projects/support').catch(() => null),
    defaultDb.listCollection('users').catch(() => []),
  ]);

  const routingMailbox = extractEmail(wsAccount?.account || '');
  const primaryDomain = domainOf(routingMailbox) || domainOf(defaultUsers?.[0]?.id || defaultUsers?.[0]?.email || '');
  const agentName = ctx.config?.agentName || agentInst?.agent_name || existingOrg?.agentName || 'Agent';
  const agentDashboardUrl = ctx.config?.agentDashboardUrl || agentInst?.dashboard_url || existingOrg?.agentDashboardUrl || null;
  const reviewSpace = supportProject?.context?.review_chat_space?.ref || '';

  const allowedDomains = [...new Set([primaryDomain].filter(Boolean))];
  const nowIso = new Date(ctx.now()).toISOString();

  const orgSettings = {
    bootstrappedAt: existingOrg?.bootstrappedAt || nowIso,
    updatedAt: nowIso,
    agentName,
    agentServiceAccount: ctx.config.agentServiceAccount,
    agentDashboardUrl,
    routingMailbox: routingMailbox || null,
    primaryDomain: primaryDomain || null,
    allowedDomains: existingOrg?.allowedDomains?.length ? existingOrg.allowedDomains : allowedDomains,
    defaultReviewSpace: existingOrg?.defaultReviewSpace || reviewSpace,
    customDomain: existingOrg?.customDomain || null,
    workerUrl: ctx.config.workerAudience || null,
    defaultUrl: ctx.config.uiUrl || null,
    wakeAgentOnNewTicket: existingOrg?.wakeAgentOnNewTicket ?? true,
    legacyReviewChatMirror: existingOrg?.legacyReviewChatMirror ?? false,
    entityExtractionLabels: existingOrg?.entityExtractionLabels || ['organization', 'account_ref', 'external_ticket_id'],
  };
  await db.write('org_settings/default', orgSettings);

  // Seed default users from Paraclete `(default)/users`
  for (const u of defaultUsers) {
    const email = extractEmail(u.email || u.id);
    if (!email) continue;
    const prev = await db.read(`users/${email}`);
    if (!prev) {
      await db.createOnly(`users/${email}`, {
        email,
        name: u.name || email.split('@')[0],
        role: u.role === 'admin' ? 'admin' : 'agent',
        createdAt: nowIso,
        lastSeenAt: nowIso,
      }).catch(() => {});
    }
  }

  // Seed pluggable security policies idempotently
  for (const pol of DEFAULT_POLICIES) {
    await db.createOnly(`security_policies/${pol.id}`, { ...pol, createdAt: nowIso, updatedAt: nowIso }).catch(() => {});
  }

  // Seed primary inbox(es) from Send-As aliases or projects/support intake_address
  if (routingMailbox) {
    let aliases = [];
    try {
      aliases = await workspace.listSendAs(routingMailbox);
    } catch {
      // ignore if DWD isn't granted yet during offline unit tests or dry boot
    }
    const secondary = aliases.filter((a) => !a.isPrimary && a.verificationStatus === 'accepted');
    const fallbackIntake = extractEmail(supportProject?.context?.intake_address?.ref || '');
    const primaryInboxes = secondary.length
      ? secondary.map((a, idx) => ({
          id: `inb_${a.email.replace(/[^a-z0-9]+/g, '_')}`,
          displayName: a.displayName || `Support (${a.email})`,
          address: a.email,
          mode: 'group_routing_mailbox',
          watchedMailbox: routingMailbox,
          sendAsFrom: a.email,
          aliases: [],
          isDefault: idx === 0,
          enabled: true,
          autoTriageEnabled: true,
          autoReplyEnabled: false,
          defaultSpaceId: reviewSpace || null,
          lastHistoryId: null,
          watchExpiresAt: null,
          healthStatus: 'pending_check',
          createdAt: nowIso,
          updatedAt: nowIso,
        }))
      : [
          {
            id: `inb_${(fallbackIntake || routingMailbox).replace(/[^a-z0-9]+/g, '_')}`,
            displayName: fallbackIntake ? `Support (${fallbackIntake})` : `${agentName} Inbox`,
            address: fallbackIntake || routingMailbox,
            mode: fallbackIntake && fallbackIntake !== routingMailbox ? 'group_routing_mailbox' : 'dedicated_mailbox',
            watchedMailbox: routingMailbox,
            sendAsFrom: fallbackIntake || routingMailbox,
            aliases: [],
            isDefault: true,
            enabled: true,
            autoTriageEnabled: true,
            autoReplyEnabled: false,
            defaultSpaceId: reviewSpace || null,
            lastHistoryId: null,
            watchExpiresAt: null,
            healthStatus: 'pending_check',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ];

    for (const inb of primaryInboxes) {
      await db.createOnly(`inboxes/${inb.id}`, inb).catch(() => {});
    }
  }

  return orgSettings;
}

/** Sends a structured wakeup request into host Paraclete `(default)/intake` so the agent handles it. */
export async function wakeParacleteAgent(ctx, { eventKey, title, ticket, instruction, explicit = false }) {
  const org = (await ctx.db.read('org_settings/default')) || {};
  if (!explicit && org.wakeAgentOnNewTicket === false) return { skipped: true };

  const cleanKey = String(eventKey || `${ticket.id}-${Date.now()}`).replace(/[^A-Za-z0-9_-]/g, '_');
  const intakeId = `i-support-desk-${cleanKey}`;
  const doc = {
    id: intakeId,
    source: 'dashboard',
    status: 'pending',
    created_at: new Date(ctx.now()).toISOString(),
    text: `[Support Desk] ${title}\nTicket: ${ticket.ticketNumber} (${ticket.id}) | Inbox: ${ticket.inboxAddress} | Requester: ${ticket.requester?.email || 'unknown'}\nPortal: ${org.customDomain ? `https://${org.customDomain}` : (org.defaultUrl || '')}/tickets/${ticket.id}\n\n${instruction}`,
    attachments: [],
    source_meta: {
      automated: true,
      channel_msg_id: cleanKey,
      sender: 'support-desk-system',
      sender_name: 'Support Desk',
      ticket_id: ticket.id,
      ticket_number: ticket.ticketNumber,
      inbox_id: ticket.inboxId,
    },
  };
  try {
    await ctx.defaultDb.createOnly(`intake/${intakeId}`, doc);
    return { queued: true, intakeId };
  } catch (err) {
    if (err instanceof ConflictError) return { queued: false, duplicate: true, intakeId };
    throw err;
  }
}

/**
 * Ingests a single parsed Gmail message into the ticket store, running deduplication, multi-inbox
 * routing, Spam Quarantine detection, team vs. external role classification, policy evaluation,
 * hash-chained audit logging, and optional agent wakeups.
 */
export async function ingestParsedMessage(
  ctx,
  parsed,
  { inbox = null, inboxes = [], orgSettings = null, policies = null, triggerAgent = true } = {},
) {
  const { db } = ctx;
  if (!parsed?.id) return { skipped: true, reason: 'missing message id' };

  // Self-healing + concurrency-safe dedup lock in `message_index`:
  // only treat a message as finished if it has a `ticketId` or explicit `ignored: true`,
  // allowing stale unlinked locks (>60s) from prior skipped runs to re-ingest cleanly.
  const existingIdx = await db.read(`message_index/${parsed.id}`);
  if (existingIdx) {
    if (existingIdx.ticketId || existingIdx.ignored === true) {
      return { skipped: true, reason: 'already_ingested', messageId: parsed.id };
    }
    const lockMs = Date.parse(existingIdx.ingestedAt || '');
    if (Number.isFinite(lockMs) && (ctx.now() - lockMs) < 60_000) {
      return { skipped: true, reason: 'in_flight', messageId: parsed.id };
    }
  } else {
    try {
      await db.createOnly(`message_index/${parsed.id}`, {
        gmailMessageId: parsed.id,
        gmailThreadId: parsed.threadId || null,
        ingestedAt: new Date(ctx.now()).toISOString(),
      });
    } catch (err) {
      if (err instanceof ConflictError) return { skipped: true, reason: 'already_ingested', messageId: parsed.id };
      throw err;
    }
  }

  const org = orgSettings || (await db.read('org_settings/default')) || {};
  const allInboxes = inboxes.length ? inboxes : await db.listCollection('inboxes');
  const targetInbox = inbox || matchInboxForMessage(parsed, allInboxes);
  if (!targetInbox) return { skipped: true, reason: 'no_matching_inbox', messageId: parsed.id };

  const activePolicies = policies || await db.listCollection('security_policies').catch(() => DEFAULT_POLICIES);
  const groupAddrs = [targetInbox.address, ...(targetInbox.aliases || [])];
  const sender = resolveEffectiveSender(parsed, { groupAddresses: groupAddrs });

  const senderDomain = domainOf(sender.email);
  const internalDomains = new Set([org.primaryDomain, ...(org.allowedDomains || [])].filter(Boolean));
  const ownAddresses = new Set([targetInbox.watchedMailbox, targetInbox.address, targetInbox.sendAsFrom, ...(targetInbox.aliases || [])].map(extractEmail).filter(Boolean));

  const rawFromEmail = extractEmail(parsed.from);
  const autoHdr = String(parsed.autoSubmitted || '').trim().toLowerCase();
  const isBounceOrLoop = BOUNCE_LOCAL.test(rawFromEmail)
    || BOUNCE_LOCAL.test(sender.email)
    || parsed.returnPath === '<>'
    || /^auto-replied\b/i.test(autoHdr);
  const isNoReplyRecipient = NO_REPLY_LOCAL.test(sender.email);
  const labels = Array.isArray(parsed.labelIds) ? parsed.labelIds : [];
  const inSpamOrTrash = labels.includes('SPAM') || labels.includes('TRASH');
  const voicemail = parseVoicemailRelay(parsed);
  const relayCheck = detectRelayedGroupDmarcFalsePositive(parsed, {
    groupAddresses: [targetInbox.address],
    trustedRelayAliases: targetInbox.aliases || [],
  });
  const voicemailSpamBypass = detectAuthenticatedVoicemailSpamFalsePositive(parsed, {
    groupAddresses: [targetInbox.address],
    internalDomains: [...internalDomains],
  });
  const spamBypassed = relayCheck.isFalsePositive || voicemailSpamBypass.isFalsePositive;

  const msgMs = Number.isFinite(parsed.internalDate) && parsed.internalDate > 0
    ? parsed.internalDate
    : (Date.parse(parsed.date || '') || ctx.now());
  const msgIso = new Date(msgMs).toISOString();

  // Locate existing ticket by Gmail threadId + inboxId
  const existingMatches = await db.query({
    collectionId: 'tickets',
    filters: [{ field: 'gmailThreadId', op: 'EQUAL', value: parsed.threadId }],
    limit: 5,
  });
  let ticket = existingMatches.find((t) => t.inboxId === targetInbox.id) || existingMatches[0] || null;
  let isNewTicket = false;
  let reopened = false;

  const existingParticipantEmails = new Set(
    [ticket?.requester?.email, ...(ticket?.participants || [])]
      .map(extractEmail)
      .filter(Boolean),
  );
  const isExistingTrustedThread = Boolean(
    ticket
      && ticket.status !== 'spam_quarantine'
      && !labels.includes('TRASH')
      && !isBounceOrLoop
      && sender.email
      && existingParticipantEmails.has(sender.email),
  );
  const trustedThreadSpamBypass = inSpamOrTrash && !spamBypassed && isExistingTrustedThread;
  const effectiveSpamQuarantine = inSpamOrTrash && !spamBypassed && !trustedThreadSpamBypass;

  const evalResult = evaluatePolicies({
    ticket: ticket || { subject: parsed.subject },
    messageText: parsed.textBody || parsed.snippet,
    subject: parsed.subject,
    policies: activePolicies.length ? activePolicies : DEFAULT_POLICIES,
  });

  // For brand-new threads, a domain colleague emailing `To: support@...` is the requester (New/External),
  // whereas only messages from our own mailbox/group address or replies on existing threads are Team outbound.
  const isTeamOutbound = ticket
    ? (!isBounceOrLoop && !(ticket.requester?.email && sender.email === ticket.requester.email && !ownAddresses.has(sender.email)) && (ownAddresses.has(sender.email) || internalDomains.has(senderDomain)))
    : (!isBounceOrLoop && ownAddresses.has(sender.email));

  if (!ticket) {
    if (voicemail?.isEmptyHangup) {
      await db.write(`message_index/${parsed.id}`, {
        gmailMessageId: parsed.id,
        gmailThreadId: parsed.threadId || null,
        ignored: true,
        reason: 'missed_call_no_transcript',
        ingestedAt: new Date(ctx.now()).toISOString(),
      }).catch(() => {});
      return { skipped: true, reason: 'missed_call_no_transcript', messageId: parsed.id };
    }
    if (isBounceOrLoop && !inSpamOrTrash) {
      await db.write(`message_index/${parsed.id}`, {
        gmailMessageId: parsed.id,
        gmailThreadId: parsed.threadId || null,
        ignored: true,
        reason: 'bounce_or_loop',
        ingestedAt: new Date(ctx.now()).toISOString(),
      }).catch(() => {});
      return { skipped: true, reason: 'automated_noise', messageId: parsed.id };
    }
    const groupSetLower = groupAddrs.map(extractEmail).filter(Boolean);
    const toCcLower = `${parsed.to || ''},${parsed.cc || ''}`.toLowerCase();
    const targetsGroup = isGroupHeaderMatch(parsed, groupAddrs) || groupSetLower.some((a) => toCcLower.includes(a));
    if (labels.includes('SENT') && !labels.includes('INBOX') && ownAddresses.has(rawFromEmail) && !targetsGroup) {
      await db.write(`message_index/${parsed.id}`, {
        gmailMessageId: parsed.id,
        gmailThreadId: parsed.threadId || null,
        ignored: true,
        reason: 'standalone_sent',
        ingestedAt: new Date(ctx.now()).toISOString(),
      }).catch(() => {});
      return { skipped: true, reason: 'standalone_sent', messageId: parsed.id };
    }

    isNewTicket = true;
    const ticketId = `tkt_${parsed.threadId || parsed.id}`;
    const ticketNumber = await nextTicketNumber(db, msgMs);
    const traceId = newTraceId();
    const initialStatus = effectiveSpamQuarantine
      ? 'spam_quarantine'
      : ((spamBypassed || voicemail) ? 'needs_review' : (isTeamOutbound ? 'waiting_on_customer' : 'new'));
    const dueIso = evalResult.slaMinutes
      ? new Date(msgMs + evalResult.slaMinutes * 60_000).toISOString()
      : new Date(msgMs + 480 * 60_000).toISOString();
    const policyCategory = evalResult.matchedPolicies.find((p) => p !== 'pol_ai_hitl');
    const voicemailFields = voicemail ? {
      channel: voicemail.kind,
      ...(voicemail.callerPhone ? { callerPhone: voicemail.callerPhone } : {}),
      ...(voicemail.callerName ? { callerName: voicemail.callerName } : {}),
      hasTranscript: voicemail.hasTranscript,
      ...(voicemail.transcript ? { transcript: voicemail.transcript } : {}),
      ...(voicemail.callbackUrl ? { callbackUrl: voicemail.callbackUrl } : {}),
    } : {};

    ticket = {
      id: ticketId,
      ticketNumber,
      inboxId: targetInbox.id,
      inboxAddress: targetInbox.address,
      gmailThreadId: parsed.threadId || parsed.id,
      subject: parsed.subject,
      requester: {
        email: sender.email,
        name: sender.name || '',
        domain: senderDomain,
        relayedBy: sender.relayedBy,
      },
      participants: [sender.email].filter(Boolean),
      status: initialStatus,
      priority: evalResult.matchedPolicies.includes('pol_iso_incident') ? 'urgent' : 'medium',
      category: policyCategory || (voicemail ? (voicemail.kind === 'sms' ? 'sms_relay' : 'voicemail') : (evalResult.matchedPolicies[0] || 'general')),
      matchedPolicies: evalResult.matchedPolicies,
      complianceTags: evalResult.complianceTags,
      sensitivity: evalResult.effectiveSensitivity,
      blockAutoReply: Boolean(evalResult.blockAutoReply || isNoReplyRecipient || spamBypassed || voicemail),
      quarantineReason: effectiveSpamQuarantine
        ? (relayCheck.reason || (labels.includes('TRASH') ? 'gmail_trash' : 'gmail_spam'))
        : null,
      ...(spamBypassed
        ? {
            deliveryFlags: {
              ...(relayCheck.isFalsePositive ? {
                relayedGroupSpamBypass: true,
                relayDomain: relayCheck.relayDomain,
                matchedAlias: relayCheck.matchedAlias,
              } : {}),
              ...(voicemailSpamBypass.isFalsePositive ? { voicemailSpamBypass: true } : {}),
            },
          }
        : {}),
      assignee: null,
      extractedFields: voicemailFields,
      sla: {
        firstInboundAt: msgIso,
        firstResponseDueAt: dueIso,
        firstRespondedAt: isTeamOutbound ? msgIso : null,
        breached: false,
      },
      aiTriage: null,
      activeDraft: null,
      traceId,
      messageCount: 1,
      lastMessageAt: msgIso,
      lastAction: isTeamOutbound
        ? {
            at: msgIso,
            scope: 'internal',
            type: 'outbound_reply',
            label: 'Team reply sent',
            actorEmail: sender.email,
            actorName: sender.name || sender.email,
            actorType: 'human',
          }
        : {
            at: msgIso,
            scope: 'external',
            type: 'customer_email',
            label: 'Inbound email',
            actorEmail: sender.email,
            actorName: sender.name || sender.email,
            actorType: 'customer',
          },
      lastExternalActionAt: isTeamOutbound ? null : msgIso,
      lastInternalActionAt: isTeamOutbound ? msgIso : null,
      createdAt: msgIso,
      updatedAt: msgIso,
    };
    await db.write(`tickets/${ticket.id}`, ticket);
  } else {
    const participants = [...new Set([...(ticket.participants || []), sender.email].filter(Boolean))];
    const isNewerThanLatest = !ticket.lastMessageAt || msgIso > ticket.lastMessageAt;
    const isNewerThanClose = !ticket.closedAt || msgIso > ticket.closedAt;
    let nextStatus = ticket.status;
    if (!isTeamOutbound && !isBounceOrLoop && !effectiveSpamQuarantine && isNewerThanLatest && isNewerThanClose && ['resolved', 'waiting_on_customer', 'replied'].includes(ticket.status)) {
      nextStatus = 'reopened';
      reopened = true;
    } else if (isTeamOutbound && isNewerThanLatest && ['new', 'needs_review', 'open', 'reopened'].includes(ticket.status)) {
      nextStatus = 'waiting_on_customer';
    }
    const mergedPolicies = [...new Set([...(ticket.matchedPolicies || []), ...evalResult.matchedPolicies])];
    const mergedTags = [...new Set([...(ticket.complianceTags || []), ...evalResult.complianceTags])];
    const msgAction = isTeamOutbound
      ? {
          at: msgIso,
          scope: 'internal',
          type: 'outbound_reply',
          label: 'Team reply sent',
          actorEmail: sender.email,
          actorName: sender.name || sender.email,
          actorType: 'human',
        }
      : {
          at: msgIso,
          scope: 'external',
          type: 'customer_reply',
          label: reopened ? 'Customer reply (reopened)' : 'Customer reply',
          actorEmail: sender.email,
          actorName: sender.name || sender.email,
          actorType: 'customer',
        };

    const patch = {
      participants,
      status: nextStatus,
      matchedPolicies: mergedPolicies,
      complianceTags: mergedTags,
      blockAutoReply: Boolean(ticket.blockAutoReply || evalResult.blockAutoReply || isNoReplyRecipient || trustedThreadSpamBypass),
      messageCount: (ticket.messageCount || 0) + 1,
      lastMessageAt: msgIso > (ticket.lastMessageAt || '') ? msgIso : ticket.lastMessageAt,
      ...(!ticket.lastAction?.at || msgIso >= ticket.lastAction.at ? { lastAction: msgAction } : {}),
      ...(!isTeamOutbound && (!ticket.lastExternalActionAt || msgIso >= ticket.lastExternalActionAt) ? { lastExternalActionAt: msgIso } : {}),
      ...(isTeamOutbound && (!ticket.lastInternalActionAt || msgIso >= ticket.lastInternalActionAt) ? { lastInternalActionAt: msgIso } : {}),
      updatedAt: new Date(ctx.now()).toISOString(),
    };
    if (isTeamOutbound && !ticket.sla?.firstRespondedAt) {
      patch.sla = { ...(ticket.sla || {}), firstRespondedAt: msgIso };
    }
    await db.patchFields(`tickets/${ticket.id}`, patch);
    ticket = { ...ticket, ...patch };
  }

  // Persist message item under ticket
  await db.write(`tickets/${ticket.id}/messages/msg_${parsed.id}`, {
    id: `msg_${parsed.id}`,
    kind: isTeamOutbound ? 'outbound_email' : 'inbound_email',
    gmailMessageId: parsed.id,
    fromEmail: sender.email,
    fromName: sender.name || '',
    relayedBy: sender.relayedBy || null,
    to: parsed.to,
    cc: parsed.cc,
    subject: parsed.subject,
    textBody: parsed.textBody,
    htmlSanitized: parsed.htmlSanitized,
    attachments: parsed.attachments || [],
    labelIds: labels,
    createdAt: msgIso,
  });

  await db.write(`message_index/${parsed.id}`, {
    gmailMessageId: parsed.id,
    gmailThreadId: parsed.threadId || null,
    ticketId: ticket.id,
    ingestedAt: new Date(ctx.now()).toISOString(),
  }).catch(() => {});

  await recordAuditEvent(ctx, {
    traceId: ticket.traceId,
    action: effectiveSpamQuarantine ? 'mail.spam_quarantined' : (isTeamOutbound ? 'mail.external_reply_detected' : 'mail.inbound_received'),
    summary: `${isTeamOutbound ? 'Team' : 'External'} message ${parsed.id} from ${sender.email}: "${parsed.subject}"`,
    actor: SYSTEM_ACTOR,
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    inboxId: targetInbox.id,
    gmailMessageId: parsed.id,
    policyIds: evalResult.matchedPolicies,
    complianceTags: evalResult.complianceTags,
    sensitivity: evalResult.effectiveSensitivity,
    meta: {
      isNewTicket,
      reopened,
      inSpamOrTrash,
      quarantineReason: effectiveSpamQuarantine ? (relayCheck.reason || (labels.includes('TRASH') ? 'gmail_trash' : 'gmail_spam')) : null,
      relayedGroupSpamBypass: relayCheck.isFalsePositive,
      voicemailSpamBypass: voicemailSpamBypass.isFalsePositive,
      trustedThreadSpamBypass,
      ...(voicemail ? { voicemailKind: voicemail.kind, hasTranscript: voicemail.hasTranscript } : {}),
      policyReasons: evalResult.reasons,
    },
  });

  if (triggerAgent && targetInbox.autoTriageEnabled && !isTeamOutbound && !isBounceOrLoop && !effectiveSpamQuarantine) {
    if (isNewTicket || reopened) {
      const instruction = voicemail
        ? 'This is a voicemail/telephony notification. Use `desk-tickets get` and `desk-policy list` to record `desk-triage` and add a concise `desk-note` summarizing the caller phone number and transcribed words (or note that it is audio-only if untranscribed) for human callback. NEVER draft or send an email reply to a no-reply telephony sender.'
        : 'Use `desk-tickets get` and `desk-policy list` to triage (`desk-triage`), draft a policy-grounded response (`desk-draft`), or auto-reply (`desk-reply --auto`) only if allowed by security policy.';
      await wakeParacleteAgent(ctx, {
        eventKey: `${ticket.id}-${parsed.id}`,
        title: reopened ? `Reopened ticket ${ticket.ticketNumber}` : (voicemail ? `New voicemail ${ticket.ticketNumber}` : `New ticket ${ticket.ticketNumber}`),
        ticket,
        instruction,
      });
    }
  }

  return { ingested: true, ticketId: ticket.id, ticketNumber: ticket.ticketNumber, isNewTicket, reopened };
}

export async function recordTriage(ctx, ticketId, payload, actor) {
  const ticket = await findTicket(ctx.db, ticketId);
  const policies = await ctx.db.listCollection('security_policies').catch(() => DEFAULT_POLICIES);
  const msgs = await ctx.db.listCollection(`tickets/${ticket.id}/messages`).catch(() => []);
  const inboundText = msgs
    .filter((m) => m.kind === 'inbound_email')
    .map((m) => m.textBody || '')
    .filter(Boolean)
    .join('\n\n');
  const evalResult = evaluatePolicies({
    ticket,
    messageText: inboundText,
    aiTriage: payload,
    policies: policies.length ? policies : DEFAULT_POLICIES,
    recomputePolicyTags: true,
  });
  const nowIso = new Date(ctx.now()).toISOString();
  const patch = {
    priority: payload.priority || ticket.priority,
    category: payload.category || ticket.category,
    matchedPolicies: evalResult.matchedPolicies,
    complianceTags: evalResult.complianceTags,
    sensitivity: evalResult.effectiveSensitivity,
    blockAutoReply: Boolean(evalResult.blockAutoReply),
    ...(payload.extractedFields ? { extractedFields: { ...(ticket.extractedFields || {}), ...payload.extractedFields } } : {}),
    aiTriage: {
      summary: payload.summary,
      category: payload.category,
      confidence: payload.confidence ?? null,
      policyMatch: payload.policyMatch || null,
      suggestAutoReply: payload.suggestAutoReply === true,
      classifiedBy: actor.email,
      classifiedAt: nowIso,
    },
    lastAction: {
      at: nowIso,
      scope: 'internal',
      type: 'ai_triage',
      label: 'Triaged by AI',
      actorEmail: actor.email || '',
      actorName: actor.displayName || actor.email || 'AI Agent',
      actorType: actor.type || 'agent',
    },
    lastInternalActionAt: nowIso,
    updatedAt: nowIso,
  };
  await ctx.db.patchFields(`tickets/${ticket.id}`, patch);
  await recordAuditEvent(ctx, {
    traceId: ticket.traceId,
    action: 'agent.triage_classified',
    summary: `Classified ${ticket.ticketNumber} as ${patch.priority}/${patch.category} (${evalResult.complianceTags.join(', ') || 'standard'})`,
    actor,
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    inboxId: ticket.inboxId,
    policyIds: evalResult.matchedPolicies,
    complianceTags: evalResult.complianceTags,
    sensitivity: evalResult.effectiveSensitivity,
    meta: { confidence: payload.confidence ?? null, blockAutoReply: evalResult.blockAutoReply, reasons: evalResult.reasons },
  });
  return { ok: true, ticketId: ticket.id, ticketNumber: ticket.ticketNumber, policyEvaluation: evalResult };
}

export async function saveDraft(ctx, ticketId, { body, from = '', to = '', cc = '', rationale = '' }, actor) {
  const ticket = await findTicket(ctx.db, ticketId);
  const nowIso = new Date(ctx.now()).toISOString();
  const revision = (ticket.activeDraft?.revision || 0) + 1;
  const draft = {
    body: String(body || '').trim(),
    from: from || ticket.inboxAddress,
    to: to || ticket.requester?.email || '',
    cc: cc || '',
    rationale: rationale || '',
    revision,
    initialBody: ticket.activeDraft?.initialBody || String(body || '').trim(),
    generatedBy: actor.email,
    updatedAt: nowIso,
  };
  if (!draft.body) throw Object.assign(new Error('Draft body cannot be empty'), { status: 400 });

  const nextStatus = ticket.status === 'new' || ticket.status === 'reopened' ? 'needs_review' : ticket.status;
  await ctx.db.patchFields(`tickets/${ticket.id}`, {
    activeDraft: draft,
    status: nextStatus,
    lastAction: {
      at: nowIso,
      scope: 'internal',
      type: 'draft_saved',
      label: revision > 1 ? `Draft rev ${revision} updated` : 'Reply draft prepared',
      actorEmail: actor.email || '',
      actorName: actor.displayName || actor.email || 'Support Team',
      actorType: actor.type || 'agent',
    },
    lastInternalActionAt: nowIso,
    updatedAt: nowIso,
  });

  await recordAuditEvent(ctx, {
    traceId: ticket.traceId,
    action: revision > 1 ? 'agent.draft_revised' : 'agent.draft_proposed',
    summary: `Saved draft rev ${revision} for ${ticket.ticketNumber} (From: ${draft.from})`,
    actor,
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    inboxId: ticket.inboxId,
    policyIds: ticket.matchedPolicies || [],
    complianceTags: ticket.complianceTags || [],
    sensitivity: ticket.sensitivity || 'internal',
    meta: { revision, from: draft.from, to: draft.to },
  });
  return { ok: true, ticketId: ticket.id, draft };
}

export async function sendReply(ctx, ticketId, { useDraft = false, body = '', from = '', to = '', cc = '', auto = false, nextStatus = 'waiting_on_customer' }, actor) {
  const ticket = await findTicket(ctx.db, ticketId);
  const inbox = await ctx.db.read(`inboxes/${ticket.inboxId}`);
  const policies = await ctx.db.listCollection('security_policies').catch(() => DEFAULT_POLICIES);

  const evalResult = evaluatePolicies({
    ticket,
    aiTriage: ticket.aiTriage,
    policies: policies.length ? policies : DEFAULT_POLICIES,
  });

  if (auto && (evalResult.blockAutoReply || ticket.blockAutoReply)) {
    await recordAuditEvent(ctx, {
      traceId: ticket.traceId,
      action: 'policy.auto_reply_denied',
      summary: `Blocked auto-reply on ${ticket.ticketNumber} due to active security policy guardrails`,
      actor,
      ticketId: ticket.id,
      ticketNumber: ticket.ticketNumber,
      inboxId: ticket.inboxId,
      policyIds: evalResult.matchedPolicies,
      complianceTags: evalResult.complianceTags,
      sensitivity: evalResult.effectiveSensitivity,
      meta: { reasons: evalResult.reasons },
    });
    throw Object.assign(
      new Error(`Auto-reply blocked by security policy (${evalResult.reasons.join('; ') || 'HITL required'})`),
      { status: 403 },
    );
  }

  if (evalResult.requireApproverRole === 'admin' && actor.role !== 'admin' && actor.type === 'human') {
    throw Object.assign(new Error('Admin role required by security policy to approve and send this reply'), { status: 403 });
  }

  const finalBody = useDraft ? (body || ticket.activeDraft?.body || '') : body;
  if (!String(finalBody || '').trim()) throw Object.assign(new Error('Reply body is empty'), { status: 400 });

  // Locate latest external inbound Gmail message for proper In-Reply-To / References threading
  const msgs = await ctx.db.listCollection(`tickets/${ticket.id}/messages`);
  const lastInbound = msgs.filter((m) => m.kind === 'inbound_email').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  const mailbox = inbox?.watchedMailbox;
  const original = lastInbound?.gmailMessageId && mailbox
    ? await ctx.workspace.getMessage(mailbox, lastInbound.gmailMessageId)
    : { threadId: ticket.gmailThreadId, subject: ticket.subject, from: ticket.requester?.email };

  const effectiveFrom = from || ticket.activeDraft?.from || inbox?.sendAsFrom || ticket.inboxAddress;
  const effectiveTo = to || ticket.activeDraft?.to || ticket.requester?.email;
  const sent = await ctx.workspace.sendReply(mailbox, {
    original,
    body: finalBody,
    from: effectiveFrom,
    to: effectiveTo,
    cc,
  });

  try {
    await ctx.db.createOnly(`message_index/${sent.id}`, {
      gmailMessageId: sent.id,
      gmailThreadId: sent.threadId || ticket.gmailThreadId,
      ingestedAt: new Date(ctx.now()).toISOString(),
    });
  } catch {
    // ignore
  }

  const nowIso = new Date(ctx.now()).toISOString();
  const normalizedDraft = String(ticket.activeDraft?.initialBody || ticket.activeDraft?.body || '').trim();
  const approvedAsIs = normalizedDraft && normalizedDraft === String(finalBody).trim() && !auto;
  const hadDraftEdited = normalizedDraft && normalizedDraft !== String(finalBody).trim() && !auto;

  await ctx.db.write(`tickets/${ticket.id}/messages/msg_${sent.id}`, {
    id: `msg_${sent.id}`,
    kind: 'outbound_email',
    gmailMessageId: sent.id,
    fromEmail: effectiveFrom,
    authorEmail: actor.email,
    authorType: actor.type,
    to: effectiveTo,
    subject: sent.subject,
    textBody: String(finalBody).trim(),
    createdAt: nowIso,
  });

  const resolvedStatus = nextStatus || 'waiting_on_customer';
  const patch = {
    status: resolvedStatus,
    ...(resolvedStatus === 'resolved' ? { resolution: 'completed' } : { resolution: null }),
    activeDraft: null,
    messageCount: (ticket.messageCount || 0) + 1,
    lastMessageAt: nowIso,
    lastAction: {
      at: nowIso,
      scope: 'internal',
      type: 'outbound_reply',
      label: auto ? 'Auto-reply sent' : 'Outbound reply sent',
      actorEmail: actor.email || effectiveFrom,
      actorName: actor.displayName || actor.email || effectiveFrom,
      actorType: actor.type || 'human',
    },
    lastInternalActionAt: nowIso,
    updatedAt: nowIso,
    sla: {
      ...(ticket.sla || {}),
      firstRespondedAt: ticket.sla?.firstRespondedAt || nowIso,
      ...(resolvedStatus === 'resolved' ? { resolvedAt: nowIso } : {}),
    },
  };
  await ctx.db.patchFields(`tickets/${ticket.id}`, patch);

  const action = auto
    ? 'agent.auto_reply_sent'
    : (approvedAsIs ? 'human.draft_approved_as_is' : (hadDraftEdited ? 'human.draft_edited' : 'mail.outbound_sent'));

  await recordAuditEvent(ctx, {
    traceId: ticket.traceId,
    action,
    summary: `Sent ${auto ? 'auto ' : ''}reply on ${ticket.ticketNumber} from ${effectiveFrom} to ${effectiveTo}`,
    actor,
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    inboxId: ticket.inboxId,
    gmailMessageId: sent.id,
    policyIds: evalResult.matchedPolicies,
    complianceTags: evalResult.complianceTags,
    sensitivity: evalResult.effectiveSensitivity,
    diff: hadDraftEdited ? { initialDraftLength: normalizedDraft.length, sentLength: String(finalBody).trim().length } : null,
  });

  return { ok: true, ticketId: ticket.id, sentMessageId: sent.id, status: patch.status, action };
}

export async function addInternalNote(ctx, ticketId, { body }, actor) {
  const ticket = await findTicket(ctx.db, ticketId);
  const text = String(body || '').trim();
  if (!text) throw Object.assign(new Error('Note body cannot be empty'), { status: 400 });

  const nowIso = new Date(ctx.now()).toISOString();
  const noteId = `note_${ctx.now()}`;
  await ctx.db.write(`tickets/${ticket.id}/messages/${noteId}`, {
    id: noteId,
    kind: 'internal_note',
    authorEmail: actor.email,
    authorName: actor.displayName || actor.email,
    authorType: actor.type,
    textBody: text,
    createdAt: nowIso,
  });
  await ctx.db.patchFields(`tickets/${ticket.id}`, {
    lastAction: {
      at: nowIso,
      scope: 'internal',
      type: 'internal_note',
      label: actor.type === 'agent' ? 'Agent internal note' : 'Internal note added',
      actorEmail: actor.email || '',
      actorName: actor.displayName || actor.email || 'Support Team',
      actorType: actor.type || 'human',
    },
    lastInternalActionAt: nowIso,
    updatedAt: nowIso,
  });

  await recordAuditEvent(ctx, {
    traceId: ticket.traceId,
    action: actor.type === 'agent' ? 'agent.note_posted' : 'human.internal_note_added',
    summary: `Internal note on ${ticket.ticketNumber} by ${actor.email}`,
    actor,
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    inboxId: ticket.inboxId,
    policyIds: ticket.matchedPolicies || [],
    complianceTags: ticket.complianceTags || [],
    sensitivity: ticket.sensitivity || 'internal',
  });

  const org = (await ctx.db.read('org_settings/default')) || {};
  const agentHandle = String(org.agentName || 'agent').toLowerCase().split(/\s+/)[0];
  if (actor.type === 'human' && (new RegExp(`@${agentHandle}\\b`, 'i').test(text) || /@agent\b/i.test(text))) {
    await wakeParacleteAgent(ctx, {
      eventKey: `note-${noteId}`,
      title: `Staff @mention on ${ticket.ticketNumber}`,
      ticket,
      instruction: `Colleague ${actor.email} wrote an internal note mentioning you:\n"${text}"\n\nRespond using \`desk-note ${ticket.id} --stdin\` and update the draft via \`desk-draft\` if requested.`,
      explicit: true,
    });
  }

  return { ok: true, noteId };
}

export async function updateTicketFields(ctx, ticketId, patch, actor) {
  const ticket = await findTicket(ctx.db, ticketId);
  const nowIso = new Date(ctx.now()).toISOString();
  const update = { updatedAt: nowIso, lastInternalActionAt: nowIso };
  const diff = {};
  let actionLabel = '';
  let actionType = 'status_changed';
  let assignedAiAgent = false;
  const releasedFromQuarantine = ticket.status === 'spam_quarantine'
    && patch.status
    && patch.status !== 'spam_quarantine'
    && patch.status !== 'resolved';

  if (patch.status && patch.status !== ticket.status) {
    diff.status = { from: ticket.status, to: patch.status };
    update.status = patch.status;
    if (releasedFromQuarantine) update.quarantineReason = null;
    if (patch.status === 'resolved') {
      const validRes = new Set(['completed', 'no_action_needed', 'duplicate']);
      const resolution = validRes.has(patch.resolution) ? patch.resolution : 'completed';
      update.resolution = resolution;
      update.activeDraft = null;
      update.sla = { ...(ticket.sla || {}), resolvedAt: nowIso };
      actionLabel = resolution === 'no_action_needed'
        ? 'Marked no action needed'
        : (resolution === 'duplicate' ? 'Marked duplicate' : 'Marked done');
    } else {
      update.resolution = null;
      actionLabel = `Status → ${patch.status}`;
    }
  } else if (patch.resolution && ticket.status === 'resolved') {
    const validRes = new Set(['completed', 'no_action_needed', 'duplicate']);
    if (validRes.has(patch.resolution)) {
      update.resolution = patch.resolution;
      actionLabel = patch.resolution === 'no_action_needed'
        ? 'Marked no action needed'
        : (patch.resolution === 'duplicate' ? 'Marked duplicate' : 'Marked done');
    }
  }
  if ('assigneeEmail' in patch) {
    const rawTarget = patch.assigneeEmail === 'me'
      ? String(actor?.email || '').trim().toLowerCase()
      : String(patch.assigneeEmail || '').trim().toLowerCase();
    diff.assignee = { from: ticket.assignee?.email || null, to: rawTarget || null };
    if (rawTarget) {
      const org = (await ctx.db.read('org_settings/default').catch(() => null)) || {};
      const routingMailbox = String(org.routingMailbox || '').trim().toLowerCase();
      if (routingMailbox && rawTarget === routingMailbox) {
        update.assignee = {
          email: rawTarget,
          name: org.agentName || 'Support Agent',
          type: 'agent',
          assignedAt: nowIso,
          assignedBy: actor?.email || '',
        };
        if (ticket.assignee?.email !== rawTarget) assignedAiAgent = true;
      } else {
        const userDoc = await ctx.db.read(`users/${rawTarget}`).catch(() => null);
        update.assignee = {
          email: rawTarget,
          name: userDoc?.name || (rawTarget === String(actor?.email || '').toLowerCase() ? (actor?.displayName || rawTarget.split('@')[0]) : rawTarget.split('@')[0]),
          type: 'human',
          assignedAt: nowIso,
          assignedBy: actor?.email || '',
        };
      }
      if (!actionLabel) {
        actionLabel = `Assigned to ${update.assignee.name}`;
        actionType = 'assigned';
      }
    } else {
      update.assignee = null;
      if (!actionLabel) {
        actionLabel = 'Unassigned';
        actionType = 'unassigned';
      }
    }
  }
  if (patch.priority && patch.priority !== ticket.priority) {
    diff.priority = { from: ticket.priority, to: patch.priority };
    update.priority = patch.priority;
    if (!actionLabel) actionLabel = `Priority → ${patch.priority}`;
  }

  update.lastAction = {
    at: nowIso,
    scope: 'internal',
    type: actionType,
    label: actionLabel || 'Updated ticket',
    actorEmail: actor?.email || '',
    actorName: actor?.displayName || actor?.email || 'Support Team',
    actorType: actor?.type || 'human',
  };

  await ctx.db.patchFields(`tickets/${ticket.id}`, update);

  const auditAction = patch.status === 'resolved'
    ? 'ticket.closed'
    : (ticket.status === 'spam_quarantine' && patch.status && patch.status !== 'spam_quarantine'
        ? 'mail.quarantine_released'
        : ('assigneeEmail' in patch && !patch.status
            ? (update.assignee ? 'ticket.assigned' : 'ticket.unassigned')
            : 'ticket.status_changed'));

  await recordAuditEvent(ctx, {
    traceId: ticket.traceId,
    action: auditAction,
    summary: `Updated ${ticket.ticketNumber}: ${patch.reason || actionLabel || Object.keys(diff).join(', ') || 'metadata'}`,
    actor,
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    inboxId: ticket.inboxId,
    policyIds: ticket.matchedPolicies || [],
    complianceTags: ticket.complianceTags || [],
    sensitivity: ticket.sensitivity || 'internal',
    diff,
  });

  if (assignedAiAgent) {
    await wakeParacleteAgent(ctx, {
      eventKey: `assign-${ticket.id}-${ctx.now()}`,
      title: `Assigned ticket ${ticket.ticketNumber}`,
      ticket: { ...ticket, ...update },
      instruction: `This ticket was assigned to you by ${actor?.email || 'staff'}. Review via \`desk-tickets get ${ticket.id}\`, update \`desk-draft\` or \`desk-note\`, or follow policy.`,
      explicit: true,
    }).catch(() => {});
  } else if (releasedFromQuarantine && !ticket.aiTriage) {
    const inboxDoc = await ctx.db.read(`inboxes/${ticket.inboxId}`).catch(() => null);
    if (inboxDoc?.autoTriageEnabled !== false) {
      await wakeParacleteAgent(ctx, {
        eventKey: `release-${ticket.id}-${ctx.now()}`,
        title: `Quarantine released ${ticket.ticketNumber}`,
        ticket: { ...ticket, ...update },
        instruction: `This ticket was released from Spam Quarantine by ${actor?.email || 'staff'}. Review via \`desk-tickets get ${ticket.id}\` and \`desk-policy list\`, record \`desk-triage\`, and prepare \`desk-draft\` (do not auto-reply without review).`,
        explicit: true,
      }).catch(() => {});
    }
  }

  return { ok: true, ticketId: ticket.id, ...update };
}

export async function findTicket(db, idOrNumber) {
  const direct = await db.read(`tickets/${idOrNumber}`);
  if (direct) return direct;
  if (/^TKT-\d+$/i.test(String(idOrNumber || ''))) {
    const found = await db.query({
      collectionId: 'tickets',
      filters: [{ field: 'ticketNumber', op: 'EQUAL', value: String(idOrNumber).toUpperCase() }],
      limit: 1,
    });
    if (found[0]) return found[0];
  }
  throw Object.assign(new Error(`Ticket not found: ${idOrNumber}`), { status: 404 });
}

const PRIORITY_RANK = Object.freeze({ urgent: 4, high: 3, medium: 2, low: 1 });

/** Pure work-queue filter, counter, enrichment, and aging sort helper for `/api/v1/tickets`. */
export function queryTicketsView(allTickets = [], {
  actorEmail = '',
  status = '',
  inboxId = '',
  workQueue = '',
  assignee = '',
  actionScope = '',
  policy = '',
  q = '',
  sort = 'aging_desc',
  limit = 100,
  detail = 'full',
  nowMs = Date.now(),
} = {}) {
  const me = String(actorEmail || '').trim().toLowerCase();
  const statusTokens = String(status || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const wq = String(workQueue || '').trim().toLowerCase();
  const rawAssignee = String(assignee || '').trim().toLowerCase();
  const resolvedAssignee = rawAssignee === 'me' ? me : rawAssignee;
  const scopeFilter = String(actionScope || '').trim().toLowerCase();
  const policyFilter = String(policy || '').trim();
  const search = String(q || '').trim().toLowerCase();
  const sortMode = String(sort || 'aging_desc').trim().toLowerCase();
  const cap = Math.min(Math.max(Number(limit) || 100, 1), 300);

  const enriched = (allTickets || []).map((t) => enrichTicketForView(t, nowMs));

  const workQueues = { all: 0, mine: 0, unassigned: 0, assigned: 0 };
  const byAssignee = {};
  for (const t of enriched) {
    if (inboxId && t.inboxId !== inboxId) continue;
    if (INACTIVE_STATUSES.has(t.status)) continue;
    workQueues.all += 1;
    const owner = String(t.assignee?.email || '').trim().toLowerCase();
    if (!owner) {
      workQueues.unassigned += 1;
    } else {
      workQueues.assigned += 1;
      byAssignee[owner] = (byAssignee[owner] || 0) + 1;
      if (me && owner === me) workQueues.mine += 1;
    }
  }

  const matchesWorkQueue = (t) => {
    const owner = String(t.assignee?.email || '').trim().toLowerCase();
    if (wq === 'mine' && (!me || owner !== me)) return false;
    if (wq === 'unassigned' && owner) return false;
    if (wq === 'assigned' && !owner) return false;
    if (resolvedAssignee === 'unassigned' && owner) return false;
    if (resolvedAssignee && resolvedAssignee !== 'unassigned' && owner !== resolvedAssignee) return false;
    return true;
  };

  const ATTENTION_STATUSES = new Set(['new', 'needs_review', 'open', 'reopened', 'escalated']);
  const counts = {
    all: 0,
    active: 0,
    attention: 0,
    needs_review: 0,
    open: 0,
    new: 0,
    reopened: 0,
    waiting_on_customer: 0,
    escalated: 0,
    resolved: 0,
    spam_quarantine: 0,
    policy_flagged: 0,
    external_waiting: 0,
  };

  for (const t of enriched) {
    if (inboxId && t.inboxId !== inboxId) continue;
    if (!matchesWorkQueue(t)) continue;
    if (t.status !== 'spam_quarantine') counts.all += 1;
    if (!INACTIVE_STATUSES.has(t.status)) {
      counts.active += 1;
      if (t.lastAction?.scope === 'external') counts.external_waiting += 1;
    }
    if (ATTENTION_STATUSES.has(t.status)) counts.attention += 1;
    if (t.status in counts) counts[t.status] += 1;
    if ((t.matchedPolicies || []).some((p) => p !== 'pol_ai_hitl')) counts.policy_flagged += 1;
  }

  const filtered = enriched.filter((t) => {
    if (inboxId && t.inboxId !== inboxId) return false;
    if (!matchesWorkQueue(t)) return false;
    if (statusTokens.length) {
      if (statusTokens.includes('active')) {
        if (INACTIVE_STATUSES.has(t.status)) return false;
      } else if (!statusTokens.includes(t.status)) {
        return false;
      }
    } else if (t.status === 'spam_quarantine') {
      return false;
    }
    if (scopeFilter && t.lastAction?.scope !== scopeFilter) return false;
    if (policyFilter && !(t.matchedPolicies || []).includes(policyFilter)) return false;
    if (search) {
      const hay = [
        t.ticketNumber,
        t.subject,
        t.requester?.email,
        t.requester?.name,
        t.assignee?.email,
        t.assignee?.name,
        t.lastAction?.label,
        t.lastAction?.actorEmail,
        t.aiTriage?.summary,
      ].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    switch (sortMode) {
      case 'external_aging_desc': {
        const aExt = a.lastAction?.scope === 'external' ? 0 : 1;
        const bExt = b.lastAction?.scope === 'external' ? 0 : 1;
        return aExt - bExt || (b.ageMs - a.ageMs);
      }
      case 'aging_asc':
        return a.ageMs - b.ageMs;
      case 'priority_aging':
        return (PRIORITY_RANK[b.priority] || 0) - (PRIORITY_RANK[a.priority] || 0) || (b.ageMs - a.ageMs);
      case 'created_asc':
        return b.ticketAgeMs - a.ticketAgeMs;
      case 'created_desc':
        return a.ticketAgeMs - b.ticketAgeMs;
      case 'aging_desc':
      default:
        return b.ageMs - a.ageMs;
    }
  });

  const page = filtered.slice(0, cap);
  return {
    total: filtered.length,
    sort: sortMode,
    counts,
    workQueues,
    byAssignee,
    tickets: String(detail || 'full').toLowerCase() === 'compact' ? page.map(compactTicketForList) : page,
  };
}
