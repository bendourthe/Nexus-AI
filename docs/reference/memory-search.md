# Persistent Memory Search

Support tier: internal-compatible for current-source storage, RPC and bridged browser controls. Installed application and real-model qualification remain open.

`memory.retrieve` exposes committed semantic and episodic rows to the default Dashboard and MemoryHub client. The root Dashboard sends `scopeId: null`, which includes root-owned rows. Chat recall resolves its persisted folder scope and visible ancestors through Explorer. Search validates scope identifiers before constructing the runtime and rechecks hierarchy and chat ownership after asynchronous retrieval.

| Surface | Request | Result |
|---|---|---|
| `memory.retrieve` | `query`, optional `limit` from 1 to 20, optional nullable `scopeId` | `hits` with durable row ID, content, layer, scope, capture time, rank and separate origin assertion |
| MemoryHub client | `retrieve(query, { scopeId, limit })` | Validated owned rows from the same RPC |
| Episodic compatibility | Existing `memory.episodic.search` | Existing episodic-only response; message provenance identity remains compatible |

## Index Ownership

`MemoryStore` remains the semantic SQLite owner. `MemoryStoreHybridAdapter` reads a consistent scoped row/revision snapshot and seeds the existing BM25 and dense indexes. It publishes a completed view only while that revision is current. Updates and deletion use the canonical revision owner; stale in-flight results retry against committed state. Access counters remain in the store. There is no parallel database or authoritative index file.

`UnifiedMemoryRetriever` delegates its semantic budget to this adapter. Existing working, episodic and graph budget handling remains separate. The structured MemoryHub response combines semantic ranking with current episodic FTS results. Origin source and confidence remain separate from retrieval rank, so a good match does not promote a model-extracted observation to a trusted fact.

## Retrieval Policy

The existing `nexus.memory.hybridMinCorpus` policy defaults to 100 visible semantic rows. Smaller corpora use the documented substring fast path. The persisted policy is read when the sidecar memory runtime is created. An existing configured embedding model is retained through the vendor-neutral embedding client. The existing Core embedder path requires installed local weights and its runtime, uses local-only loading and rejects sketch fallback on live hybrid search. Missing dependencies and invalid vectors fail visibly rather than returning a partial lexical result labeled hybrid.

The Dashboard shows retrieval failures, clears results for previous queries and ignores cancelled replies. Selecting a memory opens that exact row with its origin assertion. These browser and storage controls are distinct from installed application and real-model qualification, which remain required before release.
