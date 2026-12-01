import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { recordAuditEvent } from '@/lib/server/audit.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ ctx }) => {
  const [org, users] = await Promise.all([
    ctx.db.read('org_settings/default'),
    ctx.db.listCollection('users'),
  ]);
  return { org, users };
});

export const PATCH = apiHandler(async ({ req, ctx, actor }) => {
  requireRole(actor, ['admin']);
  const body = await req.json();
  const prev = (await ctx.db.read('org_settings/default')) || {};
  const nowIso = new Date(ctx.now()).toISOString();

  const patch = { updatedAt: nowIso };
  if (Array.isArray(body?.allowedDomains)) {
    patch.allowedDomains = body.allowedDomains.map((d) => String(d || '').trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  }
  if (typeof body?.wakeAgentOnNewTicket === 'boolean') patch.wakeAgentOnNewTicket = body.wakeAgentOnNewTicket;
  if (body?.accessMode !== undefined) {
    const mode = String(body.accessMode || '').trim();
    if (!['domain', 'invite_only'].includes(mode)) {
      throw Object.assign(new Error("accessMode must be 'domain' or 'invite_only'"), { status: 400 });
    }
    patch.accessMode = mode;
  }
  if ('customDomain' in body) {
    const clean = body.customDomain ? String(body.customDomain).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '') : null;
    patch.customDomain = clean || null;

    // Mirror active portal URL into host Paraclete config/addons cleanly
    const curAddons = (await ctx.defaultDb.read('config/addons')) || {};
    const sd = curAddons.support_desk || {};
    const defaultUrl = sd.default_url || ctx.config.uiUrl || prev.defaultUrl || null;
    await ctx.defaultDb.write('config/addons', {
      ...curAddons,
      support_desk: {
        ...sd,
        installed: true,
        status: sd.status || 'ready',
        default_url: defaultUrl,
        worker_url: sd.worker_url || ctx.config.workerAudience || prev.workerUrl || null,
        custom_domain: patch.customDomain,
        url: patch.customDomain ? `https://${patch.customDomain}` : defaultUrl,
        updated_at: nowIso,
      },
    });
  }

  const next = await ctx.db.patchFields('org_settings/default', patch);
  await recordAuditEvent(ctx, {
    action: 'security.settings_updated',
    summary: `Updated Support Desk org settings (${Object.keys(patch).filter((k) => k !== 'updatedAt').join(', ')})`,
    actor,
    diff: { before: { customDomain: prev.customDomain, allowedDomains: prev.allowedDomains }, after: patch },
  });
  return { ok: true, org: next };
});
