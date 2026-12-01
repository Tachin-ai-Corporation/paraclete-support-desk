import { apiHandler } from '@/lib/server/route.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ ctx }) => {
  const articles = await ctx.db.listCollection('kb_articles');
  return { articles };
});
