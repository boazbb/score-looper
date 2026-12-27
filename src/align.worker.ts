import { alignScoreToAudio, extractAudioFeatures, type AudioFeatures } from "./align-core";
import type { AlignError, AlignRequest } from "./types";

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<AlignRequest>) => void) | null;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
};

const featureCache = new Map<string, AudioFeatures>();
const MAX_FEATURE_CACHE = 4;

function rememberFeatures(key: string, features: AudioFeatures): void {
  if (featureCache.has(key)) featureCache.delete(key);
  featureCache.set(key, features);
  while (featureCache.size > MAX_FEATURE_CACHE) {
    const oldest = featureCache.keys().next().value;
    if (!oldest) break;
    featureCache.delete(oldest);
  }
}

workerScope.onmessage = (event: MessageEvent<AlignRequest>) => {
  const data = event.data;
  if (!data || data.type !== "align") return;
  try {
    let features = featureCache.get(data.audioKey) ?? null;
    if (!features) {
      features = extractAudioFeatures(data.samples, data.sampleRate, data.score, data.hopSec);
      rememberFeatures(data.audioKey, features);
    }
    const result = alignScoreToAudio(data.samples, data.sampleRate, data.score, data.hopSec, features);
    workerScope.postMessage(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Alignment failed.";
    const payload: AlignError = { type: "error", message };
    workerScope.postMessage(payload);
  }
};
