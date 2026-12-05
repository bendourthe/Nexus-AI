# Desktop Payload Provenance

The desktop build writes `desktop-source-stamp.json` beside a successful Windows NSIS bundle. `desktop/payload-source-inputs.json` defines the shared source inputs for the Node producer and Python consumer, including shared code, dependency locks, desktop resources and installer source. Both implementations hash the same sorted path and content records. Modification times do not establish freshness.

The producer captures source before and after the build. The stamp binds the product version, source digest, individual source records, Git HEAD, presence of uncommitted source, payload filename, payload size and payload digest. Existing matching NSIS output is moved aside during the build, so an old output left in the directory cannot receive a new stamp. The build never stages or commits source changes.

## Installer Boundary

Staging requires a source root and an adjacent matching build stamp. Missing metadata, invalid paths, changed source, changed bundle bytes and mismatched versions fail before replacing the staged payload. Staging uses an exclusive lock, verifies temporary copies, checks source again and publishes the manifest last. A consumer observing an incomplete replacement refuses it.

The PyInstaller specification verifies both staged bytes and current source before freezing. The Windows build script repeats that check after freezing. The frozen provisioner validates the embedded manifest, source stamp and actual bundle bytes before dispatching installation. Its explicit local bundle override remains a separate developer path and records `local-override` identity.

## Artifact Transfer

Transfer the NSIS bundle and its adjacent source stamp together, retaining the stamped bundle basename. Renaming a bundle or copying it without the stamp fails verification. The stamp contains no signing authority: its purpose is to bind build inputs and payload bytes through the local packaging pipeline. Signing and final published-byte acceptance have their own release gates.

## Qualification

An exit code from the frozen executable's payload diagnostic proves its embedded payload boundary only. It does not prove installed first-show maximization, the visible footer, extension activation or final release acceptance. Those journeys require observation against their designated installed artifacts. Historical uncommitted wizard edits cannot be claimed present without their original bytes and provenance.
