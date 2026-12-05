import type { MemorySubsystem } from "../../../../modules/coding/storage/MemorySubsystem.js";
import type { SettingsStorePort } from "../../../../core/coding/SettingsBridge.js";
import type { HookBus } from "../../../../core/lifecycle/HookBus.js";
import type { Embedder } from "../../../../core/memory/LocalEmbedder.js";
import { DecaySweep, DAY_MS } from "../../../../core/memory/DecaySweep.js";
import { ContradictionResolver, CONTRADICTION_SWEEP_CADENCE_MS, CONTRADICTION_SWEEP_IDLE_MS, type OllamaChatLike } from "../../../../core/memory/ContradictionResolver.js";
import { MEMORY_CONSOLIDATION_KEY, MemoryMaintenanceSnapshot, MemoryWorkerId, type MemoryMaintenanceSnapshotT, type MemoryWorkerIdT, type MemoryWorkerStatusT } from "../../../../core/memory/maintenance.js";
import { redactSecrets } from "../../../../core/observability/redactSecrets.js";
import { createOwnedMemoryAdjudicator } from "./memoryAdjudicator.js";
import type { IdleScheduler } from "./idleScheduler.js";

export interface MemoryMaintenanceRuntime {
  snapshot(): MemoryMaintenanceSnapshotT;
  notifyActivity(): void;
  dispose(): void;
}
const registrations = new WeakMap<IdleScheduler, MemoryMaintenanceRuntime>();

function checkedEmbedder(port: Embedder): Embedder {
  const embed = async (text: string) => {
    const vector = await port.embed(text);
    if (!["transformers", "configured"].includes(port.backend) || vector.length !== port.dim || vector.length < 1 || vector.some(value => !Number.isFinite(value))) throw new Error("Real local embeddings are required for memory consolidation");
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    if (!Number.isFinite(norm) || norm <= 0) throw new Error("Local memory embeddings have invalid magnitude");
    return vector.map(value => value / norm);
  };
  return { get dim() { return port.dim; }, get backend() { return port.backend; }, embed, embedBatch: texts => Promise.all(texts.map(embed)) };
}

