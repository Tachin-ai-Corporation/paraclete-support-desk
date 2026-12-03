import { apiHandler } from '@/lib/server/route.mjs';
import { queryTicketsView } from '@/lib/server/tickets.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ req, ctx, actor }) => {
  const sp = new URL(req.url).searchParams;
  const all = await ctx.db.listCollection('tickets', { pageSize: 500 });
  return queryTicketsView(all, {
    actorEmail: actor?.email || '',
    status: sp.get('status') || '',
    inboxId: sp.get('inboxId') || '',
    workQueue: sp.get('workQueue') || '',
    assignee: sp.get('assignee') || '',
    actionScope: sp.get('actionScope') || '',
    policy: sp.get('policy') || '',
    q: sp.get('q') || '',
    sort: sp.get('sort') || 'aging_desc',
    limit: sp.get('limit') || 100,
    detail: sp.get('detail') || 'full',
    nowMs: ctx.now(),
  });
});
