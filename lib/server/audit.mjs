// lib/server/audit.mjs: Tamper-evident, hash-chained security/policy/interaction audit ledger
// stored in Firestore `audit_events` + `audit_checkpoints` (and optionally archived to GCS),
// exposing a clean, agent-first query, trace, stats, verification, and export API.

import { createHash, randomBytes } from 'node:crypto';
import { ConflictError } from './firestore.mjs';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const GENESIS_HASH = '0'.repeat(64);
const SENSITIVITY_RANK = Object.freeze({
  public: 0,
  internal: 1,
  confidential: 2,
  restricted_pii_phi: 3,
});

function encodeCrockfordTime(ms) {
  let t = Math.max(0, Math.floor(ms));
  let out = '';
  for (let i = 0; i < 10; i += 1) {
    out = CROCKFORD[t % 32] + out;
    t = Math.floor(t / 32);
  }
  return out;
}

/** Lexicographically sortable ULID-style event ID (`evt_...`). Pure when `nowMs` + `rand` passed. */
export function newEventId(nowMs = Date.now(), randBytes = randomBytes(10)) {
  let tail = '';
  for (let i = 0; i < 16; i += 1) {
    const b = randBytes[i % randBytes.length];
    tail += CROCKFORD[(b ^ (i * 17)) & 31];
  }
  return `evt_${encodeCrockfordTime(nowMs)}${tail}`;
}

export function newTraceId() {
  return `trc_${randomBytes(12).toString('hex')}`;
}

/** Canonical deterministic JSON representation (object keys sorted recursively). Pure. */
export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/** Computes SHA-256 hash chain digest for one audit event payload given `prevHash`. Pure. */
export function computeEventHash(prevHash, coreEvent) {
  const material = `${prevHash || GENESIS_HASH}|${canonicalJson(coreEvent)}`;
  return createHash('sha256').update(material, 'utf8').digest('hex');
}

function summarizeEvent(e) {
  const who = e.actor?.email || e.actor?.id || 'system';
  const target = e.ticketNumber || e.ticketId || e.inboxId || 'system';
  const policies = Array.isArray(e.policyIds) && e.policyIds.length ? ` [policies:${e.policyIds.join(',')}]` : '';
  return `${e.timestamp} | ${e.action} | ${e.actor?.type || 'system'}:${who} | ${target}${policies} — ${e.summary || ''}`.trim();
}

/**
 * Appends one immutable, hash-chained audit event into `audit_events` under UTC-day checkpoint lock.
 * Never throws away partial failures silently; retries optimistic concurrency conflicts up to 5x.
 */
export async function recordAuditEvent(
  { db, now = () => Date.now() },
  {
    traceId = newTraceId(),
    parentEventId = null,
    action,
    summary = '',
    actor = { type: 'system', id: 'system', email: 'system', authMethod: 'internal', role: 'system' },
    ticketId = null,
    ticketNumber = null,
    inboxId = null,
    gmailMessageId = null,
    policyIds = [],
    complianceTags = [],
    sensitivity = 'internal',
    diff = null,
    meta = {},
  },
) {
  if (!action) throw new Error('recordAuditEvent: action is required');

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const ms = now();
    const timestamp = new Date(ms).toISOString();
    const dayKey = timestamp.slice(0, 10);
    const checkpointPath = `audit_checkpoints/${dayKey}`;
    const checkpoint = await db.read(checkpointPath);
    const prevHash = checkpoint?.headHash || GENESIS_HASH;
    const seq = (checkpoint?.seq || 0) + 1;
    const eventId = newEventId(ms + attempt);

    const coreEvent = {
      eventId,
      dayKey,
      seq,
      timestamp,
      traceId,
      parentEventId,
      action,
      summary: String(summary || '').slice(0, 500),
      actor: {
        type: actor?.type || 'system',
        id: actor?.id || 'system',
        email: actor?.email || 'system',
        authMethod: actor?.authMethod || 'internal',
        role: actor?.role || 'system',
      },
      ticketId,
      ticketNumber,
      inboxId,
      gmailMessageId,
      policyIds: [...new Set((policyIds || []).filter(Boolean))].sort(),
      complianceTags: [...new Set((complianceTags || []).filter(Boolean))].sort(),
      sensitivity: sensitivity in SENSITIVITY_RANK ? sensitivity : 'internal',
      diff,
      meta,
    };

    const eventHash = computeEventHash(prevHash, coreEvent);
    const fullRecord = { ...coreEvent, prevHash, eventHash };

    try {
      const nextCheckpoint = {
        dayKey,
        seq,
        headHash: eventHash,
        lastEventId: eventId,
        updatedAt: timestamp,
      };
      if (checkpoint?._updateTime) {
        await db.updateIfUnmodified(checkpointPath, nextCheckpoint, checkpoint._updateTime);
      } else {
        await db.createOnly(checkpointPath, nextCheckpoint);
      }
      await db.createOnly(`audit_events/${eventId}`, fullRecord);
      return fullRecord;
    } catch (err) {
      if (err instanceof ConflictError && attempt < 4) continue;
      throw err;
    }
  }
  throw new Error('recordAuditEvent exhausted optimistic concurrency retries');
}

