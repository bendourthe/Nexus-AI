# Model Selection

The installer records its ordered model choices in `~/.nexus/selected-models.json`. Settings adds completed downloads to the same ownership file. Pickers intersect those IDs with actual model presence before offering them. A missing file leaves the owned set empty; existing weights become owned through an explicit installer selection or Settings download.

## Selection State

The current wizard uses `TypedCatalogPage` and the canonical `selected_model_ids` list. Its `skip_models` flag distinguishes an intentional empty selection from an initial selection that has not been made. The model-step resolver, runtime requirements and selection-file writer use that choice. The legacy single-model field cannot reintroduce a download after a skip. The background recorder saves the skip choice at the start of a run, and resume restores it.

The selection file uses schema version 1 with four fields: `orderedIds`, `recommendedByTask`, `downloadedSinceInstall`, and `schemaVersion`. Recommendation tasks are `chat`, `agentic`, `image`, `video`, `audio`, and `document`. The installer-only skip flag belongs in the saved installer state, outside this file.

## Ownership Updates

The production model-list composition validates existing recommendations against current task-tab eligibility and the owned set. It removes invalid recommendation keys while preserving ordered IDs, completed Settings downloads and valid preferences. For example, an embedding model named as the chat recommendation is removed from that recommendation map. A missing or malformed catalog is reported, and existing ownership bytes remain available for repair.

Both language implementations use an adjacent exclusive `.lock` file, unique temporary files, and a same-directory atomic replacement. Each checks that the destination bytes still match its captured input before replacing them. Concurrent updates reload committed state under the lock. Busy locks and malformed or unsupported snapshots produce concrete errors. An abandoned lock needs explicit recovery after its owning writer has stopped.

Settings reports download completion after ownership persistence succeeds. The installer reports runtime-step failure when its ownership write fails, even if other runtime facts were saved. A standalone `ModelsService` uses its supplied read port; production wiring supplies the repair operation. Tests use private profiles for these writes.

## Catalog Facts

The installer and desktop share the same task-tab and Agentic predicate rules. Agentic pills derive from the normalized task, and malformed capability values never become a positive capability assertion. Production catalog readers reject malformed flags before constructing cards or publishing ownership. The full publisher maps and current catalog rows are compared across Python and TypeScript, including malformed and missing input controls.

The existing `requiredRamGB` fact is validated and carried through the registry and model-list response. The response also includes native total system RAM as `hostRamGB`. Settings uses RAM and VRAM requirements for ordering and download gating, while preserving the remove action for a downloaded model. These fields are model and host facts, with no additional persistent setting. The client retains the newest list metadata, and late refreshes cannot restore an older card list.

## Qualification

Current-source support is internal-compatible. Real-file controls, public private-profile sidecar calls, Qt widget controls, and a real Chromium session through an explicit native-IPC bridge establish the local ports. Controlled RAM profiles verify policy behavior separately from the observed host memory value. Model downloads, removals, inference, or cached study models are not used as substitutes for qualification.

The original requirement identities remain in the release ledger. T026 owns the publisher/predicate, stale-recommendation, Review wording, and wizard-flow qualification assignments. Packaged Settings-versus-installer parity and live install/remove disk measurements remain assigned to T115, with final artifact binding at T131. A source widget or bridged browser session does not close a packaged-build predicate.

Implementation: [selection file owner](../../desktop/sidecar/src/models/selectionSnapshot.ts), [installer writer](../../scripts/installer/src/nexus_installer/engine/runtime_provisioner.py), [task facts](../../core/registry/catalogFacts.ts), and [display policy](../../core/registry/modelDisplayPolicy.ts). Catalog admission follows the [model acceptance bar](model-acceptance.md).
