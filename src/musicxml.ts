import JSZip from "jszip";
import type { Occurrence, RepeatSection, ScoreBar, ScoreModel, ScoreNote, UnrolledScore } from "./types";

const STEP_TO_SEMITONE: Record<string, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

const MAX_XML_CHARS = 8_000_000;
const MAX_MEASURES = 800;

function textOf(el: Element | null | undefined, selector: string): string | undefined {
  return el?.querySelector(selector)?.textContent?.trim() || undefined;
}

function numOf(el: Element | null | undefined, selector: string, fallback: number): number {
  const raw = textOf(el, selector);
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function midiFromPitch(pitch: Element): number | null {
  const step = textOf(pitch, "step");
  const octave = numOf(pitch, "octave", NaN);
  if (!step || !Number.isFinite(octave) || STEP_TO_SEMITONE[step] === undefined) return null;
  const alter = numOf(pitch, "alter", 0);
  return (octave + 1) * 12 + STEP_TO_SEMITONE[step] + alter;
}

function beatUnitQuarters(beatUnit: string | undefined, dots: number): number {
  const base: Record<string, number> = {
    whole: 4,
    half: 2,
    quarter: 1,
    eighth: 0.5,
    "16th": 0.25,
  };
  let q = base[beatUnit ?? "quarter"] ?? 1;
  let add = q;
  for (let i = 0; i < dots; i++) {
    add /= 2;
    q += add;
  }
  return q;
}

function isDangerousUrl(value: string): boolean {
  return /^\s*(javascript|data|vbscript):/i.test(value);
}

export function sanitizeMusicXml(xml: string): string {
  if (xml.length > MAX_XML_CHARS) throw new Error("MusicXML file is too large.");
  const stripped = xml
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
    .replace(/<\?xml[\s\S]*?\?>/i, '<?xml version="1.0" encoding="UTF-8"?>');
  const doc = new DOMParser().parseFromString(stripped, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("Could not parse MusicXML.");

  const banned = new Set(["script", "iframe", "object", "embed", "foreignobject", "link"]);
  const walk = (node: Element) => {
    for (const child of [...node.children]) {
      if (banned.has(child.tagName.toLowerCase())) {
        child.remove();
        continue;
      }
      for (const attr of [...child.attributes]) {
        const name = attr.name.toLowerCase();
        if (name.startsWith("on") || ((name === "href" || name.endsWith(":href")) && isDangerousUrl(attr.value))) {
          child.removeAttribute(attr.name);
        }
      }
      walk(child);
    }
  };
  walk(doc.documentElement);
  return new XMLSerializer().serializeToString(doc);
}

const MAX_SCORE_BYTES = 8 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 64;

function readU16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function assertZipWithinLimits(buffer: ArrayBuffer): void {
  const view = new DataView(buffer);
  if (buffer.byteLength < 22) throw new Error("Could not read the .mxl archive.");
  let eocd = -1;
  const min = Math.max(0, buffer.byteLength - 22 - 0xffff);
  for (let i = buffer.byteLength - 22; i >= min; i--) {
    if (readU32(view, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Could not read the .mxl archive.");
  const entries = readU16(view, eocd + 10);
  const cdSize = readU32(view, eocd + 12);
  const cdOffset = readU32(view, eocd + 16);
  if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("Score file is too large. Use a MusicXML or MXL file under 8 MB.");
  }
  if (entries > MAX_ZIP_ENTRIES) throw new Error("The .mxl archive has too many files.");
  if (cdOffset + cdSize > buffer.byteLength) throw new Error("Could not read the .mxl archive.");

  let offset = cdOffset;
  let totalUncompressed = 0;
  for (let i = 0; i < entries; i++) {
    if (offset + 46 > buffer.byteLength || readU32(view, offset) !== 0x02014b50) {
      throw new Error("Could not read the .mxl archive.");
    }
    const uncompressed = readU32(view, offset + 24);
    const nameLen = readU16(view, offset + 28);
    const extraLen = readU16(view, offset + 30);
    const commentLen = readU16(view, offset + 32);
    if (uncompressed === 0xffffffff || uncompressed > MAX_XML_CHARS) {
      throw new Error("MusicXML file is too large.");
    }
    totalUncompressed += uncompressed;
    if (totalUncompressed > MAX_XML_CHARS) throw new Error("MusicXML file is too large.");
    offset += 46 + nameLen + extraLen + commentLen;
  }
}

async function unpackMusicXmlArchive(packed: ArrayBuffer): Promise<string> {
  assertZipWithinLimits(packed);
  const zip = await JSZip.loadAsync(packed);
  const container = await zip.file("META-INF/container.xml")?.async("string");
  let rootPath: string | undefined;
  if (container) {
    const doc = new DOMParser().parseFromString(container, "application/xml");
    rootPath = doc.querySelector("rootfile")?.getAttribute("full-path") ?? undefined;
  }
  const xmlFile =
    (rootPath && zip.file(rootPath)) ||
    Object.values(zip.files).find(
      (f) => !f.dir && f.name.toLowerCase().endsWith(".xml") && !f.name.startsWith("META-INF/"),
    );
  if (!xmlFile) throw new Error("No MusicXML file found inside the .mxl archive.");
  const xml = await xmlFile.async("string");
  if (xml.length > MAX_XML_CHARS) throw new Error("MusicXML file is too large.");
  return xml;
}

export async function musicXmlFromBytes(bytes: ArrayBuffer, name: string): Promise<string> {
  if (bytes.byteLength > MAX_SCORE_BYTES) throw new Error("Score file is too large. Use a MusicXML or MXL file under 8 MB.");
  const lower = name.toLowerCase();
  if (lower.endsWith(".mxl")) return unpackMusicXmlArchive(bytes);
  const xml = new TextDecoder().decode(bytes);
  if (xml.length > MAX_XML_CHARS) throw new Error("MusicXML file is too large.");
  return xml;
}

export async function musicXmlFromBlob(blob: Blob, name: string): Promise<string> {
  if (blob.size > MAX_SCORE_BYTES) throw new Error("Score file is too large. Use a MusicXML or MXL file under 8 MB.");
  const lower = name.toLowerCase();
  if (lower.endsWith(".mxl") || blob.type.includes("zip")) {
    return sanitizeMusicXml(await unpackMusicXmlArchive(await blob.arrayBuffer()));
  }
  const xml = await blob.text();
  if (xml.length > MAX_XML_CHARS) throw new Error("MusicXML file is too large.");
  return sanitizeMusicXml(xml);
}

function parseEndingNumbers(raw: string | null): number[] {
  if (!raw) return [];
  return raw
    .split(/[,\s]+/)
    .map((part) => Number(part))
    .filter((n) => Number.isFinite(n) && n > 0);
}

export function detectRepeats(bars: ScoreBar[]): RepeatSection[] {
  const sections: RepeatSection[] = [];
  let sectionStart = 0;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].forwardRepeat) sectionStart = i;
    if (bars[i].backwardRepeat) {
      const startNo = bars[sectionStart].number;
      const endNo = bars[i].number;
      sections.push({
        id: `repeat-${sectionStart}-${i}`,
        startIndex: sectionStart,
        endIndex: i,
        times: Math.max(2, bars[i].repeatTimes || 2),
        label: `Repeat bars ${startNo}–${endNo}`,
      });
      sectionStart = i + 1;
    }
  }
  return sections;
}

export function defaultRepeatPlan(score: ScoreModel, pieceId?: string): Record<string, boolean> {
  const plan: Record<string, boolean> = {};
  for (const section of score.repeats) plan[section.id] = true;
  if (pieceId === "demo-mozart-k545") {
    for (const section of score.repeats) plan[section.id] = true;
  }
  return plan;
}

function endingAllows(bar: ScoreBar, pass: number): boolean {
  if (!bar.endingNumbers.length) return true;
  return bar.endingNumbers.includes(pass);
}

export function unrollScore(score: ScoreModel, plan: Record<string, boolean>): UnrolledScore {
  const occurrences: Occurrence[] = [];
  const notes: ScoreNote[] = [];
  const passCount = new Array(score.bars.length).fill(0);
  const taken = new Map<string, number>();
  let cursor = 0;
  let i = 0;
  let guard = 0;
  const maxSteps = Math.min(2000, score.bars.length * 8);

  const notesByMeasure = new Map<number, ScoreNote[]>();
  for (const note of score.notes) {
    const list = notesByMeasure.get(note.measureIndex) ?? [];
    list.push(note);
    notesByMeasure.set(note.measureIndex, list);
  }

  while (i < score.bars.length && guard < maxSteps) {
    guard += 1;
    const bar = score.bars[i];
    const nextPass = passCount[i] + 1;
    if (!endingAllows(bar, nextPass)) {
      i += 1;
      continue;
    }
    passCount[i] = nextPass;
    const label = score.repeats.some((section) => i >= section.startIndex && i <= section.endIndex)
      ? `Bar ${bar.number} (${ordinal(nextPass)} time)`
      : `Bar ${bar.number}`;
    const occurrence: Occurrence = {
      index: occurrences.length,
      measureIndex: bar.index,
      number: bar.number,
      pass: nextPass,
      startBeat: cursor,
      durationBeats: bar.durationBeats,
      beats: bar.beats,
      label,
    };
    occurrences.push(occurrence);
    const measureNotes = notesByMeasure.get(bar.index) ?? [];
    for (const note of measureNotes) {
      notes.push({
        ...note,
        startBeat: cursor + (note.startBeat - bar.startBeat),
      });
    }
    cursor += bar.durationBeats;

    const section = score.repeats.find((item) => item.endIndex === i);
    if (section && plan[section.id] !== false) {
      const used = taken.get(section.id) ?? 1;
      if (used < section.times) {
        taken.set(section.id, used + 1);
        i = section.startIndex;
        continue;
      }
    }
    i += 1;
  }

  if (!occurrences.length) throw new Error("Repeat plan produced no bars.");

  return {
    title: score.title,
    tempoBpm: score.tempoBpm,
    bars: occurrences,
    notes,
    totalBeats: cursor,
    writtenBarCount: score.bars.length,
  };
}

function ordinal(n: number): string {
  if (n === 1) return "1st";
  if (n === 2) return "2nd";
  if (n === 3) return "3rd";
  return `${n}th`;
}

export function parseMusicXml(xml: string): ScoreModel {
  const safe = sanitizeMusicXml(xml);
  const doc = new DOMParser().parseFromString(safe, "application/xml");
  if (doc.querySelector("parsererror")) {
    throw new Error("Could not parse MusicXML.");
  }

  const title =
    textOf(doc.documentElement, "work-title") ||
    textOf(doc.documentElement, "movement-title") ||
    "Untitled score";

  const part = doc.querySelector("part");
  if (!part) throw new Error("MusicXML has no part.");

  let divisions = 1;
  let tempoBpm = 100;
  let beats = 4;
  let beatType = 4;
  let cursor = 0;
  const notes: ScoreNote[] = [];
  const bars: ScoreBar[] = [];

  const measures = [...part.querySelectorAll(":scope > measure")];
  if (measures.length > MAX_MEASURES) throw new Error("Score has too many measures.");

  measures.forEach((measure, index) => {
    const startBeat = cursor;
    let measureCursor = 0;
    let lastNoteStart = 0;
    let forwardRepeat = false;
    let backwardRepeat = false;
    let repeatTimes = 2;
    let endingNumbers: number[] = [];
    let endingType: ScoreBar["endingType"] = null;

    for (const child of [...measure.children]) {
      if (child.tagName === "attributes") {
        divisions = numOf(child, "divisions", divisions);
        beats = numOf(child, "beats", beats);
        beatType = numOf(child, "beat-type", beatType);
      } else if (child.tagName === "direction" || child.tagName === "sound") {
        const soundTempo = child.getAttribute("tempo") || child.querySelector("sound")?.getAttribute("tempo");
        if (soundTempo && Number(soundTempo) > 0) tempoBpm = Number(soundTempo);
        const metro = child.querySelector("metronome");
        if (metro) {
          const perMinute = numOf(metro, "per-minute", NaN);
          if (Number.isFinite(perMinute) && perMinute > 0) {
            const unit = textOf(metro, "beat-unit");
            const dots = metro.querySelectorAll("beat-unit-dot").length;
            tempoBpm = perMinute * beatUnitQuarters(unit, dots);
          }
        }
      } else if (child.tagName === "barline") {
        const repeat = child.querySelector("repeat");
        const direction = repeat?.getAttribute("direction");
        if (direction === "forward") forwardRepeat = true;
        if (direction === "backward") {
          backwardRepeat = true;
          const times = Number(repeat?.getAttribute("times") || "2");
          if (Number.isFinite(times) && times >= 2) repeatTimes = Math.min(8, times);
        }
        const ending = child.querySelector("ending");
        if (ending) {
          endingNumbers = parseEndingNumbers(ending.getAttribute("number"));
          const type = ending.getAttribute("type");
          if (type === "start" || type === "stop" || type === "discontinue") endingType = type;
        }
      } else if (child.tagName === "note") {
        const durationDiv = numOf(child, "duration", 0);
        const durationBeats = divisions > 0 ? durationDiv / divisions : 0;
        const isChord = !!child.querySelector("chord");
        const isRest = !!child.querySelector("rest");
        const isGrace = !!child.querySelector("grace");
        if (isGrace) continue;
        const start = isChord ? lastNoteStart : measureCursor;
        if (!isChord) lastNoteStart = measureCursor;
        const pitch = child.querySelector("pitch");
        if (!isRest && pitch) {
          const midi = midiFromPitch(pitch);
          if (midi !== null) {
            notes.push({
              midi,
              pitchClass: ((midi % 12) + 12) % 12,
              startBeat: startBeat + start,
              durationBeats: durationBeats || 1,
              measureIndex: index,
            });
          }
        }
        if (!isChord) measureCursor += durationBeats;
      } else if (child.tagName === "backup") {
        measureCursor -= numOf(child, "duration", 0) / divisions;
      } else if (child.tagName === "forward") {
        measureCursor += numOf(child, "duration", 0) / divisions;
      }
    }

    const writtenBeats = beats * (4 / beatType);
    const durationBeats = Math.max(measureCursor, writtenBeats, 0.25);
    const numberAttr = Number(measure.getAttribute("number"));
    bars.push({
      index,
      number: Number.isFinite(numberAttr) ? numberAttr : index + 1,
      startBeat,
      durationBeats,
      beats,
      beatType,
      forwardRepeat,
      backwardRepeat,
      repeatTimes,
      endingNumbers,
      endingType,
    });
    cursor = startBeat + durationBeats;
  });

  if (!bars.length) throw new Error("MusicXML has no measures.");

  return {
    title,
    tempoBpm: tempoBpm > 0 ? tempoBpm : 100,
    bars,
    notes,
    totalBeats: cursor,
    repeats: detectRepeats(bars),
  };
}

export function scoreDurationSec(score: { totalBeats: number; tempoBpm: number }): number {
  return (score.totalBeats * 60) / score.tempoBpm;
}

export function barStartSec(score: { bars: Array<{ startBeat: number }>; tempoBpm: number }, barIndex: number): number {
  return (score.bars[barIndex].startBeat * 60) / score.tempoBpm;
}
