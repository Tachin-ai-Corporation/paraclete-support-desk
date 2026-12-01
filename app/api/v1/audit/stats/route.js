import { apiHandler } from '@/lib/server/route.mjs';
import { computeAuditStats } from '@/lib/server/audit.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ req, ctx }) => {
  const days = Math.min(Math.max(Number(new URL(req.url).searchParams.get('days') || 30), 1), 365);
  return computeAuditStats(ctx, { days });
});
