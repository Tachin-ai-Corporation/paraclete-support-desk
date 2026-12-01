'use client';

import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { NavShell } from '@/components/NavShell.jsx';

const STAGES = [
  { key: 'active', label: 'Active', status: 'active' },
  { key: 'needs_review', label: 'Needs Review', status: 'needs_review' },
  { key: 'open', label: 'Open / New', status: 'new,open' },
  { key: 'reopened', label: 'Reopened', status: 'reopened' },
  { key: 'waiting_on_customer', label: 'Waiting', status: 'waiting_on_customer' },
  { key: 'policy', label: 'Policy Flagged', status: '', policyOnly: true },
  { key: 'resolved', label: 'Resolved', status: 'resolved' },
  { key: 'spam_quarantine', label: 'Spam Quarantine', status: 'spam_quarantine' },
];

const SORT_OPTIONS = [
  { value: 'aging_desc', label: 'Aging: Longest Since Last Action' },
  { value: 'external_aging_desc', label: 'Customer Waiting Longest (External First)' },
  { value: 'aging_asc', label: 'Recent Activity First' },
  { value: 'priority_aging', label: 'Highest Priority + Aging' },
  { value: 'created_asc', label: 'Oldest Ticket Created' },
];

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

function statusPillClass(status) {
  if (status === 'resolved') return 'pill-running';
  if (status === 'reopened' || status === 'escalated' || status === 'spam_quarantine') return 'pill-failed';
  if (status === 'needs_review') return 'pill-created';
  if (status === 'waiting_on_customer') return 'pill-subtle';
  return 'pill-cyan';
}

