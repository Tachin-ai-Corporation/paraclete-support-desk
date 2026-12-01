import { apiHandler } from '@/lib/server/route.mjs';
import { findTicket } from '@/lib/server/tickets.mjs';
import { queryAuditEvents } from '@/lib/server/audit.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ params, ctx }) => {
  const ticket = await findTicket(ctx.db, params.id);
  const [messages, audit] = await Promise.all([
    ctx.db.listCollection(`tickets/${ticket.id}/messages`),
    queryAuditEvents(ctx, { ticketId: ticket.id, limit: 200, detail: 'full' }),
  ]);
  return {
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    traceId: ticket.traceId,
    messages: messages.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))),
    events: [...audit.events].reverse(),
  };
});
