# Memory Forget

This is the T029 implementation contract. Construction evidence is recorded separately from installed qualification.

## Record Identity

Forget selects a durable record reference with its ID, layer, exact scope, generation and revision. Graph references also distinguish entities from relations. Display text and array positions do not authorize deletion. The panel snapshot is bounded and reports total counts separately from the displayed rows.

Working memory is one persisted state record per scope. Its Forget action removes that whole state record, including its task, files, errors, decisions, goals and scratchpad. Semantic and episodic rows are individual records. Removing a graph entity also removes its same-scope incident relations, with the affected-record count shown before confirmation. Cross-scope relations cause refusal and require repair; another project's data is never silently cascaded away.

## Confirmation

The desktop action uses the existing `ConfirmationGate`. A prepared request binds the actual session's scope and immutable selected reference to a single-use request identity and argument hash. Approve, Reject and Cancel resolve that gate. A changed reference, scope, session or revision cannot reuse approval. Expiry and disconnected/canceled requests do not authorize deletion.

The coordinator and shutdown state live in one shared handler-context object because the stdio host copies the outer context for each request. Prepare and Decide therefore reach the same permission owner. Leaving the Memory view cancels its pending request, including a prepare response that arrives after the view closes. A committed deletion triggers a new scoped snapshot; the UI does not remove a row optimistically. Legacy snapshots without durable record references do not offer Forget.

## Storage

The persistent subsystem owns all four layers through its existing SQLite connection. Individual deletion uses the canonical scope/revision/audit owner, returns whether the record existed, and records audit deletion events in the same transaction. A failed transaction preserves rows, revisions and audit history. Retrieval revisions include all four layers so pending and cached retrieval observes Forget after commit.

## Scope

T029 supplies the live references needed for the Memory panel action and the complete deletion path. T031 owns the remaining live panel projections and Coding inference wiring. T112/T131 retain installed, cross-session, model and final-artifact qualification. Deleting a memory record does not erase text already present in conversation history or a running model request.
