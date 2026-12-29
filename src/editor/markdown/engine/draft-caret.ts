/**
 * Where a draft would write, as an offset of the Markdown without its
 * byte-order mark. A caret that shows at the end of a line stands after the
 * syntax closing that line, and an empty line the page alone holds stands after
 * the whole block above it; a draft writing at the caret's nearest character
 * would otherwise write inside the formatting, table or code block above.
 */
import type { Node as PmNode } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import { inTable, lineBefore, lineIsEmpty } from "./draft-lock";
import { serializeMarkdown } from "./markdown-document";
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

/**
 * Where words typed on the empty textblock at `head` go, as the serializer
 * would write them: an offset of the file, and what has to precede them there
 * (the space after a bare marker). Null where the file holds no such line, so
 * it is written like any new one.
 */
export function emptyLine(doc: PmNode, map: SourceMap, head: number): { at: number; lead: string } | null {
  const $head = doc.resolve(head);
  if (!$head.parent.isTextblock || $head.parent.content.size) return null;
  // A blank line of the source is not a node: an empty paragraph at the top level is the page's own.
  if ($head.depth === 1 && $head.parent.type.name === "paragraph") return null;
  let written: string;
  try {
    written = serializeMarkdown(new Transform(doc).insert(head, doc.type.schema.text("\uE000")).doc, map.baseline).text.replace(/^\uFEFF/, "");
  } catch {
    return null;
  }
  const held = source(map);
  const mark = written.indexOf("\uE000");
  const at = held.length - (written.length - mark - 1);
  if (mark < 0 || at < 0 || at > mark || !held.endsWith(written.slice(mark + 1)) || !written.startsWith(held.slice(0, at))) return null;
  const lead = written.slice(at, mark).replace(/\r\n/g, "\n");
  // A new line in `lead` is a line the file lacks, except inside a code block's own fences.
  return lead.includes("\n") && !$head.parent.type.spec.code ? null : { at, lead };
}

/** The position after the top-level child `child`. */
export function afterChild(doc: PmNode, child: number): number {
  let after = 0;
  for (let index = 0; index <= child; index += 1) after += doc.child(index).nodeSize;
  return after;
}

export function caretOffset(doc: PmNode, map: SourceMap, head: number): number | null {
  const empty = emptyLine(doc, map, head);
  if (empty) return empty.at;
  let pos = head;
  if (lineIsEmpty(doc, head)) {
    const $head = doc.resolve(head);
    const above = $head.depth === 1 && !$head.parent.content.size ? blockAbove(doc, map, (child) => child < $head.index(0)) : null;
    if (above) return above.end;
    // An empty cell of a padded table has its own place; the line above it is another cell.
    const cell = inTable(doc, head) ? offsetAt(map, head) : null;
    if (cell != null) return cell;
    // A new line inside a list or quote, or after a hard break: the end of the line above stands for it.
    const before = lineBefore(doc, head);
    if (before == null) return offsetAt(map, head);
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
