# Model and runtime acceptance bar

**Status**: living reference. Introduced in v2.4.9 Phase 1.
**Applies to**: every proposal to add a model, a model variant, or a Python runtime to Nexus.
**Enforced by**: [`tests/unit/docs/v2.4.9-model-acceptance.test.ts`](../../tests/unit/docs/v2.4.9-model-acceptance.test.ts), which asserts the two job-map invariants below mechanically; [`.claude/agents/nexus-standards-judge.md`](../../.claude/agents/nexus-standards-judge.md) on review, for the judgement the test cannot make; and the catalog invariant tests in `scripts/installer/tests/test_catalog_invariants.py`.

## Why this document exists

Nexus ships a curated catalog, not a model zoo. Every entry costs a download the user waits for, a row in a picker they have to read past, a fit-gate decision on their hardware, a license they inherit, and a support surface someone has to keep working on Windows, macOS, and Linux. Breadth is only an asset while every entry still works on every supported platform; past that point it is a maintenance bill charged to the next release.

So the catalog is organised as a **job map**. Every entry owns at least one named job, and every job has exactly one holder. A proposal is accepted on one of two grounds and no others:

1. It **takes a job** from its current holder, with measured numbers from this project's own hardware.
2. It **claims a job nobody holds**.

"It benchmarks well" is not a job. Neither is "it is newer", "it is more popular", or "it scores higher on a leaderboard". A job is a seat in the map below, and seats are occupied.

## How the map is built

The jobs are not invented for this document. They are read off the two files that already decide what users get:

- [`core/registry/catalog.json`](../../core/registry/catalog.json) -- the 39 curated installable entries, each with a `type`, a `task`, a `vramGB` floor, and a license.
- [`core/registry/recommended.json`](../../core/registry/recommended.json) -- the per-hardware-tier default selections. Its `tiers` map (`cpu`, `8`, `12`, `16`, `24`) times its sections (`chat`, `agentic`, `embed`, `image`, `video`, `audio`, `document`) is what the installer pre-ticks and what Settings offers first.

An entry that holds a slot in `recommended.json` holds a **default job**: it is pre-ticked for some class of hardware, so a user gets it without choosing it. An entry that holds no slot holds an **opt-in job**: it is in the catalog because it does something no default does, and the user has to go and get it.

That distinction carries most of the weight in this document. The bar for taking a default job is higher than the bar for claiming an opt-in job, because a default reaches users who never evaluated the choice.

## The job map

### Default jobs (pre-ticked by `recommended.json`)

| Job | Holder | Tier(s) |
|---|---|---|
| cpu-tier chat default | `gemma4:e2b` | cpu |
| cpu-tier dedicated agentic default | `lfm2.5:2.6b` | cpu, and inserted at 8 |
| cpu-tier agentic last-resort fallback | `qwen3.5:4b` | cpu |
| 8 GB chat-and-agentic default | `gemma4:e4b` | 8 |
| 12 and 16 GB chat-and-agentic default | `gemma-4-12b-it-gguf` | 12, 16 |
| 24 GB chat-and-agentic default | `gemma4:31b` | 24 |
| 8 and 12 GB coding-specialist fallback | `qwen3.5:9b` | 8, 12 |
| 16 GB coding-specialist fallback | `gpt-oss:20b` | 16 |
| 24 GB coding-specialist fallback | `qwen3-coder:30b` | 24 |
| app-wide memory embedder (required default) | `embeddinggemma` | all |
| 8 and 12 GB image default | `juggernaut-xl-v9` | 8, 12 |
| 16 and 24 GB image default | `realvisxl-v5` | 16, 24 |
| 16 GB video default | `wan2.1-t2v-1.3b` | 16 |
| 24 GB video default | `wan2.2-ti2v-5b` | 24 |
| speech-to-text default | `faster-whisper-large-v3` | all |
| text-to-speech default | `kokoro-82m` | all |
| cpu and 8 GB document OCR default | `rapidocr-ppocrv4` | cpu, 8 |
| 12 GB and above document OCR quality tier | `unlimited-ocr-3b` | 12, 16, 24 |

**Reading the agentic rows.** `recommended.json` stores agentic as an ordered preference list, not a single pick. The Gemma 4 variant is preferred because it covers chat and agentic with one download; the coding specialist is the in-list fallback taken only when no Gemma 4 variant fits; `lfm2.5:2.6b` exists as a *dedicated* agentic pick for hosts below the Gemma floor. Each of those is a separate job with one holder, which is why the same tier appears on more than one row.

