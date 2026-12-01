import { createHash, randomUUID } from "node:crypto";
import { ConfirmationGate, CONFIRMATION_TIMEOUT_MS } from "../../../../modules/coding/tools/ConfirmationGate.js";
import { MemoryRecordRef } from "../../../../core/memory/records.js";
import type { MemorySubsystem } from "../../../../modules/coding/storage/MemorySubsystem.js";
import {
  CodingMemoryForgetApproval,
  type CodingMemoryForgetApprovalT,
  type CodingMemoryForgetDecisionRequestT,
  type CodingMemoryForgetDecisionResponseT,
  type CodingMemoryForgetPrepareResponseT,
} from "../protocol.js";

export type MemoryForgetOwner = Pick<MemorySubsystem, "previewForget" | "forgetRecord" | "snapshotRecords">;
export interface CodingMemoryContext { readonly scopeId: string | null; readonly workspaceLabel: string }
interface Pending {
  readonly approval: CodingMemoryForgetApprovalT;
  readonly result: Promise<CodingMemoryForgetDecisionResponseT>;
  choice?: CodingMemoryForgetDecisionRequestT["decision"];
}

/** The existing confirmation gate owns permission; this adapter binds its IPC transport. */
export class MemoryForgetCoordinator {
  private readonly pending = new Map<string, Pending>();
  private readonly prompts = new Map<string, { description: string; detail: string }>();
  private readonly gate = new ConfirmationGate(message => {
    if (message.type === "confirmationRequest") this.prompts.set(message.id, { description: message.description, detail: message.detail ?? "" });
  });
  private disposed = false;

  constructor(private readonly memory: () => MemoryForgetOwner, private readonly context: (sessionId: string) => CodingMemoryContext) {}

  get pendingCount(): number { return this.pending.size; }

  prepare(sessionId: string, value: unknown): CodingMemoryForgetPrepareResponseT {
    if (this.disposed) throw new Error("Memory confirmation is unavailable");
    const ref = MemoryRecordRef.parse(value), context = this.context(sessionId);
    if (context.scopeId !== ref.scopeId) throw new Error("Memory record does not belong to this session's workspace");
    if (this.pending.size >= 32 || [...this.pending.values()].some(item => item.approval.sessionId === sessionId)) throw new Error("Finish the pending memory confirmation before requesting another");
    const preview = this.memory().previewForget(ref);
    if (!preview.existed) return { state: "absent", existed: false };
    const requestId = randomUUID();
    const label = context.workspaceLabel.slice(0, 512);
    const description = `Forget ${ref.layer === "graph" ? `graph ${ref.graphKind}` : `${ref.layer} memory`} from ${label}?`;
    const detail = ref.layer === "working" ?
      "Deletes the entire working-state record: task, open files, errors, decisions, goals and scratchpad. Existing conversation text can still contain the information." :
      `Deletes ${preview.affectedRecords} persistent record(s)${ref.layer === "graph" && ref.graphKind === "entity" ? ", including this entity's same-scope relationships" : ""}. Existing conversation text can still contain the information.`;
    const approval = CodingMemoryForgetApproval.parse({ requestId, sessionId, ref: preview.ref,
      argumentHash: this.fingerprint(sessionId, preview.ref), expiresAt: Date.now() + CONFIRMATION_TIMEOUT_MS,
      description, detail, affectedRecords: preview.affectedRecords });
    const permission = this.gate.request(requestId, approval.description, approval.detail);
    const prompt = this.prompts.get(requestId);
    this.prompts.delete(requestId);
    if (!prompt || prompt.description !== approval.description || prompt.detail !== approval.detail) { this.gate.resolve(requestId, false); throw new Error("Memory confirmation could not be prepared"); }
    Object.freeze(approval.ref);
    Object.freeze(approval);
    const result = permission.then((approved): CodingMemoryForgetDecisionResponseT => {
      const entry = this.pending.get(requestId);
      if (!approved || entry?.choice !== "approve" || this.disposed) {
        const state = entry?.choice === "reject" ? "rejected" : entry?.choice === "cancel" || this.disposed ? "cancelled" : "expired";
        return { accepted: entry?.choice !== undefined, state, existed: null };
      }
      if (this.context(sessionId).scopeId !== approval.ref.scopeId || this.fingerprint(sessionId, approval.ref) !== approval.argumentHash) throw new Error("Memory confirmation binding changed; refresh before Forget");
      const existed = this.memory().forgetRecord(approval.ref, true);
      return { accepted: true, state: existed ? "deleted" : "absent", existed };
    }).finally(() => { this.pending.delete(requestId); });
    this.pending.set(requestId, { approval, result });
    return { state: "pending", approval };
  }

  async decide(decision: CodingMemoryForgetDecisionRequestT): Promise<CodingMemoryForgetDecisionResponseT> {
    const entry = this.pending.get(decision.requestId);
    const unavailable: CodingMemoryForgetDecisionResponseT = { accepted: false, state: "unavailable", existed: null };
    if (!entry || entry.choice !== undefined || this.disposed || entry.approval.sessionId !== decision.sessionId || entry.approval.argumentHash !== decision.argumentHash) return unavailable;
    if (entry.approval.expiresAt <= Date.now()) {
      this.gate.resolve(decision.requestId, false);
      await entry.result;
      return { accepted: false, state: "expired", existed: null };
    }
    let context: CodingMemoryContext;
    try { context = this.context(decision.sessionId); }
    catch { entry.choice = "cancel"; this.gate.resolve(decision.requestId, false); await entry.result; return unavailable; }
    if (context.scopeId !== entry.approval.ref.scopeId || this.fingerprint(decision.sessionId, entry.approval.ref) !== entry.approval.argumentHash) {
      entry.choice = "cancel"; this.gate.resolve(decision.requestId, false); await entry.result; return unavailable;
    }
    entry.choice = decision.decision;
    this.gate.resolve(decision.requestId, decision.decision === "approve");
    return entry.result;
  }

  dispose(): void {
    this.disposed = true;
    for (const [id, entry] of this.pending) { entry.choice = "cancel"; this.gate.resolve(id, false); }
    this.prompts.clear();
  }

  private fingerprint(sessionId: string, ref: unknown): string {
    return createHash("sha256").update(JSON.stringify({ sessionId, ref })).digest("hex");
  }
}
