'use client';

import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { NavShell } from '@/components/NavShell.jsx';

const QUEUES = [
  { key: 'all', label: 'All Active', status: '' },
  { key: 'needs_review', label: 'Needs Review', status: 'needs_review' },
  { key: 'open', label: 'Open / New', status: 'new,open' },
  { key: 'reopened', label: 'Reopened', status: 'reopened' },
  { key: 'waiting_on_customer', label: 'Waiting', status: 'waiting_on_customer' },
  { key: 'policy', label: 'Policy Flagged', status: '', policyOnly: true },
  { key: 'spam_quarantine', label: 'Spam Quarantine', status: 'spam_quarantine' },
  { key: 'resolved', label: 'Resolved', status: 'resolved' },
];

export default function QueuePage() {
  const [boot, setBoot] = useState(null);
  const [queue, setQueue] = useState('all');
  const [inboxId, setInboxId] = useState('');
  const [search, setSearch] = useState('');
  const [ticketsData, setTicketsData] = useState({ counts: {}, tickets: [] });
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const qObj = QUEUES.find((x) => x.key === queue) || QUEUES[0];
      const sp = new URLSearchParams();
      if (qObj.status) sp.set('status', qObj.status);
      if (inboxId) sp.set('inboxId', inboxId);
      if (search.trim()) sp.set('q', search.trim());
      const [bRes, tRes] = await Promise.all([
        boot ? Promise.resolve(boot) : fetch('/api/v1/bootstrap').then((r) => r.json()),
        fetch(`/api/v1/tickets?${sp}`).then((r) => r.json()),
      ]);
      if (!boot) setBoot(bRes);
      if (tRes.error) setError(tRes.error);
      else {
        setError('');
        const rows = qObj.policyOnly
          ? (tRes.tickets || []).filter((t) => (t.matchedPolicies || []).some((p) => p !== 'pol_ai_hitl'))
          : (tRes.tickets || []);
        setTicketsData({ counts: tRes.counts || {}, tickets: rows });
      }
    } catch (e) {
      setError(e.message);
    }
  }, [queue, inboxId, search, boot]);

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

  return (
    <NavShell actor={boot?.actor} org={boot?.org}>
      <div className="stack">
        <div className="between">
          <div>
            <h1>Support Queue</h1>
            <p style={{ color: 'var(--muted)' }}>Multi-inbox ticket handling with {boot?.org?.agentName || 'Agent'} AI copilot & security policy enforcement.</p>
          </div>
          <div className="row">
            <select className="select" style={{ width: 'auto' }} value={inboxId} onChange={(e) => setInboxId(e.target.value)}>
              <option value="">All Inboxes ({boot?.inboxes?.length || 0})</option>
              {(boot?.inboxes || []).map((inb) => (
                <option key={inb.id} value={inb.id}>{inb.address}</option>
              ))}
            </select>
            <button className="btn" onClick={syncNow} disabled={syncing}>
              {syncing ? 'Syncing…' : 'Sync Mail'}
            </button>
          </div>
        </div>

        <div className="row">
          {QUEUES.map((qItem) => (
            <button
              key={qItem.key}
              className={`btn ${queue === qItem.key ? 'btnPrimary' : ''}`}
              onClick={() => setQueue(qItem.key)}
            >
              {qItem.label}
              {Number.isFinite(ticketsData.counts?.[qItem.key === 'policy' ? 'policy_flagged' : qItem.key])
                ? ` (${ticketsData.counts[qItem.key === 'policy' ? 'policy_flagged' : qItem.key]})`
                : ''}
            </button>
          ))}
          <input
            className="input"
            style={{ maxWidth: 280 }}
            placeholder="Search ticket, sender, subject…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        {error && <div className="card badgeDanger">{error}</div>}

        <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
          <table className="table">
            <thead>
              <tr>
                <th>Ticket</th>
                <th>Subject & Copilot</th>
                <th>Requester</th>
                <th>Status</th>
                <th>Policies</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {(ticketsData.tickets || []).map((t) => (
                <tr key={t.id}>
                  <td>
                    <Link href={`/tickets/${encodeURIComponent(t.id)}`}><strong>{t.ticketNumber}</strong></Link>
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>{t.inboxAddress}</div>
                  </td>
                  <td>
                    <Link href={`/tickets/${encodeURIComponent(t.id)}`}>{t.subject}</Link>
                    {t.activeDraft && <span className="badge badgeWarn" style={{ marginLeft: 8 }}>Draft Ready</span>}
                    {t.aiTriage?.summary && (
                      <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 3 }}>{t.aiTriage.summary}</div>
                    )}
                  </td>
                  <td>
                    <div>{t.requester?.name || t.requester?.email || '—'}</div>
                    {t.requester?.name && <div style={{ fontSize: 12, color: 'var(--muted)' }}>{t.requester.email}</div>}
                  </td>
                  <td>
                    <span className={`badge ${t.status === 'resolved' ? 'badgeOk' : (t.status === 'reopened' || t.status === 'escalated' ? 'badgeDanger' : 'badgeInfo')}`}>
                      {t.status}
                    </span>
                    <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 3 }}>{t.priority}</div>
                  </td>
                  <td>
                    <div className="row" style={{ gap: 4 }}>
                      {(t.matchedPolicies || []).filter((p) => p !== 'pol_ai_hitl').map((p) => (
                        <span key={p} className="badge badgeWarn">{p}</span>
                      ))}
                    </div>
                  </td>
                  <td style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                    {t.lastMessageAt ? new Date(t.lastMessageAt).toLocaleString() : '—'}
                  </td>
                </tr>
              ))}
              {!(ticketsData.tickets || []).length && (
                <tr>
                  <td colSpan={6} style={{ color: 'var(--muted)', textAlign: 'center', padding: 28 }}>
                    No tickets in this queue.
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
