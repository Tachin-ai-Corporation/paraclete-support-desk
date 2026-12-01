// lib/server/tickets.mjs: Bootstrapping from host Paraclete metadata, ticket CRUD, email
// ingestion & threading, agent triage/draft/note operations, policy-gated outbound replies,
// and Paraclete VM intake wakeups (`(default)/intake`).

import { recordAuditEvent, newTraceId } from './audit.mjs';
import { ConflictError } from './firestore.mjs';
import { DEFAULT_POLICIES, evaluatePolicies } from './policies.mjs';
import { extractEmail, matchInboxForMessage, resolveEffectiveSender } from './dwd-gmail.mjs';

const SYSTEM_ACTOR = Object.freeze({ type: 'system', id: 'support-desk', email: 'support-desk', authMethod: 'internal', role: 'admin' });
const AUTOMATED_LOCAL = /^(mailer-daemon|postmaster|noreply|no-reply|donotreply|do-not-reply|auto-confirm|bounces?)@/i;

const domainOf = (email) => {
  const s = String(email || '').trim().toLowerCase();
  const idx = s.lastIndexOf('@');
  return idx >= 0 ? s.slice(idx + 1) : '';
};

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
  if (existingOrg?.bootstrappedAt && !force) return existingOrg;

  const [agentInst, wsAccount, supportProject, defaultUsers] = await Promise.all([
    defaultDb.read('agent/instance').catch(() => null),
    defaultDb.read('config/workspace_account').catch(() => null),
    defaultDb.read('projects/support').catch(() => null),
    defaultDb.listCollection('users').catch(() => []),
  ]);

  const routingMailbox = extractEmail(wsAccount?.account || '');
  const primaryDomain = domainOf(routingMailbox) || domainOf(defaultUsers?.[0]?.id || defaultUsers?.[0]?.email || '');
  const agentName = agentInst?.agent_name || 'Agent';
  const reviewSpace = supportProject?.context?.review_chat_space?.ref || '';

  const allowedDomains = [...new Set([primaryDomain].filter(Boolean))];
  const nowIso = new Date(ctx.now()).toISOString();

  const orgSettings = {
    bootstrappedAt: existingOrg?.bootstrappedAt || nowIso,
    updatedAt: nowIso,
    agentName,
    agentServiceAccount: ctx.config.agentServiceAccount,
    agentDashboardUrl: agentInst?.dashboard_url || null,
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
export async function wakeParacleteAgent(ctx, { eventKey, title, ticket, instruction }) {
  const org = (await ctx.db.read('org_settings/default')) || {};
  if (org.wakeAgentOnNewTicket === false) return { skipped: true };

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

  // Deduplicate by unique Gmail message id lock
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

  const autoHdr = String(parsed.autoSubmitted || '').trim().toLowerCase();
  const isAutomated = (autoHdr && autoHdr !== 'no') || AUTOMATED_LOCAL.test(sender.email) || parsed.returnPath === '<>';
  const isTeam = !isAutomated && (ownAddresses.has(sender.email) || internalDomains.has(senderDomain));
  const labels = Array.isArray(parsed.labelIds) ? parsed.labelIds : [];
  const inSpamOrTrash = labels.includes('SPAM') || labels.includes('TRASH');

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

  const evalResult = evaluatePolicies({
    ticket: ticket || { subject: parsed.subject },
    messageText: parsed.textBody || parsed.snippet,
    subject: parsed.subject,
    policies: activePolicies.length ? activePolicies : DEFAULT_POLICIES,
  });

  if (!ticket) {
    if (isAutomated && !inSpamOrTrash) {
      return { skipped: true, reason: 'automated_noise', messageId: parsed.id };
    }
    isNewTicket = true;
    const ticketId = `tkt_${parsed.threadId || parsed.id}`;
    const ticketNumber = await nextTicketNumber(db, msgMs);
    const traceId = newTraceId();
    const initialStatus = inSpamOrTrash
      ? 'spam_quarantine'
      : (isTeam ? 'waiting_on_customer' : 'new');
    const dueIso = evalResult.slaMinutes
      ? new Date(msgMs + evalResult.slaMinutes * 60_000).toISOString()
      : new Date(msgMs + 480 * 60_000).toISOString();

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
      category: evalResult.matchedPolicies[0] || 'general',
      matchedPolicies: evalResult.matchedPolicies,
      complianceTags: evalResult.complianceTags,
      sensitivity: evalResult.effectiveSensitivity,
      blockAutoReply: evalResult.blockAutoReply,
      assignee: null,
      extractedFields: {},
      sla: {
        firstInboundAt: msgIso,
        firstResponseDueAt: dueIso,
        firstRespondedAt: isTeam ? msgIso : null,
        breached: false,
      },
      aiTriage: null,
      activeDraft: null,
      traceId,
      messageCount: 1,
      lastMessageAt: msgIso,
      createdAt: msgIso,
      updatedAt: msgIso,
    };
    await db.write(`tickets/${ticket.id}`, ticket);
  } else {
    const participants = [...new Set([...(ticket.participants || []), sender.email].filter(Boolean))];
    let nextStatus = ticket.status;
    if (!isTeam && !isAutomated && !inSpamOrTrash && ['resolved', 'waiting_on_customer', 'replied'].includes(ticket.status)) {
      nextStatus = 'reopened';
      reopened = true;
    } else if (isTeam && ['new', 'needs_review', 'open', 'reopened'].includes(ticket.status)) {
      nextStatus = 'waiting_on_customer';
    }
    const mergedPolicies = [...new Set([...(ticket.matchedPolicies || []), ...evalResult.matchedPolicies])];
    const mergedTags = [...new Set([...(ticket.complianceTags || []), ...evalResult.complianceTags])];
    const patch = {
      participants,
      status: nextStatus,
      matchedPolicies: mergedPolicies,
      complianceTags: mergedTags,
      blockAutoReply: Boolean(ticket.blockAutoReply || evalResult.blockAutoReply),
      messageCount: (ticket.messageCount || 0) + 1,
      lastMessageAt: msgIso > (ticket.lastMessageAt || '') ? msgIso : ticket.lastMessageAt,
      updatedAt: new Date(ctx.now()).toISOString(),
    };
    if (isTeam && !ticket.sla?.firstRespondedAt) {
      patch.sla = { ...(ticket.sla || {}), firstRespondedAt: msgIso };
    }
    await db.patchFields(`tickets/${ticket.id}`, patch);
    ticket = { ...ticket, ...patch };
  }

  // Persist message item under ticket
  await db.write(`tickets/${ticket.id}/messages/msg_${parsed.id}`, {
    id: `msg_${parsed.id}`,
    kind: isTeam ? 'outbound_email' : 'inbound_email',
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

  await recordAuditEvent(ctx, {
    traceId: ticket.traceId,
    action: inSpamOrTrash ? 'mail.spam_quarantined' : (isTeam ? 'mail.external_reply_detected' : 'mail.inbound_received'),
    summary: `${isTeam ? 'Team' : 'External'} message ${parsed.id} from ${sender.email}: "${parsed.subject}"`,
    actor: SYSTEM_ACTOR,
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    inboxId: targetInbox.id,
    gmailMessageId: parsed.id,
    policyIds: evalResult.matchedPolicies,
    complianceTags: evalResult.complianceTags,
    sensitivity: evalResult.effectiveSensitivity,
    meta: { isNewTicket, reopened, inSpamOrTrash, policyReasons: evalResult.reasons },
  });

  if (triggerAgent && targetInbox.autoTriageEnabled && !isTeam && !isAutomated && !inSpamOrTrash) {
    if (isNewTicket || reopened) {
      await wakeParacleteAgent(ctx, {
        eventKey: `${ticket.id}-${parsed.id}`,
        title: reopened ? `Reopened ticket ${ticket.ticketNumber}` : `New ticket ${ticket.ticketNumber}`,
        ticket,
        instruction: 'Use `desk-tickets get` and `desk-policy list` to triage (`desk-triage`), draft a policy-grounded response (`desk-draft`), or auto-reply (`desk-reply --auto`) only if allowed by security policy.',
      });
    }
  }

  return { ingested: true, ticketId: ticket.id, ticketNumber: ticket.ticketNumber, isNewTicket, reopened };
}

export async function recordTriage(ctx, ticketId, payload, actor) {
  const ticket = await findTicket(ctx.db, ticketId);
  const policies = await ctx.db.listCollection('security_policies').catch(() => DEFAULT_POLICIES);
  const evalResult = evaluatePolicies({
    ticket,
    aiTriage: payload,
    policies: policies.length ? policies : DEFAULT_POLICIES,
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

  const patch = {
    status: nextStatus || 'waiting_on_customer',
    activeDraft: null,
    messageCount: (ticket.messageCount || 0) + 1,
    lastMessageAt: nowIso,
    updatedAt: nowIso,
    sla: {
      ...(ticket.sla || {}),
      firstRespondedAt: ticket.sla?.firstRespondedAt || nowIso,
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
  await ctx.db.patchFields(`tickets/${ticket.id}`, { updatedAt: nowIso });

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
    });
  }

  return { ok: true, noteId };
}

export async function updateTicketFields(ctx, ticketId, patch, actor) {
  const ticket = await findTicket(ctx.db, ticketId);
  const nowIso = new Date(ctx.now()).toISOString();
  const update = { updatedAt: nowIso };
  const diff = {};

  if (patch.status && patch.status !== ticket.status) {
    diff.status = { from: ticket.status, to: patch.status };
    update.status = patch.status;
    if (patch.status === 'resolved') {
      update.sla = { ...(ticket.sla || {}), resolvedAt: nowIso };
    }
  }
  if ('assigneeEmail' in patch) {
    diff.assignee = { from: ticket.assignee?.email || null, to: patch.assigneeEmail || null };
    update.assignee = patch.assigneeEmail ? { email: patch.assigneeEmail } : null;
  }
  if (patch.priority && patch.priority !== ticket.priority) {
    diff.priority = { from: ticket.priority, to: patch.priority };
    update.priority = patch.priority;
  }

  await ctx.db.patchFields(`tickets/${ticket.id}`, update);
  await recordAuditEvent(ctx, {
    traceId: ticket.traceId,
    action: patch.status === 'resolved'
      ? 'ticket.closed'
      : (ticket.status === 'spam_quarantine' && patch.status && patch.status !== 'spam_quarantine' ? 'mail.quarantine_released' : 'ticket.status_changed'),
    summary: `Updated ${ticket.ticketNumber}: ${patch.reason || Object.keys(diff).join(', ') || 'metadata'}`,
    actor,
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    inboxId: ticket.inboxId,
    policyIds: ticket.matchedPolicies || [],
    complianceTags: ticket.complianceTags || [],
    sensitivity: ticket.sensitivity || 'internal',
    diff,
  });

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
