import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { exportAuditBundle } from '@/lib/server/audit.mjs';

export const POST = apiHandler(async ({ req, ctx, actor }) => {
  requireRole(actor, ['admin', 'agent', 'viewer_auditor']);
  const body = await req.json().catch(() => ({}));
  return exportAuditBundle(ctx, {
    from: body?.from || '',
    to: body?.to || '',
    complianceTag: body?.complianceTag || '',
    policyId: body?.policyId || '',
    requestedBy: actor,
  });
});
