// Update text with nothing a reader can see is not an update (#483).
//
// `String.prototype.trim()` strips ordinary and Unicode whitespace (and
// U+FEFF), but not the zero-width characters people paste from chat clients:
// U+200B ZERO WIDTH SPACE, U+200C ZWNJ, U+200D ZWJ, U+2060 WORD JOINER and
// U+180E MONGOLIAN VOWEL SEPARATOR. An update made only of those was accepted
// as real and blanked the channel topic's "Latest:" and the web's latest
// update. Every door that takes update text runs it through `visibleText`.

const EDGE_INVISIBLE = /^[\s\u200B\u200C\u200D\u2060\u180E\uFEFF]+|[\s\u200B\u200C\u200D\u2060\u180E\uFEFF]+$/g;

/**
 * Trim whitespace and zero-width characters from both ends. Returns "" when
 * nothing visible is left, so callers can treat the text as empty. Characters
 * inside the text (a joiner in an emoji sequence) are kept as typed.
 */
export function visibleText(text: string | null | undefined): string {
  return (text ?? "").replace(EDGE_INVISIBLE, "");
}
