/**
 * Already-applied edit detection (v1.19.1 Phase 2.3). vscode-free so the
 * extension EditFileTool and the headless edit_file twin share one heuristic.
 *
 * - `apply`: old_string occurs once and differs from new_string.
 * - `noop`: the edit is already in the file (identity replace, or old missing
 *   but new_string already present).
 * - `missing`: old_string is absent and new_string is not a plausible applied
 *   result.
 * - `ambiguous`: old_string occurs more than once.
 */

export type EditApplyKind = "apply" | "noop" | "missing" | "ambiguous";

/**
 * v2.17.0 T118: models write `\n` even when a Windows checkout stores `\r\n`, so
 * an exact match never applied. When the text is absent as given but its CRLF
 * form (or an already-applied CRLF replacement) is present in a CRLF file, use
 * the CRLF forms, which also keeps the file's own line endings in the edit.
 */
export function adaptToFileLineEndings(
  original: string,
  oldString: string,
  newString: string,
): { oldString: string; newString: string } {
  if (!original.includes("\r\n") || !oldString.includes("\n") || original.includes(oldString)) {
    return { oldString, newString };
  }
  const toCrlf = (text: string): string => text.replace(/\r?\n/g, "\r\n");
  const crlfOld = toCrlf(oldString);
  const crlfNew = toCrlf(newString);
  if (!original.includes(crlfOld) && !(crlfNew.length > 0 && original.includes(crlfNew))) {
    return { oldString, newString };
  }
  return { oldString: crlfOld, newString: crlfNew };
}

export function classifyEditApply(
  original: string,
  oldString: string,
  newString: string,
): EditApplyKind {
  const occurrences = original.split(oldString).length - 1;
  if (occurrences > 1) return "ambiguous";
  if (occurrences === 1) {
    return oldString === newString ? "noop" : "apply";
  }
  if (newString.length > 0 && oldString !== newString && original.includes(newString)) {
    return "noop";
  }
  return "missing";
}

export function noopEditMessage(path: string): string {
  return (
    `No-op: the requested edit is already present in path "${path}". ` +
    `No changes made.`
  );
}
