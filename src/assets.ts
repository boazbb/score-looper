import { ASSET_TIMEOUT_MS, idbDelete, idbGet, idbPut, openPracticeDb } from "./idb";
import { hashBytes, MAX_AUDIO_BYTES, MAX_SCORE_BYTES } from "./cache";

export const ASSET_CACHE_VERSION = 1;
const ASSET_STORE = "assets";

export interface CachedAsset {
  version: number;
  key: string;
  pieceId: string;
  kind: "score" | "audio";
  name: string;
  hash: string;
  bytes: ArrayBuffer;
}

function assetKey(pieceId: string, kind: "score" | "audio", name: string): string {
  return `${pieceId}|${kind}|${ASSET_CACHE_VERSION}|${name}`;
}

function asArrayBuffer(value: unknown): ArrayBuffer | null {
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    const copy = new Uint8Array(view.byteLength);
    copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    return copy.buffer;
  }
  return null;
}

function parseCachedAsset(raw: unknown, key: string, kind: "score" | "audio"): CachedAsset | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  if (data.version !== ASSET_CACHE_VERSION || data.key !== key || data.kind !== kind) return null;
  const bytes = asArrayBuffer(data.bytes);
  if (!bytes) return null;
  const limit = kind === "audio" ? MAX_AUDIO_BYTES : MAX_SCORE_BYTES;
  if (bytes.byteLength <= 0 || bytes.byteLength > limit) return null;
  if (typeof data.hash !== "string" || !data.hash) return null;
  return {
    version: ASSET_CACHE_VERSION,
    key,
    pieceId: typeof data.pieceId === "string" ? data.pieceId : "",
    kind,
    name: typeof data.name === "string" ? data.name : "",
    hash: data.hash,
    bytes,
  };
}

export async function loadCachedAsset(
  pieceId: string,
  kind: "score" | "audio",
  name: string,
): Promise<CachedAsset | null> {
  const key = assetKey(pieceId, kind, name);
  const db = await openPracticeDb();
  if (!db) return null;
  try {
    const parsed = parseCachedAsset(await idbGet(db, ASSET_STORE, key, ASSET_TIMEOUT_MS), key, kind);
    if (!parsed) return null;
    const hash = await hashBytes(parsed.bytes.slice(0));
    if (hash !== parsed.hash) {
      await idbDelete(db, ASSET_STORE, key, ASSET_TIMEOUT_MS).catch(() => undefined);
      return null;
    }
    return parsed;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function saveCachedAsset(
  pieceId: string,
  kind: "score" | "audio",
  name: string,
  bytes: ArrayBuffer,
): Promise<void> {
  const key = assetKey(pieceId, kind, name);
  const copy = bytes.slice(0);
  const hash = await hashBytes(copy.slice(0));
  const db = await openPracticeDb();
  if (!db) return;
  try {
    await idbPut(
      db,
      ASSET_STORE,
      key,
      {
        version: ASSET_CACHE_VERSION,
        key,
        pieceId,
        kind,
        name,
        hash,
        bytes: copy,
      } satisfies CachedAsset,
      ASSET_TIMEOUT_MS,
    );
  } catch {
    /* next load can fetch again */
  } finally {
    db.close();
  }
}
