import { ipc, type IpcReply } from "../../lib/ipc";

export interface MediaRuntimeState {
  readonly state: "ready" | "repairable" | "repairing" | "failed";
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly progress: number;
  readonly details?: string;
  readonly logPath: string;
}

export interface MediaRuntimeClient {
  status(): Promise<MediaRuntimeState>;
  repair(): Promise<MediaRuntimeState>;
  cancelRepair(): Promise<MediaRuntimeState>;
  openLogLocation(): Promise<boolean>;
}

function unwrap<T>(reply: IpcReply<T>): T {
  if (!reply.ok) throw new Error(reply.message);
  return reply.value;
}

export function createIpcMediaRuntimeClient(): MediaRuntimeClient {
  return {
    async status() {
      return unwrap(await ipc.call<MediaRuntimeState>("diffusion.runtime.status", {}));
    },
    async repair() {
      return unwrap(await ipc.call<MediaRuntimeState>("diffusion.runtime.repair", {}));
    },
    async cancelRepair() {
      return unwrap(await ipc.call<MediaRuntimeState>("diffusion.runtime.cancelRepair", {}));
    },
    async openLogLocation() {
      return unwrap(await ipc.call<{ opened: boolean }>("diffusion.runtime.openLogLocation", {})).opened;
    },
  };
}

/**
 * v2.17.0 T076 (DF-92): the typed runtime reasons a media-runtime repair can
 * fix. A missing model, a missing ControlNet, an unavailable preprocessor or
 * an unsupported mode also say "runtime is not ready" in prose, but repairing
 * the runtime would not help them, so they show their own sentence instead.
 */
export const MEDIA_RUNTIME_REPAIR_KINDS: ReadonlySet<string> = new Set([
  "cuda-torch-missing",
  "torch-too-old",
  "diffusers-missing",
  "runtime-not-ready",
]);

/**
 * Branch on the typed kind when the runtime sent one; fall back to the prose
 * check only for errors that carry no kind (older runtimes, Node-side errors).
 */
export function needsMediaRuntimeRepair(message: string, errorKind?: string): boolean {
  if (errorKind) return MEDIA_RUNTIME_REPAIR_KINDS.has(errorKind);
  return isMediaRuntimeFailure(message);
}

export function isMediaRuntimeFailure(message: string): boolean {
  const value = message.toLowerCase();
  return (
    value.includes("runtime-unavailable") ||
    value.includes("runtime is not ready") ||
    value.includes("cuda torch") ||
    value.includes("diffusion runtime") ||
    value.includes("encoder_unavailable")
  );
}
