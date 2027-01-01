# Nexus AI Studio -- Release Acceptance Testing Protocol

**Audience**: Automated QA runs (VM + desktop automation) and maintainer manual verification before shipping a release.
**Release Gate**: Every section below must be exercised with recorded evidence (screenshots, MP4 recordings, and logs), every rubric dimension must score **>= 90 / 100**, and **zero** unresolved P0/P1 defects may remain.

---

## 1. Test Environment & Clean VM Setup

### 1.1 Automated VM Setup (Windows Sandbox)

Run installer verification inside a clean, disposable Windows Sandbox VM so no pre-existing developer state, PATH entries, or cached runtimes mask first-run defects:

1. Download the target release `NexusSetup.exe` and `SHA256SUMS.txt` into `C:\Nexus-QA\vm-share\`.
2. Verify the installer SHA-256 against `SHA256SUMS.txt` before launch:
   ```powershell
   (Get-FileHash 'C:\Nexus-QA\vm-share\NexusSetup.exe' -Algorithm SHA256).Hash.ToLowerInvariant()
   ```
3. Launch the clean Sandbox configuration (`C:\Nexus-QA\sandbox\nexus-qa-sandbox.wsb`) with `<vGPU>Enable</vGPU>`, `16384 MB` RAM, and `C:\Nexus-QA\vm-share` mapped to `C:\Users\WDAGUtilityAccount\Desktop\NexusQA`.
4. Confirm the Sandbox boots cleanly with zero pre-installed `Nexus AI Studio`, `Ollama`, or developer Python venvs.

### 1.2 Host Hardware & Local Models (Application Acceptance)

For full GPU-accelerated multi-model testing (Chat, Coding, Image, Video), use the reference host (RTX 3080 Ti 16 GB or equivalent) with a clean isolated profile (`C:\Nexus-QA\`) and non-private fixtures:

- **Chat models (>= 3)**: `gemma4:latest`, `gemma4:12b`, `qwen3.5:9b`
- **Coding model (>= 1)**: `qwen2.5-coder:14b`
- **Image models (>= 2)**: `sana-sprint-1024`, `juggernaut-xl-v9`
- **Video models (>= 2)**: `wan2.1-t2v-1.3b`, `wan2.2-ti2v-5b`
- **Reference fixtures (`C:\Nexus-QA\fixtures\`)**: `adult-with-jacket.png` + `jacket-mask.png`, `wood-desk-red-mug.png` + `mug-mask.png`, `lake-cabin.png`

---

## 2. Installer Protocol (`I-01` - `I-08`)

Capture a full-window screenshot at **every** wizard page and transition, and grade each screenshot on the **7-Point Visual Rubric**:

1. **Format & Layout**: balanced margins, aligned controls, zero overlapping or clipped text at 100% and 125%/150% DPI scaling.
2. **Typography & Contrast**: crisp hierarchy, readable body and muted labels, accessible contrast on all buttons and states.
3. **Visual Consistency**: unified palette, button heights, spacing scale, and brand marks across all pages.
4. **User-Friendliness**: clear primary action, helpful defaults, plain-language explanations without developer jargon.
5. **Relevance & Density**: no walls of text, no redundant warnings, every visible control serves a clear user decision.
6. **Optimization & Responsiveness**: instant page transitions, no frozen UI thread, zero stray Windows console flashes.
7. **Progress & Time-Estimate Truthfulness**: progress bar advances monotonically, phase labels match actual work, and remaining-time estimates never freeze indefinitely or jump erratically.

| ID | Step / Check | Expected Outcome | Evidence |
|---|---|---|---|
| `I-01` | Integrity & SmartScreen (`OA-02`) | `NexusSetup.exe` SHA-256 matches `SHA256SUMS.txt`; unsigned SmartScreen observation recorded accurately. | Hash log + screenshot |
| `I-02` | Page 1: Welcome | Clean branding, version matches target release, clear Next/Cancel actions, zero clipping. | `01-welcome.png` |
| `I-03` | Page 2: Hardware / GPU Detection | Accurately detects GPU/VRAM (or clean CPU/vGPU fallback in VM), explains tier recommendation clearly. | `02-hardware.png` |
| `I-04` | Page 3: Prerequisites | Checks WebView2/runtime prerequisites accurately without false failures or hidden console windows. | `03-prerequisites.png` |
| `I-05` | Page 4: Component & Model Selection | Clear disk-space totals, sensible defaults, checkboxes toggle cleanly, custom install path works. | `04-components.png` |
| `I-06` | Page 5: Installation Progress | Real progress percentage, honest step labels, truthful ETA, responsive Cancel button, zero UI freezes. | `05-progress-*.png` |
| `I-07` | Page 6: Completion & Launch | Clear completion summary, "Launch Nexus AI Studio" works, installed `Nexus AI Studio.exe` version matches target. | `06-complete.png` + version check |
| `I-08` | Installed Binary & Uninstall Check | `Nexus AI Studio.exe` starts without missing VC++ DLLs (`0xC0000135`), zero console windows flash, uninstaller registered cleanly. | Launch screenshot + log |

---

## 3. Application Launch, Navigation, & Settings (`A-01` - `A-08`)

| ID | Check | Expected Outcome | Evidence |
|---|---|---|---|
| `A-01` | Cold Launch & Health | App opens within target budget, Tauri shell + Node sidecar healthy, zero error toasts, zero console windows. | Screenshot + `host.log` |
| `A-02` | Four-Pillar Navigation | Switching between Chat, Coding Agent, Image Studio, Video Lab, and Settings is instant with consistent active states. | Screenshots per pillar |
| `A-03` | Settings: Theme & Layout | Dark/light theme toggle and layout controls apply consistently with zero unreadable text or broken icons. | Before/after screenshots |
| `A-04` | Settings: Persistence Across Restart | Changed settings (theme, default model, telemetry/privacy toggles) persist identically after full app restart. | Restart comparison |
| `A-05` | Settings: Local Adapter Loopback Guard | Loopback endpoints (`127.0.0.1`) register cleanly; `0.0.0.0`, LAN (`192.168.x.x`), remote `https://`, and `file://` are rejected citing MCP Registry Policy. | Error capture + log |
| `A-06` | Settings: Model Manager & Runtime Health | Installed Ollama, diffusion, video, and audio models display accurate status, disk sizes, and repair hints if missing. | Screenshot |
| `A-07` | Responsive Layout (1280x800 & 1920x1080) | Zero horizontal overflow, clipped buttons, or overlapping sidebars at both window sizes. | Screenshots |
| `A-08` | Clean Shutdown | Closing the window terminates sidecar and runtime children cleanly (zero orphan `node.exe` / `python.exe` processes). | Process check log |

