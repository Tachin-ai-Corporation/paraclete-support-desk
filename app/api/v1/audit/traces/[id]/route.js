import { apiHandler } from '@/lib/server/route.mjs';
import { queryAuditEvents } from '@/lib/server/audit.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ params, ctx }) => {
  const res = await queryAuditEvents(ctx, { traceId: params.id, limit: 300, detail: 'full' });
  return { traceId: params.id, events: [...res.events].reverse() };
});
