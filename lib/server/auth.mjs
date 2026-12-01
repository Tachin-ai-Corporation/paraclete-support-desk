// lib/server/auth.mjs: Dual-surface authentication & RBAC for Support Desk:
// 1. Human browsers via Cloud Run Direct IAP (`x-goog-iap-jwt-assertion` ES256 JWT + allowed domain check)
// 2. Agent VM (`paraclete-agent@`) & GCP Pub/Sub/Scheduler webhooks (`support-desk@`) via Google RS256 OIDC JWT.

import { createPublicKey, verify as verifyCrypto } from 'node:crypto';

const IAP_JWKS_URL = 'https://www.gstatic.com/iap/verify/public_key-jwk';
const GOOGLE_OIDC_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

const jwksCache = new Map();

async function getJwk(keysUrl, kid, fetch = globalThis.fetch) {
  const cached = jwksCache.get(keysUrl);
  if (!cached || Date.now() - cached.at > 3_600_000 || !cached.map.has(kid)) {
    const res = await fetch(keysUrl, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`Failed to fetch JWKS from ${keysUrl} (${res.status})`);
    const body = await res.json();
    const map = new Map((body.keys || []).filter((k) => k?.kid).map((k) => [k.kid, k]));
    jwksCache.set(keysUrl, { at: Date.now(), map });
  }
  const jwk = jwksCache.get(keysUrl)?.map.get(kid);
  if (!jwk) throw new Error(`Unknown JWT key id: ${kid}`);
  return jwk;
}

function decodeJwtParts(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Invalid JWT format');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  return { parts, header, claims };
}

/** Verifies an IAP ES256 assertion JWT. */
export async function verifyIapJwt(assertion, { audience, fetch = globalThis.fetch, now = Date.now } = {}) {
  const { parts, header, claims } = decodeJwtParts(assertion);
  if (header.alg !== 'ES256') throw new Error(`Unsupported IAP alg: ${header.alg}`);
  const jwk = await getJwk(IAP_JWKS_URL, header.kid, fetch);
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  const ok = verifyCrypto(
    'sha256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    { key, dsaEncoding: 'ieee-p1363' },
    Buffer.from(parts[2], 'base64url'),
  );
  if (!ok) throw new Error('Invalid IAP signature');
  const sec = Math.floor(now() / 1000);
  if (claims.iss !== 'https://cloud.google.com/iap') throw new Error('Invalid IAP issuer');
  if (audience && claims.aud !== audience) throw new Error(`IAP audience mismatch: ${claims.aud}`);
  if (!(claims.exp > sec - 60)) throw new Error('IAP assertion expired');
  const email = String(claims.email || '').toLowerCase();
  if (!email.includes('@')) throw new Error('IAP assertion missing email');
  return { email, sub: String(claims.sub || '') };
}

/** Verifies a Google-signed RS256 OIDC ID token (`Authorization: Bearer <jwt>`). */
export async function verifyGoogleOidcJwt(token, { audiences = [], fetch = globalThis.fetch, now = Date.now } = {}) {
  const { parts, header, claims } = decodeJwtParts(token);
  if (header.alg !== 'RS256') throw new Error(`Unsupported OIDC alg: ${header.alg}`);
  const jwk = await getJwk(GOOGLE_OIDC_JWKS_URL, header.kid, fetch);
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  const ok = verifyCrypto(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    key,
    Buffer.from(parts[2], 'base64url'),
  );
  if (!ok) throw new Error('Invalid Google OIDC signature');
  const sec = Math.floor(now() / 1000);
  if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') {
    throw new Error(`Invalid OIDC issuer: ${claims.iss}`);
  }
  const audList = audiences.filter(Boolean);
  if (audList.length && !audList.some((a) => String(claims.aud || '').startsWith(a) || a.startsWith(String(claims.aud || '')))) {
    throw new Error(`OIDC audience mismatch: ${claims.aud}`);
  }
  if (!(claims.exp > sec - 60)) throw new Error('OIDC token expired');
  const email = String(claims.email || '').toLowerCase();
  if (!email || !claims.email_verified) throw new Error('OIDC token missing verified email');
  return { email, sub: String(claims.sub || '') };
}

