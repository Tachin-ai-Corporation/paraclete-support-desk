import { apiHandler } from '@/lib/server/route.mjs';
import { verifyAuditChain } from '@/lib/server/audit.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ req, ctx }) => {
  const sp = new URL(req.url).searchParams;
  return verifyAuditChain(ctx, { from: sp.get('from') || '', to: sp.get('to') || '' });
});