export default function QueuePage() {
  const [boot, setBoot] = useState(null);
  const [workQueue, setWorkQueue] = useState('all');
  const [stage, setStage] = useState('active');
  const [inboxId, setInboxId] = useState('');
  const [assigneeFilter, setAssigneeFilter] = useState('');
  const [actionScope, setActionScope] = useState('');
  const [sort, setSort] = useState('aging_desc');
  const [search, setSearch] = useState('');
  const [ticketsData, setTicketsData] = useState({ counts: {}, workQueues: {}, byAssignee: {}, tickets: [] });
  const [syncing, setSyncing] = useState(false);
  const [assigningId, setAssigningId] = useState('');
  const [error, setError] = useState('');

  // Initialize queue/assignee filter from URL query parameters cleanly on mount
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sp = new URLSearchParams(window.location.search);
    const wq = sp.get('workQueue');
    const asg = sp.get('assignee');
    if (wq && ['all', 'mine', 'unassigned', 'assigned'].includes(wq)) setWorkQueue(wq);
    if (asg) setAssigneeFilter(asg);
  }, []);

  const load = useCallback(async () => {
    try {
      const stageObj = STAGES.find((x) => x.key === stage) || STAGES[0];
      const sp = new URLSearchParams();
      if (stageObj.status) sp.set('status', stageObj.status);
      if (inboxId) sp.set('inboxId', inboxId);
      if (workQueue && workQueue !== 'all') sp.set('workQueue', workQueue);
      if (assigneeFilter) sp.set('assignee', assigneeFilter);
      if (actionScope) sp.set('actionScope', actionScope);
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
        const rows = stageObj.policyOnly
          ? (tRes.tickets || []).filter((t) => (t.matchedPolicies || []).some((p) => p !== 'pol_ai_hitl'))
          : (tRes.tickets || []);
        setTicketsData({
          counts: tRes.counts || {},
          workQueues: tRes.workQueues || {},
          byAssignee: tRes.byAssignee || {},
          tickets: rows,
        });
      }
    } catch (e) {
      setError(e.message);
    }
  }, [stage, inboxId, workQueue, assigneeFilter, actionScope, sort, search, boot]);

  useEffect(() => {
    load();
    const id = setInterval(load, 20_000);
    return () => clearInterval(id);
  }, [load]);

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

  async function assignTicket(ticketId, assigneeEmail) {
    setAssigningId(ticketId);
    try {
      const res = await fetch(`/api/v1/tickets/${encodeURIComponent(ticketId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ assigneeEmail }),
      });
      const out = await res.json();
      if (!res.ok) setError(out.error || 'Could not update assignment');
      else await load();
    } finally {
      setAssigningId('');
    }
  }

  function selectWorkQueue(key) {
    setWorkQueue(key);
    if (key === 'unassigned') setAssigneeFilter('');
    if (key === 'mine') setAssigneeFilter('');
    if (stage === 'resolved' || stage === 'spam_quarantine') setStage('active');
  }

  const wq = ticketsData.workQueues || {};
  const counts = ticketsData.counts || {};
  const byAssignee = ticketsData.byAssignee || {};
  const team = boot?.team || [];
  const canEdit = boot?.actor?.role !== 'viewer';

  const queueCards = [
    {
      key: 'mine',
      label: 'My Work Queue',
      count: wq.mine ?? 0,
      sub: boot?.actor?.email || 'Assigned to you',
    },
    {
      key: 'unassigned',
      label: 'Unassigned Triage',
      count: wq.unassigned ?? 0,
      sub: 'Ready to claim or delegate',
    },
    {
      key: 'assigned',
      label: 'Team Queues',
      count: wq.assigned ?? 0,
      sub: 'Assigned across staff & AI',
    },
    {
      key: 'all',
      label: 'All Active',
      count: wq.all ?? 0,
      sub: 'Every unresolved thread',
    },
  ];

  const openStageCount = (counts.new || 0) + (counts.open || 0);

  return (
    <NavShell actor={boot?.actor} org={boot?.org}>
      <div className="stack">
        <div className="page-head">
          <div>
            <h1>Support Queue</h1>
            <p>
              Work queues, team assignment, and aging by last action with {boot?.org?.agentName || 'Paraclete'} AI copilot &amp; security guardrails.
            </p>
          </div>
          <div className="row">
            <select className="select" style={{ width: 'auto' }} value={inboxId} onChange={(e) => setInboxId(e.target.value)}>
              <option value="">All Inboxes ({boot?.inboxes?.length || 0})</option>
              {(boot?.inboxes || []).map((inb) => (
                <option key={inb.id} value={inb.id}>{inb.address}</option>
              ))}
            </select>
            <button type="button" className="btn btn-secondary" onClick={syncNow} disabled={syncing}>
              {syncing ? 'Syncing…' : 'Sync Mail'}
            </button>
          </div>
        </div>

        <div className="queue-cards">
          {queueCards.map((c) => (
            <button
              key={c.key}
              type="button"
              className={`queue-card ${workQueue === c.key ? 'is-active' : ''}`}
              onClick={() => selectWorkQueue(c.key)}
            >
              <div className="queue-card-top">
                <span className="queue-card-label">{c.label}</span>
              </div>
              <div className="queue-card-count">{c.count}</div>
              <div className="queue-card-sub">{c.sub}</div>
            </button>
          ))}
        </div>

        <div className="toolbar">
          <div className="picker-tabs">
            {STAGES.map((st) => {
              const countVal = st.key === 'policy'
                ? counts.policy_flagged
                : (st.key === 'open' ? openStageCount : counts[st.key]);
              return (
                <button
                  key={st.key}
                  type="button"
                  className={`picker-tab ${stage === st.key ? 'is-active' : ''}`}
                  onClick={() => setStage(st.key)}
                >
                  {st.label}
                  {Number.isFinite(countVal) ? ` (${countVal})` : ''}
                </button>
              );
            })}
          </div>

          <div className="row">
            <select
              className="select select-compact"
              style={{ width: 'auto' }}
              aria-label="Filter by assignee"
              value={assigneeFilter}
              onChange={(e) => setAssigneeFilter(e.target.value)}
            >
              <option value="">All owners</option>
              <option value="me">Assigned to me</option>
              <option value="unassigned">Unassigned ({wq.unassigned ?? 0})</option>
              {team.map((m) => (
                <option key={m.email} value={m.email}>
                  {m.name} ({byAssignee[m.email] ?? 0})
                </option>
              ))}
            </select>

            <select
              className="select select-compact"
              style={{ width: 'auto' }}
              aria-label="Filter by last action scope"
              value={actionScope}
              onChange={(e) => setActionScope(e.target.value)}
            >
              <option value="">Any last action</option>
              <option value="external">External (Customer last)</option>
              <option value="internal">Internal (Team / AI last)</option>
            </select>

            <select
              className="select select-compact"
              style={{ width: 'auto' }}
              aria-label="Sort queue"
              value={sort}
              onChange={(e) => setSort(e.target.value)}
            >
              {SORT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>

            <input
              className="input"
              style={{ width: 220, minHeight: 32, padding: '4px 10px', fontSize: '0.84rem' }}
              placeholder="Search ticket, sender, owner…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        {error && (
          <div className="alert alert-danger">
            <div>{error}</div>
          </div>
        )}

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Ticket</th>
                <th>Subject &amp; Copilot</th>
                <th>Requester</th>
                <th>Assignee</th>
                <th>Status</th>
                <th>
                  <button
                    type="button"
                    className="th-sort"
                    onClick={() => setSort((s) => (s === 'aging_desc' ? 'aging_asc' : 'aging_desc'))}
                    title="Toggle aging sort direction"
                  >
                    <span>Last Action &amp; Aging</span>
                    <span>{sort === 'aging_asc' ? '↑' : (sort === 'aging_desc' || sort === 'external_aging_desc' ? '↓' : '↕')}</span>
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {(ticketsData.tickets || []).map((t) => {
                const isInactive = t.status === 'resolved' || t.status === 'spam_quarantine';
                const ageMs = Number(t.ageMs || 0);
                const lastScope = t.lastAction?.scope === 'internal' ? 'internal' : 'external';
                const ageClass = !isInactive && lastScope === 'external' && ageMs > 86_400_000
                  ? 'age-overdue'
                  : (!isInactive && ageMs > 14_400_000 ? 'age-warn' : '');
                const ownerEmail = String(t.assignee?.email || '').toLowerCase();

                return (
                  <tr key={t.id}>
                    <td>
                      <Link href={`/tickets/${encodeURIComponent(t.id)}`}><strong>{t.ticketNumber}</strong></Link>
                      <div className="muted" style={{ fontSize: '0.78rem' }}>{t.inboxAddress}</div>
                    </td>

                    <td>
                      <div className="row" style={{ gap: 6 }}>
                        <Link href={`/tickets/${encodeURIComponent(t.id)}`} style={{ fontWeight: 550 }}>{t.subject}</Link>
                        {t.activeDraft && <span className="pill pill-created">Draft Ready</span>}
                        {(t.matchedPolicies || []).filter((p) => p !== 'pol_ai_hitl').map((p) => (
                          <span key={p} className="badge badgeWarn">{p}</span>
                        ))}
                      </div>
                      {t.aiTriage?.summary && (
                        <div className="muted" style={{ fontSize: '0.82rem', marginTop: 4 }}>{t.aiTriage.summary}</div>
                      )}
                    </td>

                    <td>
                      <div>{t.requester?.name || t.requester?.email || '—'}</div>
                      {t.requester?.name && (
                        <div className="muted" style={{ fontSize: '0.78rem' }}>{t.requester.email}</div>
                      )}
                    </td>

                    <td>
                      {canEdit ? (
                        <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                          <select
                            className="select select-compact"
                            style={{ width: 158 }}
                            value={ownerEmail}
                            disabled={assigningId === t.id}
                            aria-label={`Assign ${t.ticketNumber}`}
                            onChange={(e) => assignTicket(t.id, e.target.value || null)}
                          >
                            <option value="">Unassigned</option>
                            {team.map((m) => (
                              <option key={m.email} value={m.email}>{m.name}</option>
                            ))}
                            {ownerEmail && !team.some((m) => m.email === ownerEmail) && (
                              <option value={ownerEmail}>{t.assignee?.name || ownerEmail}</option>
                            )}
                          </select>
                          {!ownerEmail && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              disabled={assigningId === t.id}
                              onClick={() => assignTicket(t.id, 'me')}
                            >
                              Claim
                            </button>
                          )}
                        </div>
                      ) : (
                        <span className="muted">{t.assignee?.name || t.assignee?.email || 'Unassigned'}</span>
                      )}
                    </td>

                    <td>
                      <span className={`pill ${statusPillClass(t.status)}`}>{t.status}</span>
                      <div className="muted" style={{ fontSize: '0.76rem', marginTop: 4 }}>{t.priority}</div>
                    </td>

                    <td title={t.lastActionAt ? new Date(t.lastActionAt).toLocaleString() : ''}>
                      <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                        <span className={`age-chip ${ageClass}`}>{formatDuration(ageMs)}</span>
                        <span className={`scope-pill ${lastScope === 'external' ? 'scope-external' : 'scope-internal'}`}>
                          {lastScope === 'external' ? 'External' : 'Internal'}
                        </span>
                      </div>
                      <div className="muted" style={{ fontSize: '0.78rem', marginTop: 4 }}>
                        {t.lastAction?.label || 'Inbound email'}
                        {t.lastAction?.actorName || t.lastAction?.actorEmail
                          ? ` · ${t.lastAction.actorName || t.lastAction.actorEmail}`
                          : ''}
                      </div>
                    </td>
                  </tr>
                );
              })}

              {!(ticketsData.tickets || []).length && (
                <tr>
                  <td colSpan={6}>
                    <div className="empty">
                      <span className="orb" aria-hidden="true" />
                      <h2>No tickets in this view</h2>
                      <p>Adjust your work queue, owner, or stage filter, or click Sync Mail to pull recent messages.</p>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </NavShell>
  );
}
