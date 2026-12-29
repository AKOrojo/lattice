/**
 * Where a draft would write, as an offset of the Markdown without its
 * byte-order mark. A caret that shows at the end of a line stands after the
 * syntax closing that line, and an empty line the page alone holds stands after
 * the whole block above it; a draft writing at the caret's nearest character
 * would otherwise write inside the formatting, table or code block above.
 */
import type { Node as PmNode } from "@tiptap/pm/model";
import { lineBefore, lineIsEmpty } from "./draft-lock";
import type { SourceMap } from "./source-map";

/** Closing syntax that may follow a line's last character. */
const CLOSING = /^(?:\*|_|~~|==|\+\+|`|\$|\]\((?:[^()\n]|\([^()\n]*\))*\)|\]\[[^\]\n]*\]|\]|<\/[A-Za-z][\w-]*>|>|[ \t]+#+(?=[ \t]*(?:\r?\n|$)))+(?=[ \t]*(?:\||\r?\n|$))/;
const FENCE = /^\r?\n[ \t>]*(?:`{3,}|~{3,})/;

const source = (map: SourceMap) => map.text.replace(/^\uFEFF/, "");

/** The last top-level block ending at or before `limit`, a child index, and where it ends. */
export function blockAbove(doc: PmNode, map: SourceMap, limit: (child: number, end: number) => boolean): { child: number; end: number } | null {
  const bom = map.text.length - source(map).length;
  for (let child = doc.childCount - 1; child >= 0; child -= 1) {
    const node = doc.child(child);
    const range = map.blockRange(child);
    if (range && !(node.type.name === "paragraph" && !node.content.size) && limit(child, range.to - bom)) return { child, end: range.to - bom };
  }
  return null;
}

function offsetAt(map: SourceMap, pos: number): number | null {
  const at = map.positionToRowColumn(pos);
  if (!at) return null;
  const text = source(map);
  let start = 0;
  for (let row = 0; row < at[0]; row += 1) start = text.indexOf("\n", start) + 1;
  return start + at[1];
}

/** A line in a list or quote with nothing on it: its marker, to its end. */
const BARE = /\n[ \t>]*(?:(?:[-*+]|\d+[.)])(?:[ \t]+\[[ xX]\])?|>)[ \t]*(?=\r?\n|$)/;

/** The empty line at `head` is one the file already holds: its whole block is still as written. */
export function heldEmptyLine(doc: PmNode, map: SourceMap, head: number): boolean {
  const $head = doc.resolve(head);
  return $head.depth > 1 && !$head.parent.content.size && map.blockRange($head.index(0)) != null;
}

export function caretOffset(doc: PmNode, map: SourceMap, head: number): number | null {
  let pos = head;
  if (lineIsEmpty(doc, head)) {
    const $head = doc.resolve(head);
    const above = $head.depth === 1 && !$head.parent.content.size ? blockAbove(doc, map, (child) => child < $head.index(0)) : null;
    if (above) return above.end;
    // Inside a list or quote, or after a hard break: the end of the line above stands for it.
    const before = lineBefore(doc, head);
    if (before == null) return offsetAt(map, head);
    if (heldEmptyLine(doc, map, head)) {
      const from = offsetAt(map, before);
      const bare = from == null ? null : BARE.exec(source(map).slice(from));
      if (bare) return from! + bare.index + bare[0].length;
    }
    pos = before;
  }
  const offset = offsetAt(map, pos);
  const $pos = doc.resolve(pos);
  if (offset == null || !$pos.parent.isTextblock || $pos.pos !== $pos.end()) return offset;
  const rest = source(map).slice(offset);
  // Past the closing fence only from the line below: at the code's end the caret is still inside it.
  const closing = ($pos.parent.type.spec.code ? (pos === head ? null : FENCE) : CLOSING)?.exec(rest);
  return offset + (closing?.[0].length ?? 0);
}

/** The same place as the (row, column) the host is told. */
export function caretRowColumn(doc: PmNode, map: SourceMap, head: number): [number, number] | null {
  const offset = caretOffset(doc, map, head);
  if (offset == null) return null;
  const lines = source(map).slice(0, offset).split("\n");
  return [lines.length - 1, lines.at(-1)!.length];
}
