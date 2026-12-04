# Managed Media Resources

The installer supplies a host-matched `ffmpeg` and `ffprobe` pair. The desktop resolves their absolute paths in the managed runtime directory, without discovering executables on system `PATH`. Windows uses `%LOCALAPPDATA%/Nexus/runtime/ffmpeg`; macOS uses `~/Library/Application Support/Nexus/runtime/ffmpeg`; Linux uses `~/.local/share/nexus/runtime/ffmpeg`.

## Resource Identity

`media-tools.json` uses schema version 1. It records the platform, architecture, canonical filename, SHA-256, and exact first version-output line for each tool. Runtime verification checks both hashes and executable architectures before executing either tool, then compares their version output with the manifest. Missing files, changed bytes, unsupported schemas, mismatched hosts and invalid explicit paths fail with an error. Runtime use never regenerates the manifest to accept changed files.

The existing `NEXUS_FFMPEG_PATH` and `NEXUS_FFPROBE_PATH` overrides identify absolute canonical filenames from the same verified directory. There is no new persistent setting. A resource identity describes packaged bytes and corruption checks; publication and source approval remain separate release gates.

## Build and Installation

The explicit staging helper is [stage-media-tools.py](../../scripts/installer/build/stage-media-tools.py). Its `--source` argument names a previously qualified local encoder directory; `--dest` names the host subdirectory under `scripts/installer/build/media-tools/`, such as `ffmpeg-windows`. It performs no download. An existing source manifest must verify; a source without one is inspected as an explicit build action. An existing nonempty destination must already match, rather than being silently overwritten.

The freezer verifies that staged directory and embeds it as `payload/ffmpeg-<os>/`. A missing or invalid encoder payload stops freezing. The current wizard runtime step calls the media provisioner, which verifies the payload, copies to a private staging directory, verifies the copy, publishes both binaries with the manifest last, and verifies the installed result. Packaged installation and selected media cannot report a successful runtime step without verified media tools. A source-only chat installation can remain usable while logging that media resources need repair.

## Execution

The shared [media command port](../../core/video/WorkflowMetadata.ts) checks the resource verifier before execution. Commands use argument arrays, hidden Windows children, a bounded capture size, a bounded timeout, and an optional per-call abort signal. Cancellation waits for the owned process to exit. Metadata embedding uses a unique sibling temporary file, publishes only after successful execution, and removes its own partial output on failure. Chat frame sampling uses the same command boundary and a private temporary directory. The existing guarded video-enhancement execution ports also verify the managed resources before launching media tools.

The default command limit is 30 seconds. A caller may choose a positive integer timeout up to 30 minutes through the execution API. This is a per-call execution option, rather than a runtime setting. Version verification has separate 15-second subprocess limits.

## Qualification

Current Windows source support is internal-compatible. The T027 receipt observes a private staged/provisioned pair with empty child `PATH`, actual CPU encoding, metadata round-trip, JPEG sampling, PNG frame extraction, cancellation and timeout cleanup, tamper refusal, and a public rebuilt-sidecar extraction RPC. Synthetic executable-header tests and Node subprocess controls are identified separately from these real encoder observations.

The port does not close the later Save As, last-frame UI transfer, model-generation, full installer GUI, or final packaged-artifact predicates. Their implementation and qualification owners remain recorded in the immutable task contract and criteria annex. Other operating systems require their own runtime and packaged observations.
