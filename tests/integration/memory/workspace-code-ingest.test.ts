/**
 * v2.17.0 T048 (DF-245) -- the production code-ingest root routes a real
 * workspace through HybridRetriever.ingestFile (AST-first, size fallback,
 * shared ignores) into both the Standard and the Pruned index, and keeps
 * them coherent across update, delete, reload and ignore changes. Uses the
 * product's LocalEmbedder (whatever backend the host provides).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalEmbedder } from "../../../core/memory/LocalEmbedder.js";
import { WorkspaceCodeIngest, type CodeIngestTier } from "../../../core/memory/WorkspaceCodeIngest.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  dirs.push(d);
  return d;
};
function put(root: string, rel: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}

function workspace(): string {
  const root = tmp("code-ingest-ws-");
  put(root, ".gitignore", "generated/\n*.gen.ts\n");
  put(root, "src/billing.ts", "export function computeInvoiceTotal(lines: number[]): number {\n  return lines.reduce((a, b) => a + b, 0);\n}\n\nexport function applyDiscount(total: number, pct: number): number {\n  return total * (1 - pct);\n}\n");
  put(root, "src/util.py", "def parse_ledger(path):\n    with open(path) as f:\n        return f.read().splitlines()\n");
  put(root, "README.md", "# Billing\n\nInvoices are totalled per line and discounts apply last.\n");
  put(root, "generated/huge.ts", "export const skipped = 1;\n");
  put(root, "src/api.gen.ts", "export const alsoSkipped = 2;\n");
  put(root, "node_modules/dep/index.js", "module.exports = 1;\n");
  return root;
}

describe.each<CodeIngestTier>(["standard", "pruned"])("WorkspaceCodeIngest (%s tier)", (tier) => {
  it("ingests AST-first chunks with size fallback, coherent update/delete, and reloads", async () => {
    const root = workspace();
    const indexDir = path.join(tmp("code-ingest-idx-"), tier);
    const embedder = new LocalEmbedder();
    const ingest = await WorkspaceCodeIngest.open({ root, indexDir, tier, embedder });

    const first = await ingest.ingestWorkspace();
    expect(first.filesIngested).toBe(3);
    expect(first.astChunks).toBeGreaterThanOrEqual(3);
    expect(first.sizeChunks).toBeGreaterThanOrEqual(1);
    const sizes = ingest.indexSizes();
    expect(sizes.bm25).toBe(sizes.chunks);
    expect(sizes.dense).toBe(sizes.chunks);
    const hits = await ingest.search("computeInvoiceTotal", 3);
    expect(hits[0]?.content).toContain("computeInvoiceTotal");
    expect((await ingest.search("alsoSkipped", 5)).some((h) => h.content.includes("alsoSkipped"))).toBe(false);

    // Unchanged files are skipped on a second pass.
    const again = await ingest.ingestWorkspace();
    expect(again.filesUnchanged).toBe(3);
    expect(again.chunksAdded).toBe(0);

    // Update: the old function's chunk leaves, the new one arrives.
    put(root, "src/billing.ts", "export function computeInvoiceGrandTotal(lines: number[]): number {\n  return lines.reduce((a, b) => a + b, 0) * 1.2;\n}\n");
    const updated = await ingest.ingestWorkspace();
    expect(updated.filesIngested).toBe(1);
    const afterUpdate = await ingest.search("computeInvoiceGrandTotal", 5);
    expect(afterUpdate[0]?.content).toContain("computeInvoiceGrandTotal");
    expect((await ingest.search("applyDiscount", 5)).some((h) => h.content.includes("applyDiscount"))).toBe(false);
    const s2 = ingest.indexSizes();
    expect(s2.bm25).toBe(s2.chunks);
    expect(s2.dense).toBe(s2.chunks);

    // Delete: the file's chunks leave both indexes.
    fs.rmSync(path.join(root, "src", "util.py"));
    const removed = await ingest.ingestWorkspace();
    expect(removed.filesRemoved).toBe(1);
    expect((await ingest.search("parse_ledger", 5)).some((h) => h.content.includes("parse_ledger"))).toBe(false);

    // A newly ignored file leaves too.
    put(root, ".gitignore", "generated/\n*.gen.ts\nREADME.md\n");
    const ignored = await ingest.ingestWorkspace();
    expect(ignored.filesRemoved).toBe(1);

    // Reload from disk: same index, same answers.
    const reopened = await WorkspaceCodeIngest.open({ root, indexDir, tier, embedder });
    expect(reopened.stats()).toEqual(ingest.stats());
    const r = reopened.indexSizes();
    expect(r.bm25).toBe(r.chunks);
    expect(r.dense).toBe(r.chunks);
    expect((await reopened.search("computeInvoiceGrandTotal", 3))[0]?.content).toContain("computeInvoiceGrandTotal");
  }, 120_000);
});
