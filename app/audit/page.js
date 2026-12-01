'use client';

import { useEffect, useState, useCallback } from 'react';
import { NavShell } from '@/components/NavShell.jsx';

export default function AuditPage() {
  const [boot, setBoot] = useState(null);
  const [events, setEvents] = useState([]);
  const [verify, setVerify] = useState(null);
  const [stats, setStats] = useState(null);
  const [filterAction, setFilterAction] = useState('');
  const [filterTag, setFilterTag] = useState('');
  const [exportInfo, setExportInfo] = useState(null);

  const load = useCallback(async () => {
    const sp = new URLSearchParams({ detail: 'compact', limit: '100' });
    if (filterAction) sp.set('actionPrefix', filterAction);
    if (filterTag) sp.set('complianceTag', filterTag);
    const [bRes, eRes, sRes] = await Promise.all([
      boot ? Promise.resolve(boot) : fetch('/api/v1/bootstrap').then((r) => r.json()),
      fetch(`/api/v1/audit/events?${sp}`).then((r) => r.json()),
      fetch('/api/v1/audit/stats?days=30').then((r) => r.json()),
    ]);
    if (!boot) setBoot(bRes);
    setEvents(eRes.events || []);
    setStats(sRes);
  }, [boot, filterAction, filterTag]);

  useEffect(() => {
    load();
  }, [load]);

  const isAdmin = boot?.actor?.role === 'admin';

  async function togglePolicy(pol) {
    await fetch('/api/v1/policies', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: pol.id, enabled: pol.enabled === false }),
    });
    const bRes = await fetch('/api/v1/bootstrap').then((r) => r.json());
    setBoot(bRes);
    await load();
  }

  async function runVerify() {
    const res = await fetch('/api/v1/audit/verify').then((r) => r.json());
    setVerify(res);
  }

  async function exportBundle() {
    const res = await fetch('/api/v1/audit/exports', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ complianceTag: filterTag }),
    }).then((r) => r.json());
    setExportInfo(res);
    await load();
  }

  return (
    <NavShell actor={boot?.actor} org={boot?.org}>
      <div className="stack">
        <div className="page-head">
          <div>
            <h1>Security Policies &amp; Audit Ledger</h1>
            <p>Tamper-evident SHA-256 hash-chained events and pluggable compliance policy packs.</p>
          </div>
          <div className="row">
            <button type="button" className="btn btn-secondary" onClick={runVerify}>Verify Hash Chain</button>
            <button type="button" className="btn btn-primary" onClick={exportBundle}>Export Signed Evidence Bundle</button>
          </div>
        </div>

        {verify && (
          <div className={`alert ${verify.verified ? 'alert-success' : 'alert-danger'}`}>
            <div>
              <strong>Integrity Check: {verify.verified ? 'VERIFIED' : 'TAMPER DETECTED'}</strong> — {verify.eventsChecked} event(s) across {verify.daysChecked} day(s).
            </div>
          </div>
        )}
        {exportInfo?.downloadUrl && (
          <div className="alert alert-info">
            <div>
              Exported {exportInfo.eventCount} event(s) cleanly:{' '}
              <a href={exportInfo.downloadUrl} target="_blank" rel="noopener noreferrer">Download Signed Bundle ↗</a>
            </div>
          </div>
        )}

        <div className="card-flush">
          <div className="card-head">
            <h3>Active Policy Packs</h3>
            <span className="hint">{(boot?.policies || []).length} configured policies</span>
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>Policy</th>
                <th>Framework</th>
                <th>Auto-Reply Gate</th>
                <th>SLA</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {(boot?.policies || []).map((p) => (
                <tr key={p.id}>
                  <td>
                    <strong>{p.name}</strong>
                    <div className="muted" style={{ fontSize: '0.8rem' }}>{p.description}</div>
                  </td>
                  <td><span className="badge">{p.framework}</span></td>
                  <td>{p.guardrails?.blockAutoReply ? 'Blocked (HITL Required)' : 'Confidence Gated'}</td>
                  <td>{p.guardrails?.slaMinutes || '—'} min</td>
                  <td>
                    <button
                      type="button"
                      disabled={!isAdmin}
                      className={`btn btn-sm ${p.enabled !== false ? 'badgeOk' : ''}`}
                      onClick={() => togglePolicy(p)}
                    >
                      {p.enabled !== false ? 'Enabled' : 'Disabled'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="card-flush">
          <div className="card-head">
            <div>
              <h3>Audit Stream ({stats?.totalEvents ?? events.length} events in 30d)</h3>
            </div>
            <div className="row">
              <input
                className="input"
                style={{ width: 190, minHeight: 32, padding: '4px 10px', fontSize: '0.84rem' }}
                placeholder="Action prefix (mail., user.)"
                value={filterAction}
                onChange={(e) => setFilterAction(e.target.value)}
              />
              <input
                className="input"
                style={{ width: 180, minHeight: 32, padding: '4px 10px', fontSize: '0.84rem' }}
                placeholder="Compliance tag"
                value={filterTag}
                onChange={(e) => setFilterTag(e.target.value)}
              />
            </div>
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Action</th>
                <th>Actor</th>
                <th>Summary</th>
                <th>Tags</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.eventId}>
                  <td className="muted" style={{ fontSize: '0.8rem', whiteSpace: 'nowrap' }}>
                    {new Date(e.timestamp).toLocaleString()}
                  </td>
                  <td><code>{e.action}</code></td>
                  <td style={{ fontSize: '0.82rem' }}>{e.actor}</td>
                  <td>{e.summaryLine}</td>
                  <td>
                    <div className="row" style={{ gap: 4 }}>
                      {(e.complianceTags || []).map((t) => <span key={t} className="badge">{t}</span>)}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </NavShell>
  );
}
