// lib/server/sync.mjs: Gmail users.watch management, real-time historyId delta sync,
// 5-minute reconciliation & Spam Quarantine sweeps, initial backfill, and Inbox Health diagnostics.

import { isGroupHeaderMatch } from './dwd-gmail.mjs';
import { ingestParsedMessage, refreshSlaBreaches } from './tickets.mjs';
import { recordAuditEvent } from './audit.mjs';

const SYSTEM_ACTOR = Object.freeze({ type: 'system', id: 'support-desk', email: 'support-desk', authMethod: 'internal', role: 'admin' });

/** Registers or renews `gmail.users.watch` for each distinct watched mailbox across enabled inboxes. */
export async function renewAllWatches(ctx) {
  const inboxes = await ctx.db.listCollection('inboxes');
  const topic = ctx.config.pubsubTopic;
  if (!topic) return { ok: false, error: 'SUPPORT_DESK_PUBSUB_TOPIC is not configured' };

  const byMailbox = new Map();
  for (const inb of inboxes) {
    if (inb.enabled === false || !inb.watchedMailbox) continue;
    if (!byMailbox.has(inb.watchedMailbox)) byMailbox.set(inb.watchedMailbox, []);
    byMailbox.get(inb.watchedMailbox).push(inb);
  }

  const results = [];
  for (const [mailbox, list] of byMailbox.entries()) {
    try {
      const watch = await ctx.workspace.watchMailbox(mailbox, topic);
      const expiresAt = watch?.expiration ? new Date(Number(watch.expiration)).toISOString() : null;
      const historyId = watch?.historyId ? String(watch.historyId) : null;
      for (const inb of list) {
        await ctx.db.patchFields(`inboxes/${inb.id}`, {
          watchExpiresAt: expiresAt,
          ...(inb.lastHistoryId ? {} : (historyId ? { lastHistoryId: historyId } : {})),
          updatedAt: new Date(ctx.now()).toISOString(),
        });
      }
      results.push({ mailbox, ok: true, historyId, expiresAt });
    } catch (err) {
      results.push({ mailbox, ok: false, error: err.message });
    }
  }
  return { ok: results.every((r) => r.ok), results };
}

/** Processes a Pub/Sub Gmail notification `{ emailAddress, historyId }` incrementally. */
export async function processPubSubDelta(ctx, { emailAddress, historyId }) {
  const inboxes = await ctx.db.listCollection('inboxes');
  const matching = inboxes.filter((i) => i.enabled !== false && i.watchedMailbox === String(emailAddress || '').toLowerCase());
  if (!matching.length) return { ok: true, skipped: true, reason: 'unwatched_mailbox' };

  const startHistory = matching.map((i) => i.lastHistoryId).filter(Boolean).sort()[0];
  if (!startHistory) {
    return reconcileAllInboxes(ctx, { maxPerInbox: 20, triggerAgent: true });
  }

  let hist;
  try {
    hist = await ctx.workspace.listHistory(emailAddress, startHistory);
  } catch (err) {
    if (err.status === 404) {
      return reconcileAllInboxes(ctx, { maxPerInbox: 25, triggerAgent: true });
    }
    throw err;
  }

  const msgIds = new Set();
  for (const h of hist.history || []) {
    for (const added of h.messagesAdded || []) {
      if (added?.message?.id) msgIds.add(added.message.id);
    }
  }

  const org = (await ctx.db.read('org_settings/default')) || {};
  const policies = await ctx.db.listCollection('security_policies');
  const ingested = [];
  for (const id of msgIds) {
    const parsed = await ctx.workspace.getMessage(emailAddress, id);
    const res = await ingestParsedMessage(ctx, parsed, { inboxes: matching, orgSettings: org, policies, triggerAgent: true });
    ingested.push(res);
  }

  const nextHist = hist.historyId ? String(hist.historyId) : String(historyId || startHistory);
  for (const inb of matching) {
    await ctx.db.patchFields(`inboxes/${inb.id}`, {
      lastHistoryId: nextHist,
      updatedAt: new Date(ctx.now()).toISOString(),
    });
  }
  return { ok: true, checkedMessages: msgIds.size, ingested };
}

/**
 * Reconciles recent inbox traffic AND scans Spam/Trash (`includeSpamTrash: true`) so false positives
 * surface in the Spam Quarantine queue. Optionally performs initial historical backfill (`triggerAgent: false`).
 */