### Opt-in jobs (in the catalog, not pre-ticked)

| Job | Holder |
|---|---|
| long-context embed opt-in, 32K per passage | `qwen3-embedding:0.6b` |
| index-continuity embedder, 8K, preserves an existing Nomic index | `nomic-embed-text` |
| 24 GB MoE worker candidate, native build | `nemotron-lightning:30b-a3b` |
| 16 GB MoE worker candidate, fits fully on the GPU at 32K context | `lfm2.5:24b-a2b` |
| 16 GB 1M-context MoE worker, expert-offload sibling | `nemotron-lightning:30b-a3b-offload` |
| 32 GB Dynamic-quant strong candidate | `muse-glimmer:30b-dynamic` |
| 17 GB K-quant strong candidate | `muse-glimmer:30b` |
| patient-tier frontier MoE | `inkling-small` |
| low-VRAM unrestricted-licence chat alternative | `minicpm5:2b` |
| 18 GB MoE chat step between `e4b` and `31b` | `gemma4:26b` |
| low-VRAM image safety net, INT4 via nunchaku | `sana-1.6b-int4` |
| native-4K image entry | `sana-1.6b-4k` |
| single-step preview image entry | `sana-sprint-1024` |
| 2K step of the SANA resolution ladder | `sana-1.6b-2k` |
| linear-attention 1024px SDXL-class entry | `sana-1.6b-1024` |
| segmentation utility weights, hidden from the picker | `sam2:hiera-tiny` |
| audio2video avatar entry, diffusion-pro gated | `longcat-video-avatar-1.5` |
| 720p efficiency video entry | `sana-video-2b-720p` |
| SANA auto-loaded VAE | `dc-ae-f32c32-sana-1.1` |
| SDXL canny-edge conditioning | `sdxl-controlnet-canny` |
| optional NVIDIA CUDA single-image splat generate | `triposplat` |

**v2.14.0 job move.** `lfm2.5:24b-a2b` took the 16 GB MoE worker job from `nemotron-lightning:30b-a3b-offload` on a local paired A/B over the 28 golden tasks (completion 19/19/21 vs 22/20/20, overlapping, counted as equal by owner decision; p95 turn time 10.3 s vs 18.8 s; no RAM spill vs about 12 GB spilled): [lfm-ab-results.json](../archives/v2/v2.14/development/lfm-ab-results.json). The Nemotron sibling keeps a distinct job, the 1M-token context window on 16 GB, which the LFM entry (131K) does not offer.

**v2.17.0 conditioning change.** The three SANA conditioning jobs were dropped with their holders: `Efficient-Large-Model/SANA-ControlNet-Canny`, `-Depth` and `-Pose` do not exist on Hugging Face (an unauthenticated metadata request returns 401, while a gated repository returns its metadata), so they could never be pinned or downloaded. By owner decision in T075, `sdxl-controlnet-canny` (`diffusers/controlnet-canny-sdxl-1.0`, OpenRAIL++, fp16 only) claims the uncovered SDXL canny-edge conditioning job; it pairs with the OpenCV Canny preprocessor and needs no estimator weights. Depth and pose conditioning hold no job: their preprocessors refuse with a typed reason, and no estimator is admitted. Evidence: [v2.17.0-conditioning-evidence.json](../archives/v2/v2.17/development/v2.17.0-conditioning-evidence.json).

### Runtime jobs

Runtimes are accepted on the same terms as models: a runtime owns a job, and a second runtime for the same job has to take it.

| Job | Holder | Requirement set |
|---|---|---|
| image and video diffusion execution | `runtimes/diffusion` | [`runtimes/diffusion/requirements.txt`](../../runtimes/diffusion/requirements.txt) |
| speech-to-text and text-to-speech execution | `runtimes/audio` | [`runtimes/audio/requirements.txt`](../../runtimes/audio/requirements.txt) |
| document OCR execution | `runtimes/ocr` | [`runtimes/ocr/requirements.txt`](../../runtimes/ocr/requirements.txt) |

A proposal that adds a runtime dependency to an existing set is not a new runtime, but it is not free either: it lands in the `pip-audit` surface for that set and in every installer that ships it. Say which set, and why the dependency cannot be avoided.

## Open questions

