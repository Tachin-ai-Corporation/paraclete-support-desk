import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { renewAllWatches } from '@/lib/server/sync.mjs';

export const POST = apiHandler(async ({ ctx, actor }) => {
  requireRole(actor, ['admin']);
  return renewAllWatches(ctx);
});