export async function reconcileAllInboxes(ctx, { maxPerInbox = 30, backfill = false, triggerAgent = !backfill, inboxId = '' } = {}) {
  let doBackfill = backfill;
  let shouldTrigger = triggerAgent;
  if (!doBackfill) {
    const existingTickets = await ctx.db.listCollection('tickets', { pageSize: 1 });
    if (existingTickets.length === 0) {
      doBackfill = true;
      shouldTrigger = false;
    }
  }
  const inboxes = (await ctx.db.listCollection('inboxes')).filter((i) => i.enabled !== false && (!inboxId || i.id === inboxId));
  const org = (await ctx.db.read('org_settings/default')) || {};
  const policies = await ctx.db.listCollection('security_policies');
  const results = [];

  for (const inb of inboxes) {
    const mailbox = inb.watchedMailbox;
    const addr = inb.address;
    const targets = [...new Set([addr, ...(inb.aliases || [])].filter(Boolean))].filter((a) => a !== mailbox);
    const q = targets.length
      ? `${targets.map((a) => `(to:${a} OR cc:${a} OR list:${a})`).join(' OR ')} in:anywhere`
      : 'in:anywhere';
    const listed = await ctx.workspace.listMessages(mailbox, {
      q,
      maxResults: doBackfill ? Math.max(maxPerInbox, 100) : maxPerInbox,
      includeSpamTrash: true,
    });
    const threadIds = [...new Set((listed.messages || []).map((m) => m.threadId).filter(Boolean))];
    let createdCount = 0;
    let ingestedMsgs = 0;

    for (const tid of threadIds) {
      const thr = await ctx.workspace.getThread(mailbox, tid);
      for (const msg of thr.messages || []) {
        const r = await ingestParsedMessage(ctx, msg, {
          inbox: inb,
          inboxes,
          orgSettings: org,
          policies,
          triggerAgent: doBackfill ? false : shouldTrigger,
        });
        if (r.ingested) ingestedMsgs += 1;
        if (r.isNewTicket) createdCount += 1;
      }
    }
    results.push({ inboxId: inb.id, address: inb.address, scannedThreads: threadIds.length, ingestedMsgs, createdCount });
  }
  const slaBreachedUpdated = await refreshSlaBreaches(ctx).catch(() => 0);
  return { ok: true, backfill: doBackfill, slaBreachedUpdated, results };
}

/** Runs self-diagnostics for one inbox: DWD auth, Send-As verification, Group Each-email check, and Watch state. */
export async function runInboxHealthCheck(ctx, inboxId, actor = SYSTEM_ACTOR) {
  const inb = await ctx.db.read(`inboxes/${inboxId}`);
  if (!inb) throw Object.assign(new Error(`Inbox not found: ${inboxId}`), { status: 404 });

  const checks = {};
  try {
    const aliases = await ctx.workspace.listSendAs(inb.watchedMailbox);
    const sendAsMatch = aliases.find((a) => a.email === (inb.sendAsFrom || inb.address) && (a.isPrimary || a.verificationStatus === 'accepted'));
    checks.sendAs = { ok: Boolean(sendAsMatch), email: inb.sendAsFrom || inb.address };
  } catch (err) {
    checks.sendAs = { ok: false, error: err.message };
  }

  try {
    const search = await ctx.workspace.listMessages(inb.watchedMailbox, {
      q: `to:${inb.address} in:anywhere`,
      maxResults: 15,
      includeSpamTrash: true,
    });
    const msgs = search.messages || [];
    let sentOnly = 0;
    let inbound = 0;
    let groupDelivered = 0;
    for (const item of msgs.slice(0, 10)) {
      const m = await ctx.workspace.getMessage(inb.watchedMailbox, item.id);
      const labels = m.labelIds || [];
      const isGrp = isGroupHeaderMatch(m, [inb.address, ...(inb.aliases || [])]);
      if (isGrp) groupDelivered += 1;
      if (labels.includes('SENT') && !labels.includes('INBOX') && !isGrp) sentOnly += 1;
      else if (!labels.includes('SPAM') && !labels.includes('TRASH')) inbound += 1;
    }
    const status = inb.mode === 'group_routing_mailbox' && sentOnly > 0 && inbound === 0
      ? 'sent_only_warning'
      : 'ok';
    checks.inboundDelivery = { ok: true, status, inbound, sentOnly, groupDelivered };
  } catch (err) {
    checks.inboundDelivery = { ok: false, status: 'error', error: err.message };
  }

  checks.watch = {
    ok: Boolean(inb.watchExpiresAt && Date.parse(inb.watchExpiresAt) > ctx.now()),
    expiresAt: inb.watchExpiresAt || null,
  };

  const healthStatus = !checks.sendAs.ok || !checks.inboundDelivery.ok
    ? 'error'
    : (checks.inboundDelivery.status === 'sent_only_warning' ? 'sent_only_warning' : 'ok');

  await ctx.db.patchFields(`inboxes/${inb.id}`, { healthStatus, updatedAt: new Date(ctx.now()).toISOString() });
  await recordAuditEvent(ctx, {
    action: 'inbox.health_checked',
    summary: `Health check on ${inb.address}: ${healthStatus}`,
    actor,
    inboxId: inb.id,
    meta: checks,
  });

  return { ok: true, inboxId: inb.id, healthStatus, checks };
}
