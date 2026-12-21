// Unit tests for paraclete-support-desk: audit hash-chaining & tamper detection, security policy
// guardrails, Gmail Google Group / DMARC / Reply-To parsing, and policy-blocked auto-replies.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { recordAuditEvent, verifyEventsIntegrity, queryAuditEvents } from '../lib/server/audit.mjs';
import { evaluatePolicies, keywordMatches } from '../lib/server/policies.mjs';
import { parseGmailMessage, resolveEffectiveSender, matchInboxForMessage, sanitizeEmailHtml, buildOutboundMime, detectRelayedGroupDmarcFalsePositive, parseVoicemailRelay } from '../lib/server/dwd-gmail.mjs';
import {
  ingestParsedMessage,
  sendReply,
  recordTriage,
  saveDraft,
  addInternalNote,
  updateTicketFields,
  deriveTicketLastAction,
  enrichTicketForView,
  queryTicketsView,
  refreshSlaBreaches,
} from '../lib/server/tickets.mjs';
import { listWorkspaceUsers, inviteOrAddUser, updateUser, removeUser } from '../lib/server/users.mjs';
import { authenticateRequest } from '../lib/server/auth.mjs';
import { hasActiveDraft, statusMeta, visiblePolicyLabels } from '../lib/ui-labels.js';
import { encodeValue } from '../lib/server/firestore.mjs';
import {
  copilotThreadIdFor,
  stripContextEnvelope,
  sendCopilotMessage,
  listCopilotMessages,
  getCopilotPresence,
} from '../lib/server/copilot-chat.mjs';
import { createSign, generateKeyPairSync } from 'node:crypto';

const toStored = (obj) => JSON.parse(JSON.stringify(obj));

function makeFakeDb() {
  const store = new Map();
  let seq = 1;
  return {
    store,
    read: async (path) => (store.has(path) ? structuredClone(store.get(path)) : null),
    write: async (path, data) => {
      const val = { ...toStored(data), _updateTime: `t-${seq++}` };
      store.set(path, val);
      return structuredClone(val);
    },
    createOnly: async (path, data) => {
      if (store.has(path)) {
        const err = new Error(`Already exists: ${path}`);
        err.status = 409;
        err.name = 'ConflictError';
        throw err;
      }
      const val = { ...toStored(data), _updateTime: `t-${seq++}` };
      store.set(path, val);
      return structuredClone(val);
    },
    updateIfUnmodified: async (path, data, updateTime) => {
      const cur = store.get(path);
      if (!cur || cur._updateTime !== updateTime) {
        const err = new Error('Precondition failed');
        err.status = 409;
        err.name = 'ConflictError';
        throw err;
      }
      const val = { ...toStored(data), _updateTime: `t-${seq++}` };
      store.set(path, val);
      return structuredClone(val);
    },
    patchFields: async (path, fields) => {
      const cur = store.get(path) || {};
      const val = { ...cur, ...toStored(fields), _updateTime: `t-${seq++}` };
      store.set(path, val);
      return structuredClone(val);
    },
    remove: async (path) => {
      store.delete(path);
    },
    listCollection: async (prefix) => {
      const out = [];
      for (const [k, v] of store.entries()) {
        if (k.startsWith(`${prefix}/`) && k.slice(prefix.length + 1).indexOf('/') === -1) {
          out.push(structuredClone(v));
        }
      }
      return out;
    },
    query: async ({ collectionId, filters = [], orderBy = null, limit = 100 } = {}) => {
      const norm = (val) => (val instanceof Date ? val.toISOString() : val);
      const out = [];
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(`${collectionId}/`)) continue;
        const ok = filters.every((f) => {
          const lhs = v[f.field];
          const rhs = norm(f.value);
          if (f.op === 'IN') return Array.isArray(rhs) && rhs.includes(lhs);
          if (f.op === 'LESS_THAN') return String(lhs || '') < String(rhs || '');
          if (f.op === 'GREATER_THAN_OR_EQUAL') return String(lhs || '') >= String(rhs || '');
          return lhs === rhs;
        });
        if (ok) out.push(structuredClone(v));
      }
      if (orderBy?.field) {
        const dir = orderBy.direction === 'ASCENDING' ? 1 : -1;
        out.sort((a, b) => String(a[orderBy.field] || '').localeCompare(String(b[orderBy.field] || '')) * dir);
      }
      return out.slice(0, limit);
    },
  };
}

describe('tamper-evident SHA-256 hash-chained audit ledger', () => {
  test('links sequential events and detects any field tampering', async () => {
    const db = makeFakeDb();
    let tick = Date.parse('2026-12-01T15:00:00Z');
    const ctx = { db, now: () => (tick += 1000) };

    const e1 = await recordAuditEvent(ctx, { action: 'mail.inbound_received', summary: 'Ticket opened', ticketId: 't1', ticketNumber: 'TKT-1001', complianceTags: ['soc2:cc7.2'] });
    const e2 = await recordAuditEvent(ctx, { action: 'agent.draft_proposed', traceId: e1.traceId, summary: 'Draft saved', ticketId: 't1', ticketNumber: 'TKT-1001' });

    const queried = await queryAuditEvents(ctx, { detail: 'full' });
    assert.equal(queried.events.length, 2);
    assert.deepEqual(verifyEventsIntegrity(queried.events), {
      verified: true,
      daysChecked: 1,
      eventsChecked: 2,
      brokenLinks: [],
    });

    // Tamper with stored summary -> verification catches broken link immediately.
    const tampered = queried.events.map((e) => (e.eventId === e1.eventId ? { ...e, summary: 'Tampered summary' } : e));
    const check = verifyEventsIntegrity(tampered);
    assert.equal(check.verified, false);
    assert.equal(check.brokenLinks.length, 1);
    assert.equal(check.brokenLinks[0].eventId, e1.eventId);
  });
});

describe('multi-inbox email parsing & security policy guardrails', () => {
  test('unwraps Google Group headers, DMARC X-Original-Sender, web-form Reply-To, and sanitizes HTML', () => {
    const raw = {
      id: 'gm-1',
      threadId: 'th-1',
      labelIds: ['INBOX'],
      internalDate: '1796130000000',
      payload: {
        mimeType: 'text/html',
        headers: [
          { name: 'From', value: "'Pat Customer' via Support <support@example.com>" },
          { name: 'To', value: 'support@example.com' },
          { name: 'Reply-To', value: 'support@example.com' },
          { name: 'X-Original-Sender', value: 'pat@example.org' },
          { name: 'List-Id', value: '<support.example.com>' },
          { name: 'Mailing-list', value: 'list support@example.com' },
          { name: 'Subject', value: 'Need SOC 2 Type II report & PHI NDA' },
        ],
        body: { data: Buffer.from('<p>Please send SOC 2</p><script>alert(1)</script><a href="javascript:evil()">x</a>', 'utf8').toString('base64url') },
      },
    };
    const parsed = parseGmailMessage(raw);
    assert.equal(sanitizeEmailHtml('<p onclick="x()">hi</p><script>bad()</script>'), '<p>hi</p>');
    assert.doesNotMatch(parsed.htmlSanitized, /<script|javascript:/i);

    const matchedInbox = matchInboxForMessage(parsed, [
      { id: 'inb_billing', address: 'billing@example.com', isDefault: false },
      { id: 'inb_support', address: 'support@example.com', isDefault: true },
    ]);
    assert.equal(matchedInbox.id, 'inb_support');

    const sender = resolveEffectiveSender(parsed, { groupAddresses: ['support@example.com'] });
    assert.equal(sender.email, 'pat@example.org');
    assert.equal(sender.name, 'Pat Customer');

    const pol = evaluatePolicies({ subject: parsed.subject, messageText: parsed.textBody });
    assert.equal(pol.blockAutoReply, true);
    assert.equal(pol.effectiveSensitivity, 'restricted_pii_phi');
    assert.equal(pol.matchedPolicies.includes('pol_soc2'), true);
    assert.equal(pol.matchedPolicies.includes('pol_hipaa_phi'), true);
  });

  test('ingests inbound message and enforces policy block on --auto reply', async () => {
    const db = makeFakeDb();
    let tick = Date.parse('2026-12-01T16:00:00Z');
    const ctx = {
      db,
      defaultDb: makeFakeDb(),
      config: { pubsubTopic: '' },
      now: () => (tick += 1000),
      workspace: { getMessage: async () => ({}), sendReply: async () => ({ id: 'sent-1' }) },
    };
    await db.write('org_settings/default', { primaryDomain: 'example.com', allowedDomains: ['example.com'], wakeAgentOnNewTicket: false });
    await db.write('inboxes/inb_support', {
      id: 'inb_support',
      address: 'support@example.com',
      watchedMailbox: 'agent@example.com',
      sendAsFrom: 'support@example.com',
      isDefault: true,
      enabled: true,
      autoTriageEnabled: false,
    });

    const ing = await ingestParsedMessage(ctx, {
      id: 'msg-soc2',
      threadId: 'th-soc2',
      labelIds: ['INBOX'],
      from: 'Auditor <auditor@example.net>',
      to: 'support@example.com',
      subject: 'SOC 2 Report Request',
      textBody: 'Please send your SOC 2 Type II report.',
      internalDate: tick,
    });
    assert.equal(ing.ingested, true);
    assert.equal(ing.ticketNumber, 'TKT-1001');

    // Auto-reply must be refused by security policy with HTTP 403 and audited!
    await assert.rejects(
      sendReply(ctx, ing.ticketId, { body: 'Unauthorized auto reply', auto: true }, { type: 'agent', id: 'ava', email: 'agent@example.com', role: 'agent' }),
      (err) => err.status === 403 && /Auto-reply blocked by security policy/.test(err.message),
    );
    const ev = await queryAuditEvents(ctx, { actionPrefix: 'policy.auto_reply_denied' });
    assert.equal(ev.events.length, 1);
  });
});