/** Authenticates an incoming Request as either `human` (IAP) or `agent`/`system` (OIDC). */
export async function authenticateRequest(req, ctx) {
  const { config, db, defaultDb, fetch } = ctx;
  const iapHeader = req.headers.get('x-goog-iap-jwt-assertion');
  const authHeader = req.headers.get('authorization') || '';

  // 1. Service-to-service OIDC bearer token (Agent VM or Scheduler/PubSub)
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    const reqOrigin = (() => {
      try {
        const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
        const proto = req.headers.get('x-forwarded-proto') || 'https';
        return host ? `${proto}://${host}` : '';
      } catch {
        return '';
      }
    })();
    const audiences = [config.workerAudience, config.uiUrl, reqOrigin].filter(Boolean);
    const verified = await verifyGoogleOidcJwt(bearer, { audiences, fetch });

    if (verified.email === config.agentServiceAccount) {
      const inst = await defaultDb.read('agent/instance').catch(() => null);
      const ws = await defaultDb.read('config/workspace_account').catch(() => null);
      return {
        type: 'agent',
        id: (inst?.agent_name || 'agent').toLowerCase(),
        displayName: inst?.agent_name || 'Support Agent',
        email: ws?.account || verified.email,
        serviceAccount: verified.email,
        authMethod: 'gcp_oidc',
        role: 'agent',
      };
    }
    if (verified.email === config.serviceAccount) {
      return {
        type: 'system',
        id: 'support-desk-worker',
        displayName: 'Support Desk System',
        email: verified.email,
        authMethod: 'gcp_oidc',
        role: 'admin',
      };
    }
    throw Object.assign(new Error(`Unauthorized service principal: ${verified.email}`), { status: 403 });
  }

  // 2. Cloud Run Direct IAP JWT for Workspace staff browsers
  if (iapHeader) {
    const iapAud = process.env.SUPPORT_DESK_IAP_AUDIENCE || (config.projectNumber
      ? `/projects/${config.projectNumber}/locations/${config.region}/services/${config.iapServiceName}`
      : '');
    const identity = await verifyIapJwt(iapHeader, { audience: iapAud, fetch });
    const email = identity.email;
    const domain = email.slice(email.lastIndexOf('@') + 1);

    const org = (await db.read('org_settings/default')) || {};
    const allowedDomains = Array.isArray(org.allowedDomains) ? org.allowedDomains : [];
    if (allowedDomains.length && !allowedDomains.includes(domain)) {
      throw Object.assign(new Error(`Domain @${domain} is not permitted to access this Support Desk`), { status: 403 });
    }

    let user = await db.read(`users/${email}`);
    if (user?.status === 'disabled') {
      throw Object.assign(new Error(`Support Desk access for ${email} has been disabled by an administrator.`), { status: 403 });
    }
    if (!user) {
      const hostUser = await defaultDb.read(`users/${email}`).catch(() => null);
      if (org.accessMode === 'invite_only' && hostUser?.role !== 'admin') {
        throw Object.assign(new Error(`Access is restricted to invited Workspace members. Ask an admin to invite ${email}.`), { status: 403 });
      }
      const role = hostUser?.role === 'admin' ? 'admin' : 'agent';
      const nowIso = new Date().toISOString();
      user = {
        email,
        name: hostUser?.name || email.split('@')[0],
        role,
        type: 'human',
        status: 'active',
        createdAt: nowIso,
        lastSeenAt: nowIso,
      };
      await db.write(`users/${email}`, user);
    } else if (user.status === 'invited' || !user.lastSeenAt || Date.now() - Date.parse(user.lastSeenAt) > 300_000) {
      const nowIso = new Date().toISOString();
      user = { ...user, status: 'active', lastSeenAt: nowIso };
      await db.patchFields(`users/${email}`, { status: 'active', lastSeenAt: nowIso }).catch(() => {});
    }
    return {
      type: 'human',
      id: email,
      displayName: user.name || email,
      email,
      authMethod: 'iap_jwt',
      role: user.role || 'agent',
    };
  }

  // 3. Explicit local dev fallback ONLY when ALLOW_LOCAL_DEV_ACTOR=1 is set intentionally
  if (process.env.ALLOW_LOCAL_DEV_ACTOR === '1' && process.env.NODE_ENV !== 'production') {
    const email = process.env.LOCAL_DEV_EMAIL || 'admin@example.com';
    return { type: 'human', id: email, displayName: 'Local Dev', email, authMethod: 'local_dev', role: 'admin' };
  }

  throw Object.assign(new Error('Authentication required (IAP assertion or OIDC bearer token missing)'), { status: 401 });
}

export function requireRole(actor, allowedRoles = ['admin', 'agent']) {
  if (!actor || !allowedRoles.includes(actor.role)) {
    throw Object.assign(new Error(`Forbidden: role '${actor?.role || 'none'}' cannot perform this action`), { status: 403 });
  }
}
