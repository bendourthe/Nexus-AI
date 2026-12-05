import Database from "better-sqlite3";
import { randomUUID } from "crypto";
import type {
  GraphEntity,
  GraphRelation,
  EntityType,
  RelationType,
  MemoryProvenance,
} from "./MemoryLayers.types.js";
import { escapeLikePattern } from "./likeEscape.js";
import { GRAPH_MAX_TRAVERSAL_RESULTS } from "./constants.js";
import { memoryScopePredicate, normalizeMemoryScopeId, visibleMemoryScopes, type MemoryScopeQuery } from "../../../core/memory/scope.js";
import { parseProvenance, serializeProvenance, type MemoryEntryMetadata } from "../../../core/memory/types.js";
import { normalizeMemoryProvenance, parseMemoryProvenance } from "./MemoryShared.types.js";
import { ENTITY_TYPES, RELATION_TYPES } from "./MemoryLayers.types.js";
import { MemoryScopeState, auditIntentsFromRows, type MemoryAuditIntent } from "./MemoryScopeState.js";

/**
 * Layer 4: graph-based relational memory.
 *
 * Stores entities (files, functions, classes, concepts, technologies) and
 * their relationships as triples in SQLite. All operations are synchronous
 * because better-sqlite3 is synchronous.
 */
export class GraphMemory {
  private readonly _db: Database.Database;
  private readonly _defaultScope: MemoryScopeQuery;
  private readonly _scopeState: MemoryScopeState;

  constructor(db: Database.Database, scope: MemoryScopeQuery = {}) {
    this._defaultScope = { scopeId: normalizeMemoryScopeId(scope.scopeId), visibleScopes: visibleMemoryScopes(scope) };
    this._db = db;
    this._initSchema();
    this._scopeState = new MemoryScopeState(db);
  }

  private _initSchema(): void {
    this._createTables("graph_entities", "graph_relations");
    this._upgradeScopeSchema();
  }

  private _createTables(
    entities: "graph_entities" | "graph_entities_scope_migration",
    relations: "graph_relations" | "graph_relations_scope_migration",
    ifNotExists = true,
  ): void {
    const condition = ifNotExists ? "IF NOT EXISTS" : "";
    this._db.exec(`
      CREATE TABLE ${condition} ${entities} (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        properties TEXT DEFAULT '{}',
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        mention_count INTEGER DEFAULT 1,
        provenance TEXT NULL,
        scope_id TEXT NULL
      );

      CREATE TABLE ${condition} ${relations} (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES ${entities}(id),
        target_id TEXT NOT NULL REFERENCES ${entities}(id),
        type TEXT NOT NULL,
        weight REAL DEFAULT 0.5,
        source TEXT NOT NULL,
        confidence REAL DEFAULT 0.5,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        provenance TEXT NULL,
        scope_id TEXT NULL,
        source_provenance TEXT NULL
      );
    `);
  }