describe('workspace user invites, work queues, last-action tracking & aging sort', () => {
  test('invites same-domain Google Workspace users, blocks external domains, and prevents last-admin removal', async () => {
    const db = makeFakeDb();
    const defaultDb = makeFakeDb();
    let tick = Date.parse('2026-12-01T17:00:00Z');
    const sentEmails = [];

    const ctx = {
      db,
      defaultDb,
      config: { projectNumber: '', region: 'us-central1', iapServiceName: '', pubsubTopic: '' },
      now: () => (tick += 1000),
      workspace: {
        sendEmail: async (mailbox, payload) => {
          sentEmails.push({ mailbox, ...payload });
          return { id: `invite-${sentEmails.length}` };
        },
      },
    };

    await db.write('org_settings/default', {
      primaryDomain: 'example.com',
      allowedDomains: ['example.com'],
      routingMailbox: 'agent@example.com',
      agentName: 'Ava',
      defaultUrl: 'https://support.example.com',
    });
    await db.write('users/admin@example.com', { email: 'admin@example.com', name: 'Admin User', role: 'admin', status: 'active' });
    await defaultDb.write('users/colleague@example.com', { email: 'colleague@example.com', name: 'Colleague', role: 'agent' });

    const adminActor = { type: 'human', id: 'admin@example.com', email: 'admin@example.com', displayName: 'Admin User', role: 'admin' };

    const initialList = await listWorkspaceUsers(ctx);
    assert.equal(initialList.aiAgent?.email, 'agent@example.com');
    assert.equal(initialList.suggestions.some((s) => s.email === 'colleague@example.com'), true);

    // Rejects outside domain
    await assert.rejects(
      inviteOrAddUser(ctx, { email: 'outsider@example.org', role: 'agent' }, adminActor),
      (err) => err.status === 400 && /example\.com/.test(err.message),
    );

    // Invites Workspace colleague cleanly & sends invitation email via DWD
    const invited = await inviteOrAddUser(
      ctx,
      { email: 'colleague@example.com', name: 'Alex Support', role: 'agent', note: 'Welcome aboard!' },
      adminActor,
    );
    assert.equal(invited.ok, true);
    assert.equal(invited.user.status, 'invited');
    assert.equal(invited.inviteSent, true);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, 'colleague@example.com');
    const mimeCheck = buildOutboundMime({ from: 'agent@example.com', to: 'colleague@example.com', subject: 'Hello', body: 'Test' });
    assert.ok(mimeCheck.raw.length > 10);

    // Self-removal and last-admin demotion must be blocked cleanly
    await assert.rejects(
      removeUser(ctx, 'admin@example.com', adminActor),
      (err) => err.status === 409,
    );
    await assert.rejects(
      updateUser(ctx, 'admin@example.com', { role: 'agent' }, adminActor),
      (err) => err.status === 409,
    );

    // Update role -> viewer, disable -> re-enable, and verify audit ledger
    const promoted = await updateUser(ctx, 'colleague@example.com', { role: 'viewer', resendInvite: true }, adminActor);
    assert.equal(promoted.user.role, 'viewer');
    assert.equal(promoted.inviteSent, true);
    const disabled = await updateUser(ctx, 'colleague@example.com', { status: 'disabled' }, adminActor);
    assert.equal(disabled.user.status, 'disabled');
    const removed = await removeUser(ctx, 'colleague@example.com', adminActor);
    assert.equal(removed.ok, true);

    const allEvents = await queryAuditEvents(ctx, { detail: 'full' });
    assert.equal(verifyEventsIntegrity(allEvents.events).verified, true);
  });

  test('auth blocks disabled users & uninvited users in invite_only mode, and activates invited users on sign-in', async () => {
    const db = makeFakeDb();
    const defaultDb = makeFakeDb();
    await db.write('org_settings/default', { primaryDomain: 'example.com', allowedDomains: ['example.com'], accessMode: 'invite_only' });
    await db.write('users/disabled@example.com', { email: 'disabled@example.com', name: 'Disabled', role: 'agent', status: 'disabled' });
    await db.write('users/invited@example.com', { email: 'invited@example.com', name: 'Invited', role: 'agent', status: 'invited' });

    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k-test' };
    const signIap = (email) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: 'k-test' })).toString('base64url');
      const claims = Buffer.from(JSON.stringify({ iss: 'https://cloud.google.com/iap', aud: '/projects/1/locations/us/services/s', exp: nowSec + 300, email, sub: email })).toString('base64url');
      const signer = createSign('sha256');
      signer.update(`${header}.${claims}`);
      const sig = signer.sign({ key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      return `${header}.${claims}.${sig}`;
    };
    const fakeFetch = async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    const ctx = { db, defaultDb, config: { projectNumber: '1', region: 'us', iapServiceName: 's' }, fetch: fakeFetch };

    const makeReq = (email) => new Request('https://support.example.com/api/v1/bootstrap', {
      headers: { 'x-goog-iap-jwt-assertion': signIap(email) },
    });

    await assert.rejects(authenticateRequest(makeReq('disabled@example.com'), ctx), (e) => e.status === 403 && /disabled/i.test(e.message));
    await assert.rejects(authenticateRequest(makeReq('uninvited@example.com'), ctx), (e) => e.status === 403 && /invited/i.test(e.message));

    const actor = await authenticateRequest(makeReq('invited@example.com'), ctx);
    assert.equal(actor.email, 'invited@example.com');
    const saved = await db.read('users/invited@example.com');
    assert.equal(saved.status, 'active');
  });

  test('tracks external vs internal lastAction, assigns queues cleanly, and sorts longest-waiting first', async () => {
    const db = makeFakeDb();
    const defaultDb = makeFakeDb();
    const baseMs = Date.parse('2026-12-01T12:00:00Z');
    let clock = baseMs;

    const ctx = {
      db,
      defaultDb,
      config: { pubsubTopic: '' },
      now: () => clock,
      workspace: { getMessage: async () => ({}), sendReply: async () => ({ id: 'sent-q1' }) },
    };

    await db.write('org_settings/default', {
      primaryDomain: 'example.com',
      allowedDomains: ['example.com'],
      routingMailbox: 'agent@example.com',
      agentName: 'Ava',
      wakeAgentOnNewTicket: true,
    });
    await db.write('users/alex@example.com', { email: 'alex@example.com', name: 'Alex Agent', role: 'agent', status: 'active' });
    await db.write('inboxes/inb_support', {
      id: 'inb_support',
      address: 'support@example.com',
      watchedMailbox: 'agent@example.com',
      sendAsFrom: 'support@example.com',
      isDefault: true,
      enabled: true,
      autoTriageEnabled: false,
    });

    const staffActor = { type: 'human', id: 'alex@example.com', email: 'alex@example.com', displayName: 'Alex Agent', role: 'agent' };
    const aiActor = { type: 'agent', id: 'ava', email: 'agent@example.com', displayName: 'Ava', role: 'agent' };

    // Ticket 1: Older unassigned ticket whose last action is EXTERNAL (waiting 6h at query time)
    clock = baseMs;
    const olderExtIng = await ingestParsedMessage(ctx, {
      id: 'msg-older',
      threadId: 'th-older',
      labelIds: ['INBOX'],
      from: 'Older Customer <old@example.org>',
      to: 'support@example.com',
      subject: 'Waiting longest (external)',
      textBody: 'Hello, any update?',
      internalDate: baseMs,
    });

    // Ticket 2: Newer ticket assigned to Alex whose last action is INTERNAL
    clock = baseMs + 3_600_000;
    const newerIng = await ingestParsedMessage(ctx, {
      id: 'msg-newer',
      threadId: 'th-newer',
      labelIds: ['INBOX'],
      from: 'New Customer <new@example.org>',
      to: 'support@example.com',
      subject: 'Newer ticket (internal last)',
      textBody: 'Quick question',
      internalDate: clock,
    });

    // Ticket 3: Ticket assigned to AI agent (wakes intake)
    clock = baseMs + 3_900_000;
    const aiIng = await ingestParsedMessage(ctx, {
      id: 'msg-ai',
      threadId: 'th-ai',
      labelIds: ['INBOX'],
      from: 'AI Customer <aicust@example.org>',
      to: 'support@example.com',
      subject: 'Delegated to AI',
      textBody: 'Needs FAQ summary',
      internalDate: clock,
    });

    clock = baseMs + 4_200_000;
    await recordTriage(ctx, newerIng.ticketId, { priority: 'high', category: 'billing', summary: 'Billing q' }, aiActor);
    clock = baseMs + 4_500_000;
    await saveDraft(ctx, newerIng.ticketId, { body: 'Proposed draft response.' }, aiActor);
    clock = baseMs + 4_800_000;
    await addInternalNote(ctx, newerIng.ticketId, { body: 'Checking with finance.' }, staffActor);

    clock = baseMs + 5_000_000;
    const assignHuman = await updateTicketFields(ctx, newerIng.ticketId, { assigneeEmail: 'me' }, staffActor);
    assert.equal(assignHuman.assignee.email, 'alex@example.com');
    const assignAi = await updateTicketFields(ctx, aiIng.ticketId, { assigneeEmail: 'agent@example.com' }, staffActor);
    assert.equal(assignAi.assignee.type, 'agent');
    const intakeDocs = await defaultDb.listCollection('intake');
    assert.equal(intakeDocs.some((d) => d.source_meta?.ticket_id === aiIng.ticketId), true);

    // Historical out-of-order inbound backfill BEFORE last internal action must NOT clobber newer lastAction
    clock = baseMs + 5_100_000;
    await ingestParsedMessage(ctx, {
      id: 'msg-backfill-old',
      threadId: 'th-newer',
      labelIds: ['INBOX'],
      from: 'New Customer <new@example.org>',
      to: 'support@example.com',
      subject: 'Newer ticket',
      textBody: 'Earlier message synced later',
      internalDate: baseMs + 1000,
    });
    const newerDoc = await db.read(`tickets/${newerIng.ticketId}`);
    assert.equal(newerDoc.lastAction.scope, 'internal');
    assert.equal(newerDoc.lastAction.type, 'assigned');

    // Legacy ticket without stored lastAction must synthesize deterministically
    const legacy = deriveTicketLastAction({
      createdAt: '2026-12-01T10:00:00Z',
      lastMessageAt: '2026-12-01T10:00:00Z',
      requester: { email: 'legacy@example.org' },
      status: 'new',
    });
    assert.equal(legacy.scope, 'external');

    // Query queue at baseMs + 6h -> aging_desc & external_aging_desc put olderExtIng first!
    const allTickets = await db.listCollection('tickets');
    const view = queryTicketsView(allTickets, {
      actorEmail: 'alex@example.com',
      sort: 'external_aging_desc',
      nowMs: baseMs + 21_600_000,
    });
    assert.equal(view.workQueues.mine, 1);
    assert.equal(view.workQueues.assigned, 2);
    assert.equal(view.workQueues.unassigned, 1);
    assert.equal(view.workQueues.all, 3);
    assert.equal(view.tickets[0].id, olderExtIng.ticketId);
    assert.equal(view.tickets[0].lastAction.scope, 'external');

    const mineView = queryTicketsView(allTickets, {
      actorEmail: 'alex@example.com',
      workQueue: 'mine',
      actionScope: 'internal',
      nowMs: baseMs + 21_600_000,
    });
    assert.equal(mineView.tickets.length, 1);
    assert.equal(mineView.tickets[0].id, newerIng.ticketId);
    assert.ok(mineView.tickets[0].ageMs > 0);
    assert.equal(view.counts.attention, 3);

    // Quick resolution: No action needed + statusMeta + group routing strictness + visiblePolicyLabels
    clock = baseMs + 6_000_000;
    const closed = await updateTicketFields(ctx, aiIng.ticketId, { status: 'resolved', resolution: 'no_action_needed' }, staffActor);
    assert.equal(closed.resolution, 'no_action_needed');
    assert.equal(closed.lastAction.label, 'Marked no action needed');
    assert.equal(statusMeta(closed).label, 'No action needed');
    assert.equal(hasActiveDraft({ status: 'needs_review' }), false);
    assert.equal(hasActiveDraft({ status: 'needs_review', activeDraft: { body: '   ' } }), false);
    assert.equal(hasActiveDraft({ status: 'needs_review', activeDraft: { body: 'Proposed reply' } }), true);
    assert.equal(hasActiveDraft({ status: 'needs_review', hasDraft: true }), true);
    assert.equal(statusMeta({ status: 'needs_review' }).label, 'Needs review');
    assert.equal(statusMeta({ status: 'needs_review', activeDraft: { body: '   ' } }).label, 'Needs review');
    assert.equal(statusMeta({ status: 'needs_review', activeDraft: { body: 'Proposed reply' } }).label, 'Draft ready');
    assert.equal(statusMeta({ status: 'needs_review', hasDraft: true }).label, 'Draft ready');
    assert.deepEqual(visiblePolicyLabels(['pol_ai_hitl', 'pol_hipaa_phi', 'pol_soc2']), ['HIPAA', 'SOC 2']);

    const nonGroupMsg = { from: 'vendor@example.org', to: 'agent@example.com', cc: '', deliveredTo: 'agent@example.com' };
    assert.equal(
      matchInboxForMessage(nonGroupMsg, [{ id: 'inb_group', address: 'support@example.com', mode: 'group_routing_mailbox', isDefault: true, enabled: true }]),
      null,
    );
  });
});

