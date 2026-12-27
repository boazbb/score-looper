const DB_NAME = "music-practice";
export const DB_VERSION = 3;
const OPEN_TIMEOUT_MS = 1500;
export const ASSET_TIMEOUT_MS = 5000;

export function openPracticeDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) {
        db?.close();
        return;
      }
      settled = true;
      resolve(db);
    };

    let req: IDBOpenDBRequest;
    try {
      if (!globalThis.indexedDB) {
        finish(null);
        return;
      }
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      finish(null);
      return;
    }

    const timer = window.setTimeout(() => finish(null), OPEN_TIMEOUT_MS);
    req.onupgradeneeded = () => {
      try {
        const db = req.result;
        if (!db.objectStoreNames.contains("pieces")) db.createObjectStore("pieces");
        if (!db.objectStoreNames.contains("alignments")) db.createObjectStore("alignments");
        if (!db.objectStoreNames.contains("assets")) db.createObjectStore("assets");
      } catch {
        /* upgrade failure falls through to timeout/error */
      }
    };
    req.onsuccess = () => {
      window.clearTimeout(timer);
      finish(req.result);
    };
    req.onerror = () => {
      window.clearTimeout(timer);
      finish(null);
    };
    req.onblocked = () => {
      window.clearTimeout(timer);
      finish(null);
    };
  });
}

function withIdbTimeout<T>(promise: Promise<T>, fallback: T, timeoutMs = OPEN_TIMEOUT_MS): Promise<T> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(fallback), timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      () => {
        window.clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

export function idbGet(db: IDBDatabase, store: string, key: string, timeoutMs = OPEN_TIMEOUT_MS): Promise<unknown> {
  return withIdbTimeout(
    new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(store, "readonly");
        const req = tx.objectStore(store).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      } catch (error) {
        reject(error);
      }
    }),
    undefined,
    timeoutMs,
  );
}

export function idbPut(db: IDBDatabase, store: string, key: string, value: unknown, timeoutMs = OPEN_TIMEOUT_MS): Promise<void> {
  return withIdbTimeout(
    new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      } catch (error) {
        reject(error);
      }
    }),
    undefined,
    timeoutMs,
  );
}

export function idbDelete(db: IDBDatabase, store: string, key: string, timeoutMs = OPEN_TIMEOUT_MS): Promise<void> {
  return withIdbTimeout(
    new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      } catch (error) {
        reject(error);
      }
    }),
    undefined,
    timeoutMs,
  );
}
