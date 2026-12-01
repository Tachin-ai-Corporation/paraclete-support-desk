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
  return { actor, org, inboxes, policies, kbCount: kb.length, usersCount: users.length };
});
