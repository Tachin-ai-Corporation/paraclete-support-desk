import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { inviteOrAddUser, listWorkspaceUsers } from '@/lib/server/users.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ ctx }) => {
  return listWorkspaceUsers(ctx);
});

export const POST = apiHandler(async ({ req, ctx, actor }) => {
  requireRole(actor, ['admin']);
  const body = await req.json();
  return inviteOrAddUser(ctx, body || {}, actor);
});
