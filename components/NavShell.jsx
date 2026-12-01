'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

export function NavShell({ actor, org, children }) {
  const path = usePathname() || '/';
  const links = [
    { href: '/', label: 'Queue', match: (p) => p === '/' || p.startsWith('/tickets') },
    { href: '/team', label: 'Team', match: (p) => p.startsWith('/team') },
    { href: '/audit', label: 'Security & Audit', match: (p) => p.startsWith('/audit') },
    { href: '/settings', label: 'Inboxes & Settings', match: (p) => p.startsWith('/settings') },
  ];

  const displayName = actor?.displayName?.trim() || actor?.email || 'Support Team';
  const initial = displayName.charAt(0).toUpperCase() || 'S';

  return (
    <>
      <header className="site-header">
        <div className="shell">
          <Link href="/" className="brand">
            <span className="orb" aria-hidden="true" />
            <span>Paraclete</span>
            <span className="brand-sub">Support Desk</span>
          </Link>

          <nav className="nav" aria-label="Support Desk">
            {links.map((item) => (
              <Link key={item.href} href={item.href} className={item.match(path) ? 'active' : ''}>
                {item.label}
              </Link>
            ))}
          </nav>

          <div className="header-actions">
            {org?.agentDashboardUrl && (
              <a
                href={org.agentDashboardUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-ghost btn-sm"
              >
                {org.agentName || 'Agent'} Dashboard ↗
              </a>
            )}
            <details className="account">
              <summary aria-label={`Account: ${actor?.email || 'Loading'}`}>
                <span className="avatar" aria-hidden="true">{initial}</span>
                <span className="account-label">{displayName}</span>
              </summary>
              <div className="account-menu">
                <div className="account-who">
                  <div><strong style={{ color: 'var(--fg)' }}>{displayName}</strong></div>
                  <div>{actor?.email || '—'}</div>
                  <div style={{ marginTop: 6 }}>
                    <span className="pill pill-busy">{actor?.role || 'agent'}</span>
                  </div>
                </div>
                <Link href="/?workQueue=mine">
                  <span>My Work Queue</span>
                </Link>
                <Link href="/team">
                  <span>Team &amp; Workspace Access</span>
                </Link>
                <Link href="/settings">
                  <span>Inboxes &amp; Domain</span>
                </Link>
              </div>
            </details>
          </div>
        </div>
      </header>

      <main>
        <div className="shell page">{children}</div>
      </main>

      <footer className="site-footer">
        <div className="shell">
          <span className="footer-copy">
            Paraclete Support Desk
            {org?.primaryDomain ? ` · ${org.primaryDomain}` : ''}
          </span>
          <Link href="/">Queue</Link>
          <Link href="/team">Team</Link>
          <Link href="/audit">Security &amp; Audit</Link>
          <Link href="/settings">Settings</Link>
        </div>
      </footer>
    </>
  );
}
