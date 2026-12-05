import { resolve } from "path";
import { vi } from "vitest";

// Cross-platform mock workspace root: on Windows this produces a drive-letter
// path like "C:\workspace"; on Linux/macOS it produces "/workspace".
export const MOCK_WORKSPACE_ROOT = resolve("/workspace");

// ---------------------------------------------------------------------------
// Global mock for the "vscode" module, which is only available inside the
// VS Code extension host at runtime. All source files that import vscode will
// receive this mock in the test environment.
// ---------------------------------------------------------------------------

const mockOutputChannel = {
  appendLine: vi.fn(),
  append: vi.fn(),
  show: vi.fn(),
  hide: vi.fn(),
  clear: vi.fn(),
  dispose: vi.fn(),
  name: "Gemma Code",
};

const mockDisposable = { dispose: vi.fn() };

/** v2.17.0 T133: a minimal editor-tab webview panel whose dispose fires its listeners. */
function createMockWebviewPanel() {
  const disposeListeners: (() => void)[] = [];
  const panel = {
    title: "",
    iconPath: undefined as unknown,
    viewColumn: 2,
    visible: true,
    active: true,
    webview: {
      html: "",
      options: {},
      cspSource: "vscode-resource:",
      postMessage: vi.fn(async () => true),
      onDidReceiveMessage: vi.fn(() => mockDisposable),
      asWebviewUri: vi.fn((uri: unknown) => uri),
    },
    reveal: vi.fn(),
    onDidChangeViewState: vi.fn(() => mockDisposable),
    onDidDispose: vi.fn((listener: () => void) => {
      disposeListeners.push(listener);
      return mockDisposable;
    }),
    dispose: vi.fn(() => {
      for (const listener of disposeListeners.splice(0)) listener();
    }),
  };
  return panel;
}

const mockConfigurationChangeEvent = {
  affectsConfiguration: vi.fn(() => false),
};

let _onDidChangeConfigurationListener:
  ((e: typeof mockConfigurationChangeEvent) => void) | null = null;

// v1.0.0 Phase 2.1: SettingsCompat reads via `inspect()` so tests get a
// realistic default that reports "no explicit value set". The legacy `get()`
// path is kept for code paths that still bypass the shim (tests can override
// it via `mockGetConfiguration.mockReturnValue(...)`).
export const mockGetConfiguration = vi.fn(() => ({
  get: vi.fn(<T>(key: string, defaultValue?: T): T | undefined => defaultValue),
  inspect: vi.fn(
    <T>(
      _key: string,
    ): {
      defaultValue?: T;
      globalValue?: T;
      workspaceValue?: T;
      workspaceFolderValue?: T;
    } => ({}),
  ),
  update: vi.fn(() => Promise.resolve()),
}));

export const mockOnDidChangeConfiguration = vi.fn(
  (listener: (e: typeof mockConfigurationChangeEvent) => void) => {
    _onDidChangeConfigurationListener = listener;
    return mockDisposable;
  },
);

export function triggerConfigurationChange(
  affectsConfiguration: (section: string) => boolean,
): void {
  if (_onDidChangeConfigurationListener) {
    _onDidChangeConfigurationListener({ affectsConfiguration });
  }
}

// ---------------------------------------------------------------------------
// Functional EventEmitter mock
// Implements real subscribe-and-fire semantics so ConversationManager tests
// can verify onDidChange notifications end-to-end.
// ---------------------------------------------------------------------------

class MockEventEmitter<T> {
  private _listeners: Array<(value: T) => void> = [];

  readonly event = (listener: (value: T) => void): typeof mockDisposable => {
    this._listeners.push(listener);
    return {
      dispose: () => {
        this._listeners = this._listeners.filter((l) => l !== listener);
      },
    };
  };

  readonly fire = vi.fn((value: T): void => {
    for (const l of this._listeners) l(value);
  });

