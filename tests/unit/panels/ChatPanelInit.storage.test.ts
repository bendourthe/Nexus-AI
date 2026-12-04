// v2.17.0 T138: VS Code does not create an extension's global storage folder; the chat history must still open.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type * as vscode from "vscode";
import { afterEach, describe, expect, it } from "vitest";

import { initStore } from "../../../src/panels/ChatPanelInit.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("initStore", () => {
  it("creates the missing global storage folder and opens the history database", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-gs-"));
    roots.push(root);
    const storage = path.join(root, "globalStorage", "nexus-coding.nexus-coding");
    expect(fs.existsSync(storage)).toBe(false);
    const store = initStore({ fsPath: storage } as vscode.Uri);
    expect(store).not.toBeNull();
    const session = store!.createSession("Fresh profile");
    expect(store!.getSession(session.id)?.title).toBe("Fresh profile");
    store!.close();
    expect(fs.existsSync(path.join(storage, "chat-history.db"))).toBe(true);
  });
});
