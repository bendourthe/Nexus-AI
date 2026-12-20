# Granite 500M result

## Completed below bar on 2026-12-20

Keep the current OCR defaults. Granite omitted the entire invoice heading and interleaved the columns. Both failures occurred on CPU and GPU. The two arms produced byte-identical raw responses for each corresponding task. The [measurements](measurements.json) include all 14 page outputs, both table tasks per device, the initial converter errors, recovered Markdown and the process and GPU samples. The [frozen protocol](protocol.md) had SHA-256 `c6b24dd7a4417ac40ffd183cdaeef920baac9b7ae8b108d4873704e0a6814596` at launch. The measurements file had SHA-256 `4ca9f1c06a7bb8f09ee4293e893f0bef11ed70436b1c4371a249d1bc4083524c` with LF endings.

| Page | RapidOCR seconds | GPU seconds | CPU seconds | RapidOCR recall | Granite recall on both devices |
|---|---:|---:|---:|---:|---:|
| F1 | 2.255 | 2.312 | 10.553 | 100% | 78.95% |
| F2 | 1.297 | 0.838 | 13.605 | 100% | 100% |
| T1 DocLang | 1.843 | 3.021 | 16.787 | 100% | 100% |
| C2 | 1.648 | 3.265 | 18.932 | 100% | 100% |
| T1 table only | Outside baseline | 3.581 | 17.330 | Outside baseline | 100% |

- **Table structure passed.** All four T1 outputs retained six rows and four columns. The fourth row's first cell had one extra leading space before `Clips`. All 24 values matched after trimming cell edges.
- **Reading order failed.** Normalized block offsets were 0, 26, 55, 13, 41 and 70 in expected order. Both models read across the columns. Granite retained both formulas as `x=2+3` and `y=7-4`. No maintainer confirmation was obtained. The scripted failure alone excludes a pass.
- **Memory passed on the reference GPU.** The RTX 3080 Ti Laptop GPU with 16 GB showed a peak device delta of 1,532 MiB including load, below 6,144 MiB. This only predicts fit on an 8 GB device. The device sampler requested 100 ms intervals. The 298 GPU-arm samples include actual timestamps.
- **CPU time passed.** With four threads, median DocLang time was 15.196 seconds per page against a 60-second limit. Startup took 15.905 seconds for CPU, 17.538 seconds for GPU and 3.457 seconds for RapidOCR. The measurements include interpreter imports after the timer began.
- **Invoice recall failed.** Missing `INVOICE 10001` cost 21.05 percentage points against an allowance of two. Recall counts matching alphanumeric characters irrespective of order. It cannot establish reading order.
- **Connection sampling passed.** No non-loopback TCP connections appeared in the 10 RapidOCR, 32 GPU or 96 CPU process-tree samples. Shorter connections between samples remain unobserved.

The converter first rejected all ten responses because a tokenizer terminator followed the closing XML tag. Removing only the final `<|end_of_text|>` from the saved responses allowed XML parsing and Markdown conversion for every page. Raw cells and text supplied the scores. No generation was repeated. The installed Unlimited-OCR weights matched the catalog but the product interpreter lacked Torch and Transformers. The optional reference did not run. No product integration or M5 proposal follows from this result.

The model, trial interpreter and cache remain in the local QA directory `granite-1797797840136`. Automatic approval review blocked their removal. The processes exited. Cleanup remains open.

## December 19 preflight record

HOLD on 2026-12-19. The [digest prerequisite](protocol.md) remains open. No scored arms, page results, converter errors, resource peaks or network observations exist. This is a preflight disposition only. Retain the current OCR defaults and reopen when the complete file digests and runtime prerequisites can be verified.

### Page and arm accounting before reopening

| Page | RapidOCR | Granite CPU DocLang | Granite GPU DocLang | Granite table | Unlimited-OCR reference |
|---|---|---|---|---|---|
| F1 invoice | Not run | Not run | Not run | Out of scope | Not run |
| F2 digital PDF | Not run | Not run | Not run | Out of scope | Not run |
| T1 table | Not run | Not run | Not run | Not run | Not run |
| C2 columns | Not run | Not run | Not run | Out of scope | Not run |

The two published digests do not identify the five remaining configuration and template files. No baseline interpreter or optional reference was qualified. No fixture generator ran and no rendered PNG hashes, ground truth, converted Markdown or raw model outputs were produced. No weights or trial environments were created by this preflight.

| Criterion | Evidence unavailable |
|---|---|
| T1 structure | Grid comparison for each of `<table>` and `<doclang>`, raw OTSL and separate converter error record |
| C2 order | Scripted block comparison and maintainer confirmation |
| GPU | Idle baseline and 10 Hz device samples including load for the 6144 MiB delta limit |
| CPU | Thread count, load time and median per-page time excluding load for the 60-second limit |
| Recall | Each page's difference from RapidOCR against the two-point allowance, excluding C2 formulas |
| Offline operation | Per-second process tree connection samples for the zero external connection rule |

None of these criteria can be scored. No inference on the reference GPU took place and no lower-memory tier is established. The optional reference would be outside the timed comparison. No measured candidate exists for an M5 use decision.

### Superseded preflight file identity on 2026-12-20

The [reviewed file](protocol.md) has the following SHA-256 digests. These were calculated after the December 19 stop. They do not establish a prior freeze or authorize a run.

- Windows checkout bytes 2a557983d46e4cb76e3595bb85ceb1b9dde3f91590ed53bb401a41255b141842
- UTF-8 with LF line endings and original final newline preserved fc673d915a4607817f59ffe3553e6df46648e3c483a88e05aea541d51e8eb812
