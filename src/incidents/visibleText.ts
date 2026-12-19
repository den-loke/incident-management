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

// Zero-width characters anywhere in the text. U+200D (ZWJ) is left out here
// and handled in `compareKey` because it is visible as part of an emoji
// sequence ("👩‍💻").
const INNER_INVISIBLE = /[\u200B\u200C\u2060\u180E\uFEFF]/g;
// A ZWJ that does not sit between two emoji (an emoji may carry a variation
// selector or a skin-tone modifier before the joiner).
const STRAY_ZWJ = /(?<!\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}]?)\u200D|\u200D(?!\p{Extended_Pictographic})/gu;

/**
 * A key for "is this the same text?" checks (#515): the text with every
 * zero-width character removed, inside as well as at the ends, so "U\u200BK"
 * and "UK" compare equal. Only for comparing; store the text as typed.
 */
export function compareKey(text: string | null | undefined): string {
  return visibleText(text).replace(INNER_INVISIBLE, "").replace(STRAY_ZWJ, "");
}
