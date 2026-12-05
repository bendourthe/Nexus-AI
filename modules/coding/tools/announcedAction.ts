/**
 * v2.17.0 T138 (DF-293): a reply that ends by announcing its next step ("I will
 * start by listing the files.") without calling a tool is not a final answer.
 * Both coding engines continue such a reply once, with this note; a second
 * announcement in the same user message is accepted as the answer.
 *
 * The pass-state gate used to catch these replies by accident (it nudged every
 * tool-less reply); since DF-290 it applies only after an edit, so this narrow
 * rule keeps "announce and stop" turns working without nudging a greeting.
 */

export const ANNOUNCED_ACTION_NUDGE =
  "[SYSTEM] Your last reply called no tool and either described a next step or was empty. " +
  "Call the tool now to carry out the task, or give your final answer if it is already done.";

/**
 * v2.17.0 T138 (DF-296): shown when a reply is still empty after the continuation,
 * so the turn ends with a reason instead of an empty answer.
 */
export const EMPTY_REPLY_ERROR =
  "The model ended its turn without a reply or a tool call, even after being asked to continue. " +
  "Retry, or rephrase the request.";

/** First-person intent followed by a concrete action verb. "Let me know" does not match. */
const ANNOUNCEMENT =
  /\b(?:I will|I'll|I am going to|I'm going to|Let me|Let's)\s+(?:now\s+|first\s+|then\s+)?(?:start|begin|list|read|open|run|check|look|search|inspect|examine|explore|edit|fix|update|modify|create|write|add|remove|delete|execute|test|review|analy[sz]e|find|locate|view|call|use)\b/i;

/** True when the end of a tool-less reply announces an action instead of answering. */
export function announcesNextAction(reply: string): boolean {
  const tail = reply.trim().slice(-400);
  return tail.length > 0 && ANNOUNCEMENT.test(tail);
}

/**
 * v2.17.0 T138 (DF-296): a tool-less reply is not an answer when it only announces
 * a step or has no visible text at all (a reasoning model can spend a whole step
 * thinking and then stop with nothing to show).
 */
export function needsContinuation(reply: string): boolean {
  return reply.trim().length === 0 || announcesNextAction(reply);
}
