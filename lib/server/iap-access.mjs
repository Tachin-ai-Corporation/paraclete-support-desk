// lib/server/iap-access.mjs: Reads and updates Cloud Run Direct IAP access bindings
// (`roles/iap.httpsResourceAccessor`) for the Support Desk portal service.

import { getGcpAccessToken } from './firestore.mjs';

const IAP_API = 'https://iap.googleapis.com/v1';
export const IAP_ACCESSOR_ROLE = 'roles/iap.httpsResourceAccessor';
const POLICY_VERSION = 3;
const TIMEOUT_MS = 15_000;
const WRITE_ATTEMPTS = 2;

export function iapResource(config = {}) {
  const { projectNumber, region, iapServiceName } = config;
  if (!projectNumber || !region || !iapServiceName) return '';
  return `projects/${projectNumber}/iap_web/cloud_run-${region}/services/${iapServiceName}`;
}

const sameMember = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

async function callIap(ctx, resource, method, body) {
  const getToken = ctx?.getGcpToken || (() => getGcpAccessToken({ fetch: ctx?.fetch }));
  const fetchFn = ctx?.fetch || globalThis.fetch;
  const token = await getToken();
  const res = await fetchFn(`${IAP_API}/${resource}:${method}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(data?.error?.message || `IAP HTTP ${res.status}`);
    err.status = res.status;
    err.reason = data?.error?.status || '';
    throw err;
  }
  return data || {};
}

async function readPolicy(ctx, resource) {
  const policy = await callIap(ctx, resource, 'getIamPolicy', { options: { requestedPolicyVersion: POLICY_VERSION } });
  return { ...policy, bindings: Array.isArray(policy.bindings) ? policy.bindings : [] };
}

async function changePolicy(ctx, resource, change) {
  for (let attempt = 1; ; attempt += 1) {
    const policy = await readPolicy(ctx, resource);
    const bindings = change(policy.bindings);
    if (!bindings) return { changed: false };
    try {
      await callIap(ctx, resource, 'setIamPolicy', { policy: { ...policy, version: POLICY_VERSION, bindings } });
      return { changed: true };
    } catch (err) {
      const conflict = err.status === 409 || err.reason === 'ABORTED';
      if (!conflict || attempt >= WRITE_ATTEMPTS) throw err;
    }
  }
}

export async function readIapAccess(ctx) {
  const resource = iapResource(ctx?.config);
  if (!resource) {
    return { checked: false, skipped: true, resource: '', users: [], domains: [], others: [], error: null };
  }
  try {
    const policy = await readPolicy(ctx, resource);
    const users = new Set();
    const domains = new Set();
    const others = new Set();
    for (const binding of policy.bindings) {
      if (binding?.role !== IAP_ACCESSOR_ROLE) continue;
      for (const member of binding.members || []) {
        const value = String(member);
        if (value.startsWith('deleted:')) continue;
        const lower = value.toLowerCase();
        if (lower.startsWith('user:')) users.add(lower.slice(5));
        else if (lower.startsWith('domain:')) domains.add(lower.slice(7));
        else others.add(value);
      }
    }
    return {
      checked: true,
      skipped: false,
      resource,
      users: [...users].sort(),
      domains: [...domains].sort(),
      others: [...others].sort(),
      error: null,
    };
  } catch (err) {
    return {
      checked: false,
      skipped: false,
      resource,
      users: [],
      domains: [],
      others: [],
      error: err.message,
    };
  }
}

export async function grantIapAccess(ctx, email) {
  const resource = iapResource(ctx?.config);
  if (!resource) return { changed: false, skipped: true };
  const member = `user:${String(email || '').trim().toLowerCase()}`;
  const res = await changePolicy(ctx, resource, (bindings) => {
    const holds = bindings.some((b) => b.role === IAP_ACCESSOR_ROLE && (b.members || []).some((m) => sameMember(m, member)));
    if (holds) return null;
    const plain = bindings.findIndex((b) => b.role === IAP_ACCESSOR_ROLE && !b.condition);
    if (plain === -1) return [...bindings, { role: IAP_ACCESSOR_ROLE, members: [member] }];
    return bindings.map((b, i) => (i === plain ? { ...b, members: [...(b.members || []), member] } : b));
  });
  return { ...res, skipped: false };
}

export async function revokeIapAccess(ctx, email) {
  const resource = iapResource(ctx?.config);
  if (!resource) return { changed: false, skipped: true };
  const member = `user:${String(email || '').trim().toLowerCase()}`;
  const res = await changePolicy(ctx, resource, (bindings) => {
    let removed = false;
    const next = [];
    for (const binding of bindings) {
      if (binding.role !== IAP_ACCESSOR_ROLE) {
        next.push(binding);
        continue;
      }
      const members = (binding.members || []).filter((m) => !sameMember(m, member));
      if (members.length !== (binding.members || []).length) removed = true;
      if (members.length) next.push({ ...binding, members });
    }
    return removed ? next : null;
  });
  return { ...res, skipped: false };
}