/** Filters and formats audit events for humans, agents (`detail=compact`), and compliance exports. */
export async function queryAuditEvents(
  { db },
  {
    ticketId = '',
    traceId = '',
    inboxId = '',
    actorType = '',
    actorEmail = '',
    actionPrefix = '',
    complianceTag = '',
    policyId = '',
    sensitivity = '',
    from = '',
    to = '',
    limit = 50,
    detail = 'compact',
  } = {},
) {
  const all = await db.listCollection('audit_events', { pageSize: 500 });
  const fromMs = from ? Date.parse(from) : null;
  const toMs = to ? Date.parse(to) : null;

  const matched = all
    .filter((e) => {
      if (ticketId && e.ticketId !== ticketId && e.ticketNumber !== ticketId) return false;
      if (traceId && e.traceId !== traceId) return false;
      if (inboxId && e.inboxId !== inboxId) return false;
      if (actorType && e.actor?.type !== actorType) return false;
      if (actorEmail && String(e.actor?.email || '').toLowerCase() !== actorEmail.toLowerCase()) return false;
      if (actionPrefix && !String(e.action || '').startsWith(actionPrefix)) return false;
      if (complianceTag && !(e.complianceTags || []).includes(complianceTag)) return false;
      if (policyId && !(e.policyIds || []).includes(policyId)) return false;
      if (sensitivity && e.sensitivity !== sensitivity) return false;
      if (fromMs && Date.parse(e.timestamp) < fromMs) return false;
      if (toMs && Date.parse(e.timestamp) > toMs) return false;
      return true;
    })
    .sort((a, b) => String(b.eventId || '').localeCompare(String(a.eventId || '')));

  const cap = Math.min(Math.max(Number(limit) || 50, 1), 500);
  const sliced = matched.slice(0, cap);
  const events = detail === 'full'
    ? sliced
    : sliced.map((e) => ({
        eventId: e.eventId,
        timestamp: e.timestamp,
        traceId: e.traceId,
        action: e.action,
        actor: `${e.actor?.type}:${e.actor?.email}`,
        ticketId: e.ticketId,
        ticketNumber: e.ticketNumber,
        policyIds: e.policyIds || [],
        complianceTags: e.complianceTags || [],
        sensitivity: e.sensitivity,
        summaryLine: summarizeEvent(e),
      }));

  return { totalMatched: matched.length, returned: events.length, detail, events };
}

