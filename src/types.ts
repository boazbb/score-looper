export interface ScoreNote {
  midi: number;
  pitchClass: number;
  startBeat: number;
  durationBeats: number;
  measureIndex: number;
}

export interface ScoreBar {
  index: number;
  number: number;
  startBeat: number;
  durationBeats: number;
  beats: number;
  beatType: number;
  forwardRepeat: boolean;
  backwardRepeat: boolean;
  repeatTimes: number;
  endingNumbers: number[];
  endingType: "start" | "stop" | "discontinue" | null;
}

export interface RepeatSection {
  id: string;
  startIndex: number;
  endIndex: number;
  times: number;
  label: string;
}

export interface ScoreModel {
  title: string;
  tempoBpm: number;
  bars: ScoreBar[];
  notes: ScoreNote[];
  totalBeats: number;
  repeats: RepeatSection[];
}

export interface Occurrence {
  index: number;
  measureIndex: number;
  number: number;
  pass: number;
  startBeat: number;
  durationBeats: number;
  beats: number;
  label: string;
}

export interface UnrolledScore {
  title: string;
  tempoBpm: number;
  bars: Occurrence[];
  notes: ScoreNote[];
  totalBeats: number;
  writtenBarCount: number;
}

export interface BarTiming {
  index: number;
  number: number;
  measureIndex: number;
  pass: number;
  label: string;
  start: number;
  end: number;
  confidence: number;
  locked: boolean;
}

export interface LoopRange {
  enabled: boolean;
  startBar: number;
  endBar: number;
}

export type CountInMode = "off" | "start" | "loop";

export interface PracticeSection {
  id: string;
  name: string;
  startMeasure: number;
  startPass: number;
  endMeasure: number;
  endPass: number;
}

export interface PieceState {
  version: 1;
  pieceId: string;
  scoreName: string;
  audioName: string;
  bars: BarTiming[];
  loop: LoopRange;
  targetBpm: number;
  speed: number;
  countIn: boolean;
  countInMode: CountInMode;
  sections: PracticeSection[];
  sectionsCustom: boolean;
  repeatPlan: Record<string, boolean>;
}

export interface AlignRequest {
  type: "align";
  sampleRate: number;
  samples: Float32Array;
  score: UnrolledScore;
  hopSec: number;
  audioKey: string;
}

export interface AlignResult {
  type: "result";
  bars: BarTiming[];
  onsets: number[];
  elapsedMs: number;
}

export interface AlignError {
  type: "error";
  message: string;
}