  readonly dispose = vi.fn((): void => {
    this._listeners = [];
  });
}

// ---------------------------------------------------------------------------
// workspace.fs stubs — used by filesystem tool handlers.
// Tests that exercise these must configure their return values via vi.mocked().
// ---------------------------------------------------------------------------

export const mockFs = {
  readFile: vi.fn<[{ fsPath: string }], Promise<Uint8Array>>(),
  writeFile: vi.fn<[{ fsPath: string }, Uint8Array], Promise<void>>(),
  createDirectory: vi.fn<[{ fsPath: string }], Promise<void>>(),
  readDirectory: vi.fn<[{ fsPath: string }], Promise<[string, number][]>>(),
  delete: vi.fn<[{ fsPath: string }], Promise<void>>(),
  stat: vi.fn<[{ fsPath: string }], Promise<{ type: number; size: number }>>(),
};

export const mockFindTextInFiles = vi.fn<
  [
    { pattern: string },
    { include?: string; exclude?: string; maxResults?: number },
    (result: {
      uri: { fsPath: string };
      ranges: Array<{ start: { line: number } }>;
    }) => void,
  ],
  Promise<void>
>();

vi.mock("vscode", () => ({
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 },
  window: {
    createOutputChannel: vi.fn(() => mockOutputChannel),
    createStatusBarItem: vi.fn(() => ({
      text: "",
      tooltip: "",
      command: undefined,
      show: vi.fn(),
      hide: vi.fn(),
      dispose: vi.fn(),
    })),
    registerWebviewViewProvider: vi.fn(() => mockDisposable),
    // v2.17.0 T133: chat sessions open as editor tabs and restore through a serializer.
    registerWebviewPanelSerializer: vi.fn(() => mockDisposable),
    createWebviewPanel: vi.fn(() => createMockWebviewPanel()),
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    showSaveDialog: vi.fn(),
    showQuickPick: vi.fn(),
    // v2.17.0 T044: the curator idle scheduler subscribes to editor activity.
    onDidChangeActiveTextEditor: vi.fn(() => mockDisposable),
  },
  commands: {
    registerCommand: vi.fn(
      (_id: string, _handler: () => void) => mockDisposable,
    ),
    // v1.15.0 Phase 7: the safe-mode activation fallback queries the live
    // command list to decide which declared ids still need a placeholder.
    getCommands: vi.fn(async (_filterInternal?: boolean) => [] as string[]),
  },
  workspace: {
    getConfiguration: mockGetConfiguration,
    onDidChangeConfiguration: mockOnDidChangeConfiguration,
    onDidChangeTextDocument: vi.fn(() => mockDisposable),
    fs: mockFs,
    findTextInFiles: mockFindTextInFiles,
    findFiles: vi.fn().mockResolvedValue([]),
    workspaceFolders: [
      { uri: { fsPath: MOCK_WORKSPACE_ROOT }, name: "workspace", index: 0 },
    ],
  },
  Disposable: class {
    dispose = vi.fn();
  },
  EventEmitter: MockEventEmitter,
  Uri: {
    file: vi.fn((p: string) => ({ fsPath: p, toString: () => `file://${p}` })),
    parse: vi.fn((uri: string) => ({ toString: () => uri })),
    joinPath: vi.fn((base: { fsPath: string }, ...segments: string[]) => {
      const joined = [base.fsPath, ...segments].join("/");
      return { fsPath: joined, toString: () => `file://${joined}` };
    }),
  },
  FileType: {
    File: 1,
    Directory: 2,
    SymbolicLink: 64,
  },
  ConfigurationTarget: {
    Global: 1,
    Workspace: 2,
    WorkspaceFolder: 3,
  },
  CancellationTokenSource: class {
    token = { isCancellationRequested: false };
    cancel = vi.fn();
    dispose = vi.fn();
  },
  Position: class {
    constructor(
      public readonly line: number,
      public readonly character: number,
    ) {}
  },
}));
