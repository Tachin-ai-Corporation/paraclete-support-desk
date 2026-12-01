'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

export function NavShell({ actor, org, children }) {
  const path = usePathname() || '/';
  const links = [
    { href: '/', label: 'Tickets' },
    { href: '/audit', label: 'Security & Audit' },
    { href: '/settings', label: 'Inboxes & Settings' },
  ];

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="dot" />
          <span>Support Desk</span>
        </div>
        <nav className="nav">
          {links.map((item) => {
            const active = item.href === '/' ? (path === '/' || path.startsWith('/tickets')) : path.startsWith(item.href);
            return (
              <Link key={item.href} href={item.href} className={active ? 'active' : ''}>
                <span>{item.label}</span>
              </Link>
            );
          })}
          {org?.agentDashboardUrl && (
            <a href={org.agentDashboardUrl} target="_blank" rel="noopener noreferrer">
              <span>{org.agentName || 'Paraclete'} Dashboard ↗</span>
            </a>
          )}
        </nav>
        <div className="userBox">
          <div><strong>{actor?.displayName || actor?.email || 'Loading...'}</strong></div>
          <div>{actor?.email}</div>
          <div>Role: {actor?.role || '—'}</div>
        </div>
      </aside>
      <main className="main">{children}</main>
    </div>
  );
}
