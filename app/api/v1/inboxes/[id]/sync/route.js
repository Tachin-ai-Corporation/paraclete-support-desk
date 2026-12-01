import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { reconcileAllInboxes, renewAllWatches } from '@/lib/server/sync.mjs';

export const POST = apiHandler(async ({ req, params, ctx, actor }) => {
  requireRole(actor, ['admin', 'agent']);
  const sp = new URL(req.url).searchParams;
  const backfill = sp.get('backfill') === '1';
  const [watch, sync] = await Promise.all([
    renewAllWatches(ctx),
    reconcileAllInboxes(ctx, { inboxId: params.id, backfill, triggerAgent: !backfill }),
  ]);
  return { ok: true, watch, sync };
});