describe('slide-out copilot chat with live view context', () => {
  test('encodes Date timestamps natively and injects live ticket context cleanly while displaying clean user prompts', async () => {
    assert.deepEqual(encodeValue(new Date('2026-12-01T18:00:00Z')), { timestampValue: '2026-12-01T18:00:00.000Z' });

    const db = makeFakeDb();
    const defaultDb = makeFakeDb();
    let clock = Date.parse('2026-12-01T18:00:00Z');
    const ctx = {
      db,
      defaultDb,
      config: { agentName: 'Ava', pubsubTopic: '' },
      now: () => clock,
    };

    await db.write('org_settings/default', { agentName: 'Ava', primaryDomain: 'example.com' });
    await db.write('tickets/tkt_1', {
      id: 'tkt_1',
      ticketNumber: 'TKT-1001',
      inboxId: 'inb_support',
      inboxAddress: 'support@example.com',
      subject: 'Login locked after reset',
      requester: { email: 'user@example.org', name: 'Pat User' },
      status: 'new',
      priority: 'high',
      matchedPolicies: ['pol_soc2'],
      createdAt: '2026-12-01T17:00:00.000Z',
      lastMessageAt: '2026-12-01T17:00:00.000Z',
    });
    await db.write('tickets/tkt_2', {
      id: 'tkt_2',
      ticketNumber: 'TKT-1002',
      inboxId: 'inb_support',
      inboxAddress: 'support@example.com',
      subject: 'Billing invoice copy',
      requester: { email: 'billing@example.org', name: 'Sam' },
      status: 'open',
      priority: 'low',
      createdAt: '2026-12-01T17:10:00.000Z',
      lastMessageAt: '2026-12-01T17:10:00.000Z',
    });

    const actor = { type: 'human', email: 'alex@example.com', displayName: 'Alex', role: 'admin' };
    const threadId = copilotThreadIdFor('Alex@Example.com');
    assert.match(threadId, /^desk-[0-9a-f]{32}$/);

    const sent1 = await sendCopilotMessage(ctx, actor, {
      text: 'Draft a helpful reply',
      context: { page: 'ticket', ticketId: 'tkt_1' },
    });
    assert.equal(sent1.message.text, 'Draft a helpful reply');
    assert.equal(sent1.message.view_context.ticketNumber, 'TKT-1001');

    // Stored Firestore message carries authoritative `<support_desk_context>` block for the agent
    const storedRows = await defaultDb.listCollection('messages');
    assert.equal(storedRows.length, 1);
    assert.match(storedRows[0].text, /<support_desk_context>[\s\S]*TKT-1001 \(id: tkt_1\)[\s\S]*Login locked after reset[\s\S]*<\/support_desk_context>/);
    assert.equal(stripContextEnvelope(storedRows[0].text), 'Draft a helpful reply');

    // Cooldown (<2s) rejects rapid repeat
    await assert.rejects(
      sendCopilotMessage(ctx, actor, { text: 'Second msg', context: { page: 'ticket', ticketId: 'tkt_1' } }),
      (err) => err.status === 429,
    );

    // Asking same prompt on a different ticket after cooldown succeeds because screen context differs
    clock += 5000;
    const sent2 = await sendCopilotMessage(ctx, actor, {
      text: 'Draft a helpful reply',
      context: { page: 'ticket', ticketId: 'tkt_2' },
    });
    assert.equal(sent2.message.view_context.ticketNumber, 'TKT-1002');

    // Agent replies in same thread
    clock += 5000;
    await defaultDb.write('messages/agent_reply_1', {
      sender: 'agent',
      sender_name: 'Ava',
      text: 'Saved draft for **TKT-1001**.',
      timestamp: new Date(clock).toISOString(),
      processed: true,
      thread_id: threadId,
      attachments: [{ name: 'report.pdf', size: 1200, gcsPath: 'files/out/w-1/report.pdf' }],
    });

    const listed = await listCopilotMessages(ctx, actor);
    assert.equal(listed.messages.length, 3);
    assert.equal(listed.messages[0].text, 'Draft a helpful reply');
    assert.equal(listed.messages[2].from, 'agent');
    assert.equal(listed.messages[2].attachments[0].downloadable, true);

    // Presence reports active missions addressed to this copilot thread
    await defaultDb.write('work/w_active', {
      id: 'w_active',
      type: 'M',
      status: 'active',
      title: 'Drafting reply for TKT-1001',
      created_at: new Date(clock).toISOString(),
      source_meta: { address: { channel: 'dashboard', thread: threadId } },
      _cp_spine: [{ status: 'complete', outcome: 'Read ticket' }, { status: 'active', outcome: 'Saving draft' }],
    });
    const presence = await getCopilotPresence(ctx, actor);
    assert.equal(presence.missions.length, 1);
    assert.equal(presence.missions[0].progress.done, 1);
    assert.equal(presence.missions[0].progress.total, 2);
  });
});

