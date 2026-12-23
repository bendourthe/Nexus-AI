# Installed Studio acceptance

Use the Windows journey after feature implementation, at a release candidate, and after correcting defects. Preview is safe to run unattended. Never schedule the live command, run it in CI, or reuse approval. Every attempt needs fresh user confirmation of the build, estimated duration, computer downtime, installation and local recording. The example budget is 108 to 460 minutes plus large downloads, review, fixes and retries. This is a planning estimate. Slow hardware can take longer.

## Offline checks

From the repository root in Windows PowerShell 5.1 with Python 3.11 or later, FFmpeg with libx264, ffprobe, the desktop test dependencies and an isolated Python environment, use the following commands.

```powershell
python -m pip install -r scripts/studio_qa/requirements.txt
python -m playwright install chromium
python -B -m unittest discover -s scripts/studio_qa -p "test_*.py"
python -B scripts/studio_qa/run.py preview scripts/studio_qa/example.json
```

Expect synthetic tests and an estimate for 51 cases. These checks exercise the driver, evidence and scoring without opening Nexus, installing the product, recording the screen or requesting model inference.

## Preparation

Use a disposable Windows account with no personal data, credentials or private projects. The wizard may install software and download models. Ensure adequate disk space for models and recordings. Use an empty application destination and an unlocked, interactive desktop. Keep evidence outside the repository. Do not upload raw captures.

Copy `scripts/studio_qa/example.json` to `C:\Nexus-QA\run.json`. Set the checkpoint, numeric release version, trusted installer path and published SHA-256, actual default wizard destination executable, and path to the installer-provisioned Node runtime. The example paths are placeholders. Use exact local IDs for at least three chat, two image, two video and one coding model. Check that the installed runtime and isolated profile can access these models. Use nonprivate reference pictures of a consenting adult in a jacket, a wooden desk with a red mug and a lake with a cabin. Supply same-size black masks with white covering only the jacket or mug. Never use real customer files.

## Supervised coverage

Add an optional JSON property such as `"walkthroughs": ["Session replay", "Plan mode", "Trace dashboard"]` with exact names from `feature_list.json`. Include each applicable feature outside the automated journeys. Each adds one to five minutes to the estimate. After the scripted cases the terminal shows each feature in order. Exercise it in Studio and return to the terminal to press D when finished or S to skip. The runner records the WebView and captures a still every ten seconds. Skips and five-minute timeouts remain open. Review each clip before citing it in the coverage record. Windows cannot establish Apple Silicon support.

## Live run

First preview the configured estimate. Tell the user the computer will be unavailable and obtain explicit confirmation for this attempt. Only then invoke the interactive run in Windows PowerShell at the repository root.

```powershell
python -B scripts/studio_qa/run.py preview C:\Nexus-QA\run.json
```

```powershell
python -B scripts/studio_qa/run.py run C:\Nexus-QA\run.json
```

The interactive prompt shows a unique phrase. Enter cancels. The runner checks installer integrity again before launch. It tracks the wizard and its children, expects five pages, checks the installed product version and then launches a separate profile. Unexpected dialogs, permission requests, unavailable features and missing evidence require inspection. Never automatically grant tool or elevation requests. The agent uses a disposable project. Inspect every command before allowing it.

## Monitoring

Use the printed evidence directory under `$HOME\Nexus-QA`. Watch `latest.jpg`, timestamped `events.jsonl`, step screenshots and per-case MP4 files. Inspect `report.html` after each case. Check skipped steps, loading transitions, frozen frames, remaining-time jumps and error messages against the event times. Video samples document visible states and can miss brief transitions. The app recording covers the WebView, not unrelated windows or secure desktop prompts.

Use the printed PowerShell command to create the empty file named `STOP` in this run's folder to stop new automation at the next check. Inspect any active installation separately. Stopping does not undo installation. Preserve failed runs.

## Review and correction

For each entry in `reviews.json`, set `reviewed` to true only after inspecting the screenshots, clip, prompt and result. Give each dimension in `rubric.json` an integer score from 0 to 100. Record specific observations in `notes` and list defects with timestamp, expected behavior, actual behavior and reproduction steps in `defects`. Missing evidence stays open. Use 100 for full compliance, 90 for acceptable quality and below 90 for a required correction. Every dimension must reach 90 with zero unresolved defects.

- Check each installer step for text density, spelling, contrast, alignment, scaling, cropping and accurate progress.
- Check factual answers, unsupported claims, attachments, cancellation, recovery, new-session isolation and restored memory for every chat model.
- Compare originals with edits side by side. Reject identity, framing or background drift even when the mask check passes. Check count, color, position, lighting and requested changes. Inspect video motion, continuity and reference fidelity across the clip.
- Check agent file contents, independent command receipt, scope of edits and session recall. Report invented tool successes.
- For each additional feature in `coverage.json`, record the observed behavior, score and a list of actual evidence filenames. Never infer a pass from a nearby control. Features without a recorded exercise remain pending, including platform-specific features that cannot run on Windows.

From the evidence directory in a separate PowerShell terminal, use the runner's absolute path and the current evidence directory.

```powershell
$runner = Join-Path $HOME 'Documents\Projects\Development\Nexus-AI\scripts\studio_qa\run.py'
python -B $runner review .
```

Exit 1 means open work. Triage `findings.json` and pending inventory, fix the underlying issue, rebuild and obtain fresh approval for a new run. From its folder, use `python -B $runner review . --previous ..\PRIOR_FOLDER` with the actual prior folder name. Inspect `changes.json` against both reports. A missing case does not prove a fix. Exit 0 requires complete evidence, review and coverage. Only share redacted findings. Keep the original evidence private.
