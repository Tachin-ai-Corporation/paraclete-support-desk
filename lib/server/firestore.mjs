// lib/server/firestore.mjs: lightweight Firestore REST client supporting both the isolated
// `(support-desk)` named database and read/intake access to the host Paraclete `(default)` database.

const FIRESTORE_HOST = 'https://firestore.googleapis.com';
const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

let tokenCache = { value: '', expiresAt: 0 };

/** Returns an OAuth access token for GCP APIs (metadata server or `GCP_TOKEN` env override). */
export async function getGcpAccessToken({ fetch = globalThis.fetch, now = Date.now } = {}) {
  if (process.env.GCP_TOKEN) return process.env.GCP_TOKEN;
  if (tokenCache.value && now() < tokenCache.expiresAt - 30_000) return tokenCache.value;
  const res = await fetch(METADATA_TOKEN_URL, {
    headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`GCE metadata access token failed (${res.status})`);
  const data = await res.json();
  if (!data?.access_token) throw new Error('GCE metadata response missing access_token');
  tokenCache = { value: data.access_token, expiresAt: now() + (data.expires_in || 3600) * 1000 };
  return tokenCache.value;
}

/** Resolves GCP project ID and project number from environment or GCE/Cloud Run metadata server. */
export async function resolveRuntimeConfig({ fetch = globalThis.fetch } = {}) {
  let projectId = process.env.SUPPORT_DESK_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || '';
  let projectNumber = process.env.SUPPORT_DESK_PROJECT_NUMBER || '';
  if (!projectId) {
    try {
      const r = await fetch('http://metadata.google.internal/computeMetadata/v1/project/project-id', {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: AbortSignal.timeout(3_000),
      });
      if (r.ok) projectId = (await r.text()).trim();
    } catch {
      // ignore outside GCE
    }
  }
  if (!projectNumber) {
    try {
      const r = await fetch('http://metadata.google.internal/computeMetadata/v1/project/numeric-project-id', {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: AbortSignal.timeout(3_000),
      });
      if (r.ok) projectNumber = (await r.text()).trim();
    } catch {
      // ignore outside GCE
    }
  }
  const region = process.env.SUPPORT_DESK_REGION || 'us-central1';
  const dbName = process.env.SUPPORT_DESK_DB || 'support-desk';
  const bucket = process.env.SUPPORT_DESK_BUCKET || (projectId ? `${projectId}-support-desk` : '');
  const dwdSigner = process.env.SUPPORT_DESK_DWD_SA || (projectId ? `paraclete-dwd@${projectId}.iam.gserviceaccount.com` : '');
  const serviceAccount = process.env.SUPPORT_DESK_SA || (projectId ? `support-desk@${projectId}.iam.gserviceaccount.com` : '');
  const agentServiceAccount = process.env.PARACLETE_AGENT_SA || (projectId ? `paraclete-agent@${projectId}.iam.gserviceaccount.com` : '');
  const iapServiceName = process.env.SUPPORT_DESK_SERVICE || 'support-desk';
  const workerAudience = process.env.SUPPORT_DESK_WORKER_URL || '';
  const uiUrl = process.env.SUPPORT_DESK_URL || '';
  const pubsubTopic = process.env.SUPPORT_DESK_PUBSUB_TOPIC || (projectId ? `projects/${projectId}/topics/support-desk-gmail-push` : '');
  const agentName = process.env.PARACLETE_AGENT_NAME || '';
  const agentDashboardUrl = process.env.PARACLETE_DASHBOARD_URL || '';
  const paracleteBucket = process.env.PARACLETE_BUCKET || (projectId ? `${projectId}-paraclete` : '');
  return {
    projectId,
    projectNumber,
    region,
    dbName,
    bucket,
    dwdSigner,
    serviceAccount,
    agentServiceAccount,
    iapServiceName,
    workerAudience,
    uiUrl,
    pubsubTopic,
    agentName,
    agentDashboardUrl,
    paracleteBucket,
  };
}

/** Encodes a plain JS value into Firestore REST Value format. */
export function encodeValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) return { arrayValue: { values: val.map(encodeValue) } };
  if (typeof val === 'object') return { mapValue: { fields: encodeFields(val) } };
  return { stringValue: String(val) };
}

export function encodeFields(obj = {}) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    fields[k] = encodeValue(v);
  }
  return fields;
}

/** Decodes a Firestore REST Value into plain JS. */
export function decodeValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue === true;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return v.timestampValue;
  if ('stringValue' in v) return v.stringValue;
  if ('arrayValue' in v) return (v.arrayValue?.values || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue?.fields || {});
  return null;
}

export function decodeFields(fields = {}) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    out[k] = decodeValue(v);
  }
  return out;
}

export function decodeDoc(raw) {
  if (!raw?.name) return null;
  const parts = raw.name.split('/');
  const id = parts[parts.length - 1];
  return {
    ...decodeFields(raw.fields || {}),
    id,
    _name: raw.name,
    _updateTime: raw.updateTime || null,
  };
}

