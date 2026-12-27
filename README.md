# Score Looper

A client-side practice app for looping a score against a recording. It draws MusicXML with OpenSheetMusicDisplay, aligns an MP3 with chroma features and DTW, and loops bars at a pitch-preserving tempo using the browser media player. Named sections, look-ahead score following, and an optional count-in on every loop repeat are included.

## Demo

On startup the app loads Mozart K.545, 1st movement, with both written repeats enabled. The C major scale demo remains available from the piece menu. The Mozart score ships as a compressed `.mxl` file, and built-in score and recording bytes are kept in IndexedDB after the first load. Built-in demos also ship with default bar timings, so a first load does not need to realign unless the repeat plan changes. Playback uses a WAV decoded from the recording so bar jumps and loop seeks land on the same timeline as the alignment, while speed changes stay pitch-preserving in the browser media player. Play starts immediately after a loop or tempo change. Named sections, loop controls, and the bar list show each written bar once; full-piece playback still follows both repeats, and a loop stays inside one pass. Mozart opens with Exposition, Development, and Recapitulation sections. Custom scores can still be uploaded as `.musicxml` or `.mxl`. Cached pieces, sync data, and custom sections stay under the existing `music-practice` storage keys.

## Develop

```bash
npm install
npm run dev
```

```bash
npm run build
```
