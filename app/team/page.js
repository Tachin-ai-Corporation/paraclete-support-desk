'use client';

import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { NavShell } from '@/components/NavShell.jsx';

const hue = (str) => [...String(str || 'u')].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 17);

const STATUS_PILL = {
  active: ['pill-running', 'Active'],
  invited: ['pill-created', 'Invited'],
  disabled: ['pill-failed', 'Disabled'],
};

export default function TeamPage() {
  const [boot, setBoot] = useState(null);
  const [data, setData] = useState(null);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState('agent');
  const [note, setNote] = useState('');
  const [sendInvite, setSendInvite] = useState(true);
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
  }, [load]);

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
        body: JSON.stringify({ email: email.trim(), name: name.trim(), role, note: note.trim(), sendInvite }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || 'Could not invite user');
      const notes = [];
      if (out.inviteSent) notes.push('email invitation sent');
      if (out.inviteWarning) notes.push(out.inviteWarning);
      if (out.iapWarning) notes.push(`IAP note: ${out.iapWarning}`);
      setNotice({
        type: out.inviteWarning || out.iapWarning ? 'warning' : 'success',
        text: `Added ${out.user.email} as ${out.user.role}${notes.length ? ` (${notes.join('; ')})` : ''}.`,
      });
      setEmail('');
      setName('');
      setNote('');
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
      setNotice({
        type: out.inviteWarning ? 'warning' : 'success',
        text: `Added ${s.email} (${out.inviteSent ? 'email invite sent' : 'added to roster'}).`,
      });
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
      setNotice({ type: out.inviteWarning || out.iapWarning ? 'warning' : 'success', text: successMsg || `Updated ${targetEmail}.` });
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
        text: mode === 'invite_only'
          ? 'Sign-in restricted to invited Google Workspace users only.'
          : `Sign-in opened to verified @${primaryDomain} Workspace accounts.`,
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
            <h1>Team &amp; Workspace Access</h1>
            <p>
              Invite Google Workspace colleagues in <code>@{primaryDomain}</code>, manage Cloud Run IAP access, and balance ticket work queues.
            </p>
          </div>
          <div className="summary-chips">
            <span className="chip">Workspace: <strong>@{primaryDomain}</strong></span>
            <span className="chip">
              Sign-in: <strong>{accessMode === 'invite_only' ? 'Invite-only' : `Open to @${primaryDomain}`}</strong>
            </span>
          </div>
        </div>

        {notice && (
          <div className={`alert alert-${notice.type || 'info'}`}>
            <div>{notice.text}</div>
          </div>
        )}

        {isAdmin && (
          <div className="card stack">
            <div className="between">
              <div>
                <h3>Invite from Google Workspace</h3>
                <p className="hint">Grants portal sign-in access and sends a Workspace invitation email with a direct link.</p>
              </div>
              <span className="badge">Allowed domain: @{primaryDomain}</span>
            </div>

            <form onSubmit={submitInvite} className="stack-sm">
              <div className="field-row">
                <label className="field">
                  <span>Workspace Email</span>
                  <input
                    className="input"
                    type="email"
                    required
                    placeholder={`teammate@${primaryDomain}`}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span>Display Name (optional)</span>
                  <input
                    className="input"
                    type="text"
                    placeholder="Alex Support"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span>Role</span>
                  <select className="select" value={role} onChange={(e) => setRole(e.target.value)}>
                    <option value="agent">Support Agent (triage, draft, reply)</option>
                    <option value="admin">Admin (manage users, policies, inboxes)</option>
                    <option value="viewer">Viewer (read-only audit &amp; queue)</option>
                  </select>
                </label>
              </div>

              <div className="between">
                <div className="row" style={{ flex: 1 }}>
                  <input
                    className="input"
                    style={{ maxWidth: 420 }}
                    type="text"
                    placeholder="Optional welcome note included in the invitation email"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={sendInvite}
                      onChange={(e) => setSendInvite(e.target.checked)}
                    />
                    <span>Send invitation email</span>
                  </label>
                </div>
                <button type="submit" className="btn btn-primary" disabled={busy || !email.trim()}>
                  {busy ? 'Working…' : 'Invite to Support Desk'}
                </button>
              </div>
            </form>

            {suggestions.length > 0 && (
              <div style={{ borderTop: '1px solid var(--border)', paddingTop: 14 }} className="stack-sm">
                <span className="field-label">Suggested from your Google Workspace</span>
                <div className="row">
                  {suggestions.map((s) => (
                    <button
                      key={s.email}
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => inviteSuggestion(s)}
                      title={`Found via ${s.source}`}
                    >
                      + {s.name} ({s.email})
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Member</th>
                <th>Role</th>
                <th>Status</th>
                <th>Work Queue</th>
                <th>IAP / Last Seen</th>
                {isAdmin && <th style={{ textAlign: 'right' }}>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {aiAgent && (
                <tr>
                  <td>
                    <div className="row" style={{ flexWrap: 'nowrap' }}>
                      <span className="orb" style={{ width: 34, height: 34 }} aria-hidden="true" />
                      <div>
                        <strong>{aiAgent.name}</strong>{' '}
                        <span className="pill pill-busy">AI Copilot</span>
                        <div className="muted mono" style={{ fontSize: '0.78rem' }}>{aiAgent.email}</div>
                      </div>
                    </div>
                  </td>
                  <td><span className="badge">Automated Agent</span></td>
                  <td><span className="pill pill-running">Active</span></td>
                  <td>
                    <Link href={`/?workQueue=assigned&assignee=${encodeURIComponent(aiAgent.email)}`} className="btn btn-ghost btn-sm">
                      {aiAgent.openAssignedCount} open
                    </Link>
                  </td>
                  <td className="muted" style={{ fontSize: '0.82rem' }}>OIDC Service Principal</td>
                  {isAdmin && <td className="muted" style={{ textAlign: 'right', fontSize: '0.8rem' }}>Always available</td>}
                </tr>
              )}

              {users.map((u) => {
                const [pillCls, statusLabel] = STATUS_PILL[u.status] || ['pill-subtle', u.status];
                const isSelf = u.email === boot?.actor?.email;
                return (
                  <tr key={u.email}>
                    <td>
                      <div className="row" style={{ flexWrap: 'nowrap' }}>
                        <span className="user-mark" style={{ '--hue': hue(u.email) }} aria-hidden="true">
                          {(u.name || u.email).charAt(0).toUpperCase()}
                        </span>
                        <div>
                          <strong>{u.name}</strong>
                          {isSelf && <span className="badge" style={{ marginLeft: 6 }}>You</span>}
                          <div className="muted mono" style={{ fontSize: '0.78rem' }}>{u.email}</div>
                        </div>
                      </div>
                    </td>
                    <td>
                      {isAdmin && !isSelf ? (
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
                      ) : (
                        <span className="badge">{u.role}</span>
                      )}
                    </td>
                    <td>
                      <span className={`pill ${pillCls}`}>{statusLabel}</span>
                    </td>
                    <td>
                      <Link href={`/?workQueue=assigned&assignee=${encodeURIComponent(u.email)}`} className="btn btn-ghost btn-sm">
                        {u.openAssignedCount} open
                      </Link>
                    </td>
                    <td style={{ fontSize: '0.82rem' }} className="muted">
                      <div>
                        IAP: {u.iapGranted === true ? 'Granted' : (u.iapGranted === false ? 'Not granted' : '—')}
                      </div>
                      <div>{u.lastSeenAt ? `Seen ${new Date(u.lastSeenAt).toLocaleString()}` : (u.inviteSentAt ? `Invited ${new Date(u.inviteSentAt).toLocaleDateString()}` : 'Not signed in yet')}</div>
                    </td>
                    {isAdmin && (
                      <td style={{ textAlign: 'right' }}>
                        <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                          {u.status === 'invited' && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              disabled={busy}
                              onClick={() => patchUser(u.email, { resendInvite: true }, `Resent invitation email to ${u.email}.`)}
                            >
                              Resend Invite
                            </button>
                          )}
                          {!isSelf && (
                            <>
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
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
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}

              {!users.length && (
                <tr>
                  <td colSpan={isAdmin ? 6 : 5} className="muted" style={{ textAlign: 'center', padding: 28 }}>
                    No human team members loaded yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="card stack-sm">
          <div className="between">
            <div>
              <h3>Workspace Sign-In Policy &amp; Cloud Run IAP</h3>
              <p className="hint">
                Choose whether anyone in <code>@{primaryDomain}</code> auto-joins on sign-in or only invited users are admitted.
              </p>
            </div>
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
            <span className="chip">
              IAP Status: <strong>{iap.checked ? 'Synced' : (iap.skipped ? 'Local/Offline' : 'Check warning')}</strong>
            </span>
            {Boolean(iap.domains?.length) && (
              <span className="chip">IAP Domains: <code>{iap.domains.join(', ')}</code></span>
            )}
            {Boolean(iap.users?.length) && (
              <span className="chip">Explicit IAP Users: <strong>{iap.users.length}</strong></span>
            )}
            {iap.error && <span className="pill pill-created">{iap.error}</span>}
          </div>
        </div>
      </div>
    </NavShell>
  );
}
