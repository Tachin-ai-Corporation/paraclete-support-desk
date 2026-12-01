'use client';

import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { NavShell } from '@/components/NavShell.jsx';

export default function SettingsPage() {
  const [boot, setBoot] = useState(null);
  const [health, setHealth] = useState({});
  const [customDomain, setCustomDomain] = useState('');
  const [newAddress, setNewAddress] = useState('');
  const [statusMsg, setStatusMsg] = useState(null);

  const load = useCallback(async () => {
    const b = await fetch('/api/v1/bootstrap').then((r) => r.json());
    setBoot(b);
    setCustomDomain(b?.org?.customDomain || '');
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const primaryDomain = boot?.org?.primaryDomain || 'example.com';

  async function checkHealth(id) {
    setStatusMsg({ type: 'info', text: 'Running inbox health check…' });
    const res = await fetch(`/api/v1/inboxes/${encodeURIComponent(id)}/health`, { method: 'POST' }).then((r) => r.json());
    setHealth((prev) => ({ ...prev, [id]: res }));
    setStatusMsg({ type: 'success', text: `Health check complete for ${id}.` });
    await load();
  }

  async function addInbox(e) {
    e.preventDefault();
    const res = await fetch('/api/v1/inboxes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: newAddress }),
    }).then((r) => r.json());
    setStatusMsg({
      type: res.ok ? 'success' : 'danger',
      text: res.ok ? `Added inbox ${newAddress}` : res.error,
    });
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
    setStatusMsg({
      type: res.ok ? 'success' : 'danger',
      text: res.ok ? 'Saved custom domain setting & updated Paraclete dashboard link.' : res.error,
    });
    await load();
  }

  return (
    <NavShell actor={boot?.actor} org={boot?.org}>
      <div className="stack">
        <div className="page-head">
          <div>
            <h1>Inboxes &amp; Portal Settings</h1>
            <p>Connect multiple Google Groups or Workspace mailboxes and configure custom domain routing.</p>
          </div>
          <Link href="/team" className="btn btn-secondary">
            Manage Team &amp; Workspace Users ({boot?.usersCount ?? 0}) →
          </Link>
        </div>

        {statusMsg && (
          <div className={`alert alert-${statusMsg.type || 'info'}`}>
            <div>{statusMsg.text}</div>
          </div>
        )}

        <div className="card stack">
          <h3>Connected Mail Inboxes</h3>
          {(boot?.inboxes || []).map((inb) => (
            <div key={inb.id} className="between" style={{ borderBottom: '1px solid var(--border)', paddingBottom: 14 }}>
              <div>
                <div className="row" style={{ gap: 8 }}>
                  <strong>{inb.address}</strong>
                  <span className="badge">{inb.mode}</span>
                  <span className={`pill ${inb.healthStatus === 'ok' ? 'pill-running' : (inb.healthStatus === 'sent_only_warning' ? 'pill-created' : 'pill-subtle')}`}>
                    {inb.healthStatus}
                  </span>
                </div>
                <div className="muted" style={{ fontSize: '0.82rem', marginTop: 6 }}>
                  Watched Mailbox: <code>{inb.watchedMailbox}</code> · Send-As: <code>{inb.sendAsFrom}</code>
                </div>
                {health[inb.id] && (
                  <pre className="draft-box" style={{ marginTop: 10, fontSize: '0.78rem' }}>
                    {JSON.stringify(health[inb.id].checks, null, 2)}
                  </pre>
                )}
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => checkHealth(inb.id)}>Health Check</button>
            </div>
          ))}
          <form onSubmit={addInbox} className="row">
            <input
              className="input"
              style={{ maxWidth: 340 }}
              placeholder={`Add inbox email (e.g. billing@${primaryDomain})`}
              value={newAddress}
              onChange={(e) => setNewAddress(e.target.value)}
            />
            <button className="btn btn-primary" type="submit">Add Inbox</button>
          </form>
        </div>

        <div className="card stack">
          <h3>Domain &amp; Access Settings</h3>
          <div className="summary-chips">
            <span className="chip">Default URL: <code>{boot?.org?.defaultUrl || 'Cloud Run URL'}</code></span>
            <span className="chip">Allowed Domains: <code>{(boot?.org?.allowedDomains || []).join(', ') || 'any'}</code></span>
            <span className="chip">
              Workspace Access: <strong>{boot?.org?.accessMode === 'invite_only' ? 'Invite-only' : 'Domain-wide'}</strong>
            </span>
          </div>
          <form onSubmit={saveDomain} className="row">
            <input
              className="input"
              style={{ maxWidth: 340 }}
              placeholder={`Optional custom domain (e.g. desk.${primaryDomain})`}
              value={customDomain}
              onChange={(e) => setCustomDomain(e.target.value)}
            />
            <button className="btn btn-primary" type="submit">Save Custom Domain</button>
          </form>
        </div>
      </div>
    </NavShell>
  );
}
