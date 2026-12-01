import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { findTicket, updateTicketFields } from '@/lib/server/tickets.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ params, ctx }) => {
  const ticket = await findTicket(ctx.db, params.id);
  const messages = (await ctx.db.listCollection(`tickets/${ticket.id}/messages`))
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return { ticket, messages };
});

export const PATCH = apiHandler(async ({ req, params, ctx, actor }) => {
  requireRole(actor, ['admin', 'agent']);
  const body = await req.json();
  return updateTicketFields(ctx, params.id, body || {}, actor);
});
