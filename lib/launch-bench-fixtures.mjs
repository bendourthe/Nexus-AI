import { createRequire } from "node:module";
import { mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { join, relative, isAbsolute, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const desktop = createRequire(new URL("../desktop/package.json", import.meta.url));

export function generateProfile(build, node, home, stress) {
  const sidecar = realpathSync(join(build, "sidecar"));
  const packaged = createRequire(join(sidecar, "dist", "index.js"));
  const sqlite = realpathSync(packaged.resolve("better-sqlite3"));
  const rel = relative(sidecar, sqlite);
  if (isAbsolute(rel) || rel.startsWith("..")) throw new Error("SQLite must come from the packaged sidecar");
  const profile = join(home, ".nexus");
  mkdirSync(join(profile, "chat"), { recursive: true });
  writeFileSync(join(profile, "runtime.json"), JSON.stringify({ nodePath: resolve(node) }));
  const worker = join(home, "generate.cjs");
  desktop("esbuild").buildSync({
    bundle: true, platform: "node", format: "cjs", outfile: worker,
    alias: { "better-sqlite3": sqlite }, external: [sqlite],
    stdin: { resolveDir: fileURLToPath(new URL("../", import.meta.url)), contents: `
      const { ChatExplorerStore } = require("./modules/chat/storage/ChatExplorerStore.ts");
      const db = new ChatExplorerStore(process.argv[2]);
      try {
        const last = db.transaction(() => {
          let id;
          for (let f = 0; f < ${stress ? 40 : 1}; f++) {
            const folder = db.createFolder({ name: "Folder " + f, parentId: null });
            for (let i = 0; i < ${stress ? 120 : 5}; i++) {
              id = db.createChat({ folderId: folder.id, title: "Chat " + i, modelId: "gemma4" }).id;
            }
          }
          for (let i = 0; i < ${stress ? 10000 : 20}; i++) {
            db.appendMessage({ chatId: id, role: i % 2 ? "assistant" : "user", content: "Fixture message " + i });
          }
          return id;
        });
        process.stdout.write(last);
      } finally { db.close(); }
    ` },
  });
  const chat = execFileSync(node, [worker, join(profile, "chat", "explorer.db")], {
    windowsHide: true, encoding: "utf8", timeout: 120000,
    env: { ...process.env, USERPROFILE: home, HOME: home, NEXUS_HOME: profile, NEXUS_AI_HOME: profile,
      LOCALAPPDATA: join(home, "Local"), APPDATA: join(home, "Roaming"), NODE_PATH: "", NODE_OPTIONS: "" },
  }).trim();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(chat)) throw new Error("Invalid generated chat identifier");
  return chat;
}
