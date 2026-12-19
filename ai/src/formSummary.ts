import type { FormSummary, InvalidReason } from "./types.js";

export const emptySummary: FormSummary = Object.freeze({
  completed: 0, valid: 0, invalid: 0, shallow: 0, back_form: 0, both: 0, formAccuracy: null,
});

/** Keep totals only. Each returned snapshot remains stable across later attempts. */
export function recordAttempt(previous: FormSummary, reasons: readonly InvalidReason[]): FormSummary {
  const completed = previous.completed + 1;
  const valid = previous.valid + Number(reasons.length === 0);
  const shallow = reasons.includes("shallow");
  const back = reasons.includes("back_form");
  return Object.freeze({
    completed,
    valid,
    invalid: completed - valid,
    shallow: previous.shallow + Number(shallow),
    back_form: previous.back_form + Number(back),
    both: previous.both + Number(shallow && back),
    formAccuracy: valid / completed,
  });
}
