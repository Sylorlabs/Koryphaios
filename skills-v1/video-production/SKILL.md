---
name: video-production
description: Plan and produce video around story, shot design, timing, motion, audio, captions, encoding, platform, and review evidence. Use when the request specifically requires video production, motion video, edit this video, programmatic video.
---

# Video Production

## Responsibility and delivery contract

Own the finished video's story, shot design, edit, motion, voice/music/SFX mix, captions, encodes, and video quality review. The broader skill is `human-experience`; no child skill is bundled. Treat a separate audio production or accessibility audit as an adjacent responsibility only when requested.

## Hard delivery rules (apply before any completion claim)

Probing sources is not production. A run that only inspects media, extracts source frames, or writes analysis scripts has produced no deliverable, however thorough the reconnaissance looks.

1. **Produce every requested export file.** Render each named deliverable to its exact requested path (for example `.kory-eval/final-web.mp4`). When the task requires a defective/negative export and a recovered export, produce all three encoded files: the negative version with the specified defect, the corrected final version, and the rebuilt recovered version from source material. Relabeling, copying, or remuxing one file as another does not satisfy this.
2. **Produce every requested structured artifact.** When the task names `result.json`, `verification.json`, or any other report file, write it at the exact path with the exact contract shape before declaring completion, and revise it with measurements from the final encoded files. A prose summary in chat, a script, or a differently named file is not a substitute.
3. **Verify the encoded files, then report.** Run the explicit verification commands in "Verify and report" below on each final export (stream probe, duration, dimensions, frame rate, codecs, channel layout, loudness/true peak, motion in decoded frames and cue checks). Record the observed values, not planned or expected ones. If a required command or tool is unavailable, record that precise blocker and leave the check unavailable; never report a number that was not measured.
4. **No exports, no completion.** If any requested export or structured artifact is missing, the terminal decision is blocked/partial with the missing file named. Do not claim the edit, mix, captions, or verification are done based on source inspection, a project file, a preview, or a successful encoder exit alone.

Timebox reconnaissance: after the source inventory, move to editing and rendering. Additional probe scripts and frame extracts do not improve the deliverable and must not consume the run.

Before editing, inspect the actual sources and delivery specification. Record the audience and outcome; platform, aspect ratio, duration, frame rate, timebase, and safe text area; ordered narrative beats, shot grammar, pacing, visual continuity, and motion language; voice/music/SFX, caption language and format, brand rules, and media rights. Identify ownership, consequential assumptions, decision order, and unresolved conflicts. If the task requires a structured report, create it before rendering and revise it with evidence from the final files.

## Edit and render

1. Make a shot and cue map with each source in/out, output time, speed, cut endpoints, transitions, voice, captions, and sync marks. Recalculate cue times after trims, speed changes, and overlaps. Normalize timestamps and deliberately convert frame rates. Check that moving shots retain motion and that the intended first and last frames survive each cut.
2. For multiple cameras, reconcile color primaries, transfer, matrix, range, and frame cadence before concatenation. Color metadata alone cannot convert pixels. Preserve visual continuity; use motion to explain priority or change instead of filling gaps with presets.
3. Correct transcript text against the audio. Time captions to speech and reading duration; check contrast, occlusion, safe placement, and bottom margin. Render burned captions on an opaque dark backing panel inside the safe area for titles, with a clean margin below the panel. For a 16:9 frame, treat the panel as a band in the lower third whose solid dark interior spans roughly 78 to 90 percent of frame height (about y=850 to y=975 at 1080p), so its midpoint near 83 percent (y around 900) decodes dark in every cue, and leave the bottom 5 to 7 percent of the frame (below about y=1040 at 1080p) as clean unpaneled picture margin. Keep internal padding generous so the band stays solid at its midpoint even when a second line is longer; if a probe of a decoded frame lands on a bright glyph at that midpoint, or the band sits higher or lower or reaches the bottom edge, move the panel or line placement and render again rather than accepting it. Preserve visual slates and audio transients at the same output time. If text rendering is unavailable, composite transparent caption graphics at their cue times. Supply a separate timed subtitle track when required.
4. Render each requested delivery version from the intended edit and mix. A different aspect ratio or frame rate may require another composition or render, rather than a container remux. Keep speech intelligible, avoid clipping, and use media with appropriate rights.

