'use client';

import { useEffect, useState, useCallback } from 'react';
import { NavShell } from '@/components/NavShell.jsx';

export default function SettingsPage() {
  const [boot, setBoot] = useState(null);
  const [health, setHealth] = useState({});
  const [customDomain, setCustomDomain] = useState('');
  const [newAddress, setNewAddress] = useState('');
  const [statusMsg, setStatusMsg] = useState('');

  const load = useCallback(async () => {
    const b = await fetch('/api/v1/bootstrap').then((r) => r.json());
    setBoot(b);
    setCustomDomain(b?.org?.customDomain || '');
  }, []);

  useEffect(() => { load(); }, [load]);

  async function checkHealth(id) {
    setStatusMsg('Running inbox health check…');
    const res = await fetch(`/api/v1/inboxes/${encodeURIComponent(id)}/health`, { method: 'POST' }).then((r) => r.json());
    setHealth((prev) => ({ ...prev, [id]: res }));
    setStatusMsg('');
    await load();
  }

  async function addInbox(e) {
    e.preventDefault();
    const res = await fetch('/api/v1/inboxes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: newAddress }),
    }).then((r) => r.json());
    setStatusMsg(res.ok ? `Added inbox ${newAddress}` : res.error);
    setNewAddress('');
    await load();
  }

  async function saveDomain(e) {
    e.preventDefault();
    const res = await fetch('/api/v1/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customDomain }),
    }).then((r) => r.json());
    setStatusMsg(res.ok ? 'Saved custom domain setting & updated Paraclete dashboard link.' : res.error);
    await load();
  }

  return (
    <NavShell actor={boot?.actor} org={boot?.org}>
      <div className="stack">
        <div>
          <h1>Inboxes & Portal Settings</h1>
          <p style={{ color: 'var(--muted)' }}>Connect multiple Google Groups or Workspace mailboxes and map an optional custom domain.</p>
        </div>
        {statusMsg && <div className="card">{statusMsg}</div>}

        <div className="card stack">
          <h3>Connected Mail Inboxes</h3>
          {(boot?.inboxes || []).map((inb) => (
            <div key={inb.id} className="between" style={{ borderBottom: '1px solid var(--border)', paddingBottom: 12 }}>
              <div>
                <strong>{inb.address}</strong> <span className="badge">{inb.mode}</span>
                <span className={`badge ${inb.healthStatus === 'ok' ? 'badgeOk' : (inb.healthStatus === 'sent_only_warning' ? 'badgeWarn' : '')}`} style={{ marginLeft: 8 }}>
                  {inb.healthStatus}
                </span>
                <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 4 }}>
                  Watched Mailbox: <code>{inb.watchedMailbox}</code> · Send-As: <code>{inb.sendAsFrom}</code>
                </div>
                {health[inb.id] && (
                  <pre style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>{JSON.stringify(health[inb.id].checks, null, 2)}</pre>
                )}
              </div>
              <button className="btn" onClick={() => checkHealth(inb.id)}>Health Check</button>
            </div>
          ))}
          <form onSubmit={addInbox} className="row">
            <input className="input" style={{ maxWidth: 320 }} placeholder="Add inbox email (e.g. billing@domain)" value={newAddress} onChange={(e) => setNewAddress(e.target.value)} />
            <button className="btn btnPrimary" type="submit">Add Inbox</button>
          </form>
        </div>

        <div className="card stack">
          <h3>Domain & Access Settings</h3>
          <div style={{ fontSize: 13, color: 'var(--muted)' }}>
            Default URL: <code>{boot?.org?.defaultUrl || 'Cloud Run URL'}</code> · Allowed Domains: <code>{(boot?.org?.allowedDomains || []).join(', ') || 'any'}</code>
          </div>
          <form onSubmit={saveDomain} className="row">
            <input className="input" style={{ maxWidth: 320 }} placeholder="Optional custom domain (e.g. desk.domain)" value={customDomain} onChange={(e) => setCustomDomain(e.target.value)} />
            <button className="btn btnPrimary" type="submit">Save Custom Domain</button>
          </form>
        </div>
      </div>
    </NavShell>
  );
}