These are entries the map cannot cleanly assign, recorded rather than papered over. Per the rule above, a model that cannot be assigned a job is itself a finding.

**OQ-1 -- Eight compatibility bindings are deliberately outside the installable catalog.** The v2.17 binding contract retains `llama3.1:8b`, `llama3.2:3b`, `llama3.3:70b`, `qwen2.5:7b`, `qwen2.5-coder:7b`, `deepseek-coder:6.7b`, `hermes3:8b` and `hermes3:70b` for existing manually provisioned runtimes. They are format compatibility entries, not installer admissions or new default jobs. There are currently 20 `ModelCatalog.ts` entries and 17 installable LLM entries; 12 catalog entries have explicit format bindings. The cross-registry test below guards the entire intersection and both exception sets. Support tier: internal-compatible source binding; installed model/runtime qualification remains separate.

**OQ-2 -- Five catalog LLMs remain deliberately without an explicit coding binding.** `gemma4:e2b`, `gemma-4-12b-it-gguf`, `gemma4:26b`, `gemma4:31b` and `inkling-small` remain catalog-only aliases. The four known Gemma families retain the existing `gemma4-xml` family projection. Inkling's family has no qualified text-tool grammar, so its projection is `none`; a Llama or Gemma grammar is not inferred. No Inkling weights were acquired or run for this decision, and no model is admitted by a format fallback. Chat selections, recommended tiers and model defaults are unchanged. A future explicit Inkling binding requires its own evidence and the admission bar above.

**OQ-3 -- The cross-registry contract now covers both complete sets.** [The binding integration test](../../tests/integration/catalog-binding-contract.test.ts) compares all `catalog.json` LLMs through the actual alias resolver, all `ModelCatalog.ts` metadata against `models.json`, both production desktop projections and the real text-tool parsers. It enumerates the eight compatibility-only and five catalog-only exceptions, including shared-runtime siblings, and rejects an unexpected new exception. Run `npx vitest run --config configs/vitest.config.ts tests/integration/catalog-binding-contract.test.ts`. This is source contract evidence, not a live model or installed-build qualification.

**OQ-4 -- Catalog families and coding families have different scopes.** `ModelFamily` names explicit coding bindings; the installable catalog has a broader family namespace. Inkling remains deliberately unbound, so adding it to `ModelFamily` without a qualified codec would manufacture a coding capability. The existing Chat projection keeps its compatibility family/prompt shape while the unknown-family text-tool format is `none`. `codingAvailable` on that projection means an explicit `ModelCatalog` binding exists, not that the model is admitted, that `agentic: true` is proven, or that a `none` codec can call tools. Catalog intent, format availability and runtime qualification are separate checks.

**OQ-5 -- Use-restricted licenses in default slots carry inconsistent disclosure.** Only one catalog entry has a `licenseNote`: `lfm2.5:2.6b`. Three other default holders sit under licenses that impose use restrictions and carry no note -- `juggernaut-xl-v9`, whose own license string reads "CreativeML Open RAIL-M (no paid-API redeployment without a RunDiffusion license)", `realvisxl-v5` under OpenRAIL++, and the Gemma family under the Gemma Terms of Use. See the license posture below for what this document asks of new entries; the existing gap is recorded, not retroactively fixed here.

**OQ-6 -- A model can call tools correctly and still be unusable as an agent, and nothing in this map records that.** v2.4.10 added `minicpm5:2b` as an opt-in chat entry rather than the low-VRAM agentic default it was proposed as. The model emits well-formed tool calls in its documented nested-XML grammar, but `<function`, `</function>`, `<param`, and `</param>` are tokenizer special tokens (ids 18-21), and Ollama's detokenizer omits special tokens from the response string. All five parsers in `TOOL_FORMAT_NAMES` return zero calls on nine transcripts, and no parser can be written against delimiters that never arrive. The blocker is neither the model nor Nexus but the boundary between them, and this map has no column for "the runtime eats the format". The consequence is live: `lfm2.5:2.6b` keeps the cpu-tier dedicated agentic job, so low-VRAM users remain on the one catalog LLM whose licence caps free commercial use at USD 10M annual revenue. Evidence and the re-probe exit condition are in [`docs/archive/v2/v2.4/development/v2.4.10-model-evidence.md`](../archive/v2/v2.4/development/v2.4.10-model-evidence.md); tracked as DF-1.