---

## 4. Chat Pillar & Multi-Model Continuity (`C-01` - `C-09`)

Exercise across **all 3 chat models** (`gemma4:latest`, `gemma4:12b`, `qwen3.5:9b`):

| ID | Check | Expected Outcome | Evidence |
|---|---|---|---|
| `C-01` | Model Loading & Switching | Each model loads cleanly, displays modern loading animation + truthful status, and answers without stale context from prior model. | Clip + screenshots |
| `C-02` | Factual Accuracy & Hallucination Guard | Answers verifiable factual prompts accurately and refuses to fabricate unknown private facts. | Transcript + screenshot |
| `C-03` | Streaming Animation & Truthful Timing | Token streaming is smooth with no layout jitter; elapsed timer increments monotonically and stops on completion. | MP4 clip |
| `C-04` | Cancel / Stop & Recovery | Clicking Stop halts generation promptly, cleans up spinner/stop state, and allows an immediate follow-up turn. | Screenshot + clip |
| `C-05` | Attachment Parsing (TXT / PDF / Image) | Attached note/document/image is parsed locally, previewed accurately, and referenced truthfully in the reply. | Screenshot + transcript |
| `C-06` | Multi-Session Switching & Isolation | Creating Session A and Session B, switching back and forth preserves exact message order, model badge, and zero cross-session bleed. | Screenshots + log |
| `C-07` | Session History Persistence Across Restart | Restarting Nexus restores all sessions, titles, timestamps, and full transcripts intact. | Before/after screenshots |
| `C-08` | Long-Term Memory Recall | Fact stored in Session A is recalled when appropriate and remains isolated to the active project scope. | Transcript |
| `C-09` | Voice Input / TTS (`kokoro-82m`) | Offline voice synthesis starts on the first lead-in clause with no outbound network calls (`HF_HUB_OFFLINE=1`). | Audio/latency log |

