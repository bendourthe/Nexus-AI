import type { WorkingMemoryState } from "./MemoryLayers.types.js";
import { copyWorkingState, emptyWorkingState, type WorkingMemoryStore } from "./WorkingMemoryStore.js";
import { visibleMemoryScopes, type MemoryScopeQuery } from "../../../core/memory/scope.js";

const MAX_OPEN_FILES = 10;
const MAX_RECENT_ERRORS = 5;
const MAX_DECISIONS = 5;
const CHARS_PER_TOKEN = 4;

/**
 * Layer 1: project working memory, persisted by the live subsystem.
 *
 * Tracks the agent's current task state as a lightweight JSON object that
 * is serialized directly into the system prompt. Standalone callers can
 * omit the backing store for an explicitly ephemeral session.
 */
export class WorkingMemory {
  private _state: WorkingMemoryState;

  constructor(private readonly _store?: WorkingMemoryStore) {
    this._state = _store?.read() ?? emptyWorkingState();
  }

  private _update(mutate: (state: WorkingMemoryState) => void, destructive = false): void {
    if (this._store) this._state = this._store.update(mutate, destructive);
    else {
      const next = copyWorkingState(this._state);
      mutate(next);
      this._state = copyWorkingState(next);
    }
  }

  setCurrentTask(task: string | null): void {
    this._update(state => { state.currentTask = task; });
  }

  addOpenFile(filePath: string): void {
    this._update(state => {
      if (state.openFiles.includes(filePath)) return;
      state.openFiles.push(filePath);
      if (state.openFiles.length > MAX_OPEN_FILES) state.openFiles.shift();
    });
  }

  removeOpenFile(filePath: string): void {
    this._update(state => {
      const idx = state.openFiles.indexOf(filePath);
      if (idx !== -1) state.openFiles.splice(idx, 1);
    });
  }

  addRecentError(file: string, error: string): void {
    this._update(state => {
      state.recentErrors.push({ file, error, timestamp: Date.now() });
      if (state.recentErrors.length > MAX_RECENT_ERRORS) state.recentErrors.shift();
    });
  }

  addDecision(decision: string, rationale: string): void {
    this._update(state => {
    state.architecturalDecisions.push({
      decision,
      rationale,
      timestamp: Date.now(),
    });
    if (state.architecturalDecisions.length > MAX_DECISIONS) {
      state.architecturalDecisions.shift();
    }
    });
  }

  setActiveGoals(goals: string[]): void {
    this._update(state => { state.activeGoals = [...goals]; });
  }

  setScratchpad(key: string, value: unknown): void {
    this._update(state => { state.scratchpad[key] = value; });
  }

  getScratchpad(key: string): unknown {
    return this.getState().scratchpad[key];
  }

  getState(): Readonly<WorkingMemoryState> {
    return copyWorkingState(this._store?.read() ?? this._state);
  }

  /**
   * Serialize to compact markdown for injection into the system prompt.
   * If the serialized form exceeds maxTokens (estimated at chars/4),
   * truncate least-important sections (scratchpad first, then goals,
   * then errors).
   */
  serialize(maxTokens: number, scope?: MemoryScopeQuery): string {
    if (this._store) {
      const parts: string[] = [];
      let remaining = maxTokens;
      for (const state of this._store.listVisible(scope)) {
        const part = this._serializeState(state, remaining);
        if (part) { parts.push(part); remaining -= (part.length + 2) / CHARS_PER_TOKEN; }
      }
      return parts.join("\n\n");
    }
    if (scope && !visibleMemoryScopes(scope).includes(null)) return "";
    return this._serializeState(this._state, maxTokens);
  }

  private _serializeState(state: WorkingMemoryState, maxTokens: number): string {
    const maxChars = maxTokens * CHARS_PER_TOKEN;

    const parts: Array<{ key: string; text: string; priority: number }> = [];

    if (state.currentTask) {
      parts.push({
        key: "task",
        text: `**Task**: ${state.currentTask}`,
        priority: 0,
      });
    }

    if (state.openFiles.length > 0) {
      parts.push({
        key: "files",
        text: `**Open files**: ${state.openFiles.join(", ")}`,
        priority: 1,
      });
    }

    if (state.architecturalDecisions.length > 0) {
      const decisionLines = state.architecturalDecisions
        .map((d) => `- ${d.decision} (${d.rationale})`)
        .join("\n");
      parts.push({
        key: "decisions",
        text: `**Decisions**:\n${decisionLines}`,
        priority: 2,
      });
    }

    if (state.recentErrors.length > 0) {
      const errorLines = state.recentErrors
        .map((e) => `- ${e.file}: ${e.error}`)
        .join("\n");
      parts.push({
        key: "errors",
        text: `**Recent errors**:\n${errorLines}`,
        priority: 3,
      });
    }

    if (state.activeGoals.length > 0) {
      const goalLines = state.activeGoals.map((g) => `- ${g}`).join("\n");
      parts.push({
        key: "goals",
        text: `**Goals**:\n${goalLines}`,
        priority: 4,
      });
    }

    const scratchpadKeys = Object.keys(state.scratchpad);
    if (scratchpadKeys.length > 0) {
      const scratchpadLines = scratchpadKeys
        .map((k) => `- ${k}: ${JSON.stringify(state.scratchpad[k])}`)
        .join("\n");
      parts.push({
        key: "scratchpad",
        text: `**Scratchpad**:\n${scratchpadLines}`,
        priority: 5,
      });
    }

    if (parts.length === 0) return "";

    // Sort by priority ascending (most important first).
    parts.sort((a, b) => a.priority - b.priority);

    const header = "## Working Memory\n\n";
    let result = header;

    for (const part of parts) {
      const candidate = result + part.text + "\n";
      if (candidate.length > maxChars) break;
      result = candidate;
    }

    return result.trimEnd();
  }

  clear(): void {
    this._update(state => { Object.assign(state, emptyWorkingState()); }, true);
  }

  toJSON(): string {
    return JSON.stringify(this.getState());
  }
}

export function createWorkingMemory(store?: WorkingMemoryStore): WorkingMemory {
  return new WorkingMemory(store);
}
