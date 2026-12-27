import { fftRadix2, hann, nextPow2 } from "./fft";
import { barStartSec, scoreDurationSec } from "./musicxml";
import type { AlignResult, BarTiming, UnrolledScore } from "./types";

export const MAX_DURATION_SEC = 20 * 60;
const MAX_FRAMES = 3600;
const MAX_CELLS = 4_000_000;
const TARGET_RATE = 16000;

function l2normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  const n = Math.sqrt(sum) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

function cosineDistance(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return 1 - Math.max(-1, Math.min(1, dot));
}

function downsample(samples: Float32Array, sampleRate: number): { samples: Float32Array; sampleRate: number } {
  if (sampleRate <= TARGET_RATE) return { samples, sampleRate };
  const ratio = sampleRate / TARGET_RATE;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += samples[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return { samples: out, sampleRate: TARGET_RATE };
}

function mixToHopChroma(
  samples: Float32Array,
  sampleRate: number,
  hopSec: number,
): { frames: Float32Array[]; times: number[] } {
  const fftSize = nextPow2(Math.max(2048, Math.round(sampleRate * 0.12)));
  const hop = Math.max(1, Math.round(sampleRate * hopSec));
  const window = hann(fftSize);
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const frames: Float32Array[] = [];
  const times: number[] = [];
  for (let start = 0; start < samples.length; start += hop) {
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < fftSize; i++) {
      const s = samples[start + i] ?? 0;
      re[i] = s * window[i];
    }
    fftRadix2(re, im);
    const chroma = new Float32Array(12);
    for (let k = 1; k < fftSize / 2; k++) {
      const m = Math.hypot(re[k], im[k]);
      const freq = (k * sampleRate) / fftSize;
      if (freq < 70 || freq > 5000) continue;
      const midi = 69 + 12 * Math.log2(freq / 440);
      const pc = ((Math.round(midi) % 12) + 12) % 12;
      chroma[pc] += m;
    }
    frames.push(l2normalize(chroma));
    times.push(start / sampleRate);
    if (frames.length > MAX_FRAMES) throw new Error("Recording is too long to align safely.");
  }
  return { frames, times };
}

function detectOnsets(samples: Float32Array, sampleRate: number): number[] {
  const fftSize = nextPow2(Math.max(1024, Math.round(sampleRate * 0.04)));
  const hop = Math.max(1, Math.round(sampleRate * 0.02));
  const window = hann(fftSize);
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const flux: number[] = [];
  const times: number[] = [];
  let prevMag: Float32Array | null = null;
  let prevRms = 0;

  for (let start = 0; start < samples.length; start += hop) {
    re.fill(0);
    im.fill(0);
    let energy = 0;
    let count = 0;
    for (let i = 0; i < fftSize; i++) {
      const s = samples[start + i] ?? 0;
      re[i] = s * window[i];
      energy += s * s;
      count += 1;
    }
    fftRadix2(re, im);
    const mag = new Float32Array(fftSize / 2);
    let value = 0;
    for (let k = 1; k < fftSize / 2; k++) {
      mag[k] = Math.hypot(re[k], im[k]);
      if (prevMag) {
        const d = mag[k] - prevMag[k];
        if (d > 0) value += d;
      }
    }
    const rms = Math.sqrt(energy / Math.max(1, count));
    if (rms > prevRms * 1.25) value += (rms - prevRms) * 40;
    flux.push(value);
    times.push(start / sampleRate);
    prevMag = mag;
    prevRms = rms;
  }

  let max = 0;
  for (const v of flux) if (v > max) max = v;
  const thresh = Math.max(max * 0.16, 0.001);
  const onsets: number[] = [];
  for (let i = 1; i < flux.length - 1; i++) {
    if (flux[i] >= flux[i - 1] && flux[i] >= flux[i + 1] && flux[i] >= thresh) {
      const t = times[i];
      if (!onsets.length || t - onsets[onsets.length - 1] >= 0.14) onsets.push(t);
    }
  }
  if (!onsets.length || onsets[0] > 0.08) onsets.unshift(0);
  return onsets;
}

