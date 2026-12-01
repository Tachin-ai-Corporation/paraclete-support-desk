import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { extractEmail } from '@/lib/server/dwd-gmail.mjs';
import { recordAuditEvent } from '@/lib/server/audit.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ ctx }) => {
  const inboxes = await ctx.db.listCollection('inboxes');
  return { inboxes };
});

export const POST = apiHandler(async ({ req, ctx, actor }) => {
  requireRole(actor, ['admin']);
  const body = await req.json();
  const address = extractEmail(body?.address || '');
  if (!address) throw Object.assign(new Error('Valid inbox email address is required'), { status: 400 });

  const org = (await ctx.db.read('org_settings/default')) || {};
  const mode = body?.mode === 'dedicated_mailbox' ? 'dedicated_mailbox' : 'group_routing_mailbox';
  const watchedMailbox = extractEmail(body?.watchedMailbox || '') || org.routingMailbox || address;
  const nowIso = new Date(ctx.now()).toISOString();
  const id = `inb_${address.replace(/[^a-z0-9]+/g, '_')}`;

  const record = {
    id,
    displayName: String(body?.displayName || `Support (${address})`).trim(),
    address,
    mode,
    watchedMailbox,
    sendAsFrom: extractEmail(body?.sendAsFrom || '') || address,
    aliases: Array.isArray(body?.aliases) ? body.aliases.map(extractEmail).filter(Boolean) : [],
    isDefault: body?.isDefault === true,
    enabled: body?.enabled !== false,
    autoTriageEnabled: body?.autoTriageEnabled !== false,
    autoReplyEnabled: body?.autoReplyEnabled === true,
    defaultSpaceId: body?.defaultSpaceId || org.defaultReviewSpace || null,
    healthStatus: 'pending_check',
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await ctx.db.write(`inboxes/${id}`, record);
  await recordAuditEvent(ctx, {
    action: 'security.inbox_added',
    summary: `Configured inbox ${address} (${mode}, watched via ${watchedMailbox})`,
    actor,
    inboxId: id,
    meta: { mode, watchedMailbox },
  });
  return { ok: true, inbox: record };
});
