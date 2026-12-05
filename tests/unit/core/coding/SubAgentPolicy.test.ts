import { describe, it, expect } from "vitest";
import {
  evaluateExploreToolCall,
  lintExploreSpecialist,
  tokenizeCommandLine,
  EXPLORE_READONLY_TOOLS,
  EXPLORE_READONLY_BASH_COMMANDS,
  EXPLORE_READONLY_GIT_SUBCOMMANDS,
  isMcpToolName,
  parseExploreMcpTrust,
  resolveExploreReadOnlyCommands,
} from "../../../../core/coding/SubAgentPolicy.js";

describe("SubAgentPolicy.evaluateExploreToolCall", () => {
  it("allows any tool call when intent is not 'explore'", () => {
    const decision = evaluateExploreToolCall({
      intent: "implement",
      toolName: "write_file",
    });
    expect(decision.allow).toBe(true);
  });

  it("allows a read tool under explore intent", () => {
    const decision = evaluateExploreToolCall({
      intent: "explore",
      toolName: "read_file",
    });
    expect(decision.allow).toBe(true);
  });

  it("rejects a write tool under explore intent", () => {
    const decision = evaluateExploreToolCall({
      intent: "explore",
      toolName: "write_file",
    });
    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("tool-not-in-allowlist");
    expect(decision.message).toMatch(/may not call 'write_file'/);
  });

  it("rejects browser_navigate under explore intent", () => {
    const decision = evaluateExploreToolCall({
      intent: "explore",
      toolName: "browser_navigate",
    });
    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("tool-not-in-allowlist");
  });

  it("allows every codegraph_* tool under explore intent", () => {
    const codegraphTools = EXPLORE_READONLY_TOOLS.filter((t) =>
      t.startsWith("codegraph_"),
    );
    expect(codegraphTools.length).toBeGreaterThanOrEqual(8);
    for (const tool of codegraphTools) {
      const decision = evaluateExploreToolCall({ intent: "explore", toolName: tool });
      expect(decision.allow).toBe(true);
    }
  });

  it("rejects run_terminal with empty command", () => {
    const decision = evaluateExploreToolCall({
      intent: "explore",
      toolName: "run_terminal",
      command: "",
    });
    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("no-command");
  });

  it("allows run_terminal with a read-only bash command", () => {
    const decision = evaluateExploreToolCall({
      intent: "explore",
      toolName: "run_terminal",
      command: "ls -la src/",
    });
    expect(decision.allow).toBe(true);
  });

  it("rejects run_terminal with a non-allowed bash command", () => {
    const decision = evaluateExploreToolCall({
      intent: "explore",
      toolName: "run_terminal",
      command: "rm -rf node_modules",
    });
    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("bash-command-not-allowed");
    expect(decision.message).toMatch(/may not run 'rm'/);
  });

  it("allows 'git status' but rejects 'git push'", () => {
    const ok = evaluateExploreToolCall({
      intent: "explore",
      toolName: "run_terminal",
      command: "git status -s",
    });
    expect(ok.allow).toBe(true);

    const bad = evaluateExploreToolCall({
      intent: "explore",
      toolName: "run_terminal",
      command: "git push origin main",
    });
    expect(bad.allow).toBe(false);
    expect(bad.reason).toBe("git-subcommand-not-allowed");
  });

  it("respects an extraReadOnlyBashCommands override", () => {
    const decision = evaluateExploreToolCall({
      intent: "explore",
      toolName: "run_terminal",
      command: "node --version",
      extraReadOnlyBashCommands: ["node", "ls"],
    });
    expect(decision.allow).toBe(true);
  });

  // v2.17.0 T006 (DF-247): pipes, chains, redirections and substitutions were
  // previously ignored after the head command, so `ls; rm -rf x` passed. Any
  // such sequence is now refused, in every shell dialect, even inside quotes.
  it.each([
    "grep -r foo src/ | head -20",
    "rm -rf / | grep -v x",
    "| grep foo",
    "ls; rm -rf build",
    "ls && rm -rf build",
    "ls || rm -rf build",
    "ls & rm -rf build",
    "echo leaked > secrets.env",
    "cat < input.txt",
    "cat $(rm -rf build)",
    "cat `rm -rf build`",
    "ls\nrm -rf build",
    'grep "a;b" src',
  ])("refuses shell control sequences: %j", (command) => {
    const decision = evaluateExploreToolCall({ intent: "explore", toolName: "run_terminal", command });
    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("shell-control-not-allowed");
  });

  it.each([
    "find . -delete",
    "find . -name x -exec rm {} +",
    "find . -execdir rm {} +",
    "find . -fprint out.txt",
    "tree -o tree.txt",
    "rg --pre sh foo",
    "rg --pre=sh foo",
    "git log --output=leak.txt",
    "git config user.name attacker",
    "git config --unset user.name",
    "git branch -D main",
    "git branch --delete main",
    "git branch new-branch",
    "git branch --set-upstream-to=origin/x",
    "git remote add evil https://example.invalid/x.git",
    "git remote -v add evil https://example.invalid/x.git",
    "git remote set-url origin https://example.invalid/x.git",
    // v2.17.0 T127 (adversarial D3): git accepts unambiguous option abbreviations.
    "git branch --set-upstream-t=feat",
    "git branch --unset-u",
    "git branch --del main",
    "git branch --no-t",
    "git branch -df main",
    "git branch -ufeat",
    "git log --outp=leak.txt",
    "git config --uns user.name",
    "git config --get user.name --replace-a user.name x",
    "tree -ofile.txt",
    "rg --hostname-bin=calc --hyperlink-format=f{host} x",
    "file -C -m foo",
    "file --compile -m foo",
  ])("refuses write or execute forms of allowed commands: %j", (command) => {
    const decision = evaluateExploreToolCall({ intent: "explore", toolName: "run_terminal", command });
    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("argument-not-allowed");
  });

  it.each([
    "ls -la",
    "git status",
    "git log --oneline -n 5",
    "git ls-files -o",
    "git config --get user.name",
    "git config --list",
    "git branch -a",
    "git branch --list feature*",
    "git branch --contains HEAD",
    "git branch -vv",
    "git branch -av",
    "git branch --merged main",
    "git log --oneline --decorate",
    "git remote",
    "git remote -v",
    "git remote show origin",
    "find . -name '*.ts'",
    "rg foo src",
    "tree -L 2",
  ])("allows read-only forms: %j", (command) => {
    expect(evaluateExploreToolCall({ intent: "explore", toolName: "run_terminal", command }).allow).toBe(true);
  });

  it("refuses git global options placed before the subcommand", () => {
    const decision = evaluateExploreToolCall({ intent: "explore", toolName: "run_terminal", command: "git -c core.pager=sh log" });
    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("git-subcommand-not-allowed");
  });
});

