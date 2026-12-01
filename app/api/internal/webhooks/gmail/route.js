import { apiHandler } from '@/lib/server/route.mjs';
import { requireRole } from '@/lib/server/auth.mjs';
import { processPubSubDelta } from '@/lib/server/sync.mjs';

export const POST = apiHandler(async ({ req, ctx, actor }) => {
  requireRole(actor, ['admin']);
  const envelope = await req.json();
  const rawData = envelope?.message?.data;
  if (!rawData) return { ok: true, skipped: true, reason: 'no_pubsub_data' };
  const payload = JSON.parse(Buffer.from(rawData, 'base64').toString('utf8'));
  return processPubSubDelta(ctx, {
    emailAddress: payload?.emailAddress,
    historyId: payload?.historyId,
  });
});
