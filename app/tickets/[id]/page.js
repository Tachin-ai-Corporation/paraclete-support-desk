'use client';

import { useEffect, useState, useCallback, use } from 'react';
import Link from 'next/link';
import { NavShell } from '@/components/NavShell.jsx';

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const totalMin = Math.floor(ms / 60_000);
  if (totalMin < 1) return 'just now';
  if (totalMin < 60) return `${totalMin}m ago`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) return remMin ? `${totalHours}h ${remMin}m ago` : `${totalHours}h ago`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours ? `${days}d ${remHours}h ago` : `${days}d ago`;
}

export default function TicketDetailPage({ params }) {
  const { id } = use(params);
  const [boot, setBoot] = useState(null);
  const [data, setData] = useState(null);
  const [trace, setTrace] = useState([]);
  const [tab, setTab] = useState('reply');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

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
    setMsg(null);
    try {
      const res = await fetch(`/api/v1/tickets/${encodeURIComponent(id)}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(useDraft ? { useDraft: true } : { body }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Failed to send');
      setBody('');
      setMsg({ type: 'success', text: 'Sent reply cleanly.' });
      await load();
    } catch (e) {
      setMsg({ type: 'danger', text: e.message });
    } finally {
      setBusy(false);
    }
  }

  async function postNote() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(`/api/v1/tickets/${encodeURIComponent(id)}/notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Failed to add note');
      setBody('');
      setMsg({ type: 'success', text: 'Internal note saved.' });
      await load();
    } catch (e) {
      setMsg({ type: 'danger', text: e.message });
    } finally {
      setBusy(false);
    }
  }

  async function patchTicket(fields) {
    setBusy(true);
    try {
      const res = await fetch(`/api/v1/tickets/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(fields),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Update failed');
      await load();
    } catch (e) {
      setMsg({ type: 'danger', text: e.message });
    } finally {
      setBusy(false);
    }
  }

  const t = data?.ticket;
  const team = boot?.team || [];
  const ownerEmail = String(t?.assignee?.email || '').toLowerCase();
  const canEdit = boot?.actor?.role !== 'viewer';
  const agentHandle = `@${String(boot?.org?.agentName || 'Agent').split(/\s+/)[0]}`;

  return (
    <NavShell actor={boot?.actor} org={boot?.org}>
      <div className="stack">
        <div className="page-head">
          <div>
            <Link href="/" className="crumb">← Back to Support Queue</Link>
            <h1>{t ? `${t.ticketNumber}: ${t.subject}` : 'Loading ticket…'}</h1>
            {t && (
              <div className="summary-chips" style={{ marginTop: 10 }}>
                <span className="chip">Inbox: <code>{t.inboxAddress}</code></span>
                <span className="chip">
                  Requester: <code>{t.requester?.email}</code>
                  {t.requester?.relayedBy ? ` (via ${t.requester.relayedBy})` : ''}
                </span>
                {t.lastAction && (
                  <span className="chip">
                    <span className={`scope-pill ${t.lastAction.scope === 'external' ? 'scope-external' : 'scope-internal'}`}>
                      {t.lastAction.scope === 'external' ? 'External' : 'Internal'}
                    </span>
                    <strong>{formatDuration(t.ageMs)}</strong>
                    <span>· {t.lastAction.label}</span>
                  </span>
                )}
              </div>
            )}
          </div>

          {t && canEdit && (
            <div className="row">
              <select
                className="select"
                style={{ width: 'auto' }}
                aria-label="Ticket priority"
                value={t.priority || 'medium'}
                disabled={busy}
                onChange={(e) => patchTicket({ priority: e.target.value })}
              >
                {['low', 'medium', 'high', 'urgent'].map((p) => (
                  <option key={p} value={p}>priority: {p}</option>
                ))}
              </select>
              <select
                className="select"
                style={{ width: 'auto' }}
                aria-label="Ticket status"
                value={t.status}
                disabled={busy}
                onChange={(e) => patchTicket({ status: e.target.value })}
              >
                {['new', 'needs_review', 'open', 'waiting_on_customer', 'reopened', 'escalated', 'resolved', 'spam_quarantine'].map((s) => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </select>
            </div>
          )}
        </div>

        {msg && (
          <div className={`alert alert-${msg.type}`}>
            <div>{msg.text}</div>
          </div>
        )}

        {t && (
          <div className="detail-grid">
            <div className="stack">
              {(data?.messages || []).map((m) => (
                <div
                  key={m.id}
                  className={`msg-card ${m.kind === 'internal_note' ? 'msg-note' : (m.kind === 'outbound_email' ? 'msg-out' : 'msg-in')}`}
                >
                  <div className="between" style={{ marginBottom: 8 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <strong>
                        {m.kind === 'internal_note' ? 'Internal Note' : (m.kind === 'outbound_email' ? 'Outbound Reply' : 'Inbound Email')}
                        {' · '}
                        {m.fromEmail || m.authorEmail}
                      </strong>
                      <span className={`scope-pill ${m.kind === 'inbound_email' ? 'scope-external' : 'scope-internal'}`}>
                        {m.kind === 'inbound_email' ? 'External' : 'Internal'}
                      </span>
                    </div>
                    <span className="muted" style={{ fontSize: '0.8rem' }}>
                      {m.createdAt ? new Date(m.createdAt).toLocaleString() : ''}
                    </span>
                  </div>
                  <pre className="msg-body">{m.textBody || '(empty body)'}</pre>
                </div>
              ))}

              {canEdit && (
                <div className="card stack">
                  <div className="row">
                    <button
                      type="button"
                      className={`btn btn-sm ${tab === 'reply' ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setTab('reply')}
                    >
                      Public Reply ({t.inboxAddress})
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${tab === 'note' ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setTab('note')}
                    >
                      Internal Note ({agentHandle})
                    </button>
                    {tab === 'note' && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setBody((b) => (b ? `${b}\n${agentHandle} ` : `${agentHandle} `))}
                      >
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
                    <span className="hint">
                      {tab === 'reply' ? 'Sent externally via Workspace Send-As & logged in the audit chain.' : 'Private to your team & AI copilot.'}
                    </span>
                    {tab === 'reply' ? (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busy || !body.trim()}
                        onClick={() => sendPublicReply(false)}
                      >
                        Send Reply as {t.inboxAddress}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busy || !body.trim()}
                        onClick={postNote}
                      >
                        Save Internal Note
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="stack">
              <div className="card stack-sm">
                <div className="between">
                  <h3>Assignment &amp; Queue</h3>
                  {canEdit && ownerEmail !== boot?.actor?.email && (
                    <button
                      type="button"
                      className="link-btn"
                      disabled={busy}
                      onClick={() => patchTicket({ assigneeEmail: 'me' })}
                    >
                      Assign to me
                    </button>
                  )}
                </div>
                {canEdit ? (
                  <select
                    className="select"
                    value={ownerEmail}
                    disabled={busy}
                    onChange={(e) => patchTicket({ assigneeEmail: e.target.value || null })}
                  >
                    <option value="">Unassigned (Triage Queue)</option>
                    {team.map((m) => (
                      <option key={m.email} value={m.email}>{m.name} ({m.email})</option>
                    ))}
                    {ownerEmail && !team.some((m) => m.email === ownerEmail) && (
                      <option value={ownerEmail}>{t.assignee?.name || ownerEmail}</option>
                    )}
                  </select>
                ) : (
                  <div>{t.assignee?.name || t.assignee?.email || 'Unassigned'}</div>
                )}
                <div className="muted" style={{ fontSize: '0.8rem' }}>
                  Last Action: <strong>{t.lastAction?.label || '—'}</strong> ({t.lastAction?.scope || 'external'}) · {formatDuration(t.ageMs)}
                </div>
              </div>

              <div className="card stack-sm">
                <h3>{boot?.org?.agentName || 'Agent'} Copilot</h3>
                {t.aiTriage ? (
                  <div style={{ fontSize: '0.88rem' }}>
                    <div><strong>Category:</strong> {t.aiTriage.category} · <strong>Priority:</strong> {t.priority}</div>
                    <p className="muted" style={{ margin: '6px 0 0' }}>{t.aiTriage.summary}</p>
                  </div>
                ) : (
                  <p className="muted" style={{ fontSize: '0.86rem', margin: 0 }}>Awaiting AI triage classification.</p>
                )}

                {t.activeDraft && (
                  <div className="stack-sm" style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
                    <div className="between">
                      <strong>Proposed Draft (rev {t.activeDraft.revision})</strong>
                      <span className="pill pill-created">Needs Review</span>
                    </div>
                    <pre className="draft-box">{t.activeDraft.body}</pre>
                    {canEdit && (
                      <div className="row">
                        <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => sendPublicReply(true)}>
                          Approve &amp; Send
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => { setTab('reply'); setBody(t.activeDraft.body); }}
                        >
                          Edit in Composer
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="card stack-sm">
                <h3>Security Policies &amp; Guardrails</h3>
                <div className="row">
                  <span className="pill pill-cyan">sensitivity: {t.sensitivity || 'internal'}</span>
                  {t.blockAutoReply && <span className="pill pill-failed">auto-reply locked</span>}
                </div>
                <div className="row">
                  {(t.matchedPolicies || []).map((p) => <span key={p} className="badge badgeWarn">{p}</span>)}
                </div>
                <div className="row">
                  {(t.complianceTags || []).map((tag) => <span key={tag} className="badge">{tag}</span>)}
                </div>
              </div>

              <div className="card stack-sm">
                <h3>Causal Interaction Ledger ({trace.length})</h3>
                <div className="trace-list">
                  {trace.map((ev) => (
                    <div key={ev.eventId} className="trace-item">
                      <div><code>{ev.action}</code> · {ev.actor?.type}:{ev.actor?.email}</div>
                      <div className="muted">{ev.summary}</div>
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
