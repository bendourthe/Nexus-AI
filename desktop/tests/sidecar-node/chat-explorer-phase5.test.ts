// @vitest-environment node
/**
 * v2.2.0 Phase 5 -- chat persistence IPC ops (5.1) and auto-titling (5.3).
 *
 * Every case runs against an in-memory store, so nothing here touches the
 * developer's real ~/.nexus/chat/explorer.db.
 *
 * Runs in Node with a mocked logger because `src/storage/dbPermissions` reaches the VS Code logger. Stores and persistence operations remain real.
 */

import { describe, expect, it, vi } from "vitest";

import { ChatExplorerStore } from "../../../modules/chat/storage/ChatExplorerStore.js";
import { createChatExplorerOps } from "../../sidecar/src/chat/explorerRuntime.js";
import { ChatSessionManager } from "../../sidecar/src/chat/sessionManager.js";
import {
  fallbackTitle,
  generateChatTitle,
  sanitizeTitle,
  type TitleModelPort,
} from "../../sidecar/src/chat/titleGenerator.js";

vi.mock("../../../modules/coding/utils/logger.js", () => ({
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

function ops() {
  const store = new ChatExplorerStore(":memory:");
  return { ops: createChatExplorerOps({ store, dbPath: ":memory:" }), store };
}

describe("chat.explorer ops", () => {
  it("creates a chat at the root with no folder required", () => {
    const { ops: o, store } = ops();
    const chat = o.createChat({
      folderId: null,
      title: "New chat",
      modelId: "gemma4:e4b",
    });
    expect(chat.folderId).toBeNull();
    expect(o.tree().tree.chats.map((c) => c.id)).toContain(chat.id);
    store.close();
  });

  it("round-trips messages through append and list", () => {
    const { ops: o, store } = ops();
    const chat = o.createChat({ folderId: null, title: "t", modelId: "m" });
    o.appendMessage({ chatId: chat.id, role: "user", content: "hello" });
    o.appendMessage({ chatId: chat.id, role: "assistant", content: "hi" });
    expect(
      o.listMessages({ chatId: chat.id }).messages.map((m) => m.content),
    ).toEqual(["hello", "hi"]);
    store.close();
  });

  it("distinguishes a machine rename from a user rename", () => {
    const { ops: o, store } = ops();
    const chat = o.createChat({
      folderId: null,
      title: "New chat",
      modelId: "m",
    });

    // Auto-title path: must NOT pin the title.
    const auto = o.renameChat({ id: chat.id, title: "Generated" });
    expect(auto.userRenamed).toBe(false);

    // User path: pins it.
    const manual = o.renameChat({ id: chat.id, title: "Mine", byUser: true });
    expect(manual.userRenamed).toBe(true);
    store.close();
  });

  it("persists a persona per chat", () => {
    const { ops: o, store } = ops();
    const chat = o.createChat({ folderId: null, title: "t", modelId: "m" });
    o.setPersona({ id: chat.id, persona: "Be brief." });
    const found = o.tree().tree.chats.find((c) => c.id === chat.id);
    expect(found?.persona).toBe("Be brief.");
    store.close();
  });

  it("organises chats into folders and moves them back to the root", () => {
    const { ops: o, store } = ops();
    const project = o.createFolder({ parentId: null, name: "Project" });
    const chat = o.createChat({ folderId: null, title: "t", modelId: "m" });
    expect(o.moveChat({ id: chat.id, folderId: project.id }).folderId).toBe(
      project.id,
    );
    expect(o.moveChat({ id: chat.id, folderId: null }).folderId).toBeNull();
    store.close();
  });

  it("searches chats by title", () => {
    const { ops: o, store } = ops();
    o.createChat({
      folderId: null,
      title: "Refactor the parser",
      modelId: "m",
    });
    o.createChat({ folderId: null, title: "Holiday plans", modelId: "m" });
    const hits = o.search({ query: "parser" });
    expect(hits.hits.length).toBeGreaterThan(0);
    store.close();
  });
});

describe("fallbackTitle", () => {
  it("takes the first few words of the prompt", () => {
    expect(
      fallbackTitle("Help me refactor the parser module for clarity please"),
    ).toBe("Help me refactor the parser module");
  });

  it("collapses whitespace and newlines", () => {
    expect(fallbackTitle("  hello\n\n  world  ")).toBe("hello world");
  });

  it("falls back to New chat for an empty prompt", () => {
    expect(fallbackTitle("   ")).toBe("New session");
  });
});

describe("sanitizeTitle", () => {
  it("strips the wrappers small models add", () => {
    expect(sanitizeTitle('"Refactor the parser"')).toBe("Refactor the parser");
    expect(sanitizeTitle("Title: Refactor the parser")).toBe(
      "Refactor the parser",
    );
    expect(sanitizeTitle("Refactor the parser.")).toBe("Refactor the parser");
    expect(sanitizeTitle("**Refactor the parser**")).toBe(
      "Refactor the parser",
    );
  });

  it("keeps only the first line", () => {
    expect(sanitizeTitle("Refactor the parser\nHere is why...")).toBe(
      "Refactor the parser",
    );
  });

  it("caps an over-long title, ellipsis included", () => {
    // Regression: slicing to the cap and then appending "..." overshot it.
    const long = "word ".repeat(40);
    const title = sanitizeTitle(long);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title.endsWith("...")).toBe(true);
  });

  it("caps an over-long fallback title too", () => {
    const long = "supercalifragilistic ".repeat(10);
    expect(fallbackTitle(long).length).toBeLessThanOrEqual(60);
  });
});

describe("generateChatTitle", () => {
  const input = {
    chatId: "c1",
    firstMessage: "Help me refactor the parser module",
  };

  it("uses the model's answer when it is usable", async () => {
    const titleModel: TitleModelPort = {
      complete: async () => '"Parser refactor plan"',
    };
    const result = await generateChatTitle(input, { titleModel } as never);
    expect(result).toEqual({ title: "Parser refactor plan", source: "model" });
  });

  it("falls back when no model is available (never forces a load)", async () => {
    // The core constraint: titling must not trigger a model switch.
    const result = await generateChatTitle(input, {} as never);
    expect(result.source).toBe("fallback");
    expect(result.title).toBe("Help me refactor the parser module");
  });

  it("falls back when the model returns nothing", async () => {
    const titleModel: TitleModelPort = { complete: async () => null };
    expect(
      (await generateChatTitle(input, { titleModel } as never)).source,
    ).toBe("fallback");
  });

  it("falls back when the answer sanitizes to nothing usable", async () => {
    const titleModel: TitleModelPort = { complete: async () => "!!!" };
    const result = await generateChatTitle(input, { titleModel } as never);
    expect(result.source).toBe("fallback");
  });

  it("falls back when the model times out", async () => {
    const titleModel: TitleModelPort = {
      complete: (_p, _m, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    };
    const result = await generateChatTitle(input, { titleModel } as never, 20);
    expect(result.source).toBe("fallback");
  });

  it("falls back when the model throws", async () => {
    const titleModel: TitleModelPort = {
      complete: async () => {
        throw new Error("model exploded");
      },
    };
    expect(
      (await generateChatTitle(input, { titleModel } as never)).source,
    ).toBe("fallback");
  });

  it("does not pass the whole conversation to the titling prompt", async () => {
    const complete = vi.fn(
      async (_prompt: string, _modelId?: string, _signal?: AbortSignal) =>
        "A title",
    );
    const huge = "x".repeat(5000);
    await generateChatTitle({ chatId: "c", firstMessage: huge }, {
      titleModel: { complete },
    } as never);
    const prompt = String(complete.mock.calls[0]?.[0] ?? "");
    // Titling is a cheap side request; it must not become a large prompt.
    expect(prompt.length).toBeLessThan(1000);
  });

  // v2.17.0 T057: the production context has no titleModel; the manager's
  // completeOnce was missing, so every title fell back without asking a model.
  describe("through ChatSessionManager.completeOnce", () => {
    type Runner = ConstructorParameters<typeof ChatSessionManager>[0] extends infer O
      ? O extends { runner?: infer R }
        ? NonNullable<R>
        : never
      : never;
    const manager = (runner: Runner) => new ChatSessionManager({ runner });

    it("asks the runner with reasoning off and keeps only the visible text", async () => {
      const seen: unknown[] = [];
      const chat = manager(async (run) => {
        seen.push({ think: run.think, model: run.model.id, messages: run.messages });
        return [
          { kind: "started" },
          { kind: "reasoning_delta", text: "hidden plan" },
          { kind: "token", text: "Tide Pool " },
          { kind: "token", text: "Formation" },
          { kind: "done", finishReason: "stop" },
        ] as never;
      });
      const result = await generateChatTitle(
        { chatId: "c", firstMessage: "How do tide pools form?", modelId: "gemma4:e4b" },
        { chat },
      );
      expect(result).toEqual({ title: "Tide Pool Formation", source: "model" });
      expect(seen).toEqual([
        expect.objectContaining({ think: false, model: "gemma4:e4b" }),
      ]);
    });

    it("falls back when the turn ends in an error or without a model id", async () => {
      const chat = manager(async () =>
        [{ kind: "token", text: "partial" }, { kind: "done", finishReason: "error: boom" }] as never,
      );
      expect(
        (await generateChatTitle({ chatId: "c", firstMessage: "hello there", modelId: "gemma4:e4b" }, { chat })).source,
      ).toBe("fallback");
      expect(
        (await generateChatTitle({ chatId: "c", firstMessage: "hello there" }, { chat })).source,
      ).toBe("fallback");
    });

    it("passes a caller cancel through to the runner", async () => {
      const caller = new AbortController();
      let runnerSignal: AbortSignal | undefined;
      const chat = manager(async (run) => {
        runnerSignal = run.signal;
        caller.abort();
        return [{ kind: "done", finishReason: "aborted" }] as never;
      });
      const result = await generateChatTitle(
        { chatId: "c", firstMessage: "hello there", modelId: "gemma4:e4b" },
        { chat, signal: caller.signal },
      );
      expect(result.source).toBe("fallback");
      expect(runnerSignal?.aborted).toBe(true);
    });
  });
});
