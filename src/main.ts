import { mergeLockedBars, mixDown, loopBpm, recordingBpm, MAX_DURATION_SEC } from "./align-core";
import {
  ALIGNMENT_CACHE_VERSION,
  alignmentCacheKey,
  hashBytes,
  loadAlignment,
  MAX_AUDIO_BYTES,
  MAX_SCORE_BYTES,
  saveAlignment,
  TUNING_OFFSET,
} from "./cache";
import { loadCachedAsset, saveCachedAsset } from "./assets";
import { defaultRepeatPlan, musicXmlFromBlob, musicXmlFromBytes, parseMusicXml, unrollScore } from "./musicxml";
import { PracticePlayer } from "./player";
import { ScoreView } from "./score-view";
import { downloadJson, loadPiece, parsePieceState, savePiece } from "./storage";
import type {
  AlignError,
  AlignResult,
  BarTiming,
  CountInMode,
  PieceState,
  PracticeSection,
  ScoreModel,
  UnrolledScore,
} from "./types";

const MOZART_ID = "demo-mozart-k545";
const SCALE_ID = "demo-c-major-scale";
const CONFIDENCE_FLAG = 0.55;
const MAX_IMPORT_BYTES = 1_000_000;

const statusEl = document.querySelector("#status") as HTMLParagraphElement;
const pieceTitle = document.querySelector("#piece-title") as HTMLParagraphElement;
const passReadout = document.querySelector("#pass-readout") as HTMLParagraphElement;
const scoreEl = document.querySelector("#score") as HTMLDivElement;
const wrapEl = document.querySelector("#score-wrap") as HTMLDivElement;
const innerEl = document.querySelector("#score-inner") as HTMLDivElement;
const overlayEl = document.querySelector("#score-overlay") as HTMLDivElement;
const playBtn = document.querySelector("#play") as HTMLButtonElement;
const stopBtn = document.querySelector("#stop") as HTMLButtonElement;
const loopEnabled = document.querySelector("#loop-enabled") as HTMLInputElement;
const loopStartInput = document.querySelector("#loop-start") as HTMLSelectElement;
const loopEndInput = document.querySelector("#loop-end") as HTMLSelectElement;
const countInModeInput = document.querySelector("#count-in-mode") as HTMLSelectElement;
const countReadout = document.querySelector("#count-readout") as HTMLParagraphElement;
const sectionList = document.querySelector("#section-list") as HTMLDivElement;
const sectionForm = document.querySelector("#section-form") as HTMLFormElement;
const sectionNameInput = document.querySelector("#section-name") as HTMLInputElement;
const sectionStartInput = document.querySelector("#section-start") as HTMLSelectElement;
const sectionEndInput = document.querySelector("#section-end") as HTMLSelectElement;
const targetBpmInput = document.querySelector("#target-bpm") as HTMLInputElement;
const speedPctInput = document.querySelector("#speed-pct") as HTMLInputElement;
const bpmReadout = document.querySelector("#bpm-readout") as HTMLParagraphElement;
const timeReadout = document.querySelector("#time-readout") as HTMLParagraphElement;
const tableBody = document.querySelector("#bar-table tbody") as HTMLTableSectionElement;
const scoreFile = document.querySelector("#score-file") as HTMLInputElement;
const audioFile = document.querySelector("#audio-file") as HTMLInputElement;
const importSync = document.querySelector("#import-sync") as HTMLInputElement;
const tapModeBtn = document.querySelector("#tap-mode") as HTMLButtonElement;
const pieceSelect = document.querySelector("#piece-select") as HTMLSelectElement;
const repeatPlanEl = document.querySelector("#repeat-plan") as HTMLDivElement;

let bars: BarTiming[] = [];

function setStatus(text: string): void {
  if (statusEl) statusEl.textContent = text;
}

function formatSeconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(2)} s`;
}

function readyStatus(text: string): string {
  return loadTimingNote ? `${text} ${loadTimingNote}` : text;
}

function reportStartupProblem(message: string): void {
  const status = statusEl?.textContent ?? "";
  if (!bars.length || /Loading|Aligning|Decoding|Drawing/i.test(status)) {
    setStatus(message || "Could not start the practice app. Reload the page.");
  }
}

window.addEventListener("error", (event) => {
  reportStartupProblem(event.message || "Could not start the practice app. Reload the page.");
});
window.addEventListener("unhandledrejection", (event) => {
  event.preventDefault();
  const reason = event.reason instanceof Error ? event.reason.message : "Could not start the practice app. Reload the page.";
  reportStartupProblem(reason);
});

let scoreView: ScoreView;
let player: PracticePlayer;
let worker: Worker;
let startupReady = false;
try {
  scoreView = new ScoreView(scoreEl, wrapEl, innerEl, overlayEl);
  player = new PracticePlayer();
  worker = new Worker(new URL("./align.worker.ts", import.meta.url), { type: "module" });
  startupReady = true;
} catch (error) {
  const message = error instanceof Error ? error.message : "Could not start the practice app. Reload the page.";
  setStatus(message);
  scoreView = null as unknown as ScoreView;
  player = null as unknown as PracticePlayer;
  worker = null as unknown as Worker;
}
const renderedScores = new Map<string, ScoreView>();
const sessionPieces = new Map<string, SessionPiece>();

let writtenScore: ScoreModel | null = null;
let scoreModel: UnrolledScore | null = null;
let scoreXml = "";
let audioBuffer: AudioBuffer | null = null;
let audioBytes: ArrayBuffer | null = null;
let sections: PracticeSection[] = [];
let sectionsCustom = false;
let pieceId = MOZART_ID;
let scoreName = "mozart-k545.mxl";
let audioName = "mozart-k545.mp3";
let repeatPlan: Record<string, boolean> = {};
let tapMode = false;
let tapIndex = 0;
let aligning = false;
let persistTimer = 0;
let lastOnsets: number[] = [];
let lastAlignMs = 0;
let followScore = false;
let scoreHash = "";
let audioHash = "";
let loadGeneration = 0;
let loadTimingNote = "";
let tablePass = 1;
let loopPass = 1;

interface SessionPiece {
  pieceId: string;
  scoreName: string;
  audioName: string;
  xml: string;
  scoreHash: string;
  audioHash: string;
  writtenScore: ScoreModel;
  audioBuffer: AudioBuffer;
  audioBytes: ArrayBuffer;
  alignments: Map<string, { bars: BarTiming[]; onsets: number[]; alignMs: number }>;
}

function readLoopIndex(value: string, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(max, Math.trunc(n)));
}

function writtenBarCount(): number {
  return writtenScore?.bars.length ?? 0;
}

function writtenBarLabel(measureIndex: number): string {
  const bar = writtenScore?.bars[measureIndex];
  return bar ? `Bar ${bar.number}` : `Bar ${measureIndex + 1}`;
}

function hasRepeatedPasses(): boolean {
  return bars.some((bar) => bar.pass > 1);
}

function playbackPass(): number {
  if (!bars.length) return 1;
  if (player.isPlaying || player.recordingTime() > 0.001) {
    return bars[activeBarIndex(player.recordingTime())]?.pass ?? 1;
  }
  return loopPass || 1;
}

function occurrenceForWrittenBar(measureIndex: number, pass = playbackPass()): number {
  const exact = occurrenceIndex(measureIndex, pass);
  if (exact >= 0) return exact;
  const first = occurrenceIndex(measureIndex, 1);
  return first >= 0 ? first : 0;
}

function displayOccurrenceIndexes(pass = tablePass): number[] {
  const count = writtenBarCount();
  const indexes: number[] = [];
  for (let measureIndex = 0; measureIndex < count; measureIndex++) {
    indexes.push(occurrenceForWrittenBar(measureIndex, pass));
  }
  return indexes;
}

function currentLoopMeasures(): { start: number; end: number } {
  const max = Math.max(0, writtenBarCount() - 1);
  const start = readLoopIndex(loopStartInput.value, max);
  const end = readLoopIndex(loopEndInput.value, max);
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

function currentLoopBars(): { start: number; end: number } {
  const { start, end } = currentLoopMeasures();
  const pass = loopEnabled.checked || player.isPlaying ? playbackPass() : loopPass;
  return {
    start: occurrenceForWrittenBar(start, pass),
    end: occurrenceForWrittenBar(end, pass),
  };
}

function applyLoopToPlayer(): void {
  const { start, end } = currentLoopBars();
  const startBar = bars[start];
  const endBar = bars[end];
  if (!startBar || !endBar) {
    player.setLoop({ enabled: false, start: 0, end: 0 });
    scoreView.setLoop([], false);
    return;
  }
  player.setLoop({
    enabled: loopEnabled.checked,
    start: startBar.start,
    end: endBar.end,
  });
  const { start: startMeasure, end: endMeasure } = currentLoopMeasures();
  const measures: number[] = [];
  for (let measure = startMeasure; measure <= endMeasure; measure++) measures.push(measure);
  scoreView.setLoop(measures, loopEnabled.checked);
}

function onLoopBoundsChange(): void {
  loopPass = playbackPass();
  applyLoopToPlayer();
  if (loopEnabled.checked) {
    syncSpeedFromBpm();
  } else if (scoreModel && bars.length) {
    bpmReadout.textContent = `Recording BPM ${localBpm().toFixed(1)}`;
  }
  persistSoon();
}

function localBpm(): number {
  if (!scoreModel || !bars.length) return 100;
  const { start, end } = currentLoopBars();
  if (loopEnabled.checked) return loopBpm(scoreModel, bars, start, end);
  return recordingBpm(scoreModel, bars);
}

function playbackSpeed(raw: number): number {
  const speed = Math.max(0.25, Math.min(2, raw));
  return Math.round(speed * 100) === 100 ? 1 : speed;
}

let speedApplyTimer = 0;

function applyPlaybackSpeed(speed: number): void {
  void player.setSpeed(speed).catch(() => undefined);
}

function syncSpeedFromBpm(): void {
  const rec = localBpm();
  const target = Number(targetBpmInput.value) || rec;
  const speed = playbackSpeed(rec > 0 ? target / rec : 1);
  speedPctInput.value = String(Math.round(speed * 100));
  applyPlaybackSpeed(speed);
  bpmReadout.textContent = `Recording BPM ${rec.toFixed(1)}`;
  syncPlayerCountIn();
}

function syncBpmFromSpeed(): void {
  const rec = localBpm();
  const pct = Number(speedPctInput.value) || 100;
  const speed = playbackSpeed(pct / 100);
  targetBpmInput.value = String(Math.round(rec * speed));
  applyPlaybackSpeed(speed);
  bpmReadout.textContent = `Recording BPM ${rec.toFixed(1)}`;
  syncPlayerCountIn();
}

function queueSpeedFromBpm(): void {
  window.clearTimeout(speedApplyTimer);
  speedApplyTimer = window.setTimeout(() => {
    syncSpeedFromBpm();
    persistSoon();
  }, 120);
}

function queueSpeedFromPct(): void {
  window.clearTimeout(speedApplyTimer);
  speedApplyTimer = window.setTimeout(() => {
    syncBpmFromSpeed();
    persistSoon();
  }, 120);
}

function persistSoon(): void {
  window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    void savePiece(currentState());
  }, 150);
}

function currentState(): PieceState {
  const { start, end } = currentLoopBars();
  return {
    version: 1,
    pieceId,
    scoreName,
    audioName,
    bars,
    loop: { enabled: loopEnabled.checked, startBar: start, endBar: end },
    targetBpm: Number(targetBpmInput.value) || 100,
    speed: (Number(speedPctInput.value) || 100) / 100,
    countIn: currentCountInMode() !== "off",
    countInMode: currentCountInMode(),
    sections: sections.map((section) => ({ ...section })),
    sectionsCustom,
    repeatPlan,
  };
}

function currentCountInMode(): CountInMode {
  const value = countInModeInput.value;
  return value === "start" || value === "loop" ? value : "off";
}

function countInBeatsForPlay(from = player.recordingTime()): number {
  const index = loopEnabled.checked ? currentLoopBars().start : activeBarIndex(from);
  return scoreModel?.bars[index]?.beats ?? 4;
}

function syncPlayerCountIn(): void {
  player.setCountIn(currentCountInMode(), countInBeatsForPlay(), Number(targetBpmInput.value) || 100);
}

function showCountIn(beat: number, total: number): void {
  if (beat > 0) {
    countReadout.textContent = `Count-in ${beat} / ${total}`;
    countReadout.classList.add("counting");
    passReadout.textContent = `Count-in ${beat} / ${total}`;
    return;
  }
  countReadout.textContent = "Count-in —";
  countReadout.classList.remove("counting");
}

function fillWrittenBarSelect(select: HTMLSelectElement, selected: string, fallback: number): void {
  const count = writtenBarCount();
  select.replaceChildren();
  for (let measureIndex = 0; measureIndex < count; measureIndex++) {
    const option = document.createElement("option");
    option.value = String(measureIndex);
    option.textContent = writtenBarLabel(measureIndex);
    select.appendChild(option);
  }
  if (count) {
    select.value = selected && Number(selected) < count ? selected : String(Math.max(0, Math.min(count - 1, fallback)));
  }
}

function fillLoopSelects(): void {
  const startValue = loopStartInput.value;
  const endValue = loopEndInput.value;
  fillWrittenBarSelect(loopStartInput, startValue, 0);
  fillWrittenBarSelect(loopEndInput, endValue, Math.max(0, writtenBarCount() - 1));
  fillSectionSelects();
}

function fillSectionSelects(): void {
  const startValue = sectionStartInput.value;
  const endValue = sectionEndInput.value;
  fillWrittenBarSelect(sectionStartInput, startValue, 0);
  fillWrittenBarSelect(sectionEndInput, endValue, Math.min(1, Math.max(0, writtenBarCount() - 1)));
}

function occurrenceIndex(measureIndex: number, pass: number): number {
  const exact = bars.findIndex((bar) => bar.measureIndex === measureIndex && bar.pass === pass);
  if (exact >= 0) return exact;
  return bars.findIndex((bar) => bar.measureIndex === measureIndex);
}

function defaultMozartSections(): PracticeSection[] {
  const ranges: Array<[string, number, number]> = [
    ["Exposition", 0, 27],
    ["Development", 28, 40],
    ["Recapitulation", 41, 72],
  ];
  return ranges
    .filter(([, startMeasure, endMeasure]) => occurrenceIndex(startMeasure, 1) >= 0 && occurrenceIndex(endMeasure, 1) >= 0)
    .map(([name, startMeasure, endMeasure]) => ({
      id: name.toLowerCase(),
      name,
      startMeasure,
      startPass: 1,
      endMeasure,
      endPass: 1,
    }));
}

function ensureDefaultSections(): void {
  if (sectionsCustom) return;
  sections = pieceId === MOZART_ID ? defaultMozartSections() : [];
}

function renderSections(): void {
  sectionList.replaceChildren();
  if (!sections.length) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = "No sections yet. Add one from the bar list.";
    sectionList.appendChild(empty);
    return;
  }
  for (const section of sections) {
    const row = document.createElement("div");
    row.className = "section-row";
    row.dataset.section = section.id;
    const name = document.createElement("input");
    name.className = "section-name";
    name.value = section.name;
    name.maxLength = 60;
    name.addEventListener("change", () => {
      section.name = name.value.trim() || section.name;
      sectionsCustom = true;
      persistSoon();
      renderSections();
    });
    const jump = document.createElement("button");
    jump.type = "button";
    jump.textContent = "Jump";
    jump.addEventListener("click", () => jumpToSection(section, false));
    const loop = document.createElement("button");
    loop.type = "button";
    loop.textContent = "Loop";
    loop.addEventListener("click", () => jumpToSection(section, true));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Delete";
    remove.addEventListener("click", () => {
      sections = sections.filter((item) => item.id !== section.id);
      sectionsCustom = true;
      persistSoon();
      renderSections();
    });
    row.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      if (target.closest("button, input")) return;
      jumpToSection(section, false);
    });
    name.addEventListener("click", (event) => event.stopPropagation());
    row.append(name, jump, loop, remove);
    sectionList.appendChild(row);
  }
}

function jumpToSection(section: PracticeSection, loop: boolean): void {
  const pass = playbackPass();
  loopPass = pass;
  const startMeasure = Math.min(section.startMeasure, section.endMeasure);
  const endMeasure = Math.max(section.startMeasure, section.endMeasure);
  const from = occurrenceForWrittenBar(startMeasure, pass);
  loopStartInput.value = String(startMeasure);
  loopEndInput.value = String(endMeasure);
  loopEnabled.checked = loop;
  applyLoopToPlayer();
  persistSoon();
  jumpToOccurrence(from);
}

function applyState(state: PieceState): void {
  if (state.repeatPlan && Object.keys(state.repeatPlan).length) {
    repeatPlan = { ...repeatPlan, ...state.repeatPlan };
    rebuildUnrolled();
    renderRepeatPlan();
  }
  if (state.bars?.length === scoreModel?.bars.length) bars = state.bars.map((b, index) => ({ ...b, index }));
  loopEnabled.checked = !!state.loop?.enabled;
  fillLoopSelects();
  const savedStart = bars[state.loop?.startBar ?? 0];
  const savedEnd = bars[state.loop?.endBar ?? Math.max(0, bars.length - 1)];
  loopPass = savedStart?.pass ?? 1;
  loopStartInput.value = String(savedStart?.measureIndex ?? 0);
  loopEndInput.value = String(savedEnd?.measureIndex ?? Math.max(0, writtenBarCount() - 1));
  if (state.targetBpm) targetBpmInput.value = String(Math.round(state.targetBpm));
  if (state.speed) speedPctInput.value = String(Math.round(state.speed * 100));
  countInModeInput.value = state.countInMode ?? (state.countIn ? "start" : "off");
  if (state.sectionsCustom) {
    sections = state.sections.map((section) => ({ ...section }));
    sectionsCustom = true;
  } else {
    ensureDefaultSections();
  }
  renderTable();
  renderSections();
  applyLoopToPlayer();
  syncSpeedFromBpm();
  syncPlayerCountIn();
}

function renderRepeatPlan(): void {
  repeatPlanEl.replaceChildren();
  const repeats = writtenScore?.repeats ?? [];
  repeatPlanEl.hidden = repeats.length === 0;
  for (const section of repeats) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = repeatPlan[section.id] !== false;
    input.addEventListener("change", () => {
      repeatPlan[section.id] = input.checked;
      rebuildUnrolled();
      bars = [];
      void alignAndShow(false);
    });
    label.append(input, document.createTextNode(` ${section.label}`));
    repeatPlanEl.appendChild(label);
  }
}

function rebuildUnrolled(): void {
  if (!writtenScore) return;
  scoreModel = unrollScore(writtenScore, repeatPlan);
}

function syncPassToggle(): void {
  const wrap = document.querySelector("#bar-pass-wrap") as HTMLLabelElement | null;
  const input = document.querySelector("#bar-pass") as HTMLInputElement | null;
  if (!wrap || !input) return;
  const repeated = hasRepeatedPasses();
  wrap.hidden = !repeated;
  if (!repeated) tablePass = 1;
  input.checked = tablePass > 1;
}

function renderTable(): void {
  tableBody.replaceChildren();
  syncPassToggle();
  for (const index of displayOccurrenceIndexes()) {
    const bar = bars[index];
    if (!bar) continue;
    const tr = document.createElement("tr");
    const flagged = bar.confidence < CONFIDENCE_FLAG;

    const occ = document.createElement("td");
    const jump = document.createElement("button");
    jump.type = "button";
    jump.textContent = writtenBarLabel(bar.measureIndex);
    jump.addEventListener("click", () => jumpToOccurrence(index));
    occ.appendChild(jump);

    const startTd = document.createElement("td");
    const startInput = document.createElement("input");
    startInput.type = "number";
    startInput.min = "0";
    startInput.step = "0.01";
    startInput.value = bar.start.toFixed(3);
    startInput.dataset.start = String(index);
    startTd.appendChild(startInput);

    const endTd = document.createElement("td");
    endTd.textContent = bar.end.toFixed(3);

    const confTd = document.createElement("td");
    if (flagged) confTd.className = "flagged";
    confTd.textContent = `${bar.confidence.toFixed(2)}${flagged ? " · review" : ""}`;

    const lockTd = document.createElement("td");
    const lock = document.createElement("input");
    lock.type = "checkbox";
    lock.checked = bar.locked;
    lock.dataset.lock = String(index);
    lockTd.appendChild(lock);

    const nudgeTd = document.createElement("td");
    nudgeTd.className = "nudge";
    for (const [label, delta] of [
      ["-50ms", "-0.05"],
      ["-10ms", "-0.01"],
      ["+10ms", "0.01"],
      ["+50ms", "0.05"],
    ] as const) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.nudge = String(index);
      button.dataset.delta = delta;
      button.textContent = label;
      nudgeTd.appendChild(button);
    }

    const setTd = document.createElement("td");
    const setBtn = document.createElement("button");
    setBtn.type = "button";
    setBtn.dataset.set = String(index);
    setBtn.textContent = "Set to playhead";
    setTd.appendChild(setBtn);

    tr.append(occ, startTd, endTd, confTd, lockTd, nudgeTd, setTd);
    tableBody.appendChild(tr);
  }
  scoreView.setFlagged(bars.filter((b) => b.confidence < CONFIDENCE_FLAG).map((b) => b.measureIndex));
  fillLoopSelects();
}

function clampBarStarts(): void {
  if (!bars.length) return;
  const duration = player.duration || bars[bars.length - 1].end;
  bars[0].start = Math.max(0, Math.min(duration - 0.05, bars[0].start));
  for (let i = 1; i < bars.length; i++) {
    bars[i].start = Math.max(bars[i - 1].start + 0.04, Math.min(duration - 0.02, bars[i].start));
  }
  for (let i = 0; i < bars.length; i++) {
    bars[i].end = i + 1 < bars.length ? bars[i + 1].start : duration;
  }
}

function updateBarStart(index: number, start: number, lock = true): void {
  if (!bars[index]) return;
  bars[index].start = start;
  if (lock) bars[index].locked = true;
  clampBarStarts();
  renderTable();
  applyLoopToPlayer();
  persistSoon();
}

function activeBarIndex(time: number): number {
  if (!bars.length) return 0;
  let idx = 0;
  for (let i = 0; i < bars.length; i++) {
    if (time + 0.0001 >= bars[i].start) idx = i;
  }
  return idx;
}

function occurrenceForMeasure(measureIndex: number): number {
  const matches = bars
    .map((bar, index) => ({ bar, index }))
    .filter((item) => item.bar.measureIndex === measureIndex);
  if (!matches.length) return 0;
  const now = player.recordingTime();
  let best = matches[0];
  let bestDist = Math.abs(best.bar.start - now);
  for (const item of matches) {
    const dist = Math.abs(item.bar.start - now);
    if (dist < bestDist) {
      best = item;
      bestDist = dist;
    }
  }
  return best.index;
}

function jumpToOccurrence(index: number): void {
  if (!bars[index]) return;
  loopPass = bars[index].pass;
  const { start, end } = currentLoopMeasures();
  const measure = bars[index].measureIndex;
  if (loopEnabled.checked && (measure < start || measure > end)) loopEnabled.checked = false;
  applyLoopToPlayer();
  followScore = true;
  player.seek(bars[index].start);
  syncPlayerCountIn();
  void player.play(bars[index].start);
  playBtn.textContent = "Pause";
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function decodeAudio(data: ArrayBuffer): Promise<AudioBuffer> {
  if (data.byteLength > MAX_AUDIO_BYTES) {
    throw new Error("Recording file is too large. Use an MP3 under 50 MB.");
  }
  void player.resumeContext().catch(() => undefined);
  const buffer = await withTimeout(
    player.ctx.decodeAudioData(data.slice(0)),
    20000,
    "Audio decoding timed out.",
  );
  if (buffer.duration > MAX_DURATION_SEC) {
    throw new Error("Recording is longer than 20 minutes.");
  }
  return buffer;
}

function currentAlignmentKey(): string {
  return alignmentCacheKey(pieceId, scoreHash, audioHash, repeatPlan, TUNING_OFFSET);
}

async function rememberAlignment(nextBars: BarTiming[], onsets: number[], alignMs: number): Promise<void> {
  const key = currentAlignmentKey();
  const cached = {
    bars: nextBars.map((bar) => ({ ...bar })),
    onsets: [...onsets],
    alignMs,
  };
  const session = sessionPieces.get(pieceId);
  session?.alignments.set(key, cached);
  await saveAlignment({
    version: ALIGNMENT_CACHE_VERSION,
    key,
    pieceId,
    scoreHash,
    audioHash,
    repeatPlanKey: key,
    tuningOffset: TUNING_OFFSET,
    bars: cached.bars,
    onsets: cached.onsets,
    alignMs,
  });
}

async function cachedAlignment(): Promise<{ bars: BarTiming[]; onsets: number[]; alignMs: number } | null> {
  const key = currentAlignmentKey();
  const memory = sessionPieces.get(pieceId)?.alignments.get(key);
  if (memory && memory.bars.length === scoreModel?.bars.length) return memory;
  const stored = await loadAlignment(key);
  if (!stored || stored.bars.length !== scoreModel?.bars.length) return null;
  const restored = { bars: stored.bars, onsets: stored.onsets, alignMs: stored.alignMs };
  sessionPieces.get(pieceId)?.alignments.set(key, restored);
  return restored;
}

function runAlignment(): Promise<BarTiming[]> {
  if (!audioBuffer || !scoreModel) return Promise.resolve(bars);
  aligning = true;
  setStatus("Aligning recording to the score…");
  const samples = mixDown(audioBuffer);
  const hopSec = player.duration > 40 ? 0.1 : 0.05;
  const audioKey = audioHash || pieceId;
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      window.clearTimeout(timer);
    };
    const finish = (error: Error | null, nextBars?: BarTiming[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      aligning = false;
      if (error) reject(error);
      else resolve(nextBars ?? bars);
    };
    const onMessage = (event: MessageEvent<AlignResult | AlignError>) => {
      if (event.data.type === "error") {
        finish(new Error(event.data.message));
        return;
      }
      lastOnsets = event.data.onsets;
      lastAlignMs = event.data.elapsedMs;
      finish(null, event.data.bars);
    };
    const onError = () => {
      finish(new Error("Alignment worker failed."));
    };
    const timer = window.setTimeout(() => {
      finish(new Error("Alignment timed out."));
    }, 45000);
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    try {
      worker.postMessage(
        {
          type: "align",
          sampleRate: audioBuffer!.sampleRate,
          samples,
          score: scoreModel,
          hopSec,
          audioKey,
        },
        [samples.buffer],
      );
    } catch (error) {
      finish(error instanceof Error ? error : new Error("Alignment failed."));
    }
  });
}

function applyAlignedBars(nextBars: BarTiming[], onsets: number[], alignMs: number, restored: boolean): void {
  bars = nextBars.map((bar, index) => ({ ...bar, index }));
  lastOnsets = onsets;
  lastAlignMs = alignMs;
  clampBarStarts();
  renderTable();
  applyLoopToPlayer();
  ensureDefaultSections();
  renderSections();
  const rec = recordingBpm(scoreModel!, bars);
  bpmReadout.textContent = `Recording BPM ${rec.toFixed(1)}`;
  if (restored) {
    setStatus(readyStatus("Restored saved sync for this piece."));
  } else {
    setStatus(readyStatus(`Aligned in ${(alignMs / 1000).toFixed(1)} s. Click a bar to jump, or drag to loop.`));
  }
}

async function alignAndShow(keepLocks: boolean): Promise<void> {
  try {
    if (!keepLocks) {
      const cached = await cachedAlignment();
      if (cached) {
        applyAlignedBars(cached.bars, cached.onsets, cached.alignMs, true);
        persistSoon();
        return;
      }
    }
    const proposed = await runAlignment();
    bars = keepLocks ? mergeLockedBars(proposed, bars) : proposed;
    clampBarStarts();
    renderTable();
    applyLoopToPlayer();
    ensureDefaultSections();
    renderSections();
    const rec = recordingBpm(scoreModel!, bars);
    bpmReadout.textContent = `Recording BPM ${rec.toFixed(1)}`;
    if (!keepLocks) {
      targetBpmInput.value = String(Math.round(rec));
      speedPctInput.value = "100";
      await player.setSpeed(1);
    } else {
      syncSpeedFromBpm();
    }
    await rememberAlignment(proposed, lastOnsets, lastAlignMs);
    setStatus(readyStatus(`Aligned in ${(lastAlignMs / 1000).toFixed(1)} s. Click a bar to jump, or drag to loop.`));
    void savePiece(currentState());
  } catch (error) {
    const message = error instanceof Error ? error.message : "Alignment failed.";
    setStatus(message);
  }
}

function bindScoreView(view: ScoreView): void {
  scoreView = view;
  scoreView.onBarClick = (measureIndex) => {
    jumpToOccurrence(occurrenceForMeasure(measureIndex));
  };
  scoreView.onLoopSelect = (startMeasure, endMeasure) => {
    const start = occurrenceForMeasure(startMeasure);
    const end = occurrenceForMeasure(endMeasure);
    loopStartInput.value = String(Math.min(start, end));
    loopEndInput.value = String(Math.max(start, end));
    loopEnabled.checked = true;
    applyLoopToPlayer();
    persistSoon();
  };
}

function createScoreHost(): { inner: HTMLDivElement; score: HTMLDivElement; overlay: HTMLDivElement } {
  const inner = document.createElement("div");
  inner.className = "score-inner";
  const score = document.createElement("div");
  score.className = "score-sheet";
  const overlay = document.createElement("div");
  overlay.className = "score-overlay";
  overlay.setAttribute("aria-hidden", "true");
  inner.append(score, overlay);
  return { inner, score, overlay };
}

async function showScore(xml: string, renderKey: string): Promise<void> {
  const cached = renderedScores.get(renderKey);
  if (cached) {
    wrapEl.replaceChildren(cached.host);
    bindScoreView(cached);
    cached.show();
    return;
  }
  const host = renderedScores.size === 0 && innerEl.isConnected ? { inner: innerEl, score: scoreEl, overlay: overlayEl } : createScoreHost();
  wrapEl.replaceChildren(host.inner);
  const view = renderedScores.size === 0 && scoreView.host === host.inner ? scoreView : new ScoreView(host.score, wrapEl, host.inner, host.overlay);
  bindScoreView(view);
  await withTimeout(view.load(xml), 20000, "Score drawing timed out.");
  renderedScores.set(renderKey, view);
}

async function loadScoreXml(xml: string): Promise<void> {
  scoreXml = xml;
  writtenScore = parseMusicXml(xml);
  if (!Object.keys(repeatPlan).length) repeatPlan = defaultRepeatPlan(writtenScore, pieceId);
  rebuildUnrolled();
  pieceTitle.textContent = writtenScore.title;
  renderRepeatPlan();
  await showScore(xml, scoreHash || xml.slice(0, 64));
}

async function loadAudioBuffer(buffer: AudioBuffer, bytes: ArrayBuffer): Promise<void> {
  audioBuffer = buffer;
  audioBytes = bytes.slice(0);
  await player.setBuffer(buffer);
}

function rememberSessionPiece(buffer: AudioBuffer): void {
  if (!writtenScore || !audioBytes) return;
  const existing = sessionPieces.get(pieceId);
  sessionPieces.set(pieceId, {
    pieceId,
    scoreName,
    audioName,
    xml: scoreXml,
    scoreHash,
    audioHash,
    writtenScore,
    audioBuffer: buffer,
    audioBytes: audioBytes.slice(0),
    alignments: existing?.alignments ?? new Map(),
  });
}

async function restoreOrAlign(saved: PieceState | null): Promise<void> {
  if (saved?.repeatPlan && Object.keys(saved.repeatPlan).length) {
    repeatPlan = { ...repeatPlan, ...saved.repeatPlan };
    rebuildUnrolled();
    renderRepeatPlan();
  }
  if (saved && saved.bars.length === scoreModel?.bars.length) {
    applyState(saved);
    setStatus(readyStatus("Restored saved sync for this piece."));
    void savePiece(currentState());
    return;
  }
  const cached = await cachedAlignment();
  if (cached) {
    applyAlignedBars(cached.bars, cached.onsets, cached.alignMs, true);
    const rec = recordingBpm(scoreModel!, bars);
    targetBpmInput.value = String(Math.round(rec));
    speedPctInput.value = "100";
    await player.setSpeed(1);
    void savePiece(currentState());
    return;
  }
  const bundled = await loadBundledAlignment();
  if (bundled) {
    applyAlignedBars(bundled.bars, bundled.onsets, bundled.alignMs, true);
    const rec = recordingBpm(scoreModel!, bars);
    targetBpmInput.value = String(Math.round(rec));
    speedPctInput.value = "100";
    await player.setSpeed(1);
    void rememberAlignment(bundled.bars, bundled.onsets, bundled.alignMs);
    void savePiece(currentState());
    setStatus(readyStatus("Ready. Click a bar to jump, or drag to loop."));
    return;
  }
  setStatus("Aligning recording to the score…");
  await alignAndShow(false);
}

function defaultRepeatsEnabled(): boolean {
  if (!writtenScore) return false;
  return writtenScore.repeats.every((section) => repeatPlan[section.id] !== false);
}

async function loadBundledAlignment(): Promise<{ bars: BarTiming[]; onsets: number[]; alignMs: number } | null> {
  if (pieceId !== MOZART_ID && pieceId !== SCALE_ID) return null;
  if (!defaultRepeatsEnabled() || !scoreModel) return null;
  const file = pieceId === MOZART_ID ? "mozart-k545.align.json" : "c-major-scale.align.json";
  try {
    const response = await fetchDemo(file);
    const raw = (await response.json()) as {
      pieceId?: string;
      scoreHash?: string;
      audioHash?: string;
      bars?: BarTiming[];
      onsets?: number[];
      alignMs?: number;
    };
    if (raw.pieceId !== pieceId || !Array.isArray(raw.bars) || raw.bars.length !== scoreModel.bars.length) return null;
    if (raw.scoreHash && raw.scoreHash !== scoreHash) return null;
    if (raw.audioHash && raw.audioHash !== audioHash) return null;
    const barsOk = raw.bars.every((bar) => Number.isFinite(bar.start) && Number.isFinite(bar.end));
    if (!barsOk) return null;
    return {
      bars: raw.bars.map((bar, index) => ({ ...bar, index })),
      onsets: Array.isArray(raw.onsets) ? raw.onsets.filter((value) => Number.isFinite(value)) : [],
      alignMs: Number.isFinite(raw.alignMs) ? Number(raw.alignMs) : 0,
    };
  } catch {
    return null;
  }
}

async function loadBuiltIn(kind: "mozart" | "scale"): Promise<void> {
  if (!startupReady) {
    setStatus("Could not start the practice app. Reload the page.");
    return;
  }
  try {
    await loadBuiltInUnsafe(kind);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not load this piece.";
    setStatus(message);
  }
}

interface LoadedDemoAsset {
  bytes: ArrayBuffer;
  source: "cache" | "network" | "memory";
  ms: number;
}

async function loadDemoBytes(
  piece: string,
  kind: "score" | "audio",
  name: string,
): Promise<LoadedDemoAsset> {
  const started = performance.now();
  const cached = await loadCachedAsset(piece, kind, name);
  if (cached) {
    return { bytes: cached.bytes, source: "cache", ms: performance.now() - started };
  }
  const response = await fetchDemo(name);
  const bytes = await response.arrayBuffer();
  await saveCachedAsset(piece, kind, name, bytes);
  return { bytes, source: "network", ms: performance.now() - started };
}

async function fetchDemo(name: string): Promise<Response> {
  const url = `/demo/${name}`;
  const timeoutMs = name.endsWith(".mp3") ? 60000 : 20000;
  try {
    if (globalThis.caches) {
      const cache = await withTimeout(caches.open("music-practice-demo-v1"), 1500, "Demo cache timed out.");
      const hit = await withTimeout(cache.match(url), 1500, "Demo cache timed out.");
      if (hit) return hit;
      const response = await withTimeout(fetch(url), timeoutMs, "Timed out loading the built-in piece.");
      if (!response.ok) throw new Error("Could not load the built-in piece.");
      void cache.put(url, response.clone()).catch(() => undefined);
      return response;
    }
  } catch (error) {
    if (error instanceof Error && /Timed out loading|Could not load/.test(error.message)) throw error;
  }
  const response = await withTimeout(fetch(url), timeoutMs, "Timed out loading the built-in piece.");
  if (!response.ok) throw new Error("Could not load the built-in piece.");
  return response;
}

async function loadBuiltInUnsafe(kind: "mozart" | "scale"): Promise<void> {
  const generation = ++loadGeneration;
  player.stop();
  playBtn.textContent = "Play";
  followScore = false;
  repeatPlan = {};
  bars = [];
  sections = [];
  sectionsCustom = false;
  tablePass = 1;
  loopPass = 1;
  loopEnabled.checked = false;
  countReadout.textContent = "Count-in —";
  countReadout.classList.remove("counting");
  targetBpmInput.value = kind === "mozart" ? "132" : "100";
  speedPctInput.value = "100";
  player.resetSpeed();
  loadTimingNote = "";
  if (kind === "mozart") {
    setStatus("Loading score…");
    pieceId = MOZART_ID;
    scoreName = "mozart-k545.mxl";
    audioName = "mozart-k545.mp3";
    pieceSelect.value = "mozart";
  } else {
    setStatus("Loading score…");
    pieceId = SCALE_ID;
    scoreName = "c-major-scale.musicxml";
    audioName = "c-major-scale.mp3";
    pieceSelect.value = "scale";
  }

  const session = sessionPieces.get(pieceId);
  if (session) {
    const started = performance.now();
    scoreHash = session.scoreHash;
    audioHash = session.audioHash;
    scoreXml = session.xml;
    writtenScore = session.writtenScore;
    if (!Object.keys(repeatPlan).length) repeatPlan = defaultRepeatPlan(writtenScore, pieceId);
    rebuildUnrolled();
    pieceTitle.textContent = writtenScore.title;
    renderRepeatPlan();
    setStatus("Drawing score…");
    await showScore(session.xml, session.scoreHash);
    if (generation !== loadGeneration) return;
    await loadAudioBuffer(session.audioBuffer, session.audioBytes);
    if (generation !== loadGeneration) return;
    const elapsed = performance.now() - started;
    loadTimingNote = `Score from memory in ${formatSeconds(elapsed)}, recording from memory in ${formatSeconds(elapsed)}.`;
    setStatus("Loading saved sync…");
    await restoreOrAlign(await loadPiece(pieceId));
    return;
  }

  setStatus("Loading score and recording…");
  const scoreTask = loadDemoBytes(pieceId, "score", scoreName);
  const audioTask = loadDemoBytes(pieceId, "audio", audioName);
  const scoreAsset = await scoreTask;
  if (generation !== loadGeneration) return;
  const xml = await musicXmlFromBytes(scoreAsset.bytes, scoreName);
  if (generation !== loadGeneration) return;
  scoreHash = await hashBytes(xml);
  setStatus("Drawing score…");
  const drawTask = loadScoreXml(xml);
  void drawTask.catch(() => undefined);
  setStatus("Loading recording…");
  const audioAsset = await audioTask;
  if (generation !== loadGeneration) return;
  const audioData = audioAsset.bytes;
  audioHash = await hashBytes(audioData.slice(0));
  loadTimingNote = `Score from ${scoreAsset.source} in ${formatSeconds(scoreAsset.ms)}, recording from ${audioAsset.source} in ${formatSeconds(audioAsset.ms)}.`;
  setStatus("Decoding audio…");
  const decodePromise = decodeAudio(audioData);
  void decodePromise.catch(() => undefined);
  await drawTask;
  if (generation !== loadGeneration) return;
  setStatus("Decoding audio…");
  const buffer = await decodePromise;
  if (generation !== loadGeneration) return;
  await loadAudioBuffer(buffer, audioData);
  rememberSessionPiece(buffer);
  setStatus("Loading saved sync…");
  await restoreOrAlign(await loadPiece(pieceId));
}

async function maybeRealignAfterFiles(): Promise<void> {
  if (!writtenScore || !audioBuffer) return;
  await restoreOrAlign(await loadPiece(pieceId));
}

if (startupReady) bindScoreView(scoreView);

playBtn.addEventListener("click", () => {
  void togglePlay();
});
stopBtn.addEventListener("click", () => {
  if (!startupReady) return;
  player.stop();
  loopPass = 1;
  followScore = false;
  playBtn.textContent = "Play";
  if (loopEnabled.checked && bars.length) {
    const { start } = currentLoopBars();
    player.seek(bars[start].start);
  }
});

async function togglePlay(): Promise<void> {
  if (!startupReady) return;
  if (player.isPlaying) {
    player.pause();
    followScore = false;
    playBtn.textContent = "Play";
    return;
  }
  applyLoopToPlayer();
  followScore = true;
  let from = player.recordingTime();
  if (loopEnabled.checked && bars.length) {
    const { start, end } = currentLoopBars();
    if (from < bars[start].start || from >= bars[end].end) from = bars[start].start;
  }
  syncPlayerCountIn();
  try {
    await player.play(from);
    playBtn.textContent = "Pause";
  } catch (error) {
    playBtn.textContent = "Play";
    setStatus(error instanceof Error ? error.message : "Could not start playback.");
  }
}

if (startupReady) {
  player.onEnded = () => {
    playBtn.textContent = "Play";
    followScore = false;
    showCountIn(0, 0);
  };
  player.onCountIn = (beat, total) => showCountIn(beat, total);
}

loopEnabled.addEventListener("change", () => {
  if (loopEnabled.checked) loopPass = playbackPass();
  applyLoopToPlayer();
  syncSpeedFromBpm();
  persistSoon();
});
loopStartInput.addEventListener("change", () => {
  onLoopBoundsChange();
});
loopEndInput.addEventListener("change", () => {
  onLoopBoundsChange();
});
countInModeInput.addEventListener("change", () => {
  syncPlayerCountIn();
  persistSoon();
});
sectionForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!bars.length) return;
  const start = readLoopIndex(sectionStartInput.value, Math.max(0, writtenBarCount() - 1));
  const end = readLoopIndex(sectionEndInput.value, Math.max(0, writtenBarCount() - 1));
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  const pass = playbackPass();
  const name = sectionNameInput.value.trim() || `${writtenBarLabel(from)} – ${writtenBarLabel(to)}`;
  sections.push({
    id: `custom-${Date.now().toString(36)}`,
    name,
    startMeasure: from,
    startPass: pass,
    endMeasure: to,
    endPass: pass,
  });
  sectionsCustom = true;
  sectionNameInput.value = "";
  persistSoon();
  renderSections();
});
targetBpmInput.addEventListener("input", queueSpeedFromBpm);
targetBpmInput.addEventListener("change", () => {
  window.clearTimeout(speedApplyTimer);
  syncSpeedFromBpm();
  persistSoon();
});
speedPctInput.addEventListener("input", queueSpeedFromPct);
speedPctInput.addEventListener("change", () => {
  window.clearTimeout(speedApplyTimer);
  syncBpmFromSpeed();
  persistSoon();
});
for (const input of [targetBpmInput, speedPctInput]) {
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    window.clearTimeout(speedApplyTimer);
    if (input === targetBpmInput) syncSpeedFromBpm();
    else syncBpmFromSpeed();
    persistSoon();
  });
}

pieceSelect.addEventListener("change", () => {
  void loadBuiltIn(pieceSelect.value === "scale" ? "scale" : "mozart");
});
document.querySelector("#load-demo")?.addEventListener("click", () => {
  void loadBuiltIn(pieceSelect.value === "scale" ? "scale" : "mozart");
});
document.querySelector("#realign")?.addEventListener("click", () => {
  void alignAndShow(true);
});
document.querySelector("#export-sync")?.addEventListener("click", () => {
  downloadJson(currentState());
});
document.querySelector("#tap-mode")?.addEventListener("click", () => {
  tapMode = !tapMode;
  tapIndex = activeBarIndex(player.recordingTime());
  tapModeBtn.classList.toggle("tap-on", tapMode);
  tapModeBtn.textContent = tapMode ? "Tap mode on" : "Tap bar starts";
  setStatus(tapMode ? "Tap mode: press T on each downbeat." : "Tap mode off.");
});

function tapCurrent(): void {
  if (!tapMode || !bars.length) return;
  const pass = bars[tapIndex]?.pass ?? 1;
  if (pass !== tablePass && hasRepeatedPasses()) {
    tablePass = pass;
    renderTable();
  }
  updateBarStart(tapIndex, player.recordingTime(), true);
  tapIndex = Math.min(bars.length - 1, tapIndex + 1);
}

document.querySelector("#bar-pass")?.addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement;
  tablePass = input.checked ? 2 : 1;
  renderTable();
});

tableBody.addEventListener("change", (event) => {
  const target = event.target as HTMLInputElement;
  if (target.dataset.start) {
    updateBarStart(Number(target.dataset.start), Number(target.value), true);
  }
  if (target.dataset.lock) {
    const index = Number(target.dataset.lock);
    bars[index].locked = target.checked;
    persistSoon();
  }
});
tableBody.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  if (target.dataset.nudge) {
    const index = Number(target.dataset.nudge);
    updateBarStart(index, bars[index].start + Number(target.dataset.delta), true);
  }
  if (target.dataset.set) {
    updateBarStart(Number(target.dataset.set), player.recordingTime(), true);
  }
});

scoreFile.addEventListener("change", () => {
  const file = scoreFile.files?.[0];
  if (!file) return;
  void (async () => {
    if (file.size > MAX_SCORE_BYTES) {
      setStatus("Score file is too large. Use a MusicXML or MXL file under 8 MB.");
      return;
    }
    scoreName = file.name;
    pieceId = `${file.name}-${audioName}`;
    loadTimingNote = "";
    repeatPlan = {};
    sections = [];
    sectionsCustom = false;
    const xml = await musicXmlFromBlob(file, file.name);
    scoreHash = await hashBytes(xml);
    await loadScoreXml(xml);
    if (audioBuffer) rememberSessionPiece(audioBuffer);
    await maybeRealignAfterFiles();
  })().catch((error: unknown) => {
    setStatus(error instanceof Error ? error.message : "Could not load score.");
  });
});

audioFile.addEventListener("change", () => {
  const file = audioFile.files?.[0];
  if (!file) return;
  void (async () => {
    if (file.size > MAX_AUDIO_BYTES) {
      setStatus("Recording file is too large. Use an MP3 under 50 MB.");
      return;
    }
    audioName = file.name;
    pieceId = `${scoreName}-${file.name}-${file.size}`;
    loadTimingNote = "";
    sections = [];
    sectionsCustom = false;
    setStatus("Loading recording…");
    const data = await file.arrayBuffer();
    audioHash = await hashBytes(data.slice(0));
    const buffer = await decodeAudio(data);
    await loadAudioBuffer(buffer, data);
    rememberSessionPiece(buffer);
    await maybeRealignAfterFiles();
  })().catch((error: unknown) => {
    setStatus(error instanceof Error ? error.message : "Could not load recording.");
  });
});

importSync.addEventListener("change", () => {
  const file = importSync.files?.[0];
  if (!file) return;
  void (async () => {
    if (file.size > MAX_IMPORT_BYTES) {
      setStatus("Sync file is too large.");
      return;
    }
    const state = parsePieceState(JSON.parse(await file.text()));
    applyState(state);
    persistSoon();
    setStatus("Imported sync timings.");
  })().catch((error: unknown) => {
    setStatus(error instanceof Error ? error.message : "Could not import sync.");
  });
});

window.addEventListener("keydown", (event) => {
  if (event.code === "Space" && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLSelectElement)) {
    event.preventDefault();
    void togglePlay();
  }
  if (event.key === "t" || event.key === "T") tapCurrent();
});

function tick(): void {
  try {
    if (startupReady) {
      const t = player.recordingTime();
      timeReadout.textContent = `${t.toFixed(3)} s`;
      if (bars.length) {
        const index = activeBarIndex(t);
        const bar = bars[index];
        scoreView.setActive(bar.measureIndex, followScore && player.isPlaying);
        if (!player.isCountingIn) {
          passReadout.textContent =
            hasRepeatedPasses() && bar.pass > 1
              ? `${writtenBarLabel(bar.measureIndex)} · pass ${bar.pass}`
              : writtenBarLabel(bar.measureIndex);
        }
      }
    }
  } catch {
    /* keep the playback clock alive if a frame fails */
  }
  requestAnimationFrame(tick);
}

declare global {
  interface Window {
    __practice?: {
      getBars: () => BarTiming[];
      getStatus: () => string;
      isAligning: () => boolean;
      getScoreXml: () => string;
      barCount: () => number;
      getOnsets: () => number[];
      getAlignMs: () => number;
      getRepeatPlan: () => Record<string, boolean>;
      getOccurrenceCount: () => number;
      getWrittenBarCount: () => number;
      getTablePass: () => number;
      getLoopPass: () => number;
      getSections: () => PracticeSection[];
      getCountInMode: () => CountInMode;
      isCountingIn: () => boolean;
      getPlayback: () => {
        playing: boolean;
        speed: number;
        playbackRate: number;
        preservesPitch: boolean;
        time: number;
        countingIn: boolean;
      };
      getScroll: () => { scrollTop: number; clientHeight: number };
    };
  }
}

window.__practice = {
  getBars: () => bars,
  getStatus: () => statusEl.textContent ?? "",
  isAligning: () => aligning,
  getScoreXml: () => scoreXml,
  barCount: () => (startupReady ? scoreView.barCount() : 0),
  getOnsets: () => lastOnsets,
  getAlignMs: () => lastAlignMs,
  getRepeatPlan: () => repeatPlan,
  getOccurrenceCount: () => bars.length,
  getWrittenBarCount: () => writtenBarCount(),
  getTablePass: () => tablePass,
  getLoopPass: () => loopPass,
  getSections: () => sections.map((section) => ({ ...section })),
  getCountInMode: () => currentCountInMode(),
  isCountingIn: () => (startupReady ? player.isCountingIn : false),
  getPlayback: () => ({
    playing: startupReady ? player.isPlaying : false,
    speed: startupReady ? player.currentSpeed : 1,
    playbackRate: startupReady ? player.playbackRate : 1,
    preservesPitch: startupReady ? player.preservesPitch : false,
    time: startupReady ? player.recordingTime() : 0,
    countingIn: startupReady ? player.isCountingIn : false,
  }),
  getScroll: () => ({ scrollTop: wrapEl.scrollTop, clientHeight: wrapEl.clientHeight }),
};

window.setTimeout(() => {
  const status = statusEl?.textContent ?? "";
  if (!bars.length && /Loading|Aligning|Decoding|Drawing/i.test(status)) {
    setStatus("Loading is taking longer than expected. Reload the page, or pick the piece again.");
  }
}, 70000);

requestAnimationFrame(tick);
void loadBuiltIn("mozart");
