import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { z } from "zod";
import { agenticPillValue, modelTaskTabs } from "../../core/registry/catalogFacts.js";
import { FAMILY_TO_PUBLISHER, buildModelPills } from "../../desktop/src/shared/models/modelPills.js";
import { loadCatalog } from "../../core/registry/catalog.js";
import { ModelStorage } from "../../core/registry/ModelStorage.js";
import { NexusModelRegistry } from "../../core/registry/NexusModelRegistry.js";
import { canonicalModelDisplayOrder, settingsModelDisplayOrder, isModelIncompatible } from "../../core/registry/modelDisplayPolicy.js";

const Facts = z.object({ type: z.unknown().optional(), task: z.unknown().optional(), agentic: z.unknown().optional() }).passthrough();
const Catalog = z.object({ models: z.array(Facts) }).passthrough();
const PythonResult = z.object({ publishers: z.record(z.string(), z.string()), rows: z.array(z.object({ tabs: z.array(z.string()), agentic: z.boolean().nullable() }).strict()) }).strict();

describe("whole catalog facts across Python and TypeScript", () => {
  const invalidFacts: { field: "agentic" | "requiredRamGB"; value: unknown }[] = [
    { field: "agentic", value: null }, { field: "agentic", value: "true" }, { field: "agentic", value: 1 },
    { field: "requiredRamGB", value: -1 }, { field: "requiredRamGB", value: "8" },
  ];
  it.each(invalidFacts)("refuses malformed catalog $field before registry use", async ({ field, value }) => {
    const catalog = await loadCatalog(path.join(process.cwd(), "core/registry/catalog.json"));
    const scratch = mkdtempSync(path.join(tmpdir(), "nexus-v217-invalid-catalog-"));
    try {
      const file = path.join(scratch, "catalog.json");
      writeFileSync(file, JSON.stringify({ ...catalog, models: catalog.models.map(model => model.id === "inkling-small" ? { ...model, [field]: value } : model) }));
      await expect(loadCatalog(file)).rejects.toThrow(field);
    } finally {
      if (path.dirname(scratch) !== path.resolve(tmpdir()) || !path.basename(scratch).startsWith("nexus-v217-invalid-catalog-")) throw new Error("Unexpected invalid catalog cleanup path");
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("compares actual registry rows and RAM/VRAM ordering on all current catalog entries", async () => {
    const root = process.cwd(), catalog = await loadCatalog(path.join(root, "core/registry/catalog.json"));
    const scratch = mkdtempSync(path.join(tmpdir(), "nexus-v217-catalog-facts-"));
    try {
      const storage = new ModelStorage(scratch); await storage.ensureLayout();
      const registry = new NexusModelRegistry({ storage, catalog });
      const rows = await registry.list();
      expect(rows.find(row => row.id === "inkling-small")?.requiredRamGB).toBe(8);
      const profiles = [
        { hostVramGB: 0, hostRamGB: 4, gpuVendor: "none" },
        { hostVramGB: 8, hostRamGB: 4, gpuVendor: "nvidia" },
        { hostVramGB: 12, hostRamGB: 8, gpuVendor: "nvidia" },
        { hostVramGB: 16, hostRamGB: 64, gpuVendor: "nvidia" },
        { hostVramGB: 24, hostRamGB: 64, gpuVendor: "nvidia" },
        { hostVramGB: null, hostRamGB: null, gpuVendor: "nvidia" },
      ];
      const code = "import json,sys; from nexus_installer.catalog_tab_sort import canonical_display_order,settings_display_order,is_incompatible; data=json.load(sys.stdin); rows=data['rows']; result=[]\nfor p in data['profiles']:\n options={'host_vram_gb':p['hostVramGB'],'host_ram_gb':p['hostRamGB'],'gpu_vendor':p['gpuVendor']}; result.append({'canonical':canonical_display_order(rows,**options),'settings':settings_display_order(rows,**options),'compatibility':[is_incompatible(row,**options) for row in rows]})\nprint(json.dumps(result))";
      const localPython = path.join(root, "scripts/installer/.venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
      const python = existsSync(localPython) ? localPython : process.platform === "win32" ? "python" : "python3";
      const output = execFileSync(python, ["-c", code], { cwd: root, env: { ...process.env, PYTHONPATH: path.join(root, "scripts/installer/src") }, windowsHide: true, encoding: "utf8", input: JSON.stringify({ rows, profiles }) });
      const result = z.array(z.object({ canonical: z.array(z.string()), settings: z.array(z.string()), compatibility: z.array(z.boolean()) }).strict()).parse(JSON.parse(output));
      expect(result).toHaveLength(profiles.length);
      for (let index = 0; index < profiles.length; index++) {
        const profile = profiles[index]!;
        expect(result[index]).toEqual({ canonical: canonicalModelDisplayOrder(rows, profile).map(row => row.id), settings: settingsModelDisplayOrder(rows, profile).map(row => row.id), compatibility: rows.map(row => isModelIncompatible(row, profile)) });
      }
    } finally {
      if (path.dirname(scratch) !== path.resolve(tmpdir()) || !path.basename(scratch).startsWith("nexus-v217-catalog-facts-")) throw new Error("Unexpected catalog facts cleanup path");
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("compares the complete publisher map and real catalog plus malformed/missing capability inputs", () => {
    const root = process.cwd(), catalog = Catalog.parse(JSON.parse(readFileSync(path.join(root, "core/registry/catalog.json"), "utf8")));
    const values: unknown[] = [null, "chat", "agentic", "llm", "embed", "image", "unknown", 0, false, [], {}];
    const flags: unknown[] = [null, true, false, "true", "false", 1, 0, [], {}];
    const rows = [...catalog.models, {}, ...values.flatMap(task => values.flatMap(type => flags.map(agentic => ({ task, type, agentic }))))];
    const code = "import json,sys; from nexus_installer.constants import FAMILY_TO_PUBLISHER; from nexus_installer.catalog_facts import model_task_tabs,agentic_pill_value; rows=json.load(sys.stdin); print(json.dumps({'publishers':FAMILY_TO_PUBLISHER,'rows':[{'tabs':model_task_tabs(row),'agentic':agentic_pill_value(task=row.get('task'),type_=row.get('type'),agentic=row.get('agentic'))} for row in rows]}))";
    const localPython = path.join(root, "scripts/installer/.venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    const python = existsSync(localPython) ? localPython : process.platform === "win32" ? "python" : "python3";
    const output = execFileSync(python, ["-c", code], { cwd: root, env: { ...process.env, PYTHONPATH: path.join(root, "scripts/installer/src") }, windowsHide: true, encoding: "utf8", input: JSON.stringify(rows) });
    const actual = PythonResult.parse(JSON.parse(output));
    expect(actual.publishers).toEqual(FAMILY_TO_PUBLISHER);
    expect(Object.keys(actual.publishers).length).toBeGreaterThan(20);
    expect(actual.rows).toHaveLength(rows.length);
    for (let index = 0; index < rows.length; index++) {
      const row = Facts.parse(rows[index]);
      expect(actual.rows[index], JSON.stringify(row)).toEqual({ tabs: [...modelTaskTabs(row)], agentic: agenticPillValue(row) });
    }
    expect(buildModelPills({ type: "llm", family: "constructor" }).some(pill => pill.startsWith("Company:"))).toBe(false);
  });
});
