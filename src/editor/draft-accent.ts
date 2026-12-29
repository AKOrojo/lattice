/* eslint-disable lingui/no-unlocalized-strings -- letters of the writer's text and Unicode form names */
/** The held-key letters Unicode does not build from the plain one. */
const UNDECOMPOSED: Record<string, string> = { æ: "a", Æ: "A", œ: "o", Œ: "O", ø: "o", Ø: "O", ß: "s", ẞ: "S", ł: "l", Ł: "L" };

/** Whether `text` is `letter` with what macOS's press-and-hold puts on it (`draft.rs` holds the same rule). */
export function isAccent(letter: string, text: string): boolean {
  const [accented, ...rest] = text.normalize("NFC");
  return /^[a-z]$/i.test(letter) && accented !== undefined && rest.length === 0 && accented !== letter
    && (accented.normalize("NFD")[0] === letter || UNDECOMPOSED[accented] === letter);
}
/* eslint-enable lingui/no-unlocalized-strings */
