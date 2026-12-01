// Ensures paraclete-support-desk remains 100% org-agnostic (only placeholder domains in tests/docs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const EMAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;
const ALLOWED_DOMAINS = /^(example\.(com|org|net))$/i;
const ALLOWED_EMAILS = new Set(['gmail-api-push@system.gserviceaccount.com']);

function walk(dir, acc = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.next', '.git'].includes(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (/\.(m?js|jsx?|json|md|sh|yml)$/.test(e.name)) acc.push(p);
  }
  return acc;
}

test('no real organization emails appear anywhere in the public repository', () => {
  const hits = [];
  for (const file of walk(ROOT)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(EMAIL)) {
      if (!ALLOWED_DOMAINS.test(m[1]) && !ALLOWED_EMAILS.has(m[0])) hits.push(`${file}: ${m[0]}`);
    }
  }
  assert.deepEqual(hits, []);
});