/** Converts audit events into CSV or NDJSON for downstream ingestion/auditors. Pure. */
export function formatAuditEvents(events, format = 'json') {
  if (format === 'ndjson') {
    return events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : '');
  }
  if (format === 'csv') {
    const esc = (v) => {
      const s = String(v ?? '');
      return /[,"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = ['eventId', 'timestamp', 'traceId', 'action', 'actor', 'ticketNumber', 'sensitivity', 'policyIds', 'complianceTags', 'summary'];
    const lines = [header.join(',')];
    for (const e of events) {
      const actor = typeof e.actor === 'string' ? e.actor : `${e.actor?.type || ''}:${e.actor?.email || ''}`;
      lines.push([
        e.eventId,
        e.timestamp,
        e.traceId,
        e.action,
        actor,
        e.ticketNumber || e.ticketId || '',
        e.sensitivity || '',
        (e.policyIds || []).join(';'),
        (e.complianceTags || []).join(';'),
        e.summary || e.summaryLine || '',
      ].map(esc).join(','));
    }
    return `${lines.join('\n')}\n`;
  }
  return JSON.stringify(events, null, 2);
}

/** Verifies SHA-256 hash-chain continuity across stored UTC day checkpoints. Pure over records. */
export function verifyEventsIntegrity(events) {
  const byDay = new Map();
  for (const e of events || []) {
    const day = e.dayKey || String(e.timestamp || '').slice(0, 10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(e);
  }

  const brokenLinks = [];
  let eventsChecked = 0;

  for (const [day, list] of [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    list.sort((a, b) => (a.seq || 0) - (b.seq || 0));
    let expectedPrev = GENESIS_HASH;
    for (const e of list) {
      eventsChecked += 1;
      const coreEvent = {
        eventId: e.eventId,
        dayKey: e.dayKey,
        seq: e.seq,
        timestamp: e.timestamp,
        traceId: e.traceId,
        parentEventId: e.parentEventId ?? null,
        action: e.action,
        summary: e.summary || '',
        actor: e.actor,
        ticketId: e.ticketId ?? null,
        ticketNumber: e.ticketNumber ?? null,
        inboxId: e.inboxId ?? null,
        gmailMessageId: e.gmailMessageId ?? null,
        policyIds: e.policyIds || [],
        complianceTags: e.complianceTags || [],
        sensitivity: e.sensitivity || 'internal',
        diff: e.diff ?? null,
        meta: e.meta || {},
      };
      const expectedHash = computeEventHash(expectedPrev, coreEvent);
      if (e.prevHash !== expectedPrev || e.eventHash !== expectedHash) {
        brokenLinks.push({
          dayKey: day,
          seq: e.seq,
          eventId: e.eventId,
          reason: e.prevHash !== expectedPrev ? 'prevHash mismatch' : 'eventHash tampered',
        });
      }
      expectedPrev = e.eventHash;
    }
  }

  return { verified: brokenLinks.length === 0, daysChecked: byDay.size, eventsChecked, brokenLinks };
}

export async function verifyAuditChain({ db }, { from = '', to = '' } = {}) {
  const all = await db.listCollection('audit_events', { pageSize: 500 });
  const filtered = all.filter((e) => {
    const day = e.dayKey || String(e.timestamp || '').slice(0, 10);
    if (from && day < from.slice(0, 10)) return false;
    if (to && day > to.slice(0, 10)) return false;
    return true;
  });
  return verifyEventsIntegrity(filtered);
}

/** Computes aggregate policy, HITL AI quality, and actor metrics over N days. */
export async function computeAuditStats({ db, now = () => Date.now() }, { days = 30 } = {}) {
  const cutoffMs = now() - days * 86_400_000;
  const all = await db.listCollection('audit_events', { pageSize: 500 });
  const recent = all.filter((e) => Date.parse(e.timestamp || '') >= cutoffMs);

  const byAction = {};
  const byActorType = {};
  const byPolicy = {};
  const byComplianceTag = {};
  let approvedAsIs = 0;
  let editedBeforeSend = 0;
  let autoReplied = 0;
  let autoReplyBlocked = 0;

  for (const e of recent) {
    byAction[e.action] = (byAction[e.action] || 0) + 1;
    const at = e.actor?.type || 'system';
    byActorType[at] = (byActorType[at] || 0) + 1;
    for (const p of e.policyIds || []) byPolicy[p] = (byPolicy[p] || 0) + 1;
    for (const tag of e.complianceTags || []) byComplianceTag[tag] = (byComplianceTag[tag] || 0) + 1;
    if (e.action === 'human.draft_approved_as_is') approvedAsIs += 1;
    if (e.action === 'human.draft_edited') editedBeforeSend += 1;
    if (e.action === 'agent.auto_reply_sent') autoReplied += 1;
    if (e.action === 'policy.auto_reply_denied') autoReplyBlocked += 1;
  }

  const reviewedTotal = approvedAsIs + editedBeforeSend;
  return {
    windowDays: days,
    totalEvents: recent.length,
    byActorType,
    byPolicy,
    byComplianceTag,
    byAction,
    hitl: {
      approvedAsIs,
      editedBeforeSend,
      autoReplied,
      autoReplyBlocked,
      unmodifiedAcceptanceRate: reviewedTotal > 0 ? Number((approvedAsIs / reviewedTotal).toFixed(3)) : null,
    },
  };
}

/** Generates a full compliance evidence bundle JSON in GCS (plus signed download link) and audits the export. */
export async function exportAuditBundle(
  ctx,
  { from = '', to = '', complianceTag = '', policyId = '', requestedBy },
) {
  const queried = await queryAuditEvents(ctx, { from, to, complianceTag, policyId, limit: 500, detail: 'full' });
  const integrity = verifyEventsIntegrity(queried.events);
  const stamp = new Date(ctx.now ? ctx.now() : Date.now()).toISOString().replace(/[:.]/g, '-');
  const objectName = `audit-exports/export-${stamp}.json`;
  const bundle = {
    generatedAt: new Date().toISOString(),
    filters: { from, to, complianceTag, policyId },
    integrity,
    eventCount: queried.events.length,
    events: queried.events,
  };
  await ctx.storage.putObject(objectName, JSON.stringify(bundle, null, 2), { contentType: 'application/json' });
  const downloadUrl = await ctx.storage.createSignedReadUrl(objectName, { ttlSeconds: 3600 });

  await recordAuditEvent(ctx, {
    action: 'security.export_generated',
    summary: `Exported ${queried.events.length} audit events (tag=${complianceTag || 'all'}, policy=${policyId || 'all'})`,
    actor: requestedBy,
    complianceTags: complianceTag ? [complianceTag] : [],
    policyIds: policyId ? [policyId] : [],
    sensitivity: 'confidential',
    meta: { objectName, eventCount: queried.events.length, integrityVerified: integrity.verified },
  });

  return { objectName, eventCount: queried.events.length, integrity, downloadUrl };
}
