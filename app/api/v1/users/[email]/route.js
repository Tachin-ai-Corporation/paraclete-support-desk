import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { removeUser, updateUser } from '@/lib/server/users.mjs';

export const dynamic = 'force-dynamic';

export const PATCH = apiHandler(async ({ req, params, ctx, actor }) => {
  requireRole(actor, ['admin']);
  const email = decodeURIComponent(String(params.email || ''));
  const body = await req.json();
  return updateUser(ctx, email, body || {}, actor);
});

export const DELETE = apiHandler(async ({ params, ctx, actor }) => {
  requireRole(actor, ['admin']);
  const email = decodeURIComponent(String(params.email || ''));
  return removeUser(ctx, email, actor);
});
