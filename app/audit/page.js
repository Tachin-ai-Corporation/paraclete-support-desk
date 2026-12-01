'use client';

import { useEffect, useState, useCallback } from 'react';
import { NavShell } from '@/components/NavShell.jsx';
import { useReportCopilotContext } from '@/components/CopilotContext.jsx';
import { friendlyAuditAction } from '@/lib/ui-labels.js';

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

  useReportCopilotContext({
    page: 'audit',
    label: 'Security & Audit',
    filterAction: filterAction.trim(),
    filterTag: filterTag.trim(),
  });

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
            <h1>Security &amp; Audit</h1>
            <p>Compliance policy guardrails and tamper-evident activity ledger.</p>
          </div>
          <div className="row">
            <button type="button" className="btn btn-secondary" onClick={runVerify}>Verify integrity</button>
            <button type="button" className="btn btn-primary" onClick={exportBundle}>Export evidence bundle</button>
          </div>
        </div>

        {verify && (
          <div className={`alert ${verify.verified ? 'alert-success' : 'alert-danger'}`}>
            <div>
              <strong>Integrity Check: {verify.verified ? 'Verified' : 'Tamper detected'}</strong> — {verify.eventsChecked} event(s) checked across {verify.daysChecked} day(s).
            </div>
          </div>
        )}
        {exportInfo?.downloadUrl && (
          <div className="alert alert-info">
            <div>
              Exported {exportInfo.eventCount} event(s):{' '}
              <a href={exportInfo.downloadUrl} target="_blank" rel="noopener noreferrer">Download signed bundle ↗</a>
            </div>
          </div>
        )}

        <div className="card-flush">
          <div className="card-head">
            <h3>Compliance policies</h3>
            <span className="hint">{(boot?.policies || []).length} packs</span>
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>Policy</th>
                <th>Framework</th>
                <th>Review gate</th>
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
                  <td>{p.guardrails?.blockAutoReply ? 'Human review required' : 'Confidence gated'}</td>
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
            <h3>Activity log ({stats?.totalEvents ?? events.length} in 30d)</h3>
            <div className="row">
              <input
                className="input"
                style={{ width: 180, minHeight: 32, padding: '4px 10px', fontSize: '0.84rem' }}
                placeholder="Filter action (mail., user.)"
                value={filterAction}
                onChange={(e) => setFilterAction(e.target.value)}
              />
              <input
                className="input"
                style={{ width: 160, minHeight: 32, padding: '4px 10px', fontSize: '0.84rem' }}
                placeholder="Compliance tag"
                value={filterTag}
                onChange={(e) => setFilterTag(e.target.value)}
              />
            </div>
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>Event</th>
                <th>Who</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.eventId}>
                  <td className="muted" style={{ fontSize: '0.8rem', whiteSpace: 'nowrap' }}>
                    {new Date(e.timestamp).toLocaleString()}
                  </td>
                  <td><strong>{friendlyAuditAction(e.action)}</strong></td>
                  <td className="muted" style={{ fontSize: '0.82rem' }}>{e.actor}</td>
                  <td>{e.summaryLine}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </NavShell>
  );
}
