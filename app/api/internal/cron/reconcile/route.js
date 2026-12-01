import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { reconcileAllInboxes } from '@/lib/server/sync.mjs';

export const POST = apiHandler(async ({ req, ctx, actor }) => {
  requireRole(actor, ['admin']);
  const sp = new URL(req.url).searchParams;
  const backfill = sp.get('backfill') === '1';
  const maxPerInbox = Number(sp.get('limit') || (backfill ? 100 : 30));
  return reconcileAllInboxes(ctx, { maxPerInbox, backfill, triggerAgent: !backfill });
});