function scoreChroma(score: UnrolledScore, hopSec: number): { frames: Float32Array[]; times: number[] } {
  const duration = Math.max(scoreDurationSec(score), hopSec);
  const frames: Float32Array[] = [];
  const times: number[] = [];
  const notes = score.notes;
  for (let t = 0; t < duration - 1e-6; t += hopSec) {
    const beat = (t * score.tempoBpm) / 60;
    const chroma = new Float32Array(12);
    for (const note of notes) {
      if (beat >= note.startBeat && beat < note.startBeat + note.durationBeats) {
        chroma[note.pitchClass] += 1;
      }
    }
    frames.push(l2normalize(chroma));
    times.push(t);
    if (frames.length > MAX_FRAMES) throw new Error("Score is too long to align safely.");
  }
  if (!frames.length) {
    frames.push(new Float32Array(12));
    times.push(0);
  }
  return { frames, times };
}

function dtwPath(scoreFrames: Float32Array[], audioFrames: Float32Array[]): Array<[number, number]> {
  const n = scoreFrames.length;
  const m = audioFrames.length;
  if (n * m > MAX_CELLS * 4) throw new Error("Alignment problem is too large.");
  const band = Math.max(48, Math.ceil(0.22 * Math.max(n, m)));
  const width = band * 2 + 1;
  if (n * width > MAX_CELLS) throw new Error("Alignment problem is too large.");

  const inf = 1e12;
  const cost = new Float32Array(n * width);
  const prev = new Uint8Array(n * width);
  cost.fill(inf);

  const col = (i: number, j: number) => {
    const center = Math.round((i * (m - 1)) / Math.max(1, n - 1));
    const offset = j - (center - band);
    if (offset < 0 || offset >= width) return -1;
    return i * width + offset;
  };

  for (let i = 0; i < n; i++) {
    const center = Math.round((i * (m - 1)) / Math.max(1, n - 1));
    const j0 = Math.max(0, center - band);
    const j1 = Math.min(m - 1, center + band);
    for (let j = j0; j <= j1; j++) {
      const d = cosineDistance(scoreFrames[i], audioFrames[j]);
      const idx = col(i, j);
      if (i === 0 && j === 0) {
        cost[idx] = d;
        prev[idx] = 0;
        continue;
      }
      let best = inf;
      let dir = 0;
      if (i > 0 && j > 0) {
        const p = col(i - 1, j - 1);
        if (p >= 0 && cost[p] + d < best) {
          best = cost[p] + d;
          dir = 1;
        }
      }
      if (i > 0) {
        const p = col(i - 1, j);
        if (p >= 0 && cost[p] + d * 1.05 < best) {
          best = cost[p] + d * 1.05;
          dir = 2;
        }
      }
      if (j > 0) {
        const p = col(i, j - 1);
        if (p >= 0 && cost[p] + d * 1.05 < best) {
          best = cost[p] + d * 1.05;
          dir = 3;
        }
      }
      cost[idx] = best;
      prev[idx] = dir;
    }
  }

  const path: Array<[number, number]> = [];
  let i = n - 1;
  let j = m - 1;
  if (col(i, j) < 0 || cost[col(i, j)] >= inf / 2) {
    throw new Error("Could not align the recording within the search band.");
  }
  path.push([i, j]);
  let guard = 0;
  while ((i > 0 || j > 0) && guard < n + m + 8) {
    guard += 1;
    const idx = col(i, j);
    const dir = idx >= 0 ? prev[idx] : 0;
    if (dir === 1) {
      i -= 1;
      j -= 1;
    } else if (dir === 2) {
      i -= 1;
    } else if (dir === 3) {
      j -= 1;
    } else if (i > 0) {
      i -= 1;
    } else {
      j -= 1;
    }
    path.push([Math.max(0, i), Math.max(0, j)]);
  }
  path.reverse();
  return path;
}

function mapScoreToAudio(
  path: Array<[number, number]>,
  scoreLen: number,
  audioTimes: number[],
): Float32Array {
  const mapped = new Float32Array(scoreLen);
  const counts = new Float32Array(scoreLen);
  for (const [i, j] of path) {
    mapped[i] += audioTimes[j] ?? 0;
    counts[i] += 1;
  }
  let last = 0;
  for (let i = 0; i < scoreLen; i++) {
    if (counts[i] > 0) mapped[i] /= counts[i];
    else mapped[i] = last;
    last = mapped[i];
  }
  for (let i = 1; i < scoreLen; i++) {
    if (mapped[i] < mapped[i - 1]) mapped[i] = mapped[i - 1];
  }
  return mapped;
}

