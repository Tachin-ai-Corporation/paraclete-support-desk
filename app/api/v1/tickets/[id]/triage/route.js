import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { recordTriage } from '@/lib/server/tickets.mjs';

export const POST = apiHandler(async ({ req, params, ctx, actor }) => {
  requireRole(actor, ['admin', 'agent']);
  const body = await req.json();
  return recordTriage(ctx, params.id, body || {}, actor);
});
