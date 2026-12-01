'use client';

import { useEffect, useState, useCallback, use } from 'react';
import Link from 'next/link';
import { NavShell } from '@/components/NavShell.jsx';

export default function TicketDetailPage({ params }) {
  const { id } = use(params);
  const [boot, setBoot] = useState(null);
  const [data, setData] = useState(null);
  const [trace, setTrace] = useState([]);
  const [tab, setTab] = useState('reply');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const load = useCallback(async () => {
    const [bRes, tRes, trRes] = await Promise.all([
      boot ? Promise.resolve(boot) : fetch('/api/v1/bootstrap').then((r) => r.json()),
      fetch(`/api/v1/tickets/${encodeURIComponent(id)}`).then((r) => r.json()),
      fetch(`/api/v1/tickets/${encodeURIComponent(id)}/interactions`).then((r) => r.json()),
    ]);
    if (!boot) setBoot(bRes);
    setData(tRes);
    setTrace(trRes.events || []);
  }, [id, boot]);

  useEffect(() => {
    load();
  }, [load]);

  async function sendPublicReply(useDraft = false) {
    setBusy(true);
    setMsg('');
    try {
      const res = await fetch(`/api/v1/tickets/${encodeURIComponent(id)}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(useDraft ? { useDraft: true } : { body }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Failed to send');
      setBody('');
      setMsg('Sent reply cleanly.');
      await load();
    } catch (e) {
      setMsg(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function postNote() {
    setBusy(true);
    setMsg('');
    try {
      const res = await fetch(`/api/v1/tickets/${encodeURIComponent(id)}/notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Failed to add note');
      setBody('');
      setMsg('Internal note saved.');
      await load();
    } catch (e) {
      setMsg(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function setStatus(status) {
    await fetch(`/api/v1/tickets/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    await load();
  }

  const t = data?.ticket;
  const agentHandle = `@${String(boot?.org?.agentName || 'Agent').split(/\s+/)[0]}`;

  return (
    <NavShell actor={boot?.actor} org={boot?.org}>
      <div className="stack">
        <div className="between">
          <div>
            <Link href="/">← Back to Queue</Link>
            <h1 style={{ marginTop: 4 }}>{t ? `${t.ticketNumber}: ${t.subject}` : 'Loading ticket…'}</h1>
            {t && (
              <div style={{ color: 'var(--muted)', fontSize: 13 }}>
                Inbox: <code>{t.inboxAddress}</code> · Requester: <code>{t.requester?.email}</code>
                {t.requester?.relayedBy && ` (relayed via ${t.requester.relayedBy})`}
              </div>
            )}
          </div>
          {t && (
            <div className="row">
              <select className="select" style={{ width: 'auto' }} value={t.status} onChange={(e) => setStatus(e.target.value)}>
                {['new', 'needs_review', 'open', 'waiting_on_customer', 'reopened', 'escalated', 'resolved', 'spam_quarantine'].map((s) => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </select>
            </div>
          )}
        </div>

        {t && (
          <div className="grid3">
            <div className="stack">
              {(data?.messages || []).map((m) => (
                <div
                  key={m.id}
                  className={`card ${m.kind === 'internal_note' ? 'msgNote' : (m.kind === 'outbound_email' ? 'msgOut' : 'msgIn')}`}
                >
                  <div className="between" style={{ marginBottom: 8 }}>
                    <strong>
                      {m.kind === 'internal_note' ? 'Internal Note' : (m.kind === 'outbound_email' ? 'Outbound Reply' : 'Inbound Email')}
                      {' · '}
                      {m.fromEmail || m.authorEmail}
                    </strong>
                    <span style={{ color: 'var(--muted)', fontSize: 12 }}>
                      {m.createdAt ? new Date(m.createdAt).toLocaleString() : ''}
                    </span>
                  </div>
                  <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit' }}>{m.textBody || '(empty body)'}</pre>
                </div>
              ))}

              <div className="card stack">
                <div className="row">
                  <button className={`btn ${tab === 'reply' ? 'btnPrimary' : ''}`} onClick={() => setTab('reply')}>
                    Public Reply ({t.inboxAddress})
                  </button>
                  <button className={`btn ${tab === 'note' ? 'btnPrimary' : ''}`} onClick={() => setTab('note')}>
                    Internal Note ({agentHandle})
                  </button>
                  {tab === 'note' && (
                    <button className="btn" onClick={() => setBody((b) => (b ? `${b}\n${agentHandle} ` : `${agentHandle} `))}>
                      Mention {agentHandle}
                    </button>
                  )}
                </div>
                <textarea
                  className="textarea"
                  placeholder={tab === 'reply' ? `Write reply from ${t.inboxAddress}…` : `Private team note (mention ${agentHandle} to wake agent)…`}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                />
                <div className="between">
                  <span style={{ color: 'var(--muted)', fontSize: 12.5 }}>{msg}</span>
                  {tab === 'reply' ? (
                    <button className="btn btnPrimary" disabled={busy || !body.trim()} onClick={() => sendPublicReply(false)}>
                      Send Reply as {t.inboxAddress}
                    </button>
                  ) : (
                    <button className="btn btnPrimary" disabled={busy || !body.trim()} onClick={postNote}>
                      Save Internal Note
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="stack">
              <div className="card stack">
                <h3>{boot?.org?.agentName || 'Agent'} Copilot</h3>
                {t.aiTriage ? (
                  <div style={{ fontSize: 13 }}>
                    <div><strong>Category:</strong> {t.aiTriage.category} · <strong>Priority:</strong> {t.priority}</div>
                    <p style={{ marginTop: 6, color: 'var(--muted)' }}>{t.aiTriage.summary}</p>
                  </div>
                ) : (
                  <p style={{ color: 'var(--muted)', fontSize: 13 }}>Awaiting AI triage classification.</p>
                )}

                {t.activeDraft && (
                  <div className="stack" style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
                    <div className="between">
                      <strong>Proposed Draft (rev {t.activeDraft.revision})</strong>
                      <span className="badge badgeWarn">Needs Review</span>
                    </div>
                    <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 13, background: 'var(--bg)', padding: 10, borderRadius: 8 }}>
                      {t.activeDraft.body}
                    </pre>
                    <div className="row">
                      <button className="btn btnPrimary" disabled={busy} onClick={() => sendPublicReply(true)}>
                        Approve & Send
                      </button>
                      <button className="btn" onClick={() => { setTab('reply'); setBody(t.activeDraft.body); }}>
                        Edit in Composer
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="card stack">
                <h3>Security Policies & Guardrails</h3>
                <div className="row">
                  <span className="badge badgeInfo">sensitivity: {t.sensitivity || 'internal'}</span>
                  {t.blockAutoReply && <span className="badge badgeDanger">auto-reply locked</span>}
                </div>
                <div className="row">
                  {(t.matchedPolicies || []).map((p) => <span key={p} className="badge badgeWarn">{p}</span>)}
                </div>
                <div className="row">
                  {(t.complianceTags || []).map((tag) => <span key={tag} className="badge">{tag}</span>)}
                </div>
              </div>

              <div className="card stack">
                <h3>Causal Interaction Ledger ({trace.length})</h3>
                <div className="stack" style={{ gap: 8, maxHeight: 320, overflowY: 'auto' }}>
                  {trace.map((ev) => (
                    <div key={ev.eventId} style={{ fontSize: 12, borderBottom: '1px solid var(--border)', paddingBottom: 6 }}>
                      <div><code>{ev.action}</code> · {ev.actor?.type}:{ev.actor?.email}</div>
                      <div style={{ color: 'var(--muted)' }}>{ev.summary}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </NavShell>
  );
}
