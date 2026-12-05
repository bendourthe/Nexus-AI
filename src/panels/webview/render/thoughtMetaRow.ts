/**
 * v0.7.0 Phase 4.5 -- Thought-for-Xs meta-row render primitive (C25).
 *
 * Replaces the legacy three-bouncing-dots indicator with a subdued meta-row
 * that flips from "Thinking..." to "Thought for Ns" once the thinking
 * phase completes.
 *
 * Safety: every dynamic string flows through `textContent`; no innerHTML.
 */

export const THOUGHT_META_ROW_FN_SOURCE = String.raw`
function renderThoughtMetaRow(status, durationMs) {
  var row = document.createElement('div');
  row.className = 'thought-meta-row thought-meta-' + status;
  row.setAttribute('role', 'status');

  var bullet = document.createElement('span');
  bullet.className = 'thought-meta-bullet';
  bullet.setAttribute('aria-hidden', 'true');
  if (status === 'thinking') {
    // v2.17.0 T138: three drawn dots centred on the label (text periods sat on the baseline).
    for (var d = 0; d < 3; d += 1) {
      var dot = document.createElement('span');
      dot.className = 'thought-meta-dot';
      bullet.appendChild(dot);
    }
  } else {
    bullet.textContent = '•';
  }
  row.appendChild(bullet);

  var label = document.createElement('span');
  label.className = 'thought-meta-label';
  if (status === 'thinking') {
    label.textContent = 'Thinking...';
  } else {
    var ms = (typeof durationMs === 'number' && durationMs >= 0) ? durationMs : 0;
    var seconds = Math.round(ms / 100) / 10;
    // v2.17.0 T138: the whole turn's time. The model's thinking has its own
    // collapsed "Thought for Ns" block, so this row must not use the same words.
    label.textContent = 'Worked for ' + seconds + 's';
  }
  row.appendChild(label);

  return row;
}
`;

export function compileThoughtMetaRow(
  documentRef: Document,
): (status: "thinking" | "complete", durationMs: number | null) => HTMLElement {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
  const factory = new Function(
    "document",
    `${THOUGHT_META_ROW_FN_SOURCE}\nreturn renderThoughtMetaRow;`,
  );
  return factory(documentRef) as (
    status: "thinking" | "complete",
    durationMs: number | null,
  ) => HTMLElement;
}
