'use client';

import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { NavShell } from '@/components/NavShell.jsx';
import { useReportCopilotContext } from '@/components/CopilotContext.jsx';
import { formatAgoLong, hasActiveDraft, hueFor, statusMeta, visiblePolicyLabels } from '@/lib/ui-labels.js';

const VIEWS = [
  { key: 'open', label: 'Open', status: 'new,needs_review,open,reopened,escalated', countKey: 'attention', isCount: 'status' },
  { key: 'mine', label: 'Mine', workQueue: 'mine', status: 'active', countKey: 'mine', isCount: 'wq' },
  { key: 'unassigned', label: 'Unassigned', workQueue: 'unassigned', status: 'active', countKey: 'unassigned', isCount: 'wq' },
  { key: 'waiting', label: 'Waiting', status: 'waiting_on_customer', countKey: 'waiting_on_customer', isCount: 'status' },
  { key: 'done', label: 'Done', status: 'resolved', countKey: 'resolved', isCount: 'status' },
  { key: 'spam', label: 'Spam', status: 'spam_quarantine', countKey: 'spam_quarantine', isCount: 'status', optional: true },
];

const SORT_OPTIONS = [
  { value: 'aging_desc', label: 'Sort: Longest waiting' },
  { value: 'external_aging_desc', label: 'Sort: Customer waiting first' },
  { value: 'aging_asc', label: 'Sort: Newest activity' },
  { value: 'priority_aging', label: 'Sort: Priority' },
];

