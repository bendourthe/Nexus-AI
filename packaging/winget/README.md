# Windows Package Manager (`winget`) Manifests

This directory stores ready-to-submit `microsoft/winget-pkgs` manifests for **Nexus AI Studio** (`NexusAI.NexusAIStudio`).

## Why `winget`

Installing via `winget install NexusAI.NexusAIStudio` avoids browser Mark-of-the-Web SmartScreen prompts on Windows while enforcing the exact SHA-256 checksum verified during GitHub Release publication.

## Local Validation

Validate the manifest directory with the Windows Package Manager CLI before opening a PR to `microsoft/winget-pkgs`:

```powershell
winget validate --manifest packaging\winget\manifests\n\NexusAI\NexusAIStudio\2.21.11
```

## Submitting to `microsoft/winget-pkgs`

1. Fork `https://github.com/microsoft/winget-pkgs` (or install `wingetcreate` via `winget install Microsoft.WingetCreate`).
2. Copy `packaging/winget/manifests/n/NexusAI/NexusAIStudio/<version>/` into `manifests/n/NexusAI/NexusAIStudio/<version>/` in your `winget-pkgs` fork (or run `wingetcreate submit packaging\winget\manifests\n\NexusAI\NexusAIStudio\<version>`).
3. Open a pull request against `microsoft/winget-pkgs:master`. Once merged, Windows users can install with `winget install NexusAI.NexusAIStudio`.