function snapToOnset(time: number, onsets: number[], windowSec: number): number {
  let best = time;
  let bestDist = windowSec;
  for (const onset of onsets) {
    const d = Math.abs(onset - time);
    if (d < bestDist) {
      bestDist = d;
      best = onset;
    }
  }
  return best;
}

function frameIndexForTime(times: number[], t: number): number {
  if (!times.length) return 0;
  let idx = 0;
  while (idx + 1 < times.length && times[idx + 1] <= t) idx += 1;
  return idx;
}

function trimSilence(
  samples: Float32Array,
  sampleRate: number,
): { samples: Float32Array; offsetSec: number } {
  const win = Math.max(1, Math.round(sampleRate * 0.02));
  const rms: number[] = [];
  for (let i = 0; i < samples.length; i += win) {
    let sum = 0;
    const end = Math.min(samples.length, i + win);
    for (let j = i; j < end; j++) sum += samples[j] * samples[j];
    rms.push(Math.sqrt(sum / Math.max(1, end - i)));
  }
  let peak = 0;
  for (const v of rms) if (v > peak) peak = v;
  const thresh = Math.max(0.008, peak * 0.04);
  let first = 0;
  let last = rms.length - 1;
  while (first < rms.length && rms[first] < thresh) first += 1;
  while (last > first && rms[last] < thresh) last -= 1;
  const start = Math.max(0, first * win - Math.round(sampleRate * 0.04));
  const end = Math.min(samples.length, (last + 1) * win + Math.round(sampleRate * 0.35));
  if (end - start < sampleRate * 0.5) return { samples, offsetSec: 0 };
  return { samples: samples.subarray(start, end), offsetSec: start / sampleRate };
}

function chooseHop(durationSec: number, scoreSec: number, requested: number): number {
  let hop = requested > 0 ? requested : durationSec > 40 ? 0.1 : 0.05;
  while ((durationSec / hop > MAX_FRAMES || scoreSec / hop > MAX_FRAMES) && hop < 0.4) hop += 0.05;
  return hop;
}

export interface AudioFeatures {
  hop: number;
  duration: number;
  offsetSec: number;
  trimmedEndSec: number;
  frames: Float32Array[];
  times: number[];
  onsets: number[];
}

export function extractAudioFeatures(
  samples: Float32Array,
  sampleRate: number,
  score: UnrolledScore,
  hopSec = 0.1,
): AudioFeatures {
  const duration = samples.length / sampleRate;
  if (duration > MAX_DURATION_SEC) throw new Error("Recording is longer than 20 minutes.");
  const down = downsample(samples, sampleRate);
  const trimmed = trimSilence(down.samples, down.sampleRate);
  const hop = chooseHop(trimmed.samples.length / down.sampleRate, scoreDurationSec(score), hopSec);
  const audio = mixToHopChroma(trimmed.samples, down.sampleRate, hop);
  const onsets = detectOnsets(trimmed.samples, down.sampleRate).map((t) => t + trimmed.offsetSec);
  return {
    hop,
    duration,
    offsetSec: trimmed.offsetSec,
    trimmedEndSec: trimmed.offsetSec + trimmed.samples.length / down.sampleRate,
    frames: audio.frames,
    times: audio.times,
    onsets,
  };
}