export default function QueuePage() {
  const router = useRouter();
  const [boot, setBoot] = useState(null);
  const [view, setView] = useState('open');
  const [inboxId, setInboxId] = useState('');
  const [assigneeFilter, setAssigneeFilter] = useState('');
  const [sort, setSort] = useState('aging_desc');
  const [search, setSearch] = useState('');
  const [data, setData] = useState({ counts: {}, workQueues: {}, byAssignee: {}, tickets: [] });
  const [syncing, setSyncing] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sp = new URLSearchParams(window.location.search);
    const v = sp.get('view');
    const wq = sp.get('workQueue');
    const asg = sp.get('assignee');
    if (v && VIEWS.some((item) => item.key === v)) setView(v);
    else if (wq === 'mine' || wq === 'unassigned') setView(wq);
    if (asg) setAssigneeFilter(asg);
  }, []);

  const load = useCallback(async () => {
    try {
      const vObj = VIEWS.find((x) => x.key === view) || VIEWS[0];
      const sp = new URLSearchParams();
      if (vObj.status) sp.set('status', vObj.status);
      if (vObj.workQueue) sp.set('workQueue', vObj.workQueue);
      if (inboxId) sp.set('inboxId', inboxId);
      if (assigneeFilter && !vObj.workQueue) sp.set('assignee', assigneeFilter);
      if (sort) sp.set('sort', sort);
      if (search.trim()) sp.set('q', search.trim());

      const [bRes, tRes] = await Promise.all([
        boot ? Promise.resolve(boot) : fetch('/api/v1/bootstrap').then((r) => r.json()),
        fetch(`/api/v1/tickets?${sp}`).then((r) => r.json()),
      ]);
      if (!boot) setBoot(bRes);
      if (tRes.error) {
        setError(tRes.error);
      } else {
        setError('');
        setData({
          counts: tRes.counts || {},
          workQueues: tRes.workQueues || {},
          byAssignee: tRes.byAssignee || {},
          tickets: tRes.tickets || [],
        });
      }
    } catch (e) {
      setError(e.message);
    }
  }, [view, inboxId, assigneeFilter, sort, search, boot]);

  useEffect(() => {
    load();
    const id = setInterval(load, 20_000);
    const onRefresh = () => load();
    window.addEventListener('support-desk:refresh', onRefresh);
    return () => {
      clearInterval(id);
      window.removeEventListener('support-desk:refresh', onRefresh);
    };
  }, [load]);

  const currentViewObj = VIEWS.find((v) => v.key === view) || VIEWS[0];
  useReportCopilotContext({
    page: 'queue',
    label: `Queue · ${currentViewObj.label}`,
    view,
    viewLabel: currentViewObj.label,
    inboxId,
    assigneeFilter,
    sort,
    search: search.trim(),
  });

  async function syncNow() {
    setSyncing(true);
    try {
      const targetInbox = inboxId || boot?.inboxes?.[0]?.id;
      if (targetInbox) {
        await fetch(`/api/v1/inboxes/${encodeURIComponent(targetInbox)}/sync`, { method: 'POST' });
      }
      await load();
    } finally {
      setSyncing(false);
    }
  }

  async function patchTicket(ticketId, patch) {
    setBusyId(ticketId);
    try {
      const res = await fetch(`/api/v1/tickets/${encodeURIComponent(ticketId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const out = await res.json();
      if (!res.ok) setError(out.error || 'Could not update ticket');
      else await load();
    } finally {
      setBusyId('');
    }
  }

  function selectView(nextView) {
    setView(nextView);
    if (nextView === 'mine' || nextView === 'unassigned') setAssigneeFilter('');
  }

  const inboxes = boot?.inboxes || [];
  const team = boot?.team || [];
  const counts = data.counts || {};
  const wq = data.workQueues || {};
  const byAssignee = data.byAssignee || {};
  const canEdit = boot?.actor?.role !== 'viewer';
  const visibleViews = VIEWS.filter((v) => !v.optional || (counts[v.countKey] || 0) > 0 || view === v.key);

  return (
    <NavShell actor={boot?.actor} org={boot?.org}>
      <div className="stack">
        <div className="page-head">
          <div>
            <h1>Queue</h1>
            <p>
              {inboxes.length === 1
                ? inboxes[0].address
                : `${inboxes.length || 0} connected inboxes`}
              {' · '}with {boot?.org?.agentName || 'Paraclete'} copilot
            </p>
          </div>
          <div className="row">
            {inboxes.length > 1 && (
              <select className="select" style={{ width: 'auto' }} value={inboxId} onChange={(e) => setInboxId(e.target.value)}>
                <option value="">All inboxes</option>
                {inboxes.map((inb) => (
                  <option key={inb.id} value={inb.id}>{inb.address}</option>
                ))}
              </select>
            )}
            <button type="button" className="btn btn-secondary" onClick={syncNow} disabled={syncing}>
              {syncing ? 'Syncing…' : 'Sync mail'}
            </button>
          </div>
        </div>

        <div className="view-bar">
          <div className="view-tabs" role="tablist" aria-label="Queue views">
            {visibleViews.map((item) => {
              const countVal = item.isCount === 'wq' ? wq[item.countKey] : counts[item.countKey];
              return (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={view === item.key}
                  className={`view-tab ${view === item.key ? 'is-active' : ''}`}
                  onClick={() => selectView(item.key)}
                >
                  <span>{item.label}</span>
                  {Number.isFinite(countVal) && <span className="view-tab-count">{countVal}</span>}
                </button>
              );
            })}
          </div>

          <div className="row">
            <input
              className="input"
              style={{ width: 200, minHeight: 32, padding: '4px 10px', fontSize: '0.84rem' }}
              placeholder="Search…"
              aria-label="Search tickets"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {!currentViewObj.workQueue && (
              <select
                className="select select-compact"
                style={{ width: 'auto' }}
                aria-label="Filter by owner"
                value={assigneeFilter}
                onChange={(e) => setAssigneeFilter(e.target.value)}
              >
                <option value="">Owner: Anyone</option>
                <option value="me">Assigned to me ({wq.mine ?? 0})</option>
                <option value="unassigned">Unassigned ({wq.unassigned ?? 0})</option>
                {team.map((m) => (
                  <option key={m.email} value={m.email}>
                    {m.name} ({byAssignee[m.email] ?? 0})
                  </option>
                ))}
              </select>
            )}
            <select
              className="select select-compact"
              style={{ width: 'auto' }}
              aria-label="Sort tickets"
              value={sort}
              onChange={(e) => setSort(e.target.value)}
            >
              {SORT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </div>
        </div>

        {error && (
          <div className="alert alert-danger">
            <div>{error}</div>
          </div>
        )}

        <div className="list-card">
          {(data.tickets || []).length ? (
            <ul className="ticket-list">
              {(data.tickets || []).map((t) => {
                const st = statusMeta(t);
                const polLabels = visiblePolicyLabels(t.matchedPolicies);
                const senderName = t.requester?.name || t.requester?.email || 'Customer';
                const ownerEmail = String(t.assignee?.email || '').toLowerCase();
                const ownerFirst = (t.assignee?.name || ownerEmail.split('@')[0] || '').split(' ')[0];
                const isInactive = t.status === 'resolved' || t.status === 'spam_quarantine';
                const ageMs = Number(t.ageMs || 0);
                const lastScope = t.lastAction?.scope === 'internal' ? 'internal' : 'external';
                const ageClass = !isInactive && lastScope === 'external' && ageMs > 86_400_000
                  ? 'age-overdue'
                  : (!isInactive && ageMs > 14_400_000 ? 'age-warn' : '');

                const ticketHref = `/tickets/${encodeURIComponent(t.id)}`;
                function handleRowClick(e) {
                  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                  if (e.target.closest('a, button, summary, details, input, select, textarea, label')) return;
                  if (typeof window !== 'undefined' && window.getSelection?.()?.toString().trim()) return;
                  router.push(ticketHref);
                }

                return (
                  <li key={t.id} className="ticket-row" onClick={handleRowClick}>
                    <div className="ticket-main">
                      <span className="user-mark" style={{ '--hue': hueFor(t.requester?.email || t.id) }} aria-hidden="true">
                        {senderName.charAt(0).toUpperCase()}
                      </span>
                      <Link href={ticketHref} className="ticket-main-link">
                        <div className="ticket-meta-line">
                          <span className="ticket-sender">{senderName}</span>
                          <span>·</span>
                          <span className="mono">{t.ticketNumber}</span>
                          <span className={`pill ${st.pillClass}`}>{st.label}</span>
                          {hasActiveDraft(t) && t.status !== 'needs_review' && (
                            <span className="pill pill-busy">Draft ready</span>
                          )}
                          {polLabels.map((lbl) => (
                            <span key={lbl} className="badge badgeWarn">{lbl}</span>
                          ))}
                        </div>
                        <span className="ticket-subject">{t.subject}</span>
                        {t.aiTriage?.summary && (
                          <div className="ticket-snippet">{t.aiTriage.summary}</div>
                        )}
                      </Link>
                    </div>

                    <div className="ticket-aging" title={t.lastActionAt ? new Date(t.lastActionAt).toLocaleString() : ''}>
                      <div className="ticket-aging-top">
                        <span className={`age-chip ${ageClass}`}>{formatAgoLong(ageMs)}</span>
                        <span className={`scope-pill ${lastScope === 'external' ? 'scope-external' : 'scope-internal'}`}>
                          {lastScope === 'external' ? 'External' : 'Internal'}
                        </span>
                      </div>
                      <span className="ticket-action-what">
                        {t.lastAction?.label || 'Inbound email'}
                      </span>
                    </div>

                    <div className="ticket-actions">
                      {canEdit ? (
                        <>
                          <details className="owner-picker">
                            <summary className={ownerEmail ? '' : 'is-unassigned'}>
                              {ownerEmail ? (
                                <>
                                  <span className="owner-dot" style={{ '--hue': hueFor(ownerEmail) }} aria-hidden="true">
                                    {ownerFirst.charAt(0).toUpperCase()}
                                  </span>
                                  <span>{ownerFirst}</span>
                                </>
                              ) : (
                                <span>+ Assign</span>
                              )}
                            </summary>
                            <div className="owner-menu">
                              {boot?.actor?.email && ownerEmail !== boot.actor.email && (
                                <button
                                  type="button"
                                  disabled={busyId === t.id}
                                  onClick={(e) => {
                                    e.currentTarget.closest('details')?.removeAttribute('open');
                                    patchTicket(t.id, { assigneeEmail: 'me' });
                                  }}
                                >
                                  <span>Assign to me</span>
                                </button>
                              )}
                              {team.map((m) => (
                                <button
                                  key={m.email}
                                  type="button"
                                  className={ownerEmail === m.email ? 'is-selected' : ''}
                                  disabled={busyId === t.id}
                                  onClick={(e) => {
                                    e.currentTarget.closest('details')?.removeAttribute('open');
                                    patchTicket(t.id, { assigneeEmail: m.email });
                                  }}
                                >
                                  <span>{m.name}</span>
                                  {ownerEmail === m.email && <span>✓</span>}
                                </button>
                              ))}
                              {ownerEmail && (
                                <button
                                  type="button"
                                  disabled={busyId === t.id}
                                  onClick={(e) => {
                                    e.currentTarget.closest('details')?.removeAttribute('open');
                                    patchTicket(t.id, { assigneeEmail: null });
                                  }}
                                >
                                  <span className="muted">Unassign</span>
                                </button>
                              )}
                            </div>
                          </details>

                          {t.status !== 'resolved' ? (
                            <>
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                disabled={busyId === t.id}
                                title="Mark complete"
                                onClick={() => patchTicket(t.id, { status: 'resolved', resolution: 'completed' })}
                              >
                                ✓ Done
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-xs"
                                disabled={busyId === t.id}
                                title="Close as no action needed"
                                onClick={() => patchTicket(t.id, { status: 'resolved', resolution: 'no_action_needed' })}
                              >
                                No action
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              disabled={busyId === t.id}
                              onClick={() => patchTicket(t.id, { status: 'open' })}
                            >
                              Reopen
                            </button>
                          )}
                        </>
                      ) : (
                        <span className="muted" style={{ fontSize: '0.82rem' }}>
                          {t.assignee?.name || 'Unassigned'}
                        </span>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="empty">
              <span className="orb" aria-hidden="true" />
              <h2>All caught up</h2>
              <p>No conversations in this view. Switch tabs or click Sync mail to check for new messages.</p>
            </div>
          )}
        </div>
      </div>
    </NavShell>
  );
}
