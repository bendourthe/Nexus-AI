import type { ScopeId } from "./MemoryHub.js";

export interface MemoryScopeQuery {
  readonly scopeId?: ScopeId;
  readonly visibleScopes?: readonly ScopeId[];
}

/** NULL is the explicit root/legacy default, never an all-projects wildcard. */
export function normalizeMemoryScopeId(value: ScopeId | undefined): ScopeId {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw new TypeError("Memory scope must be null or a nonempty string without null characters.");
  }
  return value;
}

export function visibleMemoryScopes(query: MemoryScopeQuery = {}): readonly ScopeId[] {
  if (!query || typeof query !== "object") throw new TypeError("Memory scope query must be an object.");
  if (query.visibleScopes !== undefined && !Array.isArray(query.visibleScopes)) {
    throw new TypeError("Memory visible scopes must be an array.");
  }
  return Object.freeze([...new Set<ScopeId>([
    null, normalizeMemoryScopeId(query.scopeId),
    ...(query.visibleScopes ?? []).map(normalizeMemoryScopeId),
  ])]);
}

/** Build a parameterized predicate before ORDER BY/LIMIT, using trusted column names. */
export function memoryScopePredicate(column: string, query: MemoryScopeQuery = {}): {
  readonly sql: string;
  readonly params: readonly string[];
} {
  if (!/^(?:[a-z_]+\.)?scope_id$/.test(column)) throw new TypeError("Invalid memory scope column.");
  const params = visibleMemoryScopes(query).filter((scope): scope is string => scope !== null);
  return {
    sql: params.length > 0
      ? `(${column} IS NULL OR ${column} IN (${params.map(() => "?").join(",")}))`
      : `${column} IS NULL`,
    params,
  };
}
