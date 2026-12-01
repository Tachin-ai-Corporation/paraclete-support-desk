import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { runInboxHealthCheck } from '@/lib/server/sync.mjs';

export const POST = apiHandler(async ({ params, ctx, actor }) => {
  requireRole(actor, ['admin', 'agent']);
  return runInboxHealthCheck(ctx, params.id, actor);
});