**OQ-7 -- The catalog has one `contextWindow` field, so it cannot separate a trained context length from an extrapolated maximum.** The first such model, reviewed in v2.12 and declined (see [declined models](declined-models.md)), was trained at 262,144 tokens and claims 1,048,576 by extrapolation, with its vendor recommending 262,144 or less. It never entered the catalog, so one model did not justify a schema change. **Trigger**: a second model whose card claims a context window beyond its trained length reaches review under this document. Then, and not before, add an optional trained-length field (for example `trainedContextWindow`) and an invariant that `contextWindow` may exceed it only with a note that tells the user what the larger number means. Until then, review copy states the trained length wherever a card's headline number is an extrapolation. This open question is the living owner of the trigger formerly tracked as DF-150 (moved in v2.17.0).

## The bar

### Taking a job

A proposal that targets an occupied job must name the job, name the holder, and bring **measured numbers from this project's own hardware** on the axes that job is judged by. Vendor-reported figures and leaderboard positions do not count; the catalog already records `vendorReported` and `toolCallingBenchmark` separately for exactly this reason.

**Long-horizon agentic evidence.** Models or quantizations below 4 bits per weight and all agent-tuned quantizations must compete with the job holder on the same host in multi-turn, tool-using, long-context tasks using `nexus golden run` and its verifier metrics once v2.21.1 lands. Perplexity, single-turn math, short-context results and vendor agentic scores cannot qualify. The [efficiency comparison](../releases/v2/v2.21/comparisons/v2.21.5-comparison-efficiency-clipy-infinitary.md) reports a 3-bit Qwen3.8-27B within one point of BF16 on AIME (96.9% versus 97.7%) but weaker on DeepSWE, with about 150 tool calls per task and a 92K median context.

What has to be measured depends on the job:

- **A chat or agentic default**: peak resident memory against the tier's VRAM budget, tokens per second on a representative prompt, and for an agentic job a local transcript proving it actually calls tools in the format the binding claims. `toolCallingVerified: true` without a `toolCallingBenchmark` is a validation failure, not a claim.
- **A coding-specialist fallback**: the above, plus why it beats the Gemma variant that already covers chat and agentic with one download. Displacing a one-download-covers-two-jobs holder costs the user a second download, and the numbers have to be worth that.
- **An embedder**: dimension, passage window, and an explicit statement about the index. Switching the app-wide memory embedder forces a reindex of every existing user's on-disk memory, which is a migration, not a swap.
- **An image or video default**: VRAM floor, wall-clock for one generation at the tier's target resolution, and output the reviewer can look at.
- **A runtime**: the dependency delta, the platforms it was built on, and what breaks on the platforms it was not.

A proposal that cannot produce the numbers is not rejected on principle. It is an opt-in entry until someone measures it.

### Claiming an uncovered job

A proposal claiming a job nobody holds has a lighter evidentiary load and a heavier one on definition. Say what the job is in the vocabulary of the map above -- a hardware tier, a section, a modality, a resolution step, a license posture -- and say why no current holder covers it. "No current entry does X" is checkable; a reviewer can look. If the job turns out to be a relabelling of an occupied one, the proposal is a take, and the numbers are back.

An uncovered job that is real but that nobody has hardware to test lands as an opt-in entry, gated below the VRAM floor via `hideBelowVramGB` or the `utility` and `opt-in` tags, exactly as `inkling-small` and `longcat-video-avatar-1.5` are today.

### What both routes require

- A license posture that clears the section below.
- A `source` block with a pinned `revision` and a real `sha256`, or a documented reason the protocol verifies digests on its own. Ollama-sourced entries delegate digest verification to `ollama pull` and carry no `sha256`; Hugging Face entries do not get that exemption.
- Card copy that argues from license, size, context window, and architecture. Vendor benchmark numbers and suite names do not belong in card copy.
- A statement of which of the three runtimes, if any, has to change.
- A GGUF that is not in the official Ollama library is served through Ollama's own `hf.co/<org>/<repo>:<quant>` pull path, with `weights.files[]` keeping the real SHA-256. It does not switch to `protocol: "huggingface"`, because a weights download alone does not serve the model to Coding or Chat. If the publisher later ships an official Ollama library tag, `source.url` is re-pointed and the pin kept. This is how both LFM2.5 entries ship (DF-17, closed as policy in v2.17.0).

### Models marketed as uncensored