export function alignScoreToAudio(
  samples: Float32Array,
  sampleRate: number,
  score: UnrolledScore,
  hopSec = 0.1,
  cachedFeatures?: AudioFeatures | null,
): AlignResult {
  const started = performance.now();
  const duration = samples.length / sampleRate;
  if (duration > MAX_DURATION_SEC) throw new Error("Recording is longer than 20 minutes.");
  if (score.bars.length > 1500) throw new Error("Unrolled score has too many bars.");

  const features = cachedFeatures ?? extractAudioFeatures(samples, sampleRate, score, hopSec);
  const audio = { frames: features.frames, times: features.times };
  const model = scoreChroma(score, features.hop);
  const path = dtwPath(model.frames, audio.frames);
  const mapped = mapScoreToAudio(path, model.frames.length, audio.times);
  const onsets = features.onsets;
  for (let i = 0; i < mapped.length; i++) mapped[i] += features.offsetSec;

  const bars: BarTiming[] = score.bars.map((bar, index) => {
    const scoreT = barStartSec(score, index);
    const frame = frameIndexForTime(model.times, scoreT);
    const raw = mapped[Math.min(frame, mapped.length - 1)] ?? 0;
    const start = snapToOnset(raw, onsets, 0.18);
    return {
      index,
      number: bar.number,
      measureIndex: bar.measureIndex,
      pass: bar.pass,
      label: bar.label,
      start,
      end: duration,
      confidence: 0,
      locked: false,
    };
  });

  bars[0].start = snapToOnset(Math.max(0, bars[0].start), onsets, 0.35);

  for (let i = 1; i < bars.length; i++) {
    if (bars[i].start <= bars[i - 1].start + 0.08) {
      bars[i].start = bars[i - 1].start + Math.max(0.12, (score.bars[i - 1].durationBeats * 60) / score.tempoBpm * 0.5);
    }
  }

  for (let i = 0; i < bars.length; i++) {
    const musicalEnd = Math.min(duration, features.trimmedEndSec);
    bars[i].end = i + 1 < bars.length ? bars[i + 1].start : musicalEnd;
    const startFrame = frameIndexForTime(model.times, barStartSec(score, i));
    const endBeat = score.bars[i].startBeat + score.bars[i].durationBeats;
    const endFrame = frameIndexForTime(model.times, (endBeat * 60) / score.tempoBpm);
    let sim = 0;
    let count = 0;
    for (let f = startFrame; f <= Math.min(endFrame, model.frames.length - 1); f++) {
      const audioT = (mapped[f] ?? bars[i].start) - features.offsetSec;
      const audioFrame = frameIndexForTime(audio.times, audioT);
      sim += 1 - cosineDistance(model.frames[f], audio.frames[audioFrame]);
      count += 1;
    }
    bars[i].confidence = count ? sim / count : 0;
  }

  return { type: "result", bars, onsets, elapsedMs: performance.now() - started };
}

export function mixDown(buffer: AudioBuffer): Float32Array {
  const out = new Float32Array(buffer.length);
  const channels = buffer.numberOfChannels;
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) out[i] += data[i] / channels;
  }
  return out;
}

export function mergeLockedBars(proposed: BarTiming[], previous: BarTiming[] | null): BarTiming[] {
  if (!previous?.length) return proposed.map((b) => ({ ...b }));
  const merged = proposed.map((bar, i) => {
    const prev = previous[i];
    if (prev?.locked) {
      return { ...bar, start: prev.start, locked: true };
    }
    return { ...bar, locked: false };
  });
  for (let i = 1; i < merged.length; i++) {
    if (merged[i].start <= merged[i - 1].start + 0.04) {
      if (!merged[i].locked) merged[i].start = merged[i - 1].start + 0.08;
    }
  }
  const duration = proposed[proposed.length - 1]?.end ?? merged[merged.length - 1].end;
  for (let i = 0; i < merged.length; i++) {
    merged[i].end = i + 1 < merged.length ? merged[i + 1].start : duration;
  }
  return merged;
}

export function recordingBpm(score: UnrolledScore, bars: BarTiming[]): number {
  if (!bars.length) return score.tempoBpm;
  if (bars.length === 1) {
    const dur = Math.max(0.05, bars[0].end - bars[0].start);
    return (score.bars[0].durationBeats / dur) * 60;
  }
  const avgBar = (bars[bars.length - 1].start - bars[0].start) / (bars.length - 1);
  const musicalEnd = bars[bars.length - 1].start + Math.max(avgBar, 0.05);
  const dur = Math.max(0.05, musicalEnd - bars[0].start);
  return (score.totalBeats / dur) * 60;
}

export function loopBpm(score: UnrolledScore, bars: BarTiming[], startBar: number, endBar: number): number {
  const a = Math.max(0, Math.min(startBar, endBar));
  const b = Math.min(bars.length - 1, Math.max(startBar, endBar));
  const beats = score.bars.slice(a, b + 1).reduce((sum, bar) => sum + bar.durationBeats, 0);
  const dur = Math.max(0.05, bars[b].end - bars[a].start);
  return (beats / dur) * 60;
}