  /** Replace only the legacy global uniqueness constraints, atomically. */
  private _upgradeScopeSchema(): void {
    const hasLegacyUnique = (table: string, columns: string[]): boolean => {
      const indexes = this._db.prepare(`PRAGMA index_list(${table})`).all() as { name: string; origin: string }[];
      return indexes.some(index => {
        if (index.origin !== "u") return false;
        const fields = this._db.prepare(`PRAGMA index_info('${index.name.replaceAll("'", "''")}')`).all() as { name: string }[];
        return fields.map(field => field.name).join(",") === columns.join(",");
      });
    };
    const rebuild = hasLegacyUnique("graph_entities", ["name", "type"])
      || hasLegacyUnique("graph_relations", ["source_id", "target_id", "type"]);
    if (rebuild && this._db.inTransaction) throw new Error("Graph scope migration requires a standalone storage transaction.");
    const foreignKeys = this._db.pragma("foreign_keys", { simple: true });
    if (rebuild && foreignKeys) this._db.pragma("foreign_keys = OFF");
    try {
      this._db.transaction(() => {
        for (const table of ["graph_entities", "graph_relations"] as const) {
          const columns = this._db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
          for (const column of ["scope_id", "provenance", ...(table === "graph_relations" ? ["source_provenance"] : [])]) {
            if (!columns.some(existing => existing.name === column)) this._db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT NULL`);
          }
        }
        if (rebuild) {
          const objects = this._db.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name IN ('graph_entities','graph_relations') AND type IN ('index','trigger') AND sql IS NOT NULL").all() as { sql: string }[];
          this._createTables("graph_entities_scope_migration", "graph_relations_scope_migration", false);
          this._db.exec(`
            INSERT INTO graph_entities_scope_migration SELECT id,name,type,properties,first_seen_at,last_seen_at,mention_count,provenance,scope_id FROM graph_entities;
            INSERT INTO graph_relations_scope_migration SELECT id,source_id,target_id,type,weight,source,confidence,first_seen_at,last_seen_at,provenance,scope_id,source_provenance FROM graph_relations;
            DROP TABLE graph_relations;
            DROP TABLE graph_entities;
            ALTER TABLE graph_entities_scope_migration RENAME TO graph_entities;
            ALTER TABLE graph_relations_scope_migration RENAME TO graph_relations;
          `);
          for (const object of objects) this._db.exec(object.sql);
          if ((this._db.pragma("foreign_key_check") as unknown[]).length > 0) throw new Error("Graph scope migration failed foreign-key validation; original data retained.");
        }
        this._db.exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_entities_scoped_identity ON graph_entities(name,type,COALESCE(scope_id,''));
          CREATE UNIQUE INDEX IF NOT EXISTS idx_relations_scoped_identity ON graph_relations(source_id,target_id,type,COALESCE(scope_id,''));
          CREATE INDEX IF NOT EXISTS idx_relations_source ON graph_relations(source_id);
          CREATE INDEX IF NOT EXISTS idx_relations_target ON graph_relations(target_id);
          CREATE INDEX IF NOT EXISTS idx_entities_type ON graph_entities(type);
          CREATE INDEX IF NOT EXISTS idx_entities_scope ON graph_entities(scope_id);
          CREATE INDEX IF NOT EXISTS idx_relations_scope ON graph_relations(scope_id);
        `);
      })();
    } finally {
      if (rebuild && foreignKeys) this._db.pragma("foreign_keys = ON");
    }
  }

  /**
   * Insert or update an entity. If an entity with the same (name, type)
   * exists, increment mention_count and update last_seen_at.
   */
  upsertEntity(
    name: string,
    type: EntityType,
    properties?: Record<string, unknown>,
    metadata: MemoryEntryMetadata = {},
  ): GraphEntity {
    if (typeof name !== "string" || !name.trim() || !ENTITY_TYPES.includes(type)) throw new TypeError("Invalid graph entity name or type.");
    const scopeId = normalizeMemoryScopeId(metadata.scopeId === undefined ? this._defaultScope.scopeId : metadata.scopeId);
    const lifecycleProvenance = serializeProvenance(metadata.provenance);
    const trimmedName = name.trim();
    const now = Date.now();
    return this._scopeState.commit(this._scopeState.capture(scopeId, "graph"), () => {
    const existing = this._db
      .prepare("SELECT * FROM graph_entities WHERE name = ? AND type = ? AND scope_id IS ?")
      .get(trimmedName, type, scopeId) as EntityRow | undefined;

    if (existing) {
      const mergedProps = {
        ...JSON.parse(existing.properties),
        ...(properties ?? {}),
      };
      this._db
        .prepare(
          `UPDATE graph_entities
           SET last_seen_at = ?, mention_count = mention_count + 1, properties = ?, provenance = ?
           WHERE id = ?`,
        )
        .run(now, JSON.stringify(mergedProps), lifecycleProvenance, existing.id);

      return {
        id: existing.id,
        name: existing.name,
        type: existing.type as EntityType,
        properties: mergedProps,
        firstSeenAt: existing.first_seen_at,
        lastSeenAt: now,
        mentionCount: existing.mention_count + 1,
        scopeId,
        lifecycleProvenance: parseProvenance(lifecycleProvenance),
      };
    }

    const id = randomUUID();
    const propsJson = JSON.stringify(properties ?? {});
    this._db
      .prepare(
        `INSERT INTO graph_entities (id, name, type, properties, first_seen_at, last_seen_at, mention_count, provenance, scope_id)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(id, trimmedName, type, propsJson, now, now, lifecycleProvenance, scopeId);

    return {
      id,
      name: trimmedName,
      type,
      properties: properties ?? {},
      firstSeenAt: now,
      lastSeenAt: now,
      mentionCount: 1,
      scopeId,
      lifecycleProvenance: parseProvenance(lifecycleProvenance),
    };
    }, { audit: result => [{ op: "write", entryId: result.id, text: trimmedName, provenance: parseProvenance(lifecycleProvenance) }] });
  }

  /**
   * Upsert a relation between two entities. Upserts both entities first.
   * If the relation already exists, increase weight by 0.1 (capped at 1.0).
   */
  upsertRelation(
    sourceName: string,
    sourceType: EntityType,
    targetName: string,
    targetType: EntityType,
    relationType: RelationType,
    provenance: MemoryProvenance,
    metadata: MemoryEntryMetadata = {},
  ): GraphRelation {
    provenance = normalizeMemoryProvenance(provenance);
    if (!RELATION_TYPES.includes(relationType)) throw new TypeError("Invalid graph relation type.");
    const scopeId = normalizeMemoryScopeId(metadata.scopeId === undefined ? this._defaultScope.scopeId : metadata.scopeId);
    const lifecycleProvenance = serializeProvenance(metadata.provenance);
    const context = { scopeId, provenance: parseProvenance(lifecycleProvenance) };
    return this._scopeState.commit(this._scopeState.capture(scopeId, "graph"), () => {
    const sourceEntity = this.upsertEntity(sourceName, sourceType, undefined, context);
    const targetEntity = this.upsertEntity(targetName, targetType, undefined, context);
    const now = Date.now();

    const existing = this._db
      .prepare(
        "SELECT * FROM graph_relations WHERE source_id = ? AND target_id = ? AND type = ? AND scope_id IS ?",
      )
      .get(sourceEntity.id, targetEntity.id, relationType, scopeId) as RelationRow | undefined;

    if (existing) {
      const newWeight = Math.min(1.0, existing.weight + 0.1);
      this._db
        .prepare(
          "UPDATE graph_relations SET weight = ?, last_seen_at = ?, confidence = ?, source = ?, provenance = ?, source_provenance = ? WHERE id = ?",
        )
        .run(newWeight, now, provenance.confidence, provenance.source, lifecycleProvenance, JSON.stringify(provenance), existing.id);

      return {
        id: existing.id,
        sourceId: existing.source_id,
        targetId: existing.target_id,
        type: existing.type as RelationType,
        weight: newWeight,
        provenance,
        firstSeenAt: existing.first_seen_at,
        lastSeenAt: now,
        scopeId,
        lifecycleProvenance: parseProvenance(lifecycleProvenance),
      };
    }

    const id = randomUUID();
    this._db
      .prepare(
        `INSERT INTO graph_relations
         (id, source_id, target_id, type, weight, source, confidence, first_seen_at, last_seen_at, provenance, scope_id, source_provenance)
         VALUES (?, ?, ?, ?, 0.5, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        sourceEntity.id,
        targetEntity.id,
        relationType,
        provenance.source,
        provenance.confidence,
        now,
        now,
        lifecycleProvenance,
        scopeId,
        JSON.stringify(provenance),
      );

    return {
      id,
      sourceId: sourceEntity.id,
      targetId: targetEntity.id,
      type: relationType,
      weight: 0.5,
      provenance,
      firstSeenAt: now,
      lastSeenAt: now,
      scopeId,
      lifecycleProvenance: parseProvenance(lifecycleProvenance),
    };
    }, { audit: result => [{ op: "write", entryId: result.id, text: `${sourceName} ${relationType} ${targetName}`, provenance: parseProvenance(lifecycleProvenance) }] });
  }

  getEntity(name: string, type?: EntityType, scope: MemoryScopeQuery = this._defaultScope): GraphEntity | null {
    const filter = memoryScopePredicate("scope_id", scope);
    const preferred = normalizeMemoryScopeId(scope.scopeId);
    const row = type
      ? (this._db
          .prepare(`SELECT * FROM graph_entities WHERE name = ? AND type = ? AND ${filter.sql} ORDER BY scope_id IS ? DESC LIMIT 1`)
          .get(name.trim(), type, ...filter.params, preferred) as EntityRow | undefined)
      : (this._db
          .prepare(`SELECT * FROM graph_entities WHERE name = ? AND ${filter.sql} ORDER BY scope_id IS ? DESC LIMIT 1`)
          .get(name.trim(), ...filter.params, preferred) as EntityRow | undefined);

    if (row) this._auditReads([row]);
    return row ? this._entityRowToObj(row) : null;
  }

  getEntityRelations(
    entityId: string,
    direction: "outgoing" | "incoming" | "both" = "both",
    scope: MemoryScopeQuery = this._defaultScope,
  ): GraphRelation[] {
    const filter = memoryScopePredicate("scope_id", scope);
    const predicate = direction === "outgoing" ? "source_id = ?" : direction === "incoming" ? "target_id = ?" : "source_id = ? OR target_id = ?";
    const ids = direction === "both" ? [entityId, entityId] : [entityId];
    const rows = this._db.prepare(`SELECT * FROM graph_relations WHERE (${predicate}) AND ${filter.sql}`).all(...ids, ...filter.params) as RelationRow[];
    this._auditReads(rows);
    return rows.map((r) => this._relationRowToObj(r));
  }

  /**
   * Batched equivalent of `getEntityRelations` for a full frontier.
   * Issues one SQL query with `IN (...)` instead of one per entity,
   * which is the difference between O(N) and O(1) round-trips during BFS
   * expansion (finding #35).
   */
  getRelationsForEntities(
    entityIds: readonly string[],
    direction: "outgoing" | "incoming" | "both" = "both",
    scope: MemoryScopeQuery = this._defaultScope,
  ): GraphRelation[] {
    const filter = memoryScopePredicate("scope_id", scope);
    if (entityIds.length === 0) return [];

    const placeholders = entityIds.map(() => "?").join(",");
    let sql: string;
    let params: string[];
    switch (direction) {
      case "outgoing":
        sql = `SELECT * FROM graph_relations WHERE source_id IN (${placeholders}) AND ${filter.sql}`;
        params = [...entityIds];
        break;
      case "incoming":
        sql = `SELECT * FROM graph_relations WHERE target_id IN (${placeholders}) AND ${filter.sql}`;
        params = [...entityIds];
        break;
      default:
        sql = `SELECT * FROM graph_relations WHERE (source_id IN (${placeholders}) OR target_id IN (${placeholders})) AND ${filter.sql}`;
        params = [...entityIds, ...entityIds];
    }
    const rows = this._db.prepare(sql).all(...params, ...filter.params) as RelationRow[];
    this._auditReads(rows);
    return rows.map((r) => this._relationRowToObj(r));
  }

  /**
   * BFS traversal up to `depth` hops from the named entity.
   * Returns all reachable entities, capped at 50 results.
   */
  findRelatedEntities(entityName: string, depth: number, scope: MemoryScopeQuery = this._defaultScope): GraphEntity[] {
    const startEntity = this.getEntity(entityName, undefined, scope);
    if (!startEntity) return [];

    const visited = new Set<string>([startEntity.id]);
    let frontier = [startEntity.id];
    const results: GraphEntity[] = [];

    for (let d = 0; d < depth && frontier.length > 0; d++) {
      // One SQL query per depth level instead of one per node.
      const relations = this.getRelationsForEntities(frontier, "both", scope);
      const frontierSet = new Set(frontier);
      const nextFrontier: string[] = [];

      for (const rel of relations) {
        const fromFrontier = frontierSet.has(rel.sourceId);
        const neighborId = fromFrontier ? rel.targetId : rel.sourceId;
        if (!visited.has(neighborId)) {
          const entity = this.getEntityById(neighborId, scope);
          if (entity) {
            visited.add(neighborId);
            nextFrontier.push(neighborId);
            results.push(entity);
            if (results.length >= GRAPH_MAX_TRAVERSAL_RESULTS) return results;
          }
        }
      }
      frontier = nextFrontier;
    }

    return results;
  }

  /** LIKE search on entity names. */
  searchEntities(
    query: string,
    type?: EntityType,
    limit = 20,
    scope: MemoryScopeQuery = this._defaultScope,
  ): GraphEntity[] {
    const filter = memoryScopePredicate("scope_id", scope);
    const pattern = `%${escapeLikePattern(query)}%`;
    const rows = type
      ? (this._db
          .prepare(
            `SELECT * FROM graph_entities WHERE name LIKE ? ESCAPE '\\' AND type = ? AND ${filter.sql} LIMIT ?`,
          )
          .all(pattern, type, ...filter.params, limit) as EntityRow[])
      : (this._db
          .prepare(`SELECT * FROM graph_entities WHERE name LIKE ? ESCAPE '\\' AND ${filter.sql} LIMIT ?`)
          .all(pattern, ...filter.params, limit) as EntityRow[]);

    this._auditReads(rows);
    return rows.map((r) => this._entityRowToObj(r));
  }

  getStats(scope: MemoryScopeQuery = this._defaultScope): {
    entityCount: number;
    relationCount: number;
    byType: Record<string, number>;
  } {
    const filter = memoryScopePredicate("scope_id", scope);
    const entityCount = (
      this._db.prepare(`SELECT COUNT(*) as c FROM graph_entities WHERE ${filter.sql}`).get(...filter.params) as {
        c: number;
      }
    ).c;
    const relationCount = (
      this._db.prepare(`SELECT COUNT(*) as c FROM graph_relations WHERE ${filter.sql}`).get(...filter.params) as {
        c: number;
      }
    ).c;
    const typeRows = this._db
      .prepare(
        `SELECT type, COUNT(*) as count FROM graph_entities WHERE ${filter.sql} GROUP BY type`,
      )
      .all(...filter.params) as Array<{ type: string; count: number }>;

    const byType: Record<string, number> = {};
    for (const row of typeRows) {
      byType[row.type] = row.count;
    }

    return { entityCount, relationCount, byType };
  }

  /**
   * Run `fn` inside a single SQLite transaction on the underlying graph
   * database. The callback must be synchronous: better-sqlite3 transactions
   * cannot bridge an `await`. Used by `MemoryConsolidator` to batch the
   * per-event entity/relation upserts of a session into one fsync.
   */
  transaction<T>(fn: () => T): T {
    return this._db.transaction(fn)();
  }

  /**
   * Remove entities with mentionCount < minMentions AND
   * lastSeenAt < now - olderThanMs. Cascade-deletes their relations.
   */
  prune(minMentions: number, olderThanMs: number, scope: MemoryScopeQuery = this._defaultScope): number {
    if (!Number.isFinite(minMentions) || minMentions < 0 || !Number.isFinite(olderThanMs) || olderThanMs < 0) throw new TypeError("Invalid graph pruning limits.");
    const scopeId = normalizeMemoryScopeId(scope.scopeId);
    const cutoff = Date.now() - olderThanMs;
    let audit: MemoryAuditIntent[] = [];
    return this._scopeState.commit(this._scopeState.capture(scopeId, "graph"), () => {
    const selected = this._db.prepare("SELECT id AS entryId,NULL AS sessionId,provenance,name AS text FROM graph_entities WHERE scope_id IS ? AND mention_count < ? AND last_seen_at < ?").all(scopeId, minMentions, cutoff);
    const relations = this._db.prepare(`SELECT id AS entryId,NULL AS sessionId,provenance,type AS text FROM graph_relations WHERE source_id IN (
      SELECT id FROM graph_entities WHERE scope_id IS ? AND mention_count < ? AND last_seen_at < ?
    ) OR target_id IN (SELECT id FROM graph_entities WHERE scope_id IS ? AND mention_count < ? AND last_seen_at < ?)`)
      .all(scopeId, minMentions, cutoff, scopeId, minMentions, cutoff);
    audit = auditIntentsFromRows("delete", [...selected, ...relations]);
    // First delete relations referencing prunable entities.
    this._db
      .prepare(
        `DELETE FROM graph_relations WHERE source_id IN (
          SELECT id FROM graph_entities WHERE scope_id IS ? AND mention_count < ? AND last_seen_at < ?
        ) OR target_id IN (
          SELECT id FROM graph_entities WHERE scope_id IS ? AND mention_count < ? AND last_seen_at < ?
        )`,
      )
      .run(scopeId, minMentions, cutoff, scopeId, minMentions, cutoff);

    const result = this._db
      .prepare(
        "DELETE FROM graph_entities WHERE scope_id IS ? AND mention_count < ? AND last_seen_at < ?",
      )
      .run(scopeId, minMentions, cutoff);

    return result.changes;
    }, { destructive: true, audit: () => audit });
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  getEntityById(id: string, scope: MemoryScopeQuery = this._defaultScope): GraphEntity | null {
    const filter = memoryScopePredicate("scope_id", scope);
    const row = this._db
      .prepare(`SELECT * FROM graph_entities WHERE id = ? AND ${filter.sql}`)
      .get(id, ...filter.params) as EntityRow | undefined;
    if (row) this._auditReads([row]);
    return row ? this._entityRowToObj(row) : null;
  }

  private _auditReads(rows: readonly (EntityRow | RelationRow)[]): void {
    this._scopeState.recordReads("graph", rows.map(row => ({ entryId: row.id, sessionId: null, provenance: row.provenance, text: "name" in row ? row.name : row.type, scopeId: row.scope_id ?? null })));
  }

  private _entityRowToObj(row: EntityRow): GraphEntity {
    return {
      id: row.id,
      name: row.name,
      type: row.type as EntityType,
      properties: JSON.parse(row.properties),
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
      mentionCount: row.mention_count,
      scopeId: row.scope_id ?? null,
      lifecycleProvenance: parseProvenance(row.provenance),
    };
  }

  private _relationRowToObj(row: RelationRow): GraphRelation {
    return {
      id: row.id,
      sourceId: row.source_id,
      targetId: row.target_id,
      type: row.type as RelationType,
      weight: row.weight,
      provenance: parseMemoryProvenance(row.source_provenance) ?? {
        source: row.source as MemoryProvenance["source"],
        sourceSessionId: null,
        sourceMessageId: null,
        timestamp: row.last_seen_at,
        confidence: row.confidence,
      },
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
      scopeId: row.scope_id ?? null,
      lifecycleProvenance: parseProvenance(row.provenance),
    };
  }
}

// -------------------------------------------------------------------------
// Internal row types
// -------------------------------------------------------------------------

interface EntityRow {
  id: string;
  name: string;
  type: string;
  properties: string;
  first_seen_at: number;
  last_seen_at: number;
  mention_count: number;
  scope_id: string | null;
  provenance: string | null;
}

interface RelationRow {
  id: string;
  source_id: string;
  target_id: string;
  type: string;
  weight: number;
  source: string;
  confidence: number;
  first_seen_at: number;
  last_seen_at: number;
  scope_id: string | null;
  provenance: string | null;
  source_provenance: string | null;
}