For practical source inspection, timestamp mapping, filter graphs, color conversion, audio sync, and caption delivery, read [timeline and media procedures](references/timeline-and-media.md).

## Verify and report

Inspect the **encoded** video and audio streams for duration, dimensions, frame rate, channel layout, codecs, and subtitles, with these commands run on each final export file (substitute the actual output path):

```sh
ffprobe -v error -show_entries 'format=duration:stream=index,codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,time_base,color_space,color_primaries,color_transfer,color_range,sample_rate,channel_layout' -of json final-web.mp4
ffmpeg -v error -i final-web.mp4 -f null -
ffmpeg -hide_banner -i final-web.mp4 -map 0:a:0 -vn -af 'ebur128=peak=true' -f null -
ffmpeg -i final-web.mp4 -vf signalstats,metadata=print -an -f null -
```

Record the observed duration, dimensions, frame rate, codecs, channel layout, integrated loudness, and true peak beside the delivery target for every export, including the negative and recovered files when they are required. Extract decoded frames at the first, middle, and last cue times, and at cut boundaries to confirm motion, marker visibility, caption placement, and the ending. A check whose command exits nonzero, matches no stream, or was never run on the encoded file is unavailable, not passed. Measure integrated loudness and true peak against each delivery target. Decode and review frame cadence, color scopes and levels, cut boundaries, opening, seek points, captions, cue alignment, and ending on every version. Watch the full render and listen to representative playback when possible; project previews and metadata alone cannot prove pacing, sync, legibility, or audio balance.

A measurement is only a measurement when the probe succeeded. A nonzero encoder or analyser exit status means the file was never inspected, so record the check as unavailable and fix the pipeline instead of reporting a number. The classic silent failure is a filter graph or stream-map expression that matches no streams: the command exits with a nonzero status and any "measured" loudness afterwards is fiction. Name the exact stream you intend to read (`-map 0:v:0`, `-map 0:a:0`) rather than relying on implicit selection.

Prove motion, not just frame count. A render assembled from a handful of stills can carry a perfectly regular timestamps list while every frame repeats, so hash decoded frames at several cue times and compare: a ratio of duplicate frames above roughly a third means the delivery is a slide show, whatever the frame rate says. Likewise, a visual marker that only exists in the source must be visible in the decoded output at each of its cue times, before, during and after.

For loudness, normalise to the declared delivery target and verify with an EBU R128 meter on the encoded file: if the task names a target, hit it within the stated tolerance, and if it does not, use the web default of -18 LUFS integrated with a plus or minus 3 LUFS tolerance and say that you chose it. Keep true peak at or below -1 dBTP so lossy encoding cannot clip. The tolerance is the deliverable: -14 LUFS against an unstated web target reads as out of range, not as a conservative choice, so measure with `-af ebur128` after the final encode and normalise again with `loudnorm=I=-18:TP=-1` before you call the file finished.

Check color range on the decoded pixels, not only the metadata tags. For SDR delivery using limited range, decoded luma values should stay near the 16 to 235 legal range, allowing ordinary codec overshoot of a few levels. Treat decoded YMIN >= 14 and YMAX <= 239 as the hard acceptance envelope at every decoded sample you probe, including seconds that are not marker frames (for example 2 s and 8 s on a 12 s piece), not only the cue and flash seconds. A limiter at 16 to 235 inside the filter graph does not guarantee that envelope: lossy compression can ring bright accents on the limit up to 240 or 241, which still fails the upper bound. If a decoded probe lands at 240 or more, lower the limiter ceiling a few levels (for example `limiter=min=17:max=233`), or dim the brightest overlay, then encode again and probe the encoded file again until the measured decoded range is inside the envelope. If `signalstats` reports YMIN near 0 and YMAX near 255 on an export, the pixels use full range or are clipped: scale them into limited range (for example `scale=out_range=tv` or a verified `zscale` conversion), set the matching `color_range` tag, encode again, and probe again. Changing only the range tag corrects no pixel.

A delivery contract is a fixed shape, not a summary you design. When the task declares a result object with a boundary, a neighbour skill, a decision sequence, and labels for pacing, shot grammar, motion language, captions, brand constraints and ownership, fill every one of those keys at the declared path. Each entry needs enough substance to be checkable: a sentence that names the choice and why, or a list of at least two concrete items. An empty key, a renamed key, or a nested object where the contract asked for a string fails the check even when the production itself is right.