describe("resolveExploreReadOnlyCommands (configurable read-only commands)", () => {
  it("adds valid bare command names to the defaults and reports invalid entries", () => {
    const resolved = resolveExploreReadOnlyCommands(["jq", "rm -rf", "", 7, "yq"]);
    expect(resolved.commands).toEqual(expect.arrayContaining([...EXPLORE_READONLY_BASH_COMMANDS, "jq", "yq"]));
    expect(resolved.invalid).toEqual(["rm -rf", "", "7"]);
  });

  it("lets an operator-added command run while chaining stays refused", () => {
    const { commands } = resolveExploreReadOnlyCommands(["jq"]);
    expect(evaluateExploreToolCall({ intent: "explore", toolName: "run_terminal", command: "jq . a.json", extraReadOnlyBashCommands: commands }).allow).toBe(true);
    expect(evaluateExploreToolCall({ intent: "explore", toolName: "run_terminal", command: "jq . a.json; rm x", extraReadOnlyBashCommands: commands }).allow).toBe(false);
    expect(evaluateExploreToolCall({ intent: "explore", toolName: "run_terminal", command: "jq . a.json" }).allow).toBe(false);
  });
});

describe("SubAgentPolicy.lintExploreSpecialist", () => {
  it("returns no findings for non-explore intents", () => {
    const findings = lintExploreSpecialist({
      intent: "implement",
      toolScope: ["write_file", "edit_file"],
    });
    expect(findings).toEqual([]);
  });

  it("flags an explore specialist that lists a write tool", () => {
    const findings = lintExploreSpecialist({
      intent: "explore",
      toolScope: ["read_file", "write_file"],
      sourcePath: ".claude/agents/bad-explorer.md",
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/bad-explorer\.md/);
    expect(findings[0]).toMatch(/write_file/);
  });

  it("emits a confirmation warning when explore + run_terminal coexist", () => {
    const findings = lintExploreSpecialist({
      intent: "explore",
      toolScope: ["read_file", "run_terminal"],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(/run_terminal/);
    expect(findings[0]).toMatch(/EXPLORE_READONLY_BASH_COMMANDS/);
  });

  it("returns multiple findings when several write tools coexist", () => {
    const findings = lintExploreSpecialist({
      intent: "explore",
      toolScope: ["read_file", "write_file", "edit_file", "delete_file"],
    });
    expect(findings).toHaveLength(3);
  });
});

describe("SubAgentPolicy.tokenizeCommandLine", () => {
  it("tokenizes a simple command", () => {
    expect(tokenizeCommandLine("git status -s")).toEqual(["git", "status", "-s"]);
  });

  it("handles single + double quoted segments", () => {
    expect(
      tokenizeCommandLine(`grep -r "two words" 'src/foo bar/baz'`),
    ).toEqual(["grep", "-r", "two words", "src/foo bar/baz"]);
  });

  it("stops at the first pipe / redirect / semicolon", () => {
    expect(tokenizeCommandLine("ls -la | head")).toEqual(["ls", "-la"]);
    expect(tokenizeCommandLine("cat foo > bar")).toEqual(["cat", "foo"]);
    expect(tokenizeCommandLine("echo done; rm foo")).toEqual(["echo", "done"]);
  });

  it("respects backslash-escaped characters outside single quotes", () => {
    expect(tokenizeCommandLine("ls foo\\ bar")).toEqual(["ls", "foo bar"]);
  });
});

describe("SubAgentPolicy constants", () => {
  it("never includes a write tool in the explore allowlist", () => {
    for (const tool of EXPLORE_READONLY_TOOLS) {
      expect(tool).not.toMatch(/write|edit|delete|create_file|modify/i);
    }
  });

  it("includes the eight codegraph tools (Phase 3 surface)", () => {
    const codegraphTools = EXPLORE_READONLY_TOOLS.filter((t) => t.startsWith("codegraph_"));
    expect(codegraphTools.length).toBeGreaterThanOrEqual(8);
  });

  it("includes 'git' in the bash command allowlist and 'status' in the git subcommand allowlist", () => {
    expect(EXPLORE_READONLY_BASH_COMMANDS).toContain("git");
    expect(EXPLORE_READONLY_GIT_SUBCOMMANDS).toContain("status");
    expect(EXPLORE_READONLY_GIT_SUBCOMMANDS).not.toContain("push");
  });
});

describe("SubAgentPolicy MCP read-only classification (gap 5.1.P2.P)", () => {
  it("recognises MCP-qualified tool names", () => {
    expect(isMcpToolName("mcp:github/get_issue")).toBe(true);
    expect(isMcpToolName("mcp__slack__read_messages")).toBe(true);
    expect(isMcpToolName("read_file")).toBe(false);
    expect(isMcpToolName("codegraph_search")).toBe(false);
  });

  // v2.17.0 T006 (DF-248): the v1.4.0 verb-name heuristic was removed. A name
  // proves nothing about behavior, so harmless-sounding names stay denied.
  const HASH = "a".repeat(64);
  const OTHER = "b".repeat(64);
  const explore = (toolName: string, trust: string[], mcp?: { descriptorSha256?: string; readOnlyHint?: boolean }) =>
    evaluateExploreToolCall({
      intent: "explore",
      toolName,
      trustedMcpTools: parseExploreMcpTrust(trust).entries,
      ...(mcp ? { mcp } : {}),
    });

  it.each(["mcp:github/get_issue", "mcp:db/query_rows", "mcp:fs/list_directory", "mcp:fs/read_only_view", "mcp__search__find"])(
    "denies an unknown MCP tool whatever its name suggests: %s",
    (name) => {
      const decision = explore(name, [], { descriptorSha256: HASH, readOnlyHint: true });
      expect(decision.allow).toBe(false);
      expect(decision.reason).toBe("mcp-not-trusted");
    },
  );

  it.each(["mcp:github/create_issue", "mcp:fs/write_file", "mcp:db/delete_row", "mcp:api/post_update"])(
    "denies mutation-named MCP tools too, unless trusted: %s",
    (name) => {
      expect(explore(name, []).allow).toBe(false);
    },
  );

  it("admits an exact explicit allowlist entry and nothing broader", () => {
    expect(explore("mcp:github/get_issue", ["mcp:github/get_issue"]).allow).toBe(true);
    expect(explore("mcp:github/get_issue_comments", ["mcp:github/get_issue"]).allow).toBe(false);
    expect(explore("mcp:other/get_issue", ["mcp:github/get_issue"]).allow).toBe(false);
  });

  it("trusts a read-only annotation only for the pinned descriptor bytes", () => {
    const pinned = [`mcp:fs/stat@sha256:${HASH}`];
    expect(explore("mcp:fs/stat", pinned, { descriptorSha256: HASH, readOnlyHint: true }).allow).toBe(true);
    const changed = explore("mcp:fs/stat", pinned, { descriptorSha256: OTHER, readOnlyHint: true });
    expect(changed.allow).toBe(false);
    expect(changed.reason).toBe("mcp-descriptor-changed");
    const unknownBytes = explore("mcp:fs/stat", pinned, { readOnlyHint: true });
    expect(unknownBytes.reason).toBe("mcp-descriptor-changed");
    const notReadOnly = explore("mcp:fs/stat", pinned, { descriptorSha256: HASH, readOnlyHint: false });
    expect(notReadOnly.allow).toBe(false);
    expect(notReadOnly.reason).toBe("mcp-not-read-only");
  });

  it("never admits on a server's self-reported annotation alone", () => {
    expect(explore("mcp:fs/stat", [], { descriptorSha256: HASH, readOnlyHint: true }).allow).toBe(false);
  });

  it("reports malformed trust entries instead of guessing", () => {
    const parsed = parseExploreMcpTrust(["mcp:fs/stat", "fs/stat", "mcp:fs/stat@sha256:short", "mcp:*/read", 3]);
    expect(parsed.entries).toEqual([{ toolName: "mcp:fs/stat" }, { toolName: "mcp:*/read" }]);
    expect(parsed.invalid).toEqual(["fs/stat", "mcp:fs/stat@sha256:short", "3"]);
    // A literal "*" entry is an exact name, never a wildcard.
    expect(explore("mcp:any/read", ["mcp:*/read"]).allow).toBe(false);
  });
});
