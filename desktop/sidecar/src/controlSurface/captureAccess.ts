/**
 * v2.17.0 T078 (WN-15 a) -- window screenshots need a human-approved grant.
 *
 * `GET /nexus/screenshot` and `POST /nexus/capture` used to return a PNG of
 * the Nexus window to any holder of the app token, including whatever image,
 * chat or code the window showed, with no image grant. A caller now asks for
 * capture access; the request parks in the Ask inbox, and only a human approval
 * issues a grant, bound to the caller id and run id it was requested for and
 * valid for CAPTURE_GRANT_TTL_MS. Every capture names that grant.
 */

import { randomUUID } from "node:crypto";

import type { ParkAskInput } from "../../../../modules/coding/autonomy/types.js";

export const CAPTURE_GRANT_TTL_MS = 10 * 60 * 1000;
export const MAX_PENDING_CAPTURE_REQUESTS = 8;
export const MAX_PENDING_CAPTURE_REQUESTS_PER_CALLER = 2;
export const MAX_DECIDED_CAPTURE_REQUESTS = 64;

const NAME = /^[A-Za-z0-9._:-]{1,128}$/;

type CaptureState = "pending" | "approved" | "denied" | "expired";

/** `CODE: message`, the same shape the image-edit routes map to HTTP. */
export class CaptureAccessError extends Error {
  constructor(readonly code: "FORBIDDEN" | "APPROVAL_UNAVAILABLE", message: string) {
    super(`${code}: ${message}`);
    this.name = "CaptureAccessError";
  }
}

export interface CaptureGrantRef {
  readonly callerId: string;
  readonly runId: string;
  readonly grantId: string;
}

export interface CaptureAccess {
  request(input: { callerId: unknown; runId: unknown }): { requestId: string; state: "pending" };
  status(input: { requestId: unknown; callerId: unknown; runId: unknown }): { state: CaptureState; grantId?: string; expiresAt?: number };
  /** Throws FORBIDDEN unless the grant is live and belongs to this caller and run. */
  authorize(grant: CaptureGrantRef): void;
  release(grant: CaptureGrantRef): { ok: true };
}

export interface CaptureAccessOptions {
  readonly askInbox?: { parkAndWait(input: ParkAskInput): Promise<"approved" | "denied" | "expired"> };
  readonly now?: () => number;
}

interface Request {
  readonly callerId: string;
  readonly runId: string;
  state: CaptureState;
  grantId?: string;
}

interface Grant {
  readonly callerId: string;
  readonly runId: string;
  readonly expiresAt: number;
}

function name(value: unknown, field: string): string {
  if (typeof value !== "string" || !NAME.test(value)) {
    throw new CaptureAccessError("FORBIDDEN", `${field} must be 1-128 letters, digits, '.', '_', ':' or '-'.`);
  }
  return value;
}

export function createCaptureAccess(options: CaptureAccessOptions = {}): CaptureAccess {
  const now = options.now ?? Date.now;
  const requests = new Map<string, Request>();
  const grants = new Map<string, Grant>();

  const live = (grant: CaptureGrantRef): Grant => {
    const found = typeof grant?.grantId === "string" ? grants.get(grant.grantId) : undefined;
    if (!found || found.callerId !== grant.callerId || found.runId !== grant.runId) {
      throw new CaptureAccessError("FORBIDDEN", "Window capture needs an approved capture grant for this caller and run. Request one with /nexus/capture/access.");
    }
    if (found.expiresAt <= now()) {
      grants.delete(grant.grantId);
      throw new CaptureAccessError("FORBIDDEN", "The capture grant expired. Request capture access again.");
    }
    return found;
  };

  return {
    request: (input) => {
      const callerId = name(input.callerId, "callerId");
      const runId = name(input.runId, "runId");
      if (!options.askInbox) {
        throw new CaptureAccessError("APPROVAL_UNAVAILABLE", "No Ask inbox is available to approve window capture.");
      }
      const pending = [...requests.entries()].filter(([, r]) => r.state === "pending");
      const existing = pending.find(([, r]) => r.callerId === callerId && r.runId === runId);
      if (existing) return { requestId: existing[0], state: "pending" };
      if (pending.length >= MAX_PENDING_CAPTURE_REQUESTS
        || pending.filter(([, r]) => r.callerId === callerId).length >= MAX_PENDING_CAPTURE_REQUESTS_PER_CALLER) {
        throw new CaptureAccessError("APPROVAL_UNAVAILABLE", "Too many capture requests are waiting for approval. Retry later.");
      }
      const decided = [...requests.entries()].filter(([, r]) => r.state !== "pending");
      for (const [id] of decided.slice(0, Math.max(0, decided.length - MAX_DECIDED_CAPTURE_REQUESTS + 1))) requests.delete(id);
      const requestId = randomUUID();
      const request: Request = { callerId, runId, state: "pending" };
      requests.set(requestId, request);
      const code = requestId.slice(0, 8);
      const minutes = Math.round(CAPTURE_GRANT_TTL_MS / 60_000);
      void options.askInbox.parkAndWait({
        toolName: "window_capture_access",
        summary: `Allow "${callerId}" (run ${runId}) to take screenshots of the Nexus window. Request code ${code}`,
        detail: `Request code ${code}: approve only if the agent you are running shows this code. `
          + "The caller and run names are reported by the requester and are not verified. "
          + `For ${minutes} minutes the agent may capture the Nexus window as it is or after opening a Nexus page, `
          + "and it sees everything the window shows then, including chats, code and images. Other applications and the rest "
          + "of the desktop are never captured.",
        args: { callerId, runId },
        runMode: "headless",
        runId,
        ttlMs: CAPTURE_GRANT_TTL_MS,
      }).then(
        (decision) => {
          if (request.state !== "pending") return;
          request.state = decision;
          if (decision === "approved") {
            const grantId = randomUUID();
            grants.set(grantId, { callerId, runId, expiresAt: now() + CAPTURE_GRANT_TTL_MS });
            request.grantId = grantId;
          }
        },
        () => {
          if (request.state === "pending") request.state = "denied";
        },
      );
      return { requestId, state: "pending" };
    },
    status: (input) => {
      const request = typeof input.requestId === "string" ? requests.get(input.requestId) : undefined;
      if (!request || request.callerId !== input.callerId || request.runId !== input.runId) {
        throw new CaptureAccessError("FORBIDDEN", "No capture request matches this caller and run.");
      }
      const grant = request.grantId ? grants.get(request.grantId) : undefined;
      if (request.state === "approved" && (!grant || grant.expiresAt <= now())) return { state: "expired" };
      return grant ? { state: request.state, grantId: request.grantId!, expiresAt: grant.expiresAt } : { state: request.state };
    },
    authorize: (grant) => {
      live(grant);
    },
    release: (grant) => {
      const found = typeof grant?.grantId === "string" ? grants.get(grant.grantId) : undefined;
      if (found && found.callerId === grant.callerId && found.runId === grant.runId) grants.delete(grant.grantId);
      return { ok: true };
    },
  };
}