---

## 5. Agentic Coding Pillar & Tool Use (`G-01` - `G-09`)

Run in a **disposable workspace** (never a private production repo) with `qwen2.5-coder:14b`:

| ID | Check | Expected Outcome | Evidence |
|---|---|---|---|
| `G-01` | Workspace Selection & Indexing | Disposable project opens cleanly; codegraph/workspace memory initializes without errors. | Screenshot |
| `G-02` | File Creation & Editing Tool Use | Agent creates a requested file and edits an existing file with exact requested contents (verified independently on disk). | File diff + screenshot |
| `G-03` | Terminal Command Execution | Agent runs a verification command (e.g., `node` or test script), shows real stdout/exit code, and never invents tool success. | Command receipt + screenshot |
| `G-04` | Manual Confirmation Gate (`ConfirmationGate` / `AskInbox`) | Mutating/terminal actions pause for explicit user approval, display exact arguments, and never auto-approve. | Approval dialog screenshot |
| `G-05` | Environment Scrubbing & Secret Redaction | Secrets in env or tool output are scrubbed/redacted (`scrubEnv` + `redactSecrets`) and never leaked into chat or logs. | Log inspection |
| `G-06` | Operation Journal & Completion Evidence | Executed tool steps are recorded in `OperationJournal` and completion claims match actual workspace state. | Journal/log check |
| `G-07` | Diff Review & Rejection | Rejecting a proposed edit or command leaves the workspace untouched and allows the agent to recover cleanly. | Screenshot + disk check |
| `G-08` | Session Recall & Continuity | Switching away from the coding session and restarting Nexus preserves the coding transcript, tool cards, and workspace binding. | Screenshots |
| `G-09` | Workspace Memory Export / Import | Exporting and restoring project-scoped memory succeeds cleanly without corrupting other projects. | Export artifact + log |

---

## 6. Nexus Commands Protocol (`K-01` - `K-08`)

Verify slash commands in the Coding Agent / extension composer and Nexus CLI commands:

| ID | Command | Expected Outcome | Evidence |
|---|---|---|---|
| `K-01` | `/setup` (or `/setup-project`) | Command resolves in slash autocomplete, runs cleanly in disposable workspace, and produces structured setup output. | Screenshot + output |
| `K-02` | `/plan` | Generates a structured, phase-ordered plan artifact without mutating source files prematurely. | Screenshot + output |
| `K-03` | `/implement` | Executes a scoped phase/task cleanly with verification steps and accurate status reporting. | Screenshot + output |
| `K-04` | `/update` | Reports/updates docs, status, or changelog cleanly without corrupting unrelated files. | Screenshot + output |
| `K-05` | `/visualize` (or diagram/UI visualization) | Renders a clean visual artifact/diagram without broken layout or syntax errors. | Screenshot |
| `K-06` | `/review` | Performs a structured code review against the disposable workspace and surfaces concrete, grounded findings. | Screenshot + output |
| `K-07` | `/creative-brief` | Creates or reopens `briefs/<name>.md` in the workspace with `incomplete` status until fields are confirmed; zero external calls. | File check + screenshot |
| `K-08` | Nexus CLI (`skills audit`, `check`, `status`) | `node bin/nexus.mjs skills audit` and `node bin/nexus-check.mjs` run cleanly with accurate exit codes and zero mutations. | CLI log |

