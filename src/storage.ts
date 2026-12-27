import { idbDelete, idbGet, idbPut, openPracticeDb } from "./idb";
import type { BarTiming, CountInMode, PieceState, PracticeSection } from "./types";

const STORE = "pieces";
const LS_PREFIX = "music-practice:";
const MAX_BARS = 1500;
const MAX_LOCAL_CHARS = 1_500_000;
export const PIECE_STATE_VERSION = 1;

function finiteNumber(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function safeText(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  return value.slice(0, 200);
}

function parseBar(raw: unknown, index: number): BarTiming | null {
  if (!raw || typeof raw !== "object") return null;
  const bar = raw as Record<string, unknown>;
  const start = finiteNumber(bar.start, NaN);
  const end = finiteNumber(bar.end, NaN);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const number = Math.max(0, Math.round(finiteNumber(bar.number, index + 1)));
  const pass = Math.max(1, Math.round(finiteNumber(bar.pass, 1)));
  const measureIndex = Math.max(0, Math.round(finiteNumber(bar.measureIndex, index)));
  return {
    index,
    number,
    measureIndex,
    pass,
    label: safeText(bar.label, `Bar ${number}`),
    start: Math.max(0, start),
    end: Math.max(0, end),
    confidence: Math.max(0, Math.min(1, finiteNumber(bar.confidence, 0))),
    locked: bar.locked === true,
  };
}

export function parsePieceState(raw: unknown): PieceState {
  if (!raw || typeof raw !== "object") throw new Error("Sync file is not valid JSON.");
  const data = raw as Record<string, unknown>;
  const version = data.version == null ? 1 : finiteNumber(data.version, NaN);
  if (version !== PIECE_STATE_VERSION) throw new Error("Sync file version is not supported.");
  if (!Array.isArray(data.bars) || data.bars.length === 0 || data.bars.length > MAX_BARS) {
    throw new Error("Sync file has an invalid bar list.");
  }
  const bars = data.bars.map((bar, index) => parseBar(bar, index));
  if (bars.some((bar) => !bar)) throw new Error("Sync file has an invalid bar entry.");
  const loopRaw = data.loop && typeof data.loop === "object" ? (data.loop as Record<string, unknown>) : {};
  const repeatPlan: Record<string, boolean> = {};
  if (data.repeatPlan && typeof data.repeatPlan === "object") {
    for (const [key, value] of Object.entries(data.repeatPlan as Record<string, unknown>)) {
      if (/^[\w.-]{1,80}$/.test(key)) repeatPlan[key] = value === true;
    }
  }
  const countInMode = parseCountInMode(data.countInMode, data.countIn === true);
  return {
    version: 1,
    pieceId: safeText(data.pieceId, "imported"),
    scoreName: safeText(data.scoreName, "score"),
    audioName: safeText(data.audioName, "audio"),
    bars: bars as BarTiming[],
    loop: {
      enabled: loopRaw.enabled === true,
      startBar: Math.max(0, Math.round(finiteNumber(loopRaw.startBar, 0))),
      endBar: Math.max(0, Math.round(finiteNumber(loopRaw.endBar, 0))),
    },
    targetBpm: Math.max(20, Math.min(300, finiteNumber(data.targetBpm, 100))),
    speed: Math.max(0.25, Math.min(2, finiteNumber(data.speed, 1))),
    countIn: countInMode !== "off",
    countInMode,
    sections: parseSections(data.sections),
    sectionsCustom: data.sectionsCustom === true,
    repeatPlan,
  };
}

function parseCountInMode(raw: unknown, legacyCountIn: boolean): CountInMode {
  if (raw === "off" || raw === "start" || raw === "loop") return raw;
  return legacyCountIn ? "start" : "off";
}

function parseSections(raw: unknown): PracticeSection[] {
  if (!Array.isArray(raw)) return [];
  const sections: PracticeSection[] = [];
  for (const item of raw.slice(0, 80)) {
    if (!item || typeof item !== "object") continue;
    const data = item as Record<string, unknown>;
    const name = safeText(data.name, "").trim();
    if (!name) continue;
    sections.push({
      id: safeText(data.id, `section-${sections.length + 1}`),
      name,
      startMeasure: Math.max(0, Math.round(finiteNumber(data.startMeasure, 0))),
      startPass: Math.max(1, Math.round(finiteNumber(data.startPass, 1))),
      endMeasure: Math.max(0, Math.round(finiteNumber(data.endMeasure, 0))),
      endPass: Math.max(1, Math.round(finiteNumber(data.endPass, 1))),
    });
  }
  return sections;
}

function readLocal(pieceId: string): string | null {
  try {
    return localStorage.getItem(LS_PREFIX + pieceId);
  } catch {
    return null;
  }
}

function writeLocal(pieceId: string, value: string): void {
  try {
    localStorage.setItem(LS_PREFIX + pieceId, value);
  } catch {
    /* storage may be blocked or full */
  }
}

function removeLocal(pieceId: string): void {
  try {
    localStorage.removeItem(LS_PREFIX + pieceId);
  } catch {
    /* ignore */
  }
}

export async function savePiece(state: PieceState): Promise<void> {
  try {
    writeLocal(state.pieceId, JSON.stringify(state));
  } catch {
    /* ignore */
  }
  const db = await openPracticeDb();
  if (!db) return;
  try {
    await idbPut(db, STORE, state.pieceId, state);
  } catch {
    /* localStorage may already have saved */
  } finally {
    db.close();
  }
}

export async function loadPiece(pieceId: string): Promise<PieceState | null> {
  const db = await openPracticeDb();
  if (db) {
    try {
      const value = await idbGet(db, STORE, pieceId);
      if (value != null) {
        try {
          const parsed = parsePieceState(value);
          db.close();
          return parsed;
        } catch {
          await idbDelete(db, STORE, pieceId).catch(() => undefined);
        }
      }
    } catch {
      /* fall through to localStorage */
    }
    db.close();
  }

  const raw = readLocal(pieceId);
  if (!raw) return null;
  if (raw.length > MAX_LOCAL_CHARS) {
    removeLocal(pieceId);
    return null;
  }
  try {
    return parsePieceState(JSON.parse(raw));
  } catch {
    removeLocal(pieceId);
    return null;
  }
}

export function downloadJson(state: PieceState): void {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${state.pieceId.replace(/[^\w.-]+/g, "_")}-sync.json`;
  a.click();
  URL.revokeObjectURL(url);
}