A model marketed as uncensored, abliterated or otherwise safety-reduced faces the same bar as any other proposal: it must take or claim a job, clear the license posture, fit the hardware with measured numbers, and pass the quality and tool qualification gates for that job. The label neither admits nor excludes it. Tool permission enforcement and confirmation tiers apply unchanged, because they guard the user's machine whatever the model will say. This is the owner's product decision recorded for DF-142 in v2.17.0 ([product decisions](../archives/v2/v2.17/development/v2.17.0-product-decisions.md)); it admits no model by itself.

## License posture

The project has already made license-driven catalog decisions, so this section describes a revealed policy rather than a new one. The clearest worked example is [`v2.4.10-adoption-minicpm5-mistral-models.md`](../archive/v2/v2.4/plans/v2.4.10-adoption-minicpm5-mistral-models.md), whose whole argument is that routing every CPU-only and sub-4 GB user to a revenue-capped license is a harm worth a release to fix, because those users have the least hardware freedom to pick something else.

**For a pre-ticked default**, the acceptable postures are:

- **Permissive** (Apache-2.0, MIT, BSD): accepted without further argument. This is the default expectation for any new default holder.
- **Custom but unrestricted in use** (the Gemma Terms of Use, as shipped on the primary chat default across four tiers): accepted, with the license named in the entry and, per OQ-5, a `licenseNote` stating what the terms actually require.
- **Use-restricted** (the RAIL family, redeployment restrictions): accepted only with a `licenseNote` that states the restriction in plain language, because the user inherits it without having chosen the model.
- **Commercially capped** (a revenue ceiling on free use, as in the LFM Open License v1.0): **not acceptable for a pre-ticked default when an alternative fits the same tier.** Where no alternative fits, it ships with a `licenseNote` and an open commitment to replace it; that commitment is what v2.4.10 is discharging. A proposal must not create a new instance of this.
- **Territory-restricted** licenses grant no rights in named countries or regions and are unacceptable for a pre-ticked default.

**For an opt-in entry**, any license is acceptable provided it is named accurately in `license`, linked in `licenseUrl`, and any use restriction is stated in `licenseNote`. The user is choosing it deliberately, so disclosure carries the weight that exclusion carries for defaults.

A **territory-restricted** opt-in requires a `licenseNote` naming every excluded territory and explaining whether the exclusion covers generated outputs. The first such entry must add a structured `licenseExcludedTerritories` field with nonempty validation in `core/registry/catalog.ts` and a catalog test requiring the `opt-in` tag, matching disclosure and exclusion from every `recommended.json` tier. The [HunyuanVideo-1.5 review](../releases/v2/v2.21/comparisons/v2.21.0-comparison-qwen-hunyuan-sophon-rune.md) records that `tencent-hunyuan-community` excludes the European Union, the United Kingdom and South Korea and forbids use of outputs outside its Territory. Nexus has no installer region gate and this rule adds none.

**Neither route accepts** a license that forbids redistribution of the weights the installer downloads, a license whose terms cannot be read from a stable URL, or an entry whose license field says "Apache-2.0" when the model card says otherwise. The last one is the failure mode worth naming: the label is what the invariant test checks, so a wrong label defeats the check rather than tripping it.

## Breadth is not the goal

Every entry above is a maintenance commitment on three platforms. When a proposal cannot take a job and cannot name an uncovered one, the correct outcome is to decline it, and declining is not a judgement about the model. `Ministral 3 14B` was cut from v2.4.10 on exactly these grounds: its only argument was license cleanliness against terms the catalog already ships as a default without incident, and it would have cost an 8.24 GB download, a catalog entry, an invariant, and four assertions to deliver an untagged row.

The same test applies in the other direction. An entry that no longer holds its job, because something took it or because the job stopped existing, is a removal candidate. The map is the record of which entries still have a reason.

Declined proposals and the conditions that would reopen them are listed in [declined-models.md](declined-models.md).

## Qwen3.8 family

The [decision index](declined-models.md) covers three Qwen3.8 derivatives, NariQ, Ternary Bonsai 2.5 27B and Edge0-145B.

"3.8" is a release line, not a parameter count. That mislabel has been observed twice. Evidence for one row never transfers to another.