---

## 7. Image Studio Generation & Edit Fidelity (`M-01` - `M-06`)

Exercise across **>= 2 local image models** (`sana-sprint-1024`, `juggernaut-xl-v9`):

| ID | Check | Expected Outcome | Evidence |
|---|---|---|---|
| `M-01` | Text-to-Image Generation | Generates a clean, prompt-faithful image with both models; zero blank/corrupt PNGs. | Generated PNGs + screenshots |
| `M-02` | Progress Animation & Truthful ETA | Step counter, progress bar, and remaining-time estimate advance smoothly and truthfully from start to finish. | MP4 clip + timer log |
| `M-03` | Attached-Image Edit (Portrait Jacket) | Attach `adult-with-jacket.png` and request changing the navy jacket to emerald green; subject identity, face, pose, lighting, and neutral background remain preserved while the jacket changes. Passes `region_check` + side-by-side visual review. | Side-by-side PNGs + `region_check` |
| `M-04` | Attached-Image Edit (Wooden Desk Red Mug) | Attach `wood-desk-red-mug.png` and request changing the red mug to matte cobalt blue; desk grain, framing, and background remain unchanged while the mug changes. Passes `region_check` + side-by-side visual review. | Side-by-side PNGs + `region_check` |
| `M-05` | Generation Cancellation & VRAM Cleanup | Canceling mid-generation stops the Python diffusion worker promptly and frees GPU VRAM for the next job. | Log + VRAM check |
| `M-06` | History Persistence & Reopen | Restarting Nexus preserves generated and edited images in the gallery and allows reopening/continuing from prior assets. | Restart screenshots |

---

## 8. Video Lab Generation & Reference Fidelity (`V-01` - `V-06`)

Exercise across **>= 2 local video models** (`wan2.1-t2v-1.3b`, `wan2.2-ti2v-5b`):

| ID | Check | Expected Outcome | Evidence |
|---|---|---|---|
| `V-01` | Text-to-Video Generation | Generates a playable MP4 clip with coherent motion and prompt fidelity (`ffprobe` confirms valid frames and duration > 0). | MP4 + `ffprobe` log |
| `V-02` | Attached-Image / Reference Video (`lake-cabin.png`) | Attach `lake-cabin.png` and request gentle ripples on the lake with drifting clouds; cabin, shoreline, trees, and framing stay faithful to the reference image across sampled frames. | Reference vs sampled frames + MP4 |
| `V-03` | Video Edit / Continuation Fidelity | Follow-up modification preserves scene identity and applies the requested motion or lighting change cleanly. | Sampled frames + MP4 |
| `V-04` | Progress Animation & Truthful ETA | Multi-step diffusion + VAE decode progress and remaining-time display are truthful, smooth, and never stuck at 0% or 99%. | MP4 clip + timer log |
| `V-05` | Cancellation & GPU Recovery | Stopping a video job terminates the worker cleanly and allows an immediate follow-up generation without OOM. | Log + VRAM check |
| `V-06` | Playback Controls & Export | In-app video player scrubs/plays smoothly and exported MP4 plays cleanly in external players. | Screenshot + `ffprobe` |

---

## 9. UI Polish, Animations, & Resilience (`U-01` - `U-05`, `S-01` - `S-05`)

