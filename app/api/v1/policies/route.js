import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { recordAuditEvent } from '@/lib/server/audit.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ ctx }) => {
  const policies = await ctx.db.listCollection('security_policies');
  return { policies };
});

export const POST = apiHandler(async ({ req, ctx, actor }) => {
  requireRole(actor, ['admin']);
  const body = await req.json();
  const id = String(body?.id || `pol_custom_${Date.now()}`).trim();
  const prev = await ctx.db.read(`security_policies/${id}`);
  const nowIso = new Date(ctx.now()).toISOString();
  const record = {
    id,
    name: String(body?.name || prev?.name || id).trim(),
    framework: String(body?.framework || prev?.framework || 'custom').trim(),
    description: String(body?.description ?? prev?.description ?? ''),
    enabled: body?.enabled !== undefined ? body.enabled === true : (prev?.enabled ?? true),
    match: body?.match || prev?.match || { keywords: [], categories: [] },
    guardrails: {
      blockAutoReply: body?.guardrails?.blockAutoReply ?? prev?.guardrails?.blockAutoReply ?? true,
      requireApproverRole: body?.guardrails?.requireApproverRole || prev?.guardrails?.requireApproverRole || 'agent',
      slaMinutes: Number(body?.guardrails?.slaMinutes ?? prev?.guardrails?.slaMinutes ?? 240),
      redactExternalChatPreview: body?.guardrails?.redactExternalChatPreview ?? prev?.guardrails?.redactExternalChatPreview ?? false,
      sensitivity: body?.guardrails?.sensitivity || prev?.guardrails?.sensitivity || 'confidential',
      mandatoryComplianceTags: body?.guardrails?.mandatoryComplianceTags || prev?.guardrails?.mandatoryComplianceTags || [],
    },
    updatedAt: nowIso,
    createdAt: prev?.createdAt || nowIso,
  };
  await ctx.db.write(`security_policies/${id}`, record);
  await recordAuditEvent(ctx, {
    action: prev ? 'policy.rule_updated' : 'policy.rule_created',
    summary: `${prev ? 'Updated' : 'Created'} security policy ${id} (${record.name})`,
    actor,
    policyIds: [id],
    complianceTags: record.guardrails.mandatoryComplianceTags || [],
    diff: prev ? { before: { enabled: prev.enabled, guardrails: prev.guardrails }, after: { enabled: record.enabled, guardrails: record.guardrails } } : null,
  });
  return { ok: true, policy: record };
});
