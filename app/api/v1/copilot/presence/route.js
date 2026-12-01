import { apiHandler } from '@/lib/server/route.mjs';
import { getCopilotPresence } from '@/lib/server/copilot-chat.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ ctx, actor }) => {
  return getCopilotPresence(ctx, actor);
});
