'use client';

import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { NavShell } from '@/components/NavShell.jsx';
import { useReportCopilotContext } from '@/components/CopilotContext.jsx';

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

  useReportCopilotContext({ page: 'settings', label: 'Inboxes & Settings' });

  const primaryDomain = boot?.org?.primaryDomain || 'example.com';

  async function checkHealth(id) {
    setStatusMsg({ type: 'info', text: 'Checking inbox health…' });
    const res = await fetch(`/api/v1/inboxes/${encodeURIComponent(id)}/health`, { method: 'POST' }).then((r) => r.json());
    setHealth((prev) => ({ ...prev, [id]: res }));
    setStatusMsg({ type: 'success', text: `Checked ${id}.` });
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
      text: res.ok ? `Connected ${newAddress}` : res.error,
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
      text: res.ok ? 'Updated custom domain setting.' : res.error,
    });
    await load();
  }

  return (
    <NavShell actor={boot?.actor} org={boot?.org}>
      <div className="stack">
        <div className="page-head">
          <div>
            <h1>Settings</h1>
            <p>Connected email inboxes and custom portal URL.</p>
          </div>
          <Link href="/team" className="btn btn-secondary">
            Team &amp; Invites ({boot?.usersCount ?? 0}) →
          </Link>
        </div>

        {statusMsg && (
          <div className={`alert alert-${statusMsg.type || 'info'}`}>
            <div>{statusMsg.text}</div>
          </div>
        )}

        <div className="card stack">
          <h3>Connected inboxes</h3>
          {(boot?.inboxes || []).map((inb) => (
            <div key={inb.id} className="stack-sm" style={{ borderBottom: '1px solid var(--border)', paddingBottom: 14 }}>
              <div className="between">
                <div className="row" style={{ gap: 8 }}>
                  <strong>{inb.address}</strong>
                  <span className={`pill ${inb.healthStatus === 'ok' ? 'pill-running' : (inb.healthStatus === 'sent_only_warning' ? 'pill-created' : 'pill-subtle')}`}>
                    {inb.healthStatus === 'ok' ? 'Healthy' : inb.healthStatus}
                  </span>
                </div>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => checkHealth(inb.id)}>
                  Check connection
                </button>
              </div>
              <div className="muted" style={{ fontSize: '0.82rem' }}>
                Routed through <code>{inb.watchedMailbox}</code> · Replies sent from <code>{inb.sendAsFrom}</code>
              </div>
              {health[inb.id] && (
                <details className="disclosure">
                  <summary>
                    <span>Health check details</span>
                    <span className="hint">{health[inb.id].healthStatus || 'ok'}</span>
                  </summary>
                  <div className="disclosure-body">
                    <pre className="draft-box" style={{ fontSize: '0.78rem' }}>
                      {JSON.stringify(health[inb.id].checks, null, 2)}
                    </pre>
                  </div>
                </details>
              )}
            </div>
          ))}
          <form onSubmit={addInbox} className="row">
            <input
              className="input"
              style={{ maxWidth: 320 }}
              placeholder={`Add inbox (e.g. billing@${primaryDomain})`}
              value={newAddress}
              onChange={(e) => setNewAddress(e.target.value)}
            />
            <button className="btn btn-primary" type="submit">Add inbox</button>
          </form>
        </div>

        <div className="card stack">
          <h3>Portal domain</h3>
          <div className="summary-chips">
            <span className="chip">Default URL: <code>{boot?.org?.defaultUrl || 'Cloud Run URL'}</code></span>
            <span className="chip">Workspace: <code>@{primaryDomain}</code></span>
          </div>
          <form onSubmit={saveDomain} className="row">
            <input
              className="input"
              style={{ maxWidth: 320 }}
              placeholder={`Custom domain (e.g. desk.${primaryDomain})`}
              value={customDomain}
              onChange={(e) => setCustomDomain(e.target.value)}
            />
            <button className="btn btn-primary" type="submit">Save</button>
          </form>
        </div>
      </div>
    </NavShell>
  );
}
