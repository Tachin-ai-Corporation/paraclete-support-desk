import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { listCopilotMessages, sendCopilotMessage } from '@/lib/server/copilot-chat.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ req, ctx, actor }) => {
  const sp = new URL(req.url).searchParams;
  return listCopilotMessages(ctx, actor, {
    before: sp.get('before') || '',
    since: sp.get('since') || '',
    limit: sp.get('limit') || 50,
  });
});

export const POST = apiHandler(async ({ req, ctx, actor }) => {
  requireRole(actor, ['admin', 'agent']);
  const body = await req.json();
  return sendCopilotMessage(ctx, actor, body || {});
});
