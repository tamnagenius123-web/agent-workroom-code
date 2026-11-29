/** Failure taxonomy from architecture.md §11.3. The class is recorded; the action is the next
 * control choice. Switching a model stays inside the admitted set. */
export const FAILURE_CLASSES = ['knowledge_gap', 'missing_tool', 'wrong_representation', 'insufficient_compute',
  'bad_procedure', 'invalid_evidence', 'ambiguous_goal'] as const;
export type FailureClass = typeof FAILURE_CLASSES[number];
export const NEXT_ACTIONS = ['retry', 'switch_model', 'request_tool', 'hold_ask'] as const;
export type NextAction = typeof NEXT_ACTIONS[number];

export const FAILURE_ACTION: Record<FailureClass, NextAction> = {
  knowledge_gap: 'switch_model',
  missing_tool: 'request_tool',
  wrong_representation: 'retry',
  insufficient_compute: 'hold_ask',
  bad_procedure: 'retry',
  invalid_evidence: 'hold_ask',
  ambiguous_goal: 'hold_ask',
};

export interface FailureSignals {
  knowledge_gap?: boolean; missing_tool?: boolean; wrong_representation?: boolean; insufficient_compute?: boolean;
  bad_procedure?: boolean; invalid_evidence?: boolean; ambiguous_goal?: boolean;
}

export function classifyFailure(signals: FailureSignals | undefined): FailureClass | null {
  if (!signals) return null;
  for (const kind of FAILURE_CLASSES) if (signals[kind] === true) return kind;
  return null;
}
export function actionFor(kind: FailureClass): NextAction { return FAILURE_ACTION[kind]; }
