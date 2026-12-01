import { NextResponse } from 'next/server';
import { apiHandler } from '@/lib/server/route.mjs';
import { createStorageClient } from '@/lib/server/storage.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ req, ctx }) => {
  const path = String(new URL(req.url).searchParams.get('path') || '');
  if (!path || /[\u0000-\u001f\u007f\\]/.test(path) || path.split('/').some((s) => !s || s === '.' || s === '..')) {
    return NextResponse.json({ error: 'Invalid file path' }, { status: 400 });
  }
  if (!path.startsWith('files/out/') || path.split('/').length < 4) {
    return NextResponse.json({ error: 'Only outgoing agent files can be downloaded here' }, { status: 403 });
  }
  const bucket = ctx.config?.paracleteBucket;
  if (!bucket) {
    return NextResponse.json({ error: 'Agent bucket is not configured' }, { status: 503 });
  }
  const storage = createStorageClient({ bucket, serviceAccount: ctx.config.serviceAccount });
  const url = await storage.createSignedReadUrl(path, { ttlSeconds: 900 });
  return NextResponse.redirect(url, {
    status: 302,
    headers: { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' },
  });
});
