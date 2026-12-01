// lib/server/route.mjs: shared Next.js API route handler with auth, bootstrap, and clean JSON error mapping.

import { NextResponse } from 'next/server';
import { getRuntime } from './runtime.mjs';
import { authenticateRequest } from './auth.mjs';
import { ensureBootstrapped } from './tickets.mjs';

export function apiHandler(fn, { skipAuth = false, skipBootstrap = false } = {}) {
  return async function handler(req, context) {
    try {
      const ctx = await getRuntime();
      const params = context?.params ? await context.params : {};
      let actor = null;
      if (!skipAuth) {
        actor = await authenticateRequest(req, ctx);
      }
      if (!skipBootstrap) {
        await ensureBootstrapped(ctx);
      }
      const result = await fn({ req, params, ctx, actor });
      if (result instanceof Response) return result;
      return NextResponse.json(result);
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      if (status >= 500) console.error('[support-desk API error]', err);
      return NextResponse.json({ error: err?.message || 'Internal error' }, { status });
    }
  };
}
