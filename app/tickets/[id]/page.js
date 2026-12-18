'use client';

import { useEffect, useState, useCallback, use } from 'react';
import Link from 'next/link';
import { NavShell } from '@/components/NavShell.jsx';
import { useReportCopilotContext } from '@/components/CopilotContext.jsx';
import { formatAgoLong, friendlyAuditAction, hasActiveDraft, statusMeta, visiblePolicyLabels } from '@/lib/ui-labels.js';

export default function TicketDetailPage({ params }) {
  const { id } = use(params);
  const [boot, setBoot] = useState(null);
  const [data, setData] = useState(null);
  const [trace, setTrace] = useState([]);
  const [tab, setTab] = useState('reply');
  const [body, setBody] = useState('');
  const [seededDraftKey, setSeededDraftKey] = useState('');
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
    const onRefresh = () => load();
    window.addEventListener('support-desk:refresh', onRefresh);
    return () => window.removeEventListener('support-desk:refresh', onRefresh);
  }, [load]);

  const t = data?.ticket;
  useReportCopilotContext(
    t
      ? {
          page: 'ticket',
          ticketId: t.id,
          ticketNumber: t.ticketNumber,
          label: `${t.ticketNumber} · ${t.subject}`,
        }
      : { page: 'ticket', ticketId: id, label: `Ticket ${id}` },
  );
  const draftKey = t?.activeDraft?.body ? `${t.id}:${t.activeDraft.revision || 1}` : '';

  // Pre-fill the reply composer with the AI draft when first opened (without clobbering manual edits)
  useEffect(() => {
    if (draftKey && draftKey !== seededDraftKey && !body.trim()) {
      setBody(t.activeDraft.body);
      setSeededDraftKey(draftKey);
    }
  }, [draftKey, seededDraftKey, body, t]);

  async function sendPublicReply(nextStatus = 'waiting_on_customer') {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(`/api/v1/tickets/${encodeURIComponent(id)}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body, nextStatus }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Failed to send');
      setBody('');
      setSeededDraftKey('');
      setMsg({ type: 'success', text: nextStatus === 'resolved' ? 'Reply sent and marked done.' : 'Reply sent.' });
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
    setMsg(null);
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

  const team = boot?.team || [];
  const ownerEmail = String(t?.assignee?.email || '').toLowerCase();
  const canEdit = boot?.actor?.role !== 'viewer';
  const agentName = boot?.org?.agentName || 'Agent';
  const agentHandle = `@${String(agentName).split(/\s+/)[0]}`;
  const st = t ? statusMeta(t) : null;
  const polLabels = t ? visiblePolicyLabels(t.matchedPolicies) : [];

  return (
    <NavShell actor={boot?.actor} org={boot?.org}>
      <div className="stack">
        <div className="page-head">
          <div>
            <Link href="/" className="crumb">← Queue</Link>
            <h1>{t ? t.subject : 'Loading conversation…'}</h1>
            {t && (
              <div className="summary-chips" style={{ marginTop: 10 }}>
                <span className="mono muted">{t.ticketNumber}</span>
                {st && <span className={`pill ${st.pillClass}`}>{st.label}</span>}
                <span className="chip">
                  {t.requester?.name ? `${t.requester.name} · ` : ''}
                  <code>{t.requester?.email}</code>
                </span>
                {t.lastAction && (
                  <span className="chip" title={t.lastActionAt ? new Date(t.lastActionAt).toLocaleString() : ''}>
                    <span className={`scope-pill ${t.lastAction.scope === 'external' ? 'scope-external' : 'scope-internal'}`}>
                      {t.lastAction.scope === 'external' ? 'External' : 'Internal'}
                    </span>
                    <strong>{formatAgoLong(t.ageMs)}</strong>
                    <span>· {t.lastAction.label}</span>
                  </span>
                )}
              </div>
            )}
          </div>

          {t && canEdit && (
            <div className="row">
              {t.status !== 'resolved' ? (
                <>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy}
                    onClick={() => patchTicket({ status: 'resolved', resolution: 'completed' })}
                  >
                    ✓ Mark Done
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy}
                    onClick={() => patchTicket({ status: 'resolved', resolution: 'no_action_needed' })}
                  >
                    No action needed
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busy}
                  onClick={() => patchTicket({ status: 'open' })}
                >
                  Reopen
                </button>
              )}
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
                        {m.kind === 'internal_note' ? 'Internal note' : (m.kind === 'outbound_email' ? 'Reply' : 'Inbound')}
                        {' · '}
                        {m.fromName || m.fromEmail || m.authorName || m.authorEmail}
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
                  <div className="between">
                    <div className="picker-tabs">
                      <button
                        type="button"
                        className={`picker-tab ${tab === 'reply' ? 'is-active' : ''}`}
                        onClick={() => setTab('reply')}
                      >
                        Reply to customer
                      </button>
                      <button
                        type="button"
                        className={`picker-tab ${tab === 'note' ? 'is-active' : ''}`}
                        onClick={() => {
                          if (body === t.activeDraft?.body) setBody('');
                          setTab('note');
                        }}
                      >
                        Internal note
                      </button>
                    </div>
                    {tab === 'note' && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs"
                        onClick={() => setBody((b) => (b ? `${b}\n${agentHandle} ` : `${agentHandle} `))}
                      >
                        + Mention {agentHandle}
                      </button>
                    )}
                  </div>

                  {tab === 'reply' && t.activeDraft?.body && (
                    <div className="draft-banner">
                      <span>Drafted by <strong>{agentName}</strong> — review and edit below, or send as-is.</span>
                      {body.trim() !== t.activeDraft.body.trim() && (
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => setBody(t.activeDraft.body)}
                        >
                          Restore AI draft
                        </button>
                      )}
                    </div>
                  )}

                  <textarea
                    className="textarea"
                    style={{ minHeight: 140 }}
                    placeholder={tab === 'reply' ? `Write reply from ${t.inboxAddress}…` : `Private team note (mention ${agentHandle} to ask ${agentName} to update the draft)…`}
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                  />

                  <div className="between">
                    <span className="hint">
                      {tab === 'reply' ? `From ${t.inboxAddress}` : 'Only visible to your team'}
                    </span>
                    {tab === 'reply' ? (
                      <div className="row">
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={busy || !body.trim()}
                          onClick={() => sendPublicReply('waiting_on_customer')}
                        >
                          Send Reply
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={busy || !body.trim()}
                          onClick={() => sendPublicReply('resolved')}
                        >
                          Send &amp; Mark Done
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busy || !body.trim()}
                        onClick={postNote}
                      >
                        Save Note
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="stack">
              <div className="card stack">
                <div className="field">
                  <div className="between">
                    <span className="field-label">Assigned to</span>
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
                      <option value="">Unassigned</option>
                      {team.map((m) => (
                        <option key={m.email} value={m.email}>{m.name}</option>
                      ))}
                      {ownerEmail && !team.some((m) => m.email === ownerEmail) && (
                        <option value={ownerEmail}>{t.assignee?.name || ownerEmail}</option>
                      )}
                    </select>
                  ) : (
                    <div>{t.assignee?.name || 'Unassigned'}</div>
                  )}
                </div>

                <div className="field-row">
                  <label className="field">
                    <span>Priority</span>
                    <select
                      className="select"
                      value={t.priority || 'medium'}
                      disabled={busy || !canEdit}
                      onChange={(e) => patchTicket({ priority: e.target.value })}
                    >
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                      <option value="urgent">Urgent</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>Status</span>
                    <select
                      className="select"
                      value={t.status}
                      disabled={busy || !canEdit}
                      onChange={(e) => patchTicket({ status: e.target.value })}
                    >
                      <option value="new">New</option>
                      <option value="needs_review">{hasActiveDraft(t) ? 'Draft ready' : 'Needs review'}</option>
                      <option value="open">Open</option>
                      <option value="waiting_on_customer">Waiting</option>
                      <option value="reopened">Reopened</option>
                      <option value="escalated">Escalated</option>
                      <option value="resolved">Done</option>
                      <option value="spam_quarantine">Spam</option>
                    </select>
                  </label>
                </div>

                {t.aiTriage?.summary && (
                  <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
                    <div className="field-label" style={{ marginBottom: 4 }}>{agentName} Summary</div>
                    <p className="muted" style={{ margin: 0, fontSize: '0.86rem' }}>{t.aiTriage.summary}</p>
                  </div>
                )}

                {polLabels.length > 0 && (
                  <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
                    <div className="row" style={{ gap: 6 }}>
                      {polLabels.map((lbl) => (
                        <span key={lbl} className="badge badgeWarn">{lbl}</span>
                      ))}
                      {t.blockAutoReply && (
                        <span className="pill pill-failed">Human review required</span>
                      )}
                    </div>
                  </div>
                )}

                <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12, fontSize: '0.82rem' }} className="muted">
                  <div>Inbox: <code>{t.inboxAddress}</code></div>
                  <div style={{ marginTop: 4 }}>
                    Last action: <strong>{t.lastAction?.label || '—'}</strong> ({t.lastAction?.scope || 'external'}) · {formatAgoLong(t.ageMs)}
                  </div>
                </div>
              </div>

              <details className="disclosure">
                <summary>
                  <span>Activity &amp; audit history ({trace.length})</span>
                  <span className="hint">Details</span>
                </summary>
                <div className="disclosure-body">
                  <div className="trace-list">
                    {trace.map((ev) => (
                      <div key={ev.eventId} className="trace-item">
                        <div className="between">
                          <strong>{friendlyAuditAction(ev.action)}</strong>
                          <span className="muted">{ev.timestamp ? new Date(ev.timestamp).toLocaleString() : ''}</span>
                        </div>
                        <div className="muted">{ev.summary}</div>
                      </div>
                    ))}
                  </div>
                </div>
              </details>
            </div>
          </div>
        )}
      </div>
    </NavShell>
  );
}
