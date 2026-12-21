export type DraftPhoto = {
  id: string;
  file: File;
  assignmentId: string;
  uploadKey: string;
  deviceCapturedAt?: string;
  autoRetry?: boolean;
  assetId?: string;
  url?: string;
  error?: string;
};

type StoredPhoto = Omit<DraftPhoto, "file"> & {
  name: string;
  type: string;
  lastModified: number;
};
type StoredDraft = { source: "camera"; scope: string; expiresAt: number; photos: StoredPhoto[] };
type StoredFile = { scope: string; id: string; bytes: ArrayBuffer };

const draftStore = "photos";
const byteStore = "photoBytes";
const retentionMs = 24 * 60 * 60 * 1000;
let database: Promise<IDBDatabase> | undefined;
const pendingWrites = new Map<string, Promise<void>>();

function openDrafts() {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("dormprint-delivery-drafts", 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore(draftStore, { keyPath: "scope" })
        .createIndex("expiresAt", "expiresAt");
      open.result.createObjectStore(byteStore, { keyPath: ["scope", "id"] })
        .createIndex("scope", "scope");
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error("照片草稿数据库不可用"));
  }).catch((error) => {
    database = undefined;
    throw error;
  });
  return database;
}

function removeOldFiles(files: IDBObjectStore, scope: string, keep = new Set<string>()) {
  const keys = files.index("scope").openKeyCursor(IDBKeyRange.only(scope));
  keys.onsuccess = () => {
    const cursor = keys.result;
    if (!cursor) return;
    const [, id] = cursor.primaryKey as [string, string];
    if (!keep.has(id)) files.delete(cursor.primaryKey);
    cursor.continue();
  };
}

export async function loadPhotoDraft(scope: string): Promise<DraftPhoto[]> {
  await pendingWrites.get(scope)?.catch(() => {});
  const db = await openDrafts();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([draftStore, byteStore], "readwrite");
    const drafts = transaction.objectStore(draftStore);
    const files = transaction.objectStore(byteStore);
    const now = Date.now();
    const expired = drafts.index("expiresAt").openKeyCursor(IDBKeyRange.upperBound(now));
    expired.onsuccess = () => {
      const cursor = expired.result;
      if (cursor) {
        drafts.delete(cursor.primaryKey);
        removeOldFiles(files, cursor.primaryKey as string);
        cursor.continue();
      }
    };
    const read = drafts.get(scope);
    const binaries = files.index("scope").getAll(IDBKeyRange.only(scope));
    transaction.oncomplete = () => {
      const draft = read.result as StoredDraft | undefined;
      // Legacy drafts could include files chosen from the photo library.
      if (draft?.source !== "camera" || draft.expiresAt <= now) {
        resolve([]);
        return;
      }
      const bytes = new Map((binaries.result as StoredFile[]).map((file) => [file.id, file.bytes]));
      resolve(draft.photos.flatMap(({ name, type, lastModified, ...photo }) => {
        const contents = bytes.get(photo.id);
        return contents ? [{ ...photo, file: new File([contents], name, { type, lastModified }) }] : [];
      }));
    };
    transaction.onabort = () => reject(transaction.error);
  });
}

export function savePhotoDraft(scope: string, photos: DraftPhoto[], added: DraftPhoto[] = []) {
  // Persist raw bytes once. WebKit may refuse to store a camera-backed File
  // directly in IndexedDB, especially while offline.
  const operation = (pendingWrites.get(scope) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const db = await openDrafts();
    const binaries = await Promise.all(added.map(async ({ file, id }) => ({
      scope, id, bytes: await file.arrayBuffer(),
    })));
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([draftStore, byteStore], "readwrite");
      const drafts = transaction.objectStore(draftStore);
      const files = transaction.objectStore(byteStore);
      for (const binary of binaries) files.put(binary);
      if (photos.length) {
        drafts.put({
          source: "camera",
          scope,
          expiresAt: Date.now() + retentionMs,
          photos: photos.map(({ file, ...entry }) => ({
            ...entry, name: file.name, type: file.type, lastModified: file.lastModified,
          })),
        });
      } else drafts.delete(scope);
      removeOldFiles(files, scope, new Set(photos.map(({ id }) => id)));
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
  });
  pendingWrites.set(scope, operation);
  const removePending = () => {
    if (pendingWrites.get(scope) === operation) pendingWrites.delete(scope);
  };
  void operation.then(removePending, removePending);
  return operation;
}
