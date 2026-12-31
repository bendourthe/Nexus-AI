# Handbook review

On 2026-12-20 the local candidate used base `a41a00b767ce564e56eaef9491d0bd910a25e993` plus uncommitted changes. The six JSON receipts identify the exact inputs. This review covers the documentation and its rendered behavior. It makes no new installed-product qualification claim.

## Updated pages

- Architecture atlas. The new coding row connects the editable lesson draft to `modules/coding/restart/LessonsDraft.ts`. Confirmation screens the edit again, saves the lesson, then creates the child session. The draft service performs no workspace rollback. The original session survives.
- Transcript and workspace. The new instructions match Session actions, Restart fresh, Confirm and Cancel in `CodingPage.tsx`. The busy state disables restart. The review dialog distinguishes listed writes from unlisted terminal changes. The service returns another draft if screening changes the edit. `ChatExplorerStore.ts` persists folder colors independently of workspace selection.

## Retained pages

- Installer runtime. The provisioning lease uses the process start identity and attempt nonce. The runtime provisioner uses atomic replacement. The repair implementation records repairing, ready and failed states.
- Local media runtime. `runtimeFactory.ts` exposes shared readiness and repair states. The packaged smoke harness checks image content and probes video dimensions, duration and decoded frames.
- Generation recovery. The image viewer exposes Recovery checkpoints and Restore and save. The smoke script records the supplied installer hash and artifact hashes. Its probes assume installation has already occurred.
- Document output. The remaining tool names in the tool handlers are comments in the retired adapter. The desktop security setting still offers parse_document. The existing evaluation link resolves to the archived record.

All relative Markdown targets in the six source files resolved. The living decision directory, documentation index, development log and task tracker exist. No handbook opted out of presentation. The HTML pages contain identical content in both candidates after line-ending normalization. The common browser run used the combined checkout. The candidate-specific receipts retain distinct source hashes.