| Name | Parameters | Architecture | llama.cpp architecture id | Approximate smallest artifact | Status |
|---|---|---|---|---|---|
| `Qwen/Qwen3.8-Flash-Next` | 125B total, 6B activated per token, plus 51B n-gram embeddings and 4B MTP parameters (surfaces may report 176B to 180B) | MoE | `qwen4exp` (v2.4.0 comparison HF API inventory, 2026-08-28) | about 105 GB smallest observed listing | rejected v2.3.0 |
| `Qwen/Qwen3.8-27B` | 27B dense | hybrid groups of three Gated DeltaNet blocks plus one gated-attention block | `qwen35` | about 17 GB at Q4-class | not admitted |
| `Qwen/Qwen3-8B` | dense 8B, unrelated to this family | dense | not a Qwen3.8 architecture id | official Ollama tag `qwen3:8b` | not proposed |

### Empero 35B-A3B distill

`empero-ai/Qwen3.8-35B-A3B-Distill` is a community distill into a Qwen3.6-35B-A3B shape (about 3B active), not the 27B dense model in the table above. It does not take the 24 GB MoE job held by `nemotron-lightning:30b-a3b`, because Nexus has no measurement of this distill. Vision needs a separate `mmproj`, and Ollama does not load that as a sidecar file. The parent card says some training prompts came from a free community endpoint. The teacher list includes Qwen3.8 Flash Next, which [the v2.3.0 admission record](../archive/v2/v2.3/development/model-admission-qwen38.md) already refused. The license chain is unreviewed.

Not admitted, no catalog row.

### Arete-27B and DSpine drafter

`NousResearch/Arete-27B` is a supervised fine-tuning derivative of Qwen3.8-27B. Hugging Face metadata declares Apache-2.0. The announcement gives no license, and its Terminal-Bench score uses a configuration the authors describe as nonstandard. See [comparison S11](../archives/v2/v2.17/comparisons/v2.17.2-comparison-november-model-wave.md#s11-arete-27b).

`tencent/Qwen3.8-27B-DSpine-b16` and the community GGUF implement a speculative-decoding drafter that requires a llama.cpp fork branch. See [comparison S13](../archives/v2/v2.17/comparisons/v2.17.2-comparison-november-model-wave.md#s13-qwen38-27b-dspine).

Both inherit Qwen3.8-27B's admission status. Evidence for either derivative applies only to that artifact. An official Ollama library tag for the artifact is required to reopen the bar below.

Not admitted, no catalog row.

### Contested job

Qwen3.8-27B, if proposed, would contest the 24 GB coding-specialist fallback job held by `qwen3-coder:30b`. Taking that job requires measured numbers from this project's own hardware, on the terms in "Taking a job" above.

### Reopening the bar

Neither path below admits a model. Each one only reopens the existing acceptance bar and the six gates in [the v2.3.0 Flash-Next record](../archive/v2/v2.3/development/model-admission-qwen38.md).

1. An official Ollama library tag exists for the artifact at `ollama.com/library` (not an `hf.co/` community pull). That reopens the bar for text-only chat and coding use, on the same terms `qwen3-coder:30b` holds its job today.
2. That tag additionally lists vision among its capabilities on the library page. That reopens the bar with vision in scope. The observable is what the library page lists, not an inference about `mmproj` files. Ollama does not support separate `mmproj` projector files, which is why every vision model in the catalog (`qwen3.5:9b`, `qwen3.5:4b`, `gemma-4-12b-it-gguf`) uses an official library tag and none uses an `hf.co` pull.

### What the catalog guard covers

The invariant in `scripts/installer/src/nexus_installer/catalog_invariants.py` governs curated catalog admission only. It does not constrain what a user's locally installed Ollama will serve, which reaches the desktop through runtime model discovery in `desktop/sidecar/src/models/modelsService.ts`. A green CI run is therefore not a runtime guarantee.

Admitted ids: none. `QWEN38_ADMITTED_IDS` in the invariants module is authoritative. This sentence mirrors that list.

## Changing this document

Existing `requiredRamGB` facts are validated and forwarded through the registry and model-list interface. Settings compares them with reported system RAM when ordering cards and gating downloads. The job map continues to use the existing catalog entries and tier selections; correcting a memory requirement remains subject to this acceptance bar.

The map goes stale the moment `catalog.json` or `recommended.json` changes. A change to either that adds, removes, or re-tiers an entry updates this document in the same commit, and the open questions above are either resolved or restated with what was learned. A job that quietly acquires a second holder is the specific failure this document exists to catch.
