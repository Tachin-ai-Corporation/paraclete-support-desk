import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { extractEmail } from '@/lib/server/dwd-gmail.mjs';
import { recordAuditEvent } from '@/lib/server/audit.mjs';

export const dynamic = 'force-dynamic';

export const PATCH = apiHandler(async ({ req, params, ctx, actor }) => {
  requireRole(actor, ['admin']);
  const id = String(params?.id || '').trim();
  const existing = id ? await ctx.db.read(`inboxes/${id}`) : null;
  if (!existing) throw Object.assign(new Error('Inbox not found'), { status: 404 });

  const body = await req.json();
  const update = { updatedAt: new Date(ctx.now()).toISOString() };
  const diff = {};

  if ('aliases' in body) {
    if (!Array.isArray(body.aliases)) {
      throw Object.assign(new Error('aliases must be an array of email addresses'), { status: 400 });
    }
    const nextAliases = [...new Set(body.aliases.map(extractEmail).filter(Boolean))];
    diff.aliases = { from: existing.aliases || [], to: nextAliases };
    update.aliases = nextAliases;
  }
  if (typeof body?.displayName === 'string' && body.displayName.trim()) {
    diff.displayName = { from: existing.displayName, to: body.displayName.trim() };
    update.displayName = body.displayName.trim();
  }
  if (typeof body?.enabled === 'boolean') {
    diff.enabled = { from: existing.enabled, to: body.enabled };
    update.enabled = body.enabled;
  }
  if (typeof body?.autoTriageEnabled === 'boolean') {
    diff.autoTriageEnabled = { from: existing.autoTriageEnabled, to: body.autoTriageEnabled };
    update.autoTriageEnabled = body.autoTriageEnabled;
  }
  if (typeof body?.autoReplyEnabled === 'boolean') {
    diff.autoReplyEnabled = { from: existing.autoReplyEnabled, to: body.autoReplyEnabled };
    update.autoReplyEnabled = body.autoReplyEnabled;
  }

  await ctx.db.patchFields(`inboxes/${id}`, update);
  await recordAuditEvent(ctx, {
    action: 'security.inbox_updated',
    summary: `Updated inbox ${existing.address || id}${update.aliases ? ` aliases=[${update.aliases.join(', ')}]` : ''}`,
    actor,
    inboxId: id,
    diff,
  });

  return { ok: true, inbox: { ...existing, ...update } };
});
