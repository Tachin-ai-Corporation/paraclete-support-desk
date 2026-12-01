'use client';

import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { NavShell } from '@/components/NavShell.jsx';
import { useReportCopilotContext } from '@/components/CopilotContext.jsx';
import { formatAgo, hueFor } from '@/lib/ui-labels.js';

const STATUS_PILL = {
  active: ['pill-running', 'Active'],
  invited: ['pill-created', 'Invited'],
  disabled: ['pill-failed', 'Disabled'],
};

export default function TeamPage() {
  const [boot, setBoot] = useState(null);
  const [data, setData] = useState(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('agent');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);

  const load = useCallback(async () => {
    const [bRes, uRes] = await Promise.all([
      fetch('/api/v1/bootstrap').then((r) => r.json()),
      fetch('/api/v1/users').then((r) => r.json()),
    ]);
    setBoot(bRes);
    setData(uRes);
  }, []);

  useEffect(() => {
    load();
    const onRefresh = () => load();
    window.addEventListener('support-desk:refresh', onRefresh);
    return () => window.removeEventListener('support-desk:refresh', onRefresh);
  }, [load]);

  useReportCopilotContext({ page: 'team', label: 'Team & Workspace Access' });

  const isAdmin = boot?.actor?.role === 'admin';
  const primaryDomain = boot?.org?.primaryDomain || data?.access?.allowedDomains?.[0] || 'example.com';

  async function submitInvite(e) {
    e.preventDefault();
    if (!email.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch('/api/v1/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), role, sendInvite: true }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Could not invite colleague');
      setNotice({
        type: out.inviteWarning ? 'warning' : 'success',
        text: `Invited ${out.user.email} as ${out.user.role}${out.inviteSent ? ' — email invitation sent' : ''}.`,
      });
      setEmail('');
      await load();
    } catch (err) {
      setNotice({ type: 'danger', text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function inviteSuggestion(s) {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch('/api/v1/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: s.email, name: s.name, role: 'agent', sendInvite: true }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Could not add colleague');
      setNotice({ type: 'success', text: `Invited ${s.email} (${out.inviteSent ? 'email sent' : 'added'}).` });
      await load();
    } catch (err) {
      setNotice({ type: 'danger', text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function patchUser(targetEmail, patch, successMsg) {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/v1/users/${encodeURIComponent(targetEmail)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Update failed');
      setNotice({ type: 'success', text: successMsg || `Updated ${targetEmail}.` });
      await load();
    } catch (err) {
      setNotice({ type: 'danger', text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function deleteUser(targetEmail) {
    if (!window.confirm(`Remove ${targetEmail} from Support Desk?`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/v1/users/${encodeURIComponent(targetEmail)}`, { method: 'DELETE' });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Remove failed');
      setNotice({ type: 'success', text: `Removed ${targetEmail}.` });
      await load();
    } catch (err) {
      setNotice({ type: 'danger', text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function updateAccessMode(mode) {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch('/api/v1/settings', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accessMode: mode }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Could not update access policy');
      setNotice({
        type: 'success',
        text: mode === 'invite_only' ? 'Sign-in restricted to invited Workspace users.' : `Sign-in open to @${primaryDomain} accounts.`,
      });
      await load();
    } catch (err) {
      setNotice({ type: 'danger', text: err.message });
    } finally {
      setBusy(false);
    }
  }

  const users = data?.users || [];
  const aiAgent = data?.aiAgent || null;
  const suggestions = data?.suggestions || [];
  const accessMode = data?.access?.accessMode || 'domain';
  const iap = data?.access?.iap || {};

  return (
    <NavShell actor={boot?.actor} org={boot?.org}>
      <div className="stack">
        <div className="page-head">
          <div>
            <h1>Team</h1>
            <p>Invite colleagues in <code>@{primaryDomain}</code> and balance open queue assignments.</p>
          </div>
          {isAdmin && (
            <form onSubmit={submitInvite} className="row">
              <input
                className="input"
                style={{ width: 240 }}
                type="email"
                required
                placeholder={`teammate@${primaryDomain}`}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <select className="select" style={{ width: 'auto' }} value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="agent">Agent</option>
                <option value="admin">Admin</option>
                <option value="viewer">Viewer</option>
              </select>
              <button type="submit" className="btn btn-primary" disabled={busy || !email.trim()}>
                {busy ? 'Inviting…' : 'Invite'}
              </button>
            </form>
          )}
        </div>

        {notice && (
          <div className={`alert alert-${notice.type || 'info'}`}>
            <div>{notice.text}</div>
          </div>
        )}

        {isAdmin && suggestions.length > 0 && (
          <div className="row">
            <span className="hint">Suggested from Google Workspace:</span>
            {suggestions.map((s) => (
              <button
                key={s.email}
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={() => inviteSuggestion(s)}
              >
                + {s.name} ({s.email})
              </button>
            ))}
          </div>
        )}

        <div className="list-card">
          <ul className="ticket-list">
            {aiAgent && (
              <li className="ticket-row">
                <div className="ticket-main" style={{ alignItems: 'center' }}>
                  <span className="orb" style={{ width: 34, height: 34 }} aria-hidden="true" />
                  <div>
                    <div className="row" style={{ gap: 8 }}>
                      <strong>{aiAgent.name}</strong>
                      <span className="pill pill-busy">AI Copilot</span>
                    </div>
                    <div className="muted mono" style={{ fontSize: '0.8rem' }}>{aiAgent.email}</div>
                  </div>
                </div>
                <div className="ticket-aging">
                  <Link href={`/?view=open&assignee=${encodeURIComponent(aiAgent.email)}`} className="btn btn-ghost btn-sm">
                    {aiAgent.openAssignedCount} assigned
                  </Link>
                </div>
                <div className="ticket-actions">
                  <span className="pill pill-running">Active</span>
                </div>
              </li>
            )}

            {users.map((u) => {
              const [pillCls, statusLabel] = STATUS_PILL[u.status] || ['pill-subtle', u.status];
              const isSelf = u.email === boot?.actor?.email;
              const seenMs = u.lastSeenAt ? Math.max(0, Date.now() - Date.parse(u.lastSeenAt)) : null;

              return (
                <li key={u.email} className="ticket-row">
                  <div className="ticket-main" style={{ alignItems: 'center' }}>
                    <span className="user-mark" style={{ '--hue': hueFor(u.email) }} aria-hidden="true">
                      {(u.name || u.email).charAt(0).toUpperCase()}
                    </span>
                    <div>
                      <div className="row" style={{ gap: 8 }}>
                        <strong>{u.name}</strong>
                        <span className={`pill ${pillCls}`}>{statusLabel}</span>
                        {isSelf && <span className="badge">You</span>}
                      </div>
                      <div className="muted mono" style={{ fontSize: '0.8rem' }}>
                        {u.email}
                        {seenMs !== null ? ` · active ${formatAgo(seenMs)} ago` : ''}
                      </div>
                    </div>
                  </div>

                  <div className="ticket-aging">
                    <Link href={`/?view=open&assignee=${encodeURIComponent(u.email)}`} className="btn btn-ghost btn-sm">
                      {u.openAssignedCount} assigned
                    </Link>
                  </div>

                  <div className="ticket-actions">
                    {isAdmin && !isSelf ? (
                      <>
                        <select
                          className="select select-compact"
                          style={{ width: 'auto' }}
                          value={u.role}
                          disabled={busy}
                          onChange={(e) => patchUser(u.email, { role: e.target.value }, `Updated ${u.email} role to ${e.target.value}.`)}
                        >
                          <option value="admin">admin</option>
                          <option value="agent">agent</option>
                          <option value="viewer">viewer</option>
                        </select>
                        {u.status === 'invited' && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={busy}
                            onClick={() => patchUser(u.email, { resendInvite: true }, `Resent invite to ${u.email}.`)}
                          >
                            Resend
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs"
                          disabled={busy}
                          onClick={() =>
                            patchUser(
                              u.email,
                              { status: u.status === 'disabled' ? 'active' : 'disabled' },
                              u.status === 'disabled' ? `Re-enabled ${u.email}.` : `Disabled ${u.email}.`,
                            )
                          }
                        >
                          {u.status === 'disabled' ? 'Enable' : 'Disable'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-soft-danger btn-xs"
                          disabled={busy}
                          onClick={() => deleteUser(u.email)}
                        >
                          Remove
                        </button>
                      </>
                    ) : (
                      <span className="badge">{u.role}</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>

        <details className="disclosure">
          <summary>
            <span>Sign-in policy &amp; Cloud Run IAP</span>
            <span className="hint">{accessMode === 'invite_only' ? 'Invite-only' : `Open to @${primaryDomain}`}</span>
          </summary>
          <div className="disclosure-body stack-sm">
            <div className="between">
              <p className="hint">
                Choose whether anyone in <code>@{primaryDomain}</code> auto-joins on first Google sign-in or only invited colleagues can enter.
              </p>
              {isAdmin && (
                <div className="picker-tabs">
                  <button
                    type="button"
                    className={`picker-tab ${accessMode === 'domain' ? 'is-active' : ''}`}
                    disabled={busy}
                    onClick={() => updateAccessMode('domain')}
                  >
                    Open to @{primaryDomain}
                  </button>
                  <button
                    type="button"
                    className={`picker-tab ${accessMode === 'invite_only' ? 'is-active' : ''}`}
                    disabled={busy}
                    onClick={() => updateAccessMode('invite_only')}
                  >
                    Invite-only
                  </button>
                </div>
              )}
            </div>
            <div className="summary-chips">
              <span className="chip">IAP: <strong>{iap.checked ? 'Synced' : (iap.skipped ? 'Offline' : 'Warning')}</strong></span>
              {Boolean(iap.domains?.length) && <span className="chip">Domains: <code>{iap.domains.join(', ')}</code></span>}
              {Boolean(iap.users?.length) && <span className="chip">Explicit IAP users: <strong>{iap.users.length}</strong></span>}
            </div>
          </div>
        </details>
      </div>
    </NavShell>
  );
}