/** Register once against the existing scheduler and the existing persistent owner. */
export function registerMemoryMaintenance(options: {
  readonly scheduler: IdleScheduler;
  readonly memory: () => MemorySubsystem;
  readonly settings: Pick<SettingsStorePort, "get">;
  readonly hookBus: HookBus;
  readonly now?: () => number;
  readonly adjudicator?: (input: { readonly signal?: AbortSignal; readonly enabled: () => boolean }) => Promise<OllamaChatLike>;
}): MemoryMaintenanceRuntime {
  const existing = registrations.get(options.scheduler);
  if (existing) return existing;
  const now = options.now ?? Date.now;
  let disposed = false;
  const retryAfter = new Map<MemoryWorkerIdT, number>();
  const states = new Map<MemoryWorkerIdT, MemoryWorkerStatusT>(MemoryWorkerId.options.map(id => [id, {
    id, state: "queued", message: "Waiting for an idle maintenance window", lastStartedAt: null, lastFinishedAt: null,
  }]));
  const enabled = () => {
    const value = options.settings.get(MEMORY_CONSOLIDATION_KEY);
    if (value !== undefined && typeof value !== "boolean") throw new Error("Memory consolidation setting must be a boolean");
    return value === true;
  };
  const update = (id: MemoryWorkerIdT, changes: Partial<MemoryWorkerStatusT>) => {
    const previous = states.get(id);
    if (!previous) throw new Error("Memory maintenance worker is not registered");
    states.set(id, { ...previous, ...changes });
  };
  const message = (id: MemoryWorkerIdT, text: string, severity: "info" | "error" = "info") => {
    const safe = redactSecrets(text).slice(0, 2048); update(id, { message: safe });
    options.hookBus.emit({ kind: "lifecycle.notification", notificationKind: id, message: safe, severity });
  };
  const warmProgress = options.hookBus.on("lifecycle.notification", event => {
    if (event.notificationKind === "memory.warm-rebuild" && states.get("memory.warm-rebuild")?.state === "running") update("memory.warm-rebuild", { message: redactSecrets(event.message).slice(0, 2048) });
  });
  const owned = () => {
    const memory = options.memory();
    if (!memory.isReady || !memory.memoryStore || !memory.semanticSearch) throw new Error(memory.failureReason ?? "Persistent memory maintenance is unavailable");
    return { memory, store: memory.memoryStore, search: memory.semanticSearch };
  };
  const execute = async (id: MemoryWorkerIdT, signal: AbortSignal | undefined, operation: () => Promise<string>) => {
    if (disposed || signal?.aborted) throw new Error("Memory maintenance cancelled");
    if ((retryAfter.get(id) ?? 0) > now()) throw new Error("Memory maintenance retry is not due");
    update(id, { state: "running", lastStartedAt: now() }); message(id, "Memory maintenance started");
    try {
      const result = await operation();
      if (disposed || signal?.aborted) throw new Error("Memory maintenance cancelled");
      update(id, { state: "ready", lastFinishedAt: now() }); message(id, result);
      retryAfter.delete(id);
    } catch (error) {
      const cancelled = disposed || signal?.aborted;
      if (!cancelled) retryAfter.set(id, now() + 30_000);
      update(id, { state: cancelled ? "cancelled" : "failed", lastFinishedAt: now() });
      message(id, error instanceof Error ? error.message : "Memory maintenance failed", cancelled ? "info" : "error");
      throw error;
    }
  };
  options.scheduler.register({ id: "memory.warm-rebuild", idleThresholdMs: 5000, cadenceMs: DAY_MS, run: signal => execute("memory.warm-rebuild", signal, async () => {
    const { store, search } = owned();
    await search.initialized;
    let indexed = 0, unchanged = 0;
    const scopes = store.maintenance.scopes();
    for (const scopeId of scopes.length ? scopes : [null]) {
      if (signal?.aborted) throw new Error("Memory rebuild cancelled");
      const result = await search.warmRebuild({ scopeId }, { signal, hookBus: options.hookBus });
      indexed += result.indexed; if (result.skipped) unchanged++;
    }
    return `Indexed ${indexed} records; ${unchanged} scoped views already current. At most four scoped views are retained.`;
  }) });
  options.scheduler.register({ id: "memory.decay-sweep", idleThresholdMs: 5 * 60_000, cadenceMs: DAY_MS, run: signal => execute("memory.decay-sweep", signal, async () => {
    const { store } = owned(), started = now();
    const provider = store.maintenance.decayProvider(started, signal);
    let failed: unknown;
    const result = new DecaySweep({ list: () => provider.list(), evict: id => {
      try { return provider.evict(id); } catch (error) { failed ??= error; throw error; }
    } }, { now, signal }).sweep();
    if (signal?.aborted) throw new Error("Memory decay cancelled");
    if (failed !== undefined) throw failed;
    const expired = store.maintenance.purgeExpired(started, signal);
    return `Scanned ${result.scanned} semantic candidates; evicted ${result.evicted.length}; expired ${expired} 30-day tombstones.`;
  }) });
  options.scheduler.register({ id: "memory.contradiction-sweep", idleThresholdMs: CONTRADICTION_SWEEP_IDLE_MS, cadenceMs: CONTRADICTION_SWEEP_CADENCE_MS, async run(signal) {
    // This check precedes the memory factory, candidate reads, embedder and model factory.
    if (!enabled()) { update("memory.contradiction-sweep", { state: "disabled", message: "Off; no memory scanning or model requests" }); return; }
    await execute("memory.contradiction-sweep", signal, async () => {
      const { store, search } = owned(), embedder = checkedEmbedder(search.maintenanceEmbedder);
      let judge: OllamaChatLike | undefined, scanned = 0, calls = 0, resolved = 0;
      const lazyJudge: OllamaChatLike = { get model() { return judge?.model ?? "unresolved"; }, async chat(prompt) {
        if (!enabled() || signal?.aborted) throw new Error("Memory consolidation is disabled or cancelled");
        judge ??= await (options.adjudicator ?? createOwnedMemoryAdjudicator)({ signal, enabled });
        return judge.chat(prompt);
      } };
      for (const scopeId of store.maintenance.scopes()) {
        if (!enabled() || signal?.aborted) throw new Error("Memory consolidation is disabled or cancelled");
        if (calls >= 8 || scanned >= 500) break;
        const provider = store.maintenance.semanticProvider(scopeId, enabled, signal, Math.min(32, 500 - scanned));
        const resolver = new ContradictionResolver({ embedder, provider, ollama: lazyJudge,
          options: { enabled: true, signal, failOnError: true, maxCandidates: Math.min(32, 500 - scanned), maxAdjudications: 8 - calls, now } });
        const result = await resolver.sweep(); scanned += Math.max(1, result.scanned); calls += result.llmCalls; resolved += result.resolved;
      }
      return `Bounded pass: scanned ${scanned} candidates; ${calls} model calls; ${resolved} resolutions. Additional candidates may remain.`;
    });
  } });
  const runtime: MemoryMaintenanceRuntime = {
    snapshot() {
      const consolidationEnabled = enabled();
      if (!consolidationEnabled && states.get("memory.contradiction-sweep")?.state !== "running") update("memory.contradiction-sweep", { state: "disabled", message: "Off; no memory scanning or model requests" });
      if (consolidationEnabled && states.get("memory.contradiction-sweep")?.state === "disabled") update("memory.contradiction-sweep", { state: "queued", message: "Enabled; waiting for five minutes idle and the hourly cadence" });
      return MemoryMaintenanceSnapshot.parse({ consolidationEnabled, workers: [...states.values()] });
    },
    notifyActivity: () => options.scheduler.notifyActivity(),
    dispose() {
      if (disposed) return; disposed = true;
      for (const id of MemoryWorkerId.options) options.scheduler.unregister(id);
      warmProgress.dispose(); registrations.delete(options.scheduler);
    },
  };
  registrations.set(options.scheduler, runtime);
  return runtime;
}
