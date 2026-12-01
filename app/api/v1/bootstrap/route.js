import { apiHandler } from '@/lib/server/route.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ ctx, actor }) => {
  const [org, inboxes, policies, kb, users] = await Promise.all([
    ctx.db.read('org_settings/default'),
    ctx.db.listCollection('inboxes'),
    ctx.db.listCollection('security_policies'),
    ctx.db.listCollection('kb_articles'),
    ctx.db.listCollection('users'),
  ]);

  const humanTeam = (users || [])
    .filter((u) => (u.status || 'active') !== 'disabled')
    .map((u) => ({
      email: String(u.email || u.id || '').toLowerCase(),
      name: u.name || String(u.email || u.id || '').split('@')[0],
      role: u.role || 'agent',
      status: u.status || 'active',
      type: 'human',
      isAiAgent: false,
    }))
    .filter((u) => u.email)
    .sort((a, b) => a.name.localeCompare(b.name));

  const team = [...humanTeam];
  const routingMailbox = String(org?.routingMailbox || '').toLowerCase();
  if (routingMailbox && !team.some((m) => m.email === routingMailbox)) {
    team.push({
      email: routingMailbox,
      name: `${org?.agentName || 'Support Agent'} (AI)`,
      role: 'agent',
      status: 'active',
      type: 'agent',
      isAiAgent: true,
    });
  }

  return { actor, org, inboxes, policies, team, kbCount: kb.length, usersCount: users.length };
});
