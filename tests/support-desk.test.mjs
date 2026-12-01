// Unit tests for paraclete-support-desk: audit hash-chaining & tamper detection, security policy
// guardrails, Gmail Google Group / DMARC / Reply-To parsing, and policy-blocked auto-replies.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { recordAuditEvent, verifyEventsIntegrity, queryAuditEvents } from '../lib/server/audit.mjs';
import { evaluatePolicies } from '../lib/server/policies.mjs';
import { parseGmailMessage, resolveEffectiveSender, matchInboxForMessage, sanitizeEmailHtml } from '../lib/server/dwd-gmail.mjs';
import { ingestParsedMessage, sendReply } from '../lib/server/tickets.mjs';

function makeFakeDb() {
  const store = new Map();
  let seq = 1;
  return {
    store,
    read: async (path) => (store.has(path) ? structuredClone(store.get(path)) : null),
    write: async (path, data) => {
      const val = { ...structuredClone(data), _updateTime: `t-${seq++}` };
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
      const val = { ...structuredClone(data), _updateTime: `t-${seq++}` };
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
      const val = { ...structuredClone(data), _updateTime: `t-${seq++}` };
      store.set(path, val);
      return structuredClone(val);
    },
    patchFields: async (path, fields) => {
      const cur = store.get(path) || {};
      const val = { ...cur, ...structuredClone(fields), _updateTime: `t-${seq++}` };
      store.set(path, val);
      return structuredClone(val);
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
    query: async ({ collectionId, filters = [] }) => {
      const out = [];
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(`${collectionId}/`)) continue;
        if (filters.every((f) => v[f.field] === f.value)) out.push(structuredClone(v));
      }
      return out;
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
