import { idbDelete, idbGet, idbPut, openPracticeDb } from "./idb";
import type { BarTiming } from "./types";

const ALIGN_STORE = "alignments";
export const ALIGNMENT_CACHE_VERSION = 2;
export const TUNING_OFFSET = 0;
export const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
export const MAX_AUDIO_DURATION_SEC = 20 * 60;
export const MAX_SCORE_BYTES = 8 * 1024 * 1024;

export interface AlignmentCacheEntry {
  version: number;
  key: string;
  pieceId: string;
  scoreHash: string;
  audioHash: string;
  repeatPlanKey: string;
  tuningOffset: number;
  bars: BarTiming[];
  onsets: number[];
  alignMs: number;
}

export function repeatPlanKey(plan: Record<string, boolean>): string {
  return Object.keys(plan)
    .sort()
    .map((key) => `${key}:${plan[key] ? 1 : 0}`)
    .join(",");
}

export function alignmentCacheKey(
  pieceId: string,
  scoreHash: string,
  audioHash: string,
  plan: Record<string, boolean>,
  tuningOffset = TUNING_OFFSET,
): string {
  return `${pieceId}|${scoreHash}|${audioHash}|${repeatPlanKey(plan)}|tune:${tuningOffset}`;
}

function fallbackHash(bytes: Uint8Array): string {
  let hash = 2166136261;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, "0")}-${bytes.length.toString(16)}`;
}

export async function hashBytes(data: ArrayBuffer | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  try {
    if (!crypto?.subtle?.digest) return fallbackHash(bytes);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return fallbackHash(bytes);
  }
}

function finiteNumber(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseCachedBar(raw: unknown, index: number): BarTiming | null {
  if (!raw || typeof raw !== "object") return null;
  const bar = raw as Record<string, unknown>;
  const start = finiteNumber(bar.start, NaN);
  const end = finiteNumber(bar.end, NaN);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const number = Math.max(0, Math.round(finiteNumber(bar.number, index + 1)));
  const pass = Math.max(1, Math.round(finiteNumber(bar.pass, 1)));
  const measureIndex = Math.max(0, Math.round(finiteNumber(bar.measureIndex, index)));
  const label = typeof bar.label === "string" ? bar.label.slice(0, 200) : `Bar ${number}`;
  return {
    index,
    number,
    measureIndex,
    pass,
    label,
    start: Math.max(0, start),
    end: Math.max(0, end),
    confidence: Math.max(0, Math.min(1, finiteNumber(bar.confidence, 0))),
    locked: bar.locked === true,
  };
}

export function parseAlignmentCache(raw: unknown): AlignmentCacheEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  const version = data.version == null ? ALIGNMENT_CACHE_VERSION : finiteNumber(data.version, NaN);
  if (version !== ALIGNMENT_CACHE_VERSION) return null;
  if (typeof data.key !== "string" || !Array.isArray(data.bars) || data.bars.length === 0 || data.bars.length > 1500) {
    return null;
  }
  const bars = data.bars.map((bar, index) => parseCachedBar(bar, index));
  if (bars.some((bar) => !bar)) return null;
  const onsets = Array.isArray(data.onsets)
    ? data.onsets.map((value) => finiteNumber(value, NaN)).filter((value) => Number.isFinite(value)).slice(0, 20000)
    : [];
  return {
    version: ALIGNMENT_CACHE_VERSION,
    key: data.key.slice(0, 400),
    pieceId: typeof data.pieceId === "string" ? data.pieceId.slice(0, 200) : "",
    scoreHash: typeof data.scoreHash === "string" ? data.scoreHash.slice(0, 80) : "",
    audioHash: typeof data.audioHash === "string" ? data.audioHash.slice(0, 80) : "",
    repeatPlanKey: typeof data.repeatPlanKey === "string" ? data.repeatPlanKey.slice(0, 400) : "",
    tuningOffset: finiteNumber(data.tuningOffset, 0),
    bars: bars as BarTiming[],
    onsets,
    alignMs: Math.max(0, finiteNumber(data.alignMs, 0)),
  };
}

export async function saveAlignment(entry: AlignmentCacheEntry): Promise<void> {
  const db = await openPracticeDb();
  if (!db) return;
  try {
    await idbPut(db, ALIGN_STORE, entry.key, { ...entry, version: ALIGNMENT_CACHE_VERSION });
  } catch {
    /* session memory still holds the result */
  } finally {
    db.close();
  }
}

export async function loadAlignment(key: string): Promise<AlignmentCacheEntry | null> {
  const db = await openPracticeDb();
  if (!db) return null;
  try {
    const value = await idbGet(db, ALIGN_STORE, key);
    const parsed = parseAlignmentCache(value);
    if (value != null && !parsed) await idbDelete(db, ALIGN_STORE, key).catch(() => undefined);
    return parsed;
  } catch {
    return null;
  } finally {
    db.close();
  }
}
