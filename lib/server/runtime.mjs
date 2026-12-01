// lib/server/runtime.mjs: shared server context (Firestore DBs, GCS bucket, Workspace DWD client).

import { createFirestoreClient, resolveRuntimeConfig } from './firestore.mjs';
import { createStorageClient } from './storage.mjs';
import { createWorkspaceClient } from './dwd-gmail.mjs';

let cachedRuntimePromise = null;

export async function getRuntime() {
  if (!cachedRuntimePromise) {
    cachedRuntimePromise = (async () => {
      const config = await resolveRuntimeConfig();
      const db = createFirestoreClient({ projectId: config.projectId, databaseId: config.dbName });
      const defaultDb = createFirestoreClient({ projectId: config.projectId, databaseId: '(default)' });
      const storage = createStorageClient({ bucket: config.bucket, serviceAccount: config.serviceAccount });
      const workspace = createWorkspaceClient({ dwdSigner: config.dwdSigner });
      return {
        config,
        db,
        defaultDb,
        storage,
        workspace,
        now: () => Date.now(),
      };
    })();
  }
  return cachedRuntimePromise;
}
