/**
 * Writing a drafted edit back: the characters typed are added to the Markdown
 * at the writing point's offset, so nothing around it can be reflowed or
 * re-escaped, and what is typed reads as it would in the source editor.
 * Where the page made structure (a new block, a table cell, code), the
 * serializer's text is used instead, but only if it too is a pure addition at
 * that offset.
 */
import type { Node as PmNode } from "@tiptap/pm/model";
import { Selection } from "@tiptap/pm/state";
import { BREAK, insertionAt, type Insertion } from "./draft-lock";
import { serializeMarkdown, type MarkdownBaseline } from "./markdown-document";
import type { SourceMap } from "./source-map";

/** The writing point as last published: in the Markdown, and in the document shown then. */
export type DraftPoint = { at: number; doc: PmNode; pos: number };

/** What was typed since `point`, or null for nothing. A long press also takes back one letter. */
export function draftChange(point: DraftPoint, doc: PmNode): Insertion | null {
  const change = insertionAt(point.doc, doc, point.pos, point.pos) ?? insertionAt(point.doc, doc, point.pos - 1, point.pos);
  return change && (change.text || change.removed) ? change : null;
}

const isPureInsertion = (before: string, after: string, at: number) =>
  after.length >= before.length && after.startsWith(before.slice(0, at)) && after.endsWith(before.slice(at));

/** A drafted write: the new Markdown, the point after it, and the letter a long press took back. */
export type DraftWrite = { next: string; at: number; replaced: string };

/** `accepted` with `text` added at `at`, in the file's line endings. */
export function addAt(accepted: string, at: number, text: string, removed = ""): DraftWrite | null {
  const from = at - removed.length;
  if (accepted.slice(from, at) !== removed) return null;
  const added = accepted.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text;
  return { next: accepted.slice(0, from) + added + accepted.slice(at), at: from + added.length, replaced: removed };
}

/** A change's text as Markdown: outside code, a new textblock is a new paragraph. */
export const asMarkdown = (text: string, code = false) =>
  // A line break that ends its paragraph would read back as a stray backslash.
  text.replace(new RegExp(`(\\\\\n)+(?=${BREAK})`, "g"), "").replaceAll(BREAK, code ? "\n" : "\n\n");

/** The Markdown with `change` in it, and the writing point after it. */
export function draftMarkdown(accepted: string, baseline: MarkdownBaseline, doc: PmNode, pos: number, at: number, change: Insertion) {
  const $pos = doc.resolve(Math.min(pos, doc.content.size));
  let code = false;
  let table = false;
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    code ||= Boolean($pos.node(depth).type.spec.code);
    table ||= $pos.node(depth).type.spec.tableRole === "table";
  }
  // Written on an empty line of the source, its breaks are partly there already.
  const before = accepted.slice(0, at).replace(/\r\n/g, "\n");
  if (change.text.startsWith(BREAK) && (at === 0 || before.endsWith("\n"))) {
    const missing = at === 0 ? 0 : Math.max(0, 2 - (before.length - before.replace(/\n+$/, "").length));
    return addAt(accepted, at, "\n".repeat(missing) + asMarkdown(change.text.replace(new RegExp(`^${BREAK}+`), ""), code), change.removed);
  }
  if (!change.removed && (change.breaks || code || table)) {
    try {
      const { text } = serializeMarkdown(doc, baseline);
      if (text !== accepted && isPureInsertion(accepted, text, at)) return { next: text, at: at + text.length - accepted.length, replaced: "" };
    } catch {
      // The typed characters below are written whatever the serializer refuses.
    }
  }
  return addAt(accepted, at, asMarkdown(change.text, code), change.removed);
}

/** The document position to show for Markdown offset `at`. The offset, not this, decides where text is written. */
export function draftPosition(doc: PmNode, map: SourceMap | null, at: number): number {
  const offset = map?.text.startsWith("\uFEFF") ? at - 1 : at;
  const pos = map?.offsetToPosition(offset, "backward") ?? map?.offsetToPosition(offset, "forward") ?? Selection.atEnd(doc).from;
  return Selection.near(doc.resolve(pos), -1).from;
}
