# Chat Session Streams

Chat streaming is internal-compatible. [T012's construction evidence](../releases/v2/v2.17/development/v2.17.0-chatstream-evidence.json) covers source UI, real SQLite persistence, compiled sidecar RPC and controlled HTTP cancellation. T112 owns the DF-3 and DF-58 installed/live qualification, which remains OPEN. Coding's separate DF-161 qualification remains with T118; [Coding streams](coding-session-streams.md) use the same versioned ownership fields and native request routing.

The source UI controls use jsdom. Real-browser interaction and visual geometry detection are NOT COVERED because the browser access host was unavailable; native screen observation was also unavailable because the Windows computer-use pipe was missing. These limits remain visible for the designated qualification tasks.

## Transport

`chat.session.sendMessage` returns `{ sessionId, events }` for batch callers. The desktop uses a per-request Tauri `ipc_stream` channel and receives `chat.session.event` notifications before the final response. Each envelope carries `version: 1`, `sessionId`, `turnId`, `runId`, a consecutive `sequence` starting at zero, and one event. The manager generates the run and turn IDs. An explicit `started` event supplies identity before model output; it is not a model token or evidence of inference progress.

Chat events are `started`, `token`, `reasoning_delta` and terminal `done`. Agent tool events are invalid on this path. Native provider tool calls, an unfinished provider stream and an output-limit ending produce an error terminal state while retaining prior visible text. Reasoning uses the existing explicit reasoning channel, redaction and size bound. The manager refuses invalid events, repeated starts, more than 10,000 accepted events, an event above 256 KiB serialized, or aggregate serialized events above 4 MiB. The terminal diagnostic remains deliverable when a limit is reached.

`chat.session.cancel` takes a `sessionId` and optional `runId`. A stale run ID cannot cancel a replacement run; repeated cancellation reports no additional cancellation. The client rebinds a cancellation made before the start frame to its run ID when that frame arrives. The signal reaches the actual HTTP provider and the spoken-reply job. A provider that ignores abort cannot publish late text or hold the manager's completion indefinitely. The client rejects foreign or out-of-order frames and a final batch containing events after its terminal state. The final array reconciles the streamed prefix without replaying text.

## Transcript

The existing explorer store remains the terminal transcript writer. The pending bubble receives actual text and reasoning deltas. A terminal frame clears pending/beam state before the final RPC response. Cancel and error retain the captured partial reply; cancelled or failed turns do not start title generation or write an incomplete assistant reply to episodic memory.

Optional `turnState` metadata retains the version, session/run/turn IDs, last observed sequence, status and finish reason with the existing message row. Status is `running`, `complete`, `interrupted` or `error`. The SQLite `turn_state` column is additive; older rows stay readable, and corrupt optional state does not hide their text. A stopped reply is labeled "Stopped"; an errored partial reply is labeled "Reply interrupted". Terminal and cancelled replies are appended once through the existing explorer path. This does not claim per-delta crash durability or durable recovery after an abrupt renderer/process crash; broader transcript reconciliation remains separate work.

## Background Turns

Switching chats or unmounting the page preserves the existing background-turn behavior. The module-level turn tracker owns its abort signal and current partial bubble. A newly mounted page subscribes to subsequent updates and restores the current partial reply when that chat is reopened. Stop in the reopened page cancels the original run. Replacement turns invalidate the previous epoch before aborting it, so late frames cannot patch the replacement. A background turn can update its own cached transcript without adding content to the selected chat.

## Voice

Speakable sentences continue to reach the existing voice-job queue while text streams. Cancellation and provider failure stop that queue and request cancellation of the active synthesis job once. The child-process adapter requires an affirmative acknowledgment while the runtime is alive; an observed process exit is handled separately. A rejected cancellation request is caught and recorded as an error with "Speech cancellation could not be confirmed". A Stop for another session cannot abort the current playback. Normal page-unmount playback cleanup remains in place. Local controls exercise the real voice-job implementation and production audio adapter through an actual controlled child process; they do not qualify installed speech synthesis or playback hardware.
