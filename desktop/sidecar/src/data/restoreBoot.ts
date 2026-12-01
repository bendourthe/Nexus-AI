// v2.17.0 T090 (DF-89): imported FIRST by main.ts, so a verified data restore
// staged by the previous run is swapped in before any module opens a store.

import { nexusAiHome, nexusHome } from "../../../../core/storage/paths.js";
import { applyPendingRestore } from "./pendingRestore.js";

const outcome = applyPendingRestore(nexusHome(), nexusAiHome());
if (outcome) {
  process.stderr.write(
    `[nexus-sidecar] data restore ${outcome.status}${outcome.categories.length ? ` (${outcome.categories.join(", ")})` : ""}${outcome.error ? `: ${outcome.error}` : ""}\n`,
  );
}