describe('app noreply ingestion, body sender unwrap & internal requester classification', () => {
  test('ingests noreply app feedback, recovers stale message_index, skips bounces, and treats colleague new messages as new', async () => {
    const db = makeFakeDb();
    const defaultDb = makeFakeDb();
    let tick = Date.parse('2026-12-01T19:00:00Z');
    const ctx = {
      db,
      defaultDb,
      config: { pubsubTopic: '' },
      now: () => tick,
      workspace: { getMessage: async () => ({}), sendReply: async () => ({ id: 'sent-x' }) },
    };
    await db.write('org_settings/default', { primaryDomain: 'example.com', allowedDomains: ['example.com'], wakeAgentOnNewTicket: false });
    await db.write('inboxes/inb_support', {
      id: 'inb_support',
      address: 'support@example.com',
      watchedMailbox: 'agent@example.com',
      sendAsFrom: 'support@example.com',
      mode: 'group_routing_mailbox',
      isDefault: true,
      enabled: true,
      autoTriageEnabled: false,
    });

    // Simulate a stale unlinked message_index lock (>60s old) from prior skipped version
    await db.write('message_index/msg-noreply-app', {
      gmailMessageId: 'msg-noreply-app',
      gmailThreadId: 'th-noreply-app',
      ingestedAt: new Date(tick - 120_000).toISOString(),
    });

    const appIng = await ingestParsedMessage(ctx, {
      id: 'msg-noreply-app',
      threadId: 'th-noreply-app',
      labelIds: ['INBOX', 'UNREAD'],
      from: 'noreply@example.org',
      replyTo: 'noreply@example.org',
      to: 'support@example.com',
      listId: '<support.example.com>',
      subject: 'PCP app feedback — Clinic Test',
      textBody: 'Test\n----\nFrom: Jane Doctor <jane@example.net>\nOrganization: Clinic Test',
      internalDate: tick,
    });
    assert.equal(appIng.ingested, true);
    const appTicket = await db.read(`tickets/${appIng.ticketId}`);
    assert.equal(appTicket.status, 'new');
    assert.equal(appTicket.requester.email, 'jane@example.net');
    assert.equal(appTicket.requester.name, 'Jane Doctor');
    assert.equal(appTicket.requester.relayedBy, 'noreply@example.org');

    // Pure noreply without body email still creates ticket, with blockAutoReply=true
    tick += 5000;
    const alertIng = await ingestParsedMessage(ctx, {
      id: 'msg-noreply-alert',
      threadId: 'th-noreply-alert',
      labelIds: ['INBOX'],
      from: 'no-reply@example.org',
      to: 'support@example.com',
      listId: '<support.example.com>',
      subject: 'Monitor Alert',
      textBody: 'Latency threshold crossed.',
      internalDate: tick,
    });
    assert.equal(alertIng.ingested, true);
    const alertTicket = await db.read(`tickets/${alertIng.ticketId}`);
    assert.equal(alertTicket.status, 'new');
    assert.equal(alertTicket.blockAutoReply, true);

    // Mailer-daemon bounce MUST still be skipped
    const bounceIng = await ingestParsedMessage(ctx, {
      id: 'msg-bounce',
      threadId: 'th-bounce',
      labelIds: ['INBOX'],
      from: 'mailer-daemon@example.org',
      to: 'support@example.com',
      listId: '<support.example.com>',
      returnPath: '<>',
      subject: 'Delivery Status Notification (Failure)',
      textBody: 'User unknown',
      internalDate: tick,
    });
    assert.equal(bounceIng.skipped, true);

    // Same-domain colleague starting a brand-new thread To: support@example.com -> 'new' / external!
    tick += 5000;
    const colIng = await ingestParsedMessage(ctx, {
      id: 'msg-colleague-new',
      threadId: 'th-colleague',
      labelIds: ['INBOX'],
      from: 'Colleague <colleague@example.com>',
      to: 'support@example.com',
      listId: '<support.example.com>',
      subject: 'Internal Test Email',
      textBody: 'Testing queue visibility',
      internalDate: tick,
    });
    assert.equal(colIng.ingested, true);
    const colTicket1 = await db.read(`tickets/${colIng.ticketId}`);
    assert.equal(colTicket1.status, 'new');
    assert.equal(colTicket1.lastAction.scope, 'external');

    // Another teammate replying on that thread -> moves to waiting_on_customer (internal)
    tick += 5000;
    await ingestParsedMessage(ctx, {
      id: 'msg-helper-reply',
      threadId: 'th-colleague',
      labelIds: ['INBOX'],
      from: 'Helper <helper@example.com>',
      to: 'colleague@example.com, support@example.com',
      listId: '<support.example.com>',
      subject: 'Re: Internal Test Email',
      textBody: 'Got it, working on this.',
      internalDate: tick,
    });
    const colTicket2 = await db.read(`tickets/${colIng.ticketId}`);
    assert.equal(colTicket2.status, 'waiting_on_customer');
    assert.equal(colTicket2.lastAction.scope, 'internal');

    // Standalone SENT invite from support@example.com to a teammate does NOT create a ticket
    const sentInvite = await ingestParsedMessage(ctx, {
      id: 'msg-sent-invite',
      threadId: 'th-invite',
      labelIds: ['SENT'],
      from: 'support@example.com',
      to: 'newstaff@example.com',
      subject: 'Invitation to Ava Support Desk',
      textBody: 'Welcome!',
      internalDate: tick,
    });
    assert.equal(sentInvite.skipped, true);

    // Enable agent wakeups to verify stale messages do NOT wake the agent while genuinely newer replies DO
    await db.patchFields('org_settings/default', { wakeAgentOnNewTicket: true });
    await db.patchFields('inboxes/inb_support', { autoTriageEnabled: true });

    // Re-ingesting an older message on a waiting_on_customer ticket must NOT falsely reopen it or wake the agent
    const beforeIntakes = (await defaultDb.listCollection('intake')).length;
    const staleReingest = await ingestParsedMessage(ctx, {
      id: 'msg-colleague-older-copy',
      threadId: 'th-colleague',
      labelIds: ['INBOX'],
      from: 'Colleague <colleague@example.com>',
      to: 'support@example.com',
      listId: '<support.example.com>',
      subject: 'Internal Test Email',
      textBody: 'Earlier duplicate copy',
      internalDate: tick - 30_000,
    });
    assert.equal(staleReingest.ingested, true);
    assert.equal(staleReingest.reopened, false);
    assert.equal((await db.read(`tickets/${colIng.ticketId}`)).status, 'waiting_on_customer');
    assert.equal((await defaultDb.listCollection('intake')).length, beforeIntakes);

    // A genuinely newer customer reply DOES reopen it and marks source_meta.automated = true
    tick += 10_000;
    const realReply = await ingestParsedMessage(ctx, {
      id: 'msg-colleague-followup',
      threadId: 'th-colleague',
      labelIds: ['INBOX'],
      from: 'Colleague <colleague@example.com>',
      to: 'support@example.com',
      listId: '<support.example.com>',
      subject: 'Re: Internal Test Email',
      textBody: 'Actually one more question.',
      internalDate: tick,
    });
    assert.equal(realReply.reopened, true);
    assert.equal((await db.read(`tickets/${colIng.ticketId}`)).status, 'reopened');
    const intakesAfter = await defaultDb.listCollection('intake');
    const reopenIntake = intakesAfter.find((i) => i.id.includes('msg-colleague-followup'));
    assert.ok(reopenIntake);
    assert.equal(reopenIntake.source_meta.automated, true);
  });

  test('computes live sla.breached, persists overdue breaches, and compacts list rows when detail=compact', async () => {
    const nowMs = Date.parse('2026-12-03T15:00:00Z');
    const overdue = {
      id: 'tkt_overdue',
      ticketNumber: 'TKT-2001',
      status: 'needs_review',
      priority: 'high',
      subject: 'Urgent fax issue',
      createdAt: '2026-12-02T20:00:00Z',
      lastMessageAt: '2026-12-02T20:00:00Z',
      sla: { firstInboundAt: '2026-12-02T20:00:00Z', firstResponseDueAt: '2026-12-03T04:00:00Z', firstRespondedAt: null, breached: false },
      activeDraft: { revision: 1, updatedAt: '2026-12-03T14:00:00Z', body: 'Long draft text', initialBody: 'Long draft text' },
      _name: 'projects/p/databases/support-desk/documents/tickets/tkt_overdue',
      _updateTime: '2026-12-03T14:00:00Z',
    };
    const resolved = {
      id: 'tkt_done',
      ticketNumber: 'TKT-2002',
      status: 'resolved',
      priority: 'medium',
      subject: 'Done item',
      createdAt: '2026-12-01T10:00:00Z',
      lastMessageAt: '2026-12-01T10:00:00Z',
      sla: { firstInboundAt: '2026-12-01T10:00:00Z', firstResponseDueAt: '2026-12-01T18:00:00Z', firstRespondedAt: null, breached: false },
    };

    const viewEnriched = enrichTicketForView(overdue, nowMs);
    assert.equal(viewEnriched.sla.breached, true);
    assert.equal(enrichTicketForView(resolved, nowMs).sla.breached, false);

    const compact = queryTicketsView([overdue, resolved], { detail: 'compact', nowMs });
    const row = compact.tickets.find((t) => t.id === 'tkt_overdue');
    assert.equal(row.sla.breached, true);
    assert.equal(row.hasDraft, true);
    assert.equal(row.draftRevision, 1);
    assert.equal(row.activeDraft, undefined);
    assert.equal(row._name, undefined);

    const db = makeFakeDb();
    await db.write('tickets/tkt_overdue', overdue);
    await db.write('tickets/tkt_done', resolved);
    const updated = await refreshSlaBreaches({ db, now: () => nowMs });
    assert.equal(updated, 1);
    assert.equal((await db.read('tickets/tkt_overdue')).sla.breached, true);
    assert.equal((await db.read('tickets/tkt_done')).sla.breached, false);
  });

  test('detects relayed-group DMARC false positives when alias is configured, flags unconfigured relays, and blocks TRASH/unauthenticated mail', async () => {
    const rawRelayed = {
      id: 'msg-relayed-dsar',
      threadId: 'th-relayed-dsar',
      labelIds: ['UNREAD', 'SPAM'],
      snippet: 'Subject Access Request',
      internalDate: String(Date.parse('2026-12-17T15:48:39Z')),
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'From', value: 'Customer <customer@example.net>' },
          { name: 'To', value: 'support@example.org' },
          { name: 'Subject', value: 'Formal Request for Genetic Data Recovery' },
          { name: 'List-Id', value: '<support.example.com>' },
          { name: 'Mailing-list', value: 'list support@example.com' },
          {
            name: 'Authentication-Results',
            value: 'mx.google.com; arc=pass (i=5 spf=pass spfdomain=example.org dkim=pass dkdomain=example.org); spf=pass smtp.mailfrom=support+bnc@example.com; dmarc=fail',
          },
          {
            name: 'ARC-Authentication-Results',
            value: 'i=2; mx.google.com; dkim=pass header.i=@example.net; spf=pass smtp.mailfrom=customer@example.net; dmarc=pass header.from=example.net',
          },
        ],
        body: {
          data: Buffer.from('I attempted to submit a Subject Access Request and request a complete copy of my raw DNA data.').toString('base64url'),
        },
      },
    };
    const parsed = parseGmailMessage(rawRelayed);
    assert.ok(parsed.authenticationResults.includes('dmarc=fail'));
    assert.equal(parsed.arcAuthenticationResults.length, 1);

    const configured = detectRelayedGroupDmarcFalsePositive(parsed, {
      groupAddresses: ['support@example.com'],
      trustedRelayAliases: ['support@example.org'],
    });
    assert.equal(configured.isFalsePositive, true);
    assert.equal(configured.reason, 'relayed_group_dmarc_fail');
    assert.equal(configured.relayDomain, 'example.org');
    assert.equal(configured.matchedAlias, 'support@example.org');

    const unconfigured = detectRelayedGroupDmarcFalsePositive(parsed, {
      groupAddresses: ['support@example.com'],
      trustedRelayAliases: [],
    });
    assert.equal(unconfigured.isFalsePositive, false);
    assert.equal(unconfigured.isUnconfiguredRelay, true);
    assert.equal(unconfigured.reason, 'relayed_group_dmarc_fail_unconfigured');

    const trashed = detectRelayedGroupDmarcFalsePositive({ ...parsed, labelIds: ['TRASH', 'SPAM'] }, {
      groupAddresses: ['support@example.com'],
      trustedRelayAliases: ['support@example.org'],
    });
    assert.equal(trashed.isFalsePositive, false);

    const unauth = detectRelayedGroupDmarcFalsePositive({
      ...parsed,
      arcAuthenticationResults: ['i=2; mx.google.com; spf=fail; dkim=fail; dmarc=fail'],
    }, {
      groupAddresses: ['support@example.com'],
      trustedRelayAliases: ['support@example.org'],
    });
    assert.equal(unauth.isFalsePositive, false);

    const dsarEval = evaluatePolicies({
      subject: parsed.subject,
      messageText: parsed.textBody,
    });
    assert.ok(dsarEval.matchedPolicies.includes('pol_gdpr_dsar'));

    // End-to-end ingestion: configured alias bypasses spam_quarantine into needs_review with blockAutoReply
    const db = makeFakeDb();
    const defaultDb = makeFakeDb();
    const ctx = { db, defaultDb, now: () => Date.parse('2026-12-17T15:50:00Z') };
    await db.write('org_settings/default', { primaryDomain: 'example.com', allowedDomains: ['example.com'], routingMailbox: 'agent@example.com' });
    const inboxWithAlias = {
      id: 'inb_support_example_com',
      address: 'support@example.com',
      watchedMailbox: 'agent@example.com',
      sendAsFrom: 'support@example.com',
      aliases: ['support@example.org'],
      autoTriageEnabled: true,
      enabled: true,
    };
    await db.write(`inboxes/${inboxWithAlias.id}`, inboxWithAlias);

    const ingRes = await ingestParsedMessage(ctx, parsed, { inboxes: [inboxWithAlias], triggerAgent: true });
    assert.equal(ingRes.ingested, true);
    const saved = await db.read(`tickets/${ingRes.ticketId}`);
    assert.equal(saved.status, 'needs_review');
    assert.equal(saved.blockAutoReply, true);
    assert.equal(saved.quarantineReason, null);
    assert.equal(saved.deliveryFlags?.relayedGroupSpamBypass, true);
    assert.equal(saved.deliveryFlags?.matchedAlias, 'support@example.org');
    assert.ok(saved.matchedPolicies.includes('pol_gdpr_dsar'));

    // Unconfigured alias lands in spam_quarantine with quarantineReason='relayed_group_dmarc_fail_unconfigured',
    // and releasing it via updateTicketFields triggers triage wakeup.
    const inboxNoAlias = { ...inboxWithAlias, id: 'inb_no_alias', aliases: [] };
    await db.write(`inboxes/${inboxNoAlias.id}`, inboxNoAlias);
    const rawNoAlias = { ...rawRelayed, id: 'msg-relayed-noalias', threadId: 'th-relayed-noalias' };
    const ingNoAlias = await ingestParsedMessage(ctx, parseGmailMessage(rawNoAlias), { inboxes: [inboxNoAlias], triggerAgent: true });
    const quarantined = await db.read(`tickets/${ingNoAlias.ticketId}`);
    assert.equal(quarantined.status, 'spam_quarantine');
    assert.equal(quarantined.quarantineReason, 'relayed_group_dmarc_fail_unconfigured');

    await updateTicketFields(ctx, ingNoAlias.ticketId, { status: 'needs_review', reason: 'False positive' }, { email: 'staff@example.com', type: 'human', role: 'agent' });
    const released = await db.read(`tickets/${ingNoAlias.ticketId}`);
    assert.equal(released.status, 'needs_review');
    assert.equal(released.quarantineReason, null);
    const intakes = await defaultDb.listCollection('intake');
    assert.ok(intakes.some((i) => i.id.includes(`release-${ingNoAlias.ticketId}`)));
  });

  test('skips empty missed-call hang-ups, extracts transcribed voicemails through DMARC Spam bypass, and summarizes callback fields without email draft instructions', async () => {
    const db = makeFakeDb();
    const defaultDb = makeFakeDb();
    const ctx = { db, defaultDb, now: () => Date.parse('2026-12-17T18:30:00Z') };
    await db.write('org_settings/default', { primaryDomain: 'example.com', allowedDomains: ['example.com'], routingMailbox: 'agent@example.com' });
    const inbox = {
      id: 'inb_support',
      address: 'support@example.com',
      watchedMailbox: 'agent@example.com',
      sendAsFrom: 'support@example.com',
      aliases: [],
      autoTriageEnabled: true,
      enabled: true,
    };
    await db.write(`inboxes/${inbox.id}`, inbox);

    // 1. Empty missed call hang-up -> skipped both in INBOX and SPAM
    const missedRaw = {
      id: 'msg-missed-hangup',
      threadId: 'th-missed-hangup',
      labelIds: ['UNREAD', 'SENT', 'SPAM'],
      snippet: 'You missed a call from (555) 123-4567',
      internalDate: String(Date.parse('2026-12-17T18:00:00Z')),
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'From', value: '"\'Google Voice\' via support" <support@example.com>' },
          { name: 'To', value: 'staff@example.com' },
          { name: 'Subject', value: 'New missed call from (555) 123-4567.' },
          { name: 'X-Original-Sender', value: 'voice-noreply@example.net' },
          { name: 'List-Id', value: '<support.example.com>' },
          { name: 'Mailing-list', value: 'list support@example.com' },
        ],
        body: {
          data: Buffer.from(
            'Hello Staff Member,\n\nYou missed a call from (555) 123-4567.\nTo avoid missing calls on the web, keep Google Voice open in your browser.\ncall back\nYOUR ACCOUNT HELP CENTER\nTo unsubscribe from this group, send an email to support+unsubscribe@example.com.',
          ).toString('base64url'),
        },
      },
    };
    const missedParsed = parseGmailMessage(missedRaw);
    const missedInfo = parseVoicemailRelay(missedParsed);
    assert.equal(missedInfo.kind, 'missed_call');
    assert.equal(missedInfo.hasTranscript, false);
    assert.equal(missedInfo.isEmptyHangup, true);

    const missedIngest = await ingestParsedMessage(ctx, missedParsed, { inboxes: [inbox], triggerAgent: true });
    assert.equal(missedIngest.skipped, true);
    assert.equal(missedIngest.reason, 'missed_call_no_transcript');

    // 2. Transcribed voicemail relayed via staff -> support group -> Spam+Sent -> bypassed into needs_review with cleaned transcript
    const voicemailRaw = {
      id: 'msg-vm-transcript',
      threadId: 'th-vm-transcript',
      labelIds: ['UNREAD', 'CATEGORY_FORUMS', 'SENT', 'SPAM'],
      snippet: 'Hi this is Alex calling about order 9981',
      internalDate: String(Date.parse('2026-12-17T18:10:00Z')),
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'From', value: '"\'Google Voice\' via support" <support@example.com>' },
          { name: 'To', value: 'staff@example.com' },
          { name: 'Subject', value: 'New voicemail from (555) 234-5678' },
          { name: 'X-Original-Sender', value: 'voice-noreply@example.net' },
          { name: 'X-Forwarded-For', value: 'staff@example.com support@example.com' },
          { name: 'List-Id', value: '<support.example.com>' },
          { name: 'Mailing-list', value: 'list support@example.com' },
          {
            name: 'Authentication-Results',
            value: 'mx.google.com; dkim=pass header.i=@example.com; arc=pass (i=4 spf=pass spfdomain=example.com dkim=pass dkdomain=example.net dmarc=pass); spf=pass smtp.mailfrom=support+bnc@example.com',
          },
          {
            name: 'ARC-Authentication-Results',
            value: 'i=1; mx.google.com; dkim=pass header.i=@example.net; spf=pass; dmarc=pass',
          },
        ],
        body: {
          data: Buffer.from(
            'Hello Staff Member,\n\nVoicemail from (555) 234-5678\nThursday, Dec 17, 2026, 12:10 PM\n\nTranscript: Hi, this is Alex calling about kit order 9981. Please call me back before 4pm.\n\nPLAY MESSAGE <https://voice.google.com/calls?a=nc,%2B15552345678>\nYOUR ACCOUNT\nGoogle LLC',
          ).toString('base64url'),
        },
      },
    };
    const vmParsed = parseGmailMessage(voicemailRaw);
    const vmInfo = parseVoicemailRelay(vmParsed);
    assert.equal(vmInfo.kind, 'voicemail');
    assert.equal(vmInfo.callerPhone, '(555) 234-5678');
    assert.equal(vmInfo.hasTranscript, true);
    assert.equal(vmInfo.transcript, 'Hi, this is Alex calling about kit order 9981. Please call me back before 4pm.');
    assert.match(vmInfo.callbackUrl, /^https:\/\/voice\.google\.com\/calls/);

    const vmIngest = await ingestParsedMessage(ctx, vmParsed, { inboxes: [inbox], triggerAgent: true });
    assert.equal(vmIngest.ingested, true);
    const vmTicket = await db.read(`tickets/${vmIngest.ticketId}`);
    assert.equal(vmTicket.status, 'needs_review');
    assert.equal(vmTicket.blockAutoReply, true);
    assert.equal(vmTicket.category, 'voicemail');
    assert.equal(vmTicket.deliveryFlags?.voicemailSpamBypass, true);
    assert.equal(vmTicket.extractedFields.callerPhone, '(555) 234-5678');
    assert.equal(vmTicket.extractedFields.hasTranscript, true);
    assert.equal(vmTicket.extractedFields.transcript, 'Hi, this is Alex calling about kit order 9981. Please call me back before 4pm.');
    const intakes = await defaultDb.listCollection('intake');
    const vmIntake = intakes.find((i) => i.id.includes('msg-vm-transcript'));
    assert.ok(vmIntake);
    assert.match(vmIntake.text, /voicemail\/telephony notification/i);
    assert.match(vmIntake.text, /NEVER draft or send an email reply/i);

    // 3. Untranscribed voicemail stays needs_review with hasTranscript: false; spoofed unauth SPAM voicemail stays quarantined
    const untranscribedRaw = {
      ...voicemailRaw,
      id: 'msg-vm-untranscribed',
      threadId: 'th-vm-untranscribed',
      labelIds: ['UNREAD', 'INBOX'],
      payload: {
        ...voicemailRaw.payload,
        body: {
          data: Buffer.from('Voicemail from (555) 345-6789\nUnable to transcribe this voicemail.\nPLAY MESSAGE <https://voice.google.com/calls?a=vm1>').toString('base64url'),
        },
      },
    };
    const untransRes = await ingestParsedMessage(ctx, parseGmailMessage(untranscribedRaw), { inboxes: [inbox], triggerAgent: true });
    const untransTkt = await db.read(`tickets/${untransRes.ticketId}`);
    assert.equal(untransTkt.status, 'needs_review');
    assert.equal(untransTkt.extractedFields.hasTranscript, false);
    assert.equal(untransTkt.blockAutoReply, true);

    const spoofedRaw = {
      ...voicemailRaw,
      id: 'msg-vm-spoofed',
      threadId: 'th-vm-spoofed',
      labelIds: ['SPAM'],
      payload: {
        ...voicemailRaw.payload,
        headers: voicemailRaw.payload.headers.filter((h) => !/authentication-results/i.test(h.name)),
      },
    };
    const spoofRes = await ingestParsedMessage(ctx, parseGmailMessage(spoofedRaw), { inboxes: [inbox], triggerAgent: true });
    const spoofTkt = await db.read(`tickets/${spoofRes.ticketId}`);
    assert.equal(spoofTkt.status, 'spam_quarantine');
  });

  test('wakeAgentOnNewTicket: false suppresses automatic inbound wakeups while explicit human actions still wake the agent', async () => {
    const db = makeFakeDb();
    const defaultDb = makeFakeDb();
    let tick = Date.parse('2026-12-18T14:00:00Z');
    const ctx = { db, defaultDb, now: () => (tick += 1000) };
    await db.write('org_settings/default', {
      primaryDomain: 'example.com',
      allowedDomains: ['example.com'],
      routingMailbox: 'agent@example.com',
      agentName: 'Ava',
      wakeAgentOnNewTicket: false,
    });
    const inbox = {
      id: 'inb_support',
      address: 'support@example.com',
      watchedMailbox: 'agent@example.com',
      sendAsFrom: 'support@example.com',
      aliases: [],
      autoTriageEnabled: true,
      enabled: true,
    };
    await db.write(`inboxes/${inbox.id}`, inbox);
    const staffActor = { email: 'staff@example.com', displayName: 'Staff', type: 'human', role: 'agent' };

    // 1. Automatic inbound ingestion must NOT enqueue an intake doc when wakeAgentOnNewTicket is false
    const autoIng = await ingestParsedMessage(ctx, {
      id: 'msg-auto-nowake',
      threadId: 'th-auto-nowake',
      labelIds: ['INBOX', 'UNREAD'],
      from: 'Customer <customer@example.net>',
      to: 'support@example.com',
      subject: 'Question with wake disabled',
      textBody: 'Hello, need assistance.',
      internalDate: tick,
    }, { inboxes: [inbox], triggerAgent: true });
    assert.equal(autoIng.ingested, true);
    assert.equal((await defaultDb.listCollection('intake')).length, 0);

    // 2. Quarantined ticket released by a human DOES enqueue a wakeup
    const spamIng = await ingestParsedMessage(ctx, {
      id: 'msg-spam-release',
      threadId: 'th-spam-release',
      labelIds: ['SPAM'],
      from: 'Customer Two <customer2@example.net>',
      to: 'support@example.com',
      subject: 'False positive spam',
      textBody: 'Legitimate support question.',
      internalDate: tick + 5000,
    }, { inboxes: [inbox], triggerAgent: true });
    assert.equal((await db.read(`tickets/${spamIng.ticketId}`)).status, 'spam_quarantine');
    assert.equal((await defaultDb.listCollection('intake')).length, 0);

    await updateTicketFields(ctx, spamIng.ticketId, { status: 'needs_review', reason: 'False positive' }, staffActor);
    let intakes = await defaultDb.listCollection('intake');
    assert.equal(intakes.length, 1);
    assert.ok(intakes[0].id.includes(`release-${spamIng.ticketId}`));

    // 3. Explicit assignment to the AI agent routingMailbox DOES enqueue a wakeup
    await updateTicketFields(ctx, autoIng.ticketId, { assigneeEmail: 'agent@example.com' }, staffActor);
    intakes = await defaultDb.listCollection('intake');
    assert.equal(intakes.length, 2);
    assert.ok(intakes.some((i) => i.id.includes(`assign-${autoIng.ticketId}`)));

    // 4. Explicit human @agent internal note DOES enqueue a wakeup
    await addInternalNote(ctx, autoIng.ticketId, { body: '@ava please review this ticket.' }, staffActor);
    intakes = await defaultDb.listCollection('intake');
    assert.equal(intakes.length, 3);
    assert.ok(intakes.some((i) => i.source_meta?.ticket_id === autoIng.ticketId && i.id.includes('note-')));
  });

  test('word-boundary policy matching avoids substrings, recordTriage clears stale policy tags, trusted-thread SPAM reopens, and resolve clears activeDraft', async () => {
    // 1. Word-boundary keyword matching
    assert.equal(keywordMatches('Offices open Monday', 'nda'), false);
    assert.equal(keywordMatches('This policy is mandatory for vendors', 'nda'), false);
    assert.equal(keywordMatches('Please sign the mutual NDA before review', 'nda'), true);
    assert.equal(keywordMatches('We need your SOC 2 Type II report', 'soc 2'), true);
    assert.equal(keywordMatches('Shipping label and graphic design update', 'phi'), false);
    assert.equal(keywordMatches('Adobe license renewal this morning', 'dob'), false);
    assert.equal(keywordMatches('Adobe license renewal this morning', 'mrn'), false);
    assert.equal(keywordMatches('Contains PHI and patient DOB', 'phi'), true);
    assert.equal(keywordMatches('Contains PHI and patient DOB', 'dob'), true);

    const fpEval = evaluatePolicies({
      subject: 'Holiday Notification - Christmas Day',
      messageText: 'All requests will be processed Monday morning. Mandatory shipping cutoff with graphic adobe PDF.',
    });
    assert.equal(fpEval.matchedPolicies.includes('pol_soc2'), false);
    assert.equal(fpEval.matchedPolicies.includes('pol_hipaa_phi'), false);

    // 2. recordTriage recomputes policy-owned tags while preserving custom tags and inbound triggers
    const db = makeFakeDb();
    const defaultDb = makeFakeDb();
    let tick = Date.parse('2026-12-21T15:00:00Z');
    const ctx = { db, defaultDb, now: () => (tick += 1000) };
    await db.write('org_settings/default', {
      primaryDomain: 'example.com',
      allowedDomains: ['example.com'],
      routingMailbox: 'agent@example.com',
      agentName: 'Ava',
      wakeAgentOnNewTicket: false,
    });
    const inbox = {
      id: 'inb_support',
      address: 'support@example.com',
      watchedMailbox: 'agent@example.com',
      sendAsFrom: 'support@example.com',
      aliases: [],
      autoTriageEnabled: true,
      enabled: true,
    };
    await db.write(`inboxes/${inbox.id}`, inbox);
    const agentActor = { email: 'agent@example.com', displayName: 'Ava', type: 'agent', role: 'agent' };
    const staffActor = { email: 'staff@example.com', displayName: 'Staff', type: 'human', role: 'agent' };

    const noticeIng = await ingestParsedMessage(ctx, {
      id: 'msg-holiday-notice',
      threadId: 'th-holiday-notice',
      labelIds: ['INBOX', 'UNREAD'],
      from: 'Vendor <alerts@example.org>',
      to: 'support@example.com',
      subject: 'Holiday Notification',
      textBody: 'Requests resume Monday. Mandatory office closure.',
      internalDate: tick,
    }, { inboxes: [inbox], triggerAgent: false });

    // Seed stale false-positive policy tags + a custom manual tag to confirm selective cleanup
    await db.patchFields(`tickets/${noticeIng.ticketId}`, {
      matchedPolicies: ['pol_ai_hitl', 'pol_soc2'],
      complianceTags: ['ai_governance:hitl_checked', 'soc2:cc6.1', 'soc2:cc7.2', 'vendor:operational_notice'],
    });

    await recordTriage(ctx, noticeIng.ticketId, {
      priority: 'low',
      category: 'vendor_operational_notice',
      summary: 'One-way holiday office closure notice.',
      confidence: 0.96,
      suggestAutoReply: false,
    }, agentActor);
    const triagedNotice = await db.read(`tickets/${noticeIng.ticketId}`);
    assert.deepEqual(triagedNotice.matchedPolicies, ['pol_ai_hitl']);
    assert.equal(triagedNotice.complianceTags.includes('soc2:cc6.1'), false);
    assert.equal(triagedNotice.complianceTags.includes('soc2:cc7.2'), false);
    assert.equal(triagedNotice.complianceTags.includes('vendor:operational_notice'), true);

    // Genuine inbound body trigger (even if not in summary) is still detected on recordTriage
    const dsarIng = await ingestParsedMessage(ctx, {
      id: 'msg-dsar-body',
      threadId: 'th-dsar-body',
      labelIds: ['INBOX', 'UNREAD'],
      from: 'Requester <requester@example.net>',
      to: 'support@example.com',
      subject: 'Account inquiry',
      textBody: 'Please treat this as a formal GDPR subject access request.',
      internalDate: tick + 2000,
    }, { inboxes: [inbox], triggerAgent: false });
    await recordTriage(ctx, dsarIng.ticketId, {
      priority: 'high',
      category: 'general',
      summary: 'Customer asking about account.',
      confidence: 0.9,
      suggestAutoReply: false,
    }, agentActor);
    const triagedDsar = await db.read(`tickets/${dsarIng.ticketId}`);
    assert.ok(triagedDsar.matchedPolicies.includes('pol_gdpr_dsar'));
    assert.ok(triagedDsar.complianceTags.includes('gdpr:dsar'));

    // 3. Trusted-thread SPAM reply reopens a resolved ticket with blockAutoReply=true;
    //    TRASH or an unrelated sender remains quarantined.
    await saveDraft(ctx, dsarIng.ticketId, { body: 'We received your request.' }, agentActor);
    await updateTicketFields(ctx, dsarIng.ticketId, { status: 'resolved', resolution: 'no_action_needed' }, staffActor);
    const resolvedDsar = await db.read(`tickets/${dsarIng.ticketId}`);
    assert.equal(resolvedDsar.status, 'resolved');
    assert.equal(resolvedDsar.activeDraft, null);

    // Unrelated sender in SPAM on same thread stays quarantined
    const strangerSpam = await ingestParsedMessage(ctx, {
      id: 'msg-dsar-stranger-spam',
      threadId: 'th-dsar-body',
      labelIds: ['SPAM'],
      from: 'Stranger <stranger@example.org>',
      to: 'support@example.com',
      subject: 'Re: Account inquiry',
      textBody: 'Unrelated spam reply.',
      internalDate: tick + 10_000,
    }, { inboxes: [inbox], triggerAgent: false });
    assert.equal(strangerSpam.reopened, false);
    assert.equal((await db.read(`tickets/${dsarIng.ticketId}`)).status, 'resolved');

    // Original requester reply in TRASH stays quarantined
    const trashReply = await ingestParsedMessage(ctx, {
      id: 'msg-dsar-trash-reply',
      threadId: 'th-dsar-body',
      labelIds: ['TRASH'],
      from: 'Requester <requester@example.net>',
      to: 'support@example.com',
      subject: 'Re: Account inquiry',
      textBody: 'Reply placed in trash.',
      internalDate: tick + 20_000,
    }, { inboxes: [inbox], triggerAgent: false });
    assert.equal(trashReply.reopened, false);
    assert.equal((await db.read(`tickets/${dsarIng.ticketId}`)).status, 'resolved');

    // Original requester reply in SPAM DOES reopen with blockAutoReply=true and audit meta flag
    const trustedSpamReply = await ingestParsedMessage(ctx, {
      id: 'msg-dsar-trusted-spam',
      threadId: 'th-dsar-body',
      labelIds: ['SPAM'],
      from: 'Requester <requester@example.net>',
      to: 'support@example.com',
      subject: 'Re: Account inquiry',
      textBody: 'Following up on my request.',
      internalDate: tick + 30_000,
    }, { inboxes: [inbox], triggerAgent: false });
    assert.equal(trustedSpamReply.reopened, true);
    const reopenedDsar = await db.read(`tickets/${dsarIng.ticketId}`);
    assert.equal(reopenedDsar.status, 'reopened');
    assert.equal(reopenedDsar.blockAutoReply, true);
    const events = await queryAuditEvents(ctx, { ticketId: dsarIng.ticketId, actionPrefix: 'mail.inbound_received', detail: 'full' });
    const bypassEvent = events.events.find((e) => e.gmailMessageId === 'msg-dsar-trusted-spam');
    assert.equal(bypassEvent?.meta?.trustedThreadSpamBypass, true);
  });
});
