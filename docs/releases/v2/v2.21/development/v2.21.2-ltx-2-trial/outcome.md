# LTX-2 outcome

HOLD on 2026-12-19 at [preflight](preflight.md). Neither clip ran. No stream observations, event timing, decode, elapsed inference time, memory peaks, OOM or egress measurements exist. No setup or download occurred, so no trial files or processes required cleanup. Reopen with a reviewed configuration inside the shared caps, sufficient disk and a confirmed reviewer. No Video Lab capability is inferred.

## Clip accounting

| Tier | First clip | Second clip | Attempts |
|---|---|---|---|
| 16 GB reference | Not run | Not run | 0 of 2 |
| 24 GB fallback | Ineligible | Ineligible | 0 |

The 43.3 GB checkpoint alone exceeds the 40 GB download budget. The reported 27,671,113,728 free bytes cannot hold it. No complete FP8 configuration was qualified. A larger GPU would leave the shared download and storage constraints in place.

No prompts, cue windows or seeds were preregistered. For both slots the dimensions, frame rate, duration, decoded audio and video streams, cue offsets, human sync judgments, RAM and GPU peaks, elapsed time, failures and connection samples are unavailable. Neither silence nor an out-of-memory failure was observed because execution never started. The preflight readings cannot establish inference fit.

## File identity on 2026-12-20

The [reviewed file](preflight.md) has the following SHA-256 digests. These were calculated after the December 19 stop. They do not establish a prior freeze or authorize a run.

- Windows checkout bytes 7423b9deffaabd21f3c8150c0df3fbaffa7c2c1c7963c397dbf750379f1fb777
- UTF-8 with LF line endings and original final newline preserved f61aaca7964b201aefdbd2d5b5121222846cf8f75964bd4d71bbb290b998dacd