| ID | Check | Expected Outcome | Evidence |
|---|---|---|---|
| `U-01` | Animation Consistency | Loading skeletons, spinners, streaming cursors, and progress bars share a cohesive, modern visual language across all pillars. | Clips + screenshots |
| `U-02` | Empty States & Error States | Every pillar shows helpful empty-state guidance and actionable recovery hints on error (no raw stack traces in UI). | Screenshots |
| `U-03` | Keyboard Navigation & Focus | Tab order, Enter/Shift+Enter composer submit, Escape cancel, and focus rings work cleanly. | Walkthrough note |
| `U-04` | Truthful Time Estimates Audit | Compare displayed elapsed/ETA values against wall-clock timestamps across Chat, Image, Video, and Installer; reject wild jumps or frozen clocks. | Timer audit log |
| `U-05` | Visual Density & Alignment | Zero overlapping badges, truncated primary labels, or cramped toolbars at 1280x800 and 1920x1080. | Screenshots |
| `S-01` | Offline Containment | With outbound network blocked (or inspected), Chat, Coding, Image, Video, and Audio run from local weights with zero unexpected remote fetches. | Network/offline log |
| `S-02` | Ollama Disconnected Recovery | Stopping Ollama mid-session surfaces a clear, truthful offline banner and recovers cleanly when Ollama restarts. | Screenshots |
| `S-03` | Rapid Session Switching Stress | Rapidly clicking across 5+ sessions causes zero race-condition overwrites, blank panes, or unhandled console errors. | Console log + clip |
| `S-04` | Large Output / Code Block Rendering | Long markdown responses with tables and syntax-highlighted code blocks scroll smoothly without freezing the WebView. | Screenshot |
| `S-05` | Zero Console Window Leaks | Full session across all 4 pillars spawns zero visible `cmd.exe` / `powershell.exe` / `python.exe` console flashes on Windows. | Screen recording |

---

## 10. Scoring Rubric & Iterative Fix Loop

Every executed case is graded on a **0-100 integer scale** across all applicable dimensions (`installer_ux`, `layout_visuals`, `animations_timing`, `functional_accuracy`, `edit_fidelity`, `agent_safety`, `resilience`):

- **100**: Full compliance, zero polish issues.
- **90-99**: Production-ready, minor non-blocking polish notes only.
- **< 90**: **Release blocker** -- log defect with timestamp, expected behavior, actual behavior, screenshot/clip filename, and reproduction steps; fix the root cause, rebuild, and re-run affected tests until all dimensions reach **>= 90** with **0 unresolved defects**.

### Reviewing Evidence Programmatically

```powershell
$runner = Join-Path $HOME 'Documents\Projects\Development\Nexus-AI\scripts\studio_qa\run.py'
python -B $runner review '<evidence-dir>'
```

Exit `0` requires complete evidence hashes, all `reviews.json` entries reviewed at `>= 90/100`, `0` unresolved defects, and complete `coverage.json` inventory.

---

## 11. Manual Sign-Off Checklist (For Maintainer Final Pass)

- [ ] Verified `NexusSetup.exe` SHA-256 against published `SHA256SUMS.txt`
- [ ] Walked through all 6 installer pages in a clean VM / Windows Sandbox (`I-01`-`I-08`)
- [ ] Confirmed app launch, settings persistence, and loopback adapter guard (`A-01`-`A-08`)
- [ ] Tested >= 3 chat models, attachments, session switching, and restart persistence (`C-01`-`C-09`)
- [ ] Tested agentic file creation/editing, terminal execution, manual approval gate, and secret scrubbing (`G-01`-`G-09`)
- [ ] Tested Nexus commands (`/setup`, `/plan`, `/implement`, `/update`, `/visualize`, `/review`, `/creative-brief`, CLI) (`K-01`-`K-08`)
- [ ] Verified Image Studio generation and attached-image edit fidelity side-by-side (`M-01`-`M-06`)
- [ ] Verified Video Lab generation and reference-image video fidelity (`V-01`-`V-06`)
- [ ] Verified modern, consistent animations, truthful time estimates, offline containment, and clean shutdown (`U-01`-`U-05`, `S-01`-`S-05`)
- [ ] All rubric dimensions `>= 90/100` with `0` open defects