export class ConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConflictError';
    this.status = 409;
  }
}

/**
 * Creates a Firestore REST client bound to `(projectId, databaseId)`.
 *
 * @param {object} o
 * @param {string} o.projectId
 * @param {string} [o.databaseId='(default)']
 * @param {Function} [o.getToken]
 * @param {Function} [o.fetch]
 */
export function createFirestoreClient({
  projectId,
  databaseId = '(default)',
  getToken = () => getGcpAccessToken(),
  fetch = globalThis.fetch,
} = {}) {
  const dbRoot = `projects/${projectId}/databases/${databaseId}/documents`;
  const baseUrl = `${FIRESTORE_HOST}/v1/${dbRoot}`;

  async function req(method, url, body = null) {
    const token = await getToken();
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.status === 404) return { notFound: true, status: 404, json };
    if (res.status === 409 || json?.error?.status === 'ABORTED' || json?.error?.status === 'ALREADY_EXISTS' || json?.error?.status === 'FAILED_PRECONDITION') {
      throw new ConflictError(json?.error?.message || `Firestore conflict (${res.status})`);
    }
    if (!res.ok) {
      throw new Error(`Firestore ${method} ${url} failed (${res.status}): ${json?.error?.message || text}`);
    }
    return { notFound: false, status: res.status, json };
  }

  return {
    projectId,
    databaseId,
    dbRoot,

    async read(docPath) {
      const clean = String(docPath || '').replace(/^\/+/, '');
      const r = await req('GET', `${baseUrl}/${clean}`);
      return r.notFound ? null : decodeDoc(r.json);
    },

    async write(docPath, data) {
      const clean = String(docPath || '').replace(/^\/+/, '');
      const r = await req('PATCH', `${baseUrl}/${clean}`, { fields: encodeFields(data) });
      return decodeDoc(r.json);
    },

    async createOnly(docPath, data) {
      const clean = String(docPath || '').replace(/^\/+/, '');
      const r = await req('PATCH', `${baseUrl}/${clean}?currentDocument.exists=false`, { fields: encodeFields(data) });
      return decodeDoc(r.json);
    },

    async updateIfUnmodified(docPath, data, updateTime) {
      const clean = String(docPath || '').replace(/^\/+/, '');
      const qs = updateTime ? `?currentDocument.updateTime=${encodeURIComponent(updateTime)}` : '';
      const r = await req('PATCH', `${baseUrl}/${clean}${qs}`, { fields: encodeFields(data) });
      return decodeDoc(r.json);
    },

    async patchFields(docPath, fieldsObj) {
      const clean = String(docPath || '').replace(/^\/+/, '');
      const keys = Object.keys(fieldsObj);
      if (!keys.length) return null;
      const masks = keys.map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
      const r = await req('PATCH', `${baseUrl}/${clean}?${masks}`, { fields: encodeFields(fieldsObj) });
      return decodeDoc(r.json);
    },

    async remove(docPath) {
      const clean = String(docPath || '').replace(/^\/+/, '');
      await req('DELETE', `${baseUrl}/${clean}`);
    },

    async listCollection(parentOrColPath, { pageSize = 200 } = {}) {
      const clean = String(parentOrColPath || '').replace(/^\/+/, '');
      const docs = [];
      let pageToken = '';
      do {
        const qs = `pageSize=${pageSize}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
        const r = await req('GET', `${baseUrl}/${clean}?${qs}`);
        if (r.notFound) return [];
        for (const d of r.json?.documents || []) {
          const decoded = decodeDoc(d);
          if (decoded) docs.push(decoded);
        }
        pageToken = r.json?.nextPageToken || '';
      } while (pageToken);
      return docs;
    },

    async query({ parent = '', collectionId, filters = [], orderBy = null, limit = 100 } = {}) {
      const parentUrl = parent
        ? `${baseUrl}/${String(parent).replace(/^\/+/, '')}:runQuery`
        : `${FIRESTORE_HOST}/v1/${dbRoot}:runQuery`;
      const whereFilters = filters.map((f) => ({
        fieldFilter: {
          field: { fieldPath: f.field },
          op: f.op || 'EQUAL',
          value: encodeValue(f.value),
        },
      }));
      const structuredQuery = {
        from: [{ collectionId }],
        limit,
        ...(whereFilters.length === 1
          ? { where: whereFilters[0] }
          : whereFilters.length > 1
            ? { where: { compositeFilter: { op: 'AND', filters: whereFilters } } }
            : {}),
        ...(orderBy ? { orderBy: [{ field: { fieldPath: orderBy.field }, direction: orderBy.direction || 'DESCENDING' }] } : {}),
      };
      const r = await req('POST', parentUrl, { structuredQuery });
      return (Array.isArray(r.json) ? r.json : [])
        .map((row) => decodeDoc(row?.document))
        .filter(Boolean);
    },
  };
}
