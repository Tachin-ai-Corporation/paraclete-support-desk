// lib/server/storage.mjs: GCS object storage & IAM-signed URL helper for attachments and
// compliance evidence archives in `<project>-support-desk`.

import { createHash } from 'node:crypto';
import { getGcpAccessToken } from './firestore.mjs';

const STORAGE_HOST = 'https://storage.googleapis.com';
const IAM_CREDS_HOST = 'https://iamcredentials.googleapis.com';

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
const formatAmzDate = (date) => {
  const iso = date.toISOString();
  return {
    stamp: `${iso.slice(0, 10).replace(/-/g, '')}T${iso.slice(11, 19).replace(/:/g, '')}Z`,
    day: iso.slice(0, 10).replace(/-/g, ''),
  };
};

/**
 * Creates a GCS client using REST API + IAM Credentials `signBlob` (no JSON keys).
 */
export function createStorageClient({
  bucket,
  serviceAccount = '',
  getToken = () => getGcpAccessToken(),
  fetch = globalThis.fetch,
} = {}) {
  return {
    bucket,

    async putObject(objectName, content, { contentType = 'application/octet-stream' } = {}) {
      if (!bucket) return { ok: false, skipped: true };
      const token = await getToken();
      const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
      const url = `${STORAGE_HOST}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${encodeURIComponent(objectName)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': contentType,
        },
        body: bytes,
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`GCS upload ${objectName} failed (${res.status}): ${await res.text()}`);
      return res.json();
    },

    async getObjectText(objectName) {
      if (!bucket) return null;
      const token = await getToken();
      const url = `${STORAGE_HOST}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(objectName)}?alt=media`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`GCS download ${objectName} failed (${res.status})`);
      return res.text();
    },

    async createSignedReadUrl(objectName, { ttlSeconds = 900, now = new Date() } = {}) {
      if (!bucket || !serviceAccount) {
        return `https://storage.cloud.google.com/${bucket}/${objectName}`;
      }
      const { stamp, day } = formatAmzDate(now);
      const credScope = `${day}/auto/storage/goog4_request`;
      const host = 'storage.googleapis.com';
      const canonicalUri = `/${bucket}/${objectName.split('/').map(encodeURIComponent).join('/')}`;
      const qs = new URLSearchParams({
        'X-Goog-Algorithm': 'GOOG4-RSA-SHA256',
        'X-Goog-Credential': `${serviceAccount}/${credScope}`,
        'X-Goog-Date': stamp,
        'X-Goog-Expires': String(ttlSeconds),
        'X-Goog-SignedHeaders': 'host',
      });
      const sortedQs = [...qs.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
      const canonicalReq = ['GET', canonicalUri, sortedQs, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
      const stringToSign = ['GOOG4-RSA-SHA256', stamp, credScope, sha256Hex(canonicalReq)].join('\n');

      const token = await getToken();
      const signRes = await fetch(
        `${IAM_CREDS_HOST}/v1/projects/-/serviceAccounts/${encodeURIComponent(serviceAccount)}:signBlob`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ payload: Buffer.from(stringToSign, 'utf8').toString('base64') }),
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!signRes.ok) {
        return `https://storage.cloud.google.com/${bucket}/${objectName}`;
      }
      const signed = await signRes.json();
      const sigHex = Buffer.from(signed.signedBlob, 'base64').toString('hex');
      return `https://${host}${canonicalUri}?${sortedQs}&X-Goog-Signature=${sigHex}`;
    },
  };
}
