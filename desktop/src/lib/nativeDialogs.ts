import { z } from "zod";
import { invokeCommand } from "./ipc";

const capabilities = ["workspace", "data-import", "data-export", "video-export"] as const;
export type DialogCapability = typeof capabilities[number];
export type DialogKind = "open-file" | "save-file" | "workspace-folders";

const requestSchema = z.object({
  capability: z.enum(capabilities),
  title: z.string().trim().min(1).max(120).optional(),
  suggestedName: z.string().min(1).max(200).refine(name => !/[\\/:\u0000-\u001f]/.test(name) && name !== "." && name !== "..").optional(),
  extensions: z.array(z.string().min(1).max(32).regex(/^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*$/)).min(1).max(12).optional(),
}).strict();
export type NativeDialogRequest = z.infer<typeof requestSchema>;
export type NativeDialogResult =
  | { requestId: number; capability: DialogCapability; kind: DialogKind; state: "selected"; paths: readonly string[] }
  | { requestId: number; capability: DialogCapability; kind: DialogKind; state: "cancelled" | "superseded" }
  | { requestId: number; state: "refused" | "unavailable"; message: string };

export interface NativeDialogBackend {
  choose(request: NativeDialogRequest, kind: DialogKind): Promise<unknown>;
  normalize(kind: DialogKind, paths: readonly string[]): Promise<unknown>;
}

function kindFor(capability: DialogCapability): DialogKind {
  return capability === "workspace" ? "workspace-folders" : capability === "data-import" ? "open-file" : "save-file";
}

const backend: NativeDialogBackend = {
  async choose(request, kind) {
    const dialog = await import("@tauri-apps/plugin-dialog");
    const options = {
      title: request.title ?? (kind === "workspace-folders" ? "Add folders to workspace" : kind === "open-file" ? "Open local file" : "Save local file"),
      ...(request.extensions ? { filters: [{ name: "Supported files", extensions: request.extensions }] } : {}),
    };
    return kind === "save-file"
      ? dialog.save({ ...options, ...(request.suggestedName ? { defaultPath: request.suggestedName } : {}) })
      : dialog.open({ ...options, directory: kind === "workspace-folders", multiple: kind === "workspace-folders", fileAccessMode: "scoped" });
  },
  async normalize(kind, paths) {
    const reply = kind === "workspace-folders"
      ? await invokeCommand<unknown>("canonicalize_workspace_roots", { paths })
      : await invokeCommand<unknown>("canonicalize_dialog_selection", { kind, paths });
    if (!reply.ok) throw new Error(reply.message);
    return reply.value;
  },
};

function selection(value: unknown, kind: DialogKind): string[] | null {
  if (value === null) return null;
  const paths = typeof value === "string" ? [value] : value;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > (kind === "workspace-folders" ? 32 : 1) || !paths.every(path => typeof path === "string" && path.length > 0 && !/[\u0000-\u001f]/.test(path) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path) && /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(path))) throw new Error("The native dialog returned an invalid local path selection.");
  return [...paths];
}

/** A selection is a human-chosen path, never authorization for an unguarded write. */
export function createNativeDialogPort(native: NativeDialogBackend = backend): {
  select(input: NativeDialogRequest): Promise<NativeDialogResult>;
  cancel(capability: DialogCapability): void;
} {
  let sequence = 0;
  let tail = Promise.resolve();
  const latest = new Map<DialogCapability, number>();
  return {
    cancel(capability) { latest.set(capability, ++sequence); },
    async select(input) {
      const requestId = ++sequence;
      const parsed = requestSchema.safeParse(input);
      if (!parsed.success) return { requestId, state: "refused", message: "Choose a supported native dialog capability and a local file name." };
      const request = parsed.data, kind = kindFor(request.capability);
      if (kind !== "save-file" && request.suggestedName !== undefined) return { requestId, state: "refused", message: "A suggested file name is supported only by Save As." };
      latest.set(request.capability, requestId);
      const current = (): boolean => latest.get(request.capability) === requestId;
      const superseded = (): NativeDialogResult => ({ requestId, capability: request.capability, kind, state: "superseded" });
      const run = async (): Promise<NativeDialogResult> => {
        if (!current()) return superseded();
        let picked: unknown;
        try { picked = await native.choose(request, kind); }
        catch { return current() ? { requestId, state: "unavailable", message: "Native file dialogs are unavailable. Open the installed Nexus desktop app and retry." } : superseded(); }
        if (!current()) return superseded();
        try {
          const paths = selection(picked, kind);
          if (paths === null) return { requestId, capability: request.capability, kind, state: "cancelled" };
          const normalized = selection(await native.normalize(kind, paths), kind);
          if (!current()) return superseded();
          if (normalized === null) throw new Error("Native path validation returned no selection.");
          return { requestId, capability: request.capability, kind, state: "selected", paths: Object.freeze(normalized) };
        } catch (error) {
          return current() ? { requestId, state: "refused", message: error instanceof Error ? error.message : "The selected local path is unavailable." } : superseded();
        }
      };
      const result = tail.then(run, run);
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}

export const nativeDialogs = createNativeDialogPort();
