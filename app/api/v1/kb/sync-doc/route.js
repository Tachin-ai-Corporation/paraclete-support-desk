import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { recordAuditEvent } from '@/lib/server/audit.mjs';

export const POST = apiHandler(async ({ req, ctx, actor }) => {
  requireRole(actor, ['admin', 'agent']);
  const body = await req.json();
  const docId = String(body?.docId || '').trim();
  if (!docId) throw Object.assign(new Error('docId is required'), { status: 400 });

  let title = String(body?.title || '').trim();
  let markdown = String(body?.markdown || '').trim();

  if (!markdown) {
    const org = await ctx.db.read('org_settings/default');
    const mailbox = org?.routingMailbox;
    if (!mailbox) throw Object.assign(new Error('routingMailbox missing to read Google Doc'), { status: 400 });
    const doc = await ctx.workspace.readGoogleDocText(mailbox, docId);
    title = title || doc.title;
    markdown = doc.text;
  }

  const nowIso = new Date(ctx.now()).toISOString();
  const record = {
    id: `kb_${docId}`,
    sourceDocId: docId,
    title: title || docId,
    markdown,
    updatedBy: actor.email,
    updatedAt: nowIso,
  };
  await ctx.db.write(`kb_articles/${record.id}`, record);
  await recordAuditEvent(ctx, {
    action: 'policy.policy_synced',
    summary: `Synced KB policy doc "${record.title}" (${docId})`,
    actor,
    meta: { docId, chars: markdown.length },
  });
  return { ok: true, article: record };
});