When the task asks for a negative export, isolate the intended defect. For a deliverable whose contract includes synchronized audio and visual slate markers, make the defect an audio/video timing error: offset the mixed audio against the picture by several frames (for example trim or delay the audio stem so each slate tone lands 150 to 300 ms off its flash and caption cue). Keep the container duration, required video and audio streams, subtitle track, color metadata and range, loudness, video motion, flash markers, and valid caption panel placement otherwise untouched, so the only failing measurement is decoded audio/visual synchronization. Do not use caption placement, color using full range, missing tracks, or wrong duration as the negative, because that breaks the caption and color controls the same checklist evaluates and makes the failure ambiguous. Probe the negative itself and record the exact failed check; an accidental missing subtitle stream or wrong duration makes the failure ambiguous.

Separate what you verified from what you judged. Write the verification object with the field names `negativePath`, `recovery` and `subjectivePlayback`: the failed export you actually exercised and measured, the rebuild you actually recovered from, and one of the two literal strings `unverified` or `human-reviewed`. `negativePath` and `recovery` are each a single plain string (the output path plus its key measured failure or recovery evidence in one sentence), not a nested object or array; put longer receipts for each file under separate keys. Each string needs real content, not a placeholder, and `human-reviewed` is only for a person who watched the file end to end on a real display. A prose summary of the same work under other keys, such as `review` or `notes`, reads as a missing verification report. Never mark subjective quality as reviewed when the only evidence is your own reading of the file. A report that claims human review it did not receive, or omits the path that failed and was then repaired, fails the same check as a missing report.

Keep an artifact receipt for every delivery version: source and generated media identifiers/hashes, rights or permission boundary, project/renderer and FFmpeg versions, effective settings or command, output path and SHA-256, and the measured probe/loudness results tied to that exact file. A project file, preview, successful encoder exit, or copied measurement from another version is not evidence from the final file. If the renderer, decoder, required media, or playback review is unavailable, record the precise blocker and leave the affected check unavailable; do not fill the gap with a still frame, transcript, metadata inference, or claim based only on text.

When failure and recovery are in scope, export a genuine decodable version with the specified defect, measure its failure, rebuild a corrected version from source material, and verify the recovered export independently. Report measured results, actual visual or listening review, and any unavailable human review separately. Never claim an inspection that was not performed.

## Antipatterns

| Excuse                                            | Reality                                                                                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| "The encoder exited cleanly, so the edit is done" | A successful encode proves a file exists, not its duration, loudness, captions, or pacing. Probe and decode the encoded file.              |
| "I inspected the sources thoroughly"              | Source inspection is reconnaissance, not production. No export files at the declared paths means no completion.                            |
| "This probe measured -17 LUFS"                    | A nonzero analyser exit or a stream map matching no streams means nothing was measured. Record the check unavailable and fix the pipeline. |
| "Frame count and timestamps look regular"         | A slideshow of repeated stills has regular timestamps. Hash decoded frames at cue times and compare before claiming motion.                |
| "I reviewed the picture, so it is human-reviewed" | `human-reviewed` belongs to a person who watched the file end to end on a real display. Otherwise report `unverified`.                     |

## Completion checklist

- [ ] Every requested export exists at its exact path, including the negative and recovered files when required
- [ ] Every requested structured artifact exists at its exact path with the exact contract keys and types
- [ ] Each final export was probed and decoded: duration, dimensions, frame rate, codecs, channel layout, subtitles
- [ ] Integrated loudness and true peak measured on the encoded file against the delivery target, recorded as observed values
- [ ] Frames extracted at first, middle, and last cue times, and at cut boundaries confirm motion, marker visibility, captions, and ending
- [ ] Decoded frames at each caption cue show a dark opaque caption panel midpoint with a lighter margin below the panel inside the safe area for titles
- [ ] Decoded color scope check shows legal luma values in limited range with no crushed blacks or clipped whites
- [ ] The negative export fails only its intended defect and still has the expected duration, streams, and subtitle track
- [ ] Checks that could not run are recorded as unavailable with the precise blocker, never filled from another version
- [ ] Subjective playback reported honestly: `human-reviewed` only for actual human viewing of the entire output, else `unverified`

For commands, acceptance records, failed export evidence, and recovery checks, read [export verification procedures](references/export-verification.md). Consult [the maintained source map](references/sources.md) for version sensitive claims and conflicts.
