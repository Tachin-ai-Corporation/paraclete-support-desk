import { apiHandler } from '@/lib/server/route.mjs';
import { formatAuditEvents, queryAuditEvents } from '@/lib/server/audit.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ req, ctx }) => {
  const sp = new URL(req.url).searchParams;
  const format = (sp.get('format') || 'json').toLowerCase();
  const res = await queryAuditEvents(ctx, {
    ticketId: sp.get('ticketId') || '',
    traceId: sp.get('traceId') || '',
    inboxId: sp.get('inboxId') || '',
    actorType: sp.get('actorType') || '',
    actorEmail: sp.get('actorEmail') || '',
    actionPrefix: sp.get('actionPrefix') || '',
    complianceTag: sp.get('complianceTag') || '',
    policyId: sp.get('policyId') || '',
    sensitivity: sp.get('sensitivity') || '',
    from: sp.get('from') || '',
    to: sp.get('to') || '',
    limit: Number(sp.get('limit') || 50),
    detail: (sp.get('detail') || 'compact').toLowerCase(),
  });
  if (format === 'csv' || format === 'ndjson') {
    const body = formatAuditEvents(res.events, format);
    return new Response(body, {
      status: 200,
      headers: { 'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8' },
    });
  }
  return res;
});
