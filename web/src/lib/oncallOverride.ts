// Pure helpers for the web "Set an on-call override" form (#789). Kept free of
// React and path aliases so the root test suite can import them.

/** Who can cover: the server refuses a paused person, so they are never offered. */
export function overrideChoices<T extends { active: number }>(responders: T[]): T[] {
  return responders.filter((r) => r.active);
}

/**
 * The person to save. Someone paused or removed while the form is open gives ""
 * (pick again): the list reloads after a refused save, and must never swap in someone else.
 */
export function overridePick(choices: { id: string }[], chosen: string): string {
  return choices.some((r) => r.id === chosen) ? chosen : "";
}

/** Why the form can't be opened, or undefined when it can. */
export function overrideBlocked(responders: { active: number }[]): string | undefined {
  if (responders.length === 0) return "Add someone to the rotation first";
  if (overrideChoices(responders).length === 0) return "Everyone on the rotation is paused. Resume someone first";
  return undefined;
}

/** Plain words for the override form's refusals (#477, #789). */
const OVERRIDE_ERRORS: Record<string, string> = {
  already_ended: "that window has already ended. Pick an end time in the future.",
  window_too_long: "an override can last at most 90 days.",
  end_before_start: "the end must be after the start.",
  inactive_responder: "that person is paused on the rotation. Pick someone else, or resume them first.",
  unknown_responder: "that person is no longer on the rotation. Pick someone else.",
};

export function overrideErrorText(code: string): string {
  return OVERRIDE_ERRORS[code] ?? code;
}
