/**
 * Timed drafting in the visual page: local input may only add at the writing
 * point. The rule is checked on the document each transaction produces, not on
 * the input that caused it, so a command nobody listed here (a toolbar, a
 * keymap, an input rule) cannot get past it. The host checks the Markdown it
 * receives a second time.
 *
 * Documents are compared as tokens: one per textblock opening (with where it
 * nests), character and inline atom. A split then reads as one inserted token,
 * and every token before and after the writing point must stay as it was.
 */
import { Extension, type Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { CANONICAL } from "./canonical-meta";

export type DraftRefusal = "delete" | "cut" | "undo";

/** `pos` is the writing point; `from` is where the open composition began, else `pos`. */
type Lock = { pos: number; from: number };

export const draftKey = new PluginKey<Lock | null>("latticeDraftLock");

type Token = { key: string; pos: number; text: string; block?: PmNode };

/** Text keys carry their marks; `latticeSource` only remembers authored bytes and shows nothing. */
function marksKey(node: PmNode): string {
  return node.marks
    .filter((mark) => mark.type.name !== "latticeSource")
    .map((mark) => `${mark.type.name}${JSON.stringify(mark.attrs)}`)
    .join();
}

/** The tokens of the top-level children `first`..`last` of `doc`. */
function tokens(doc: PmNode, first = 0, last = doc.childCount): Token[] {
  const out: Token[] = [];
  const visit = (node: PmNode, pos: number, path: string) => {
    if (node.isText) {
      const marks = marksKey(node);
      let at = pos;
      for (const char of node.text!) {
        out.push({ key: `${char}${marks}`, pos: at, text: char });
        at += char.length;
      }
      return;
    }
    if (node.isLeaf) {
      out.push({ key: `@${path}${node.type.name}${JSON.stringify(node.attrs)}${marksKey(node)}`, pos, text: node.type.name === "hardBreak" ? "\\\n" : "", block: node });
      return;
    }
    // With its attributes: a ticked box or a changed heading level is a change too.
    const own = `${path}${node.type.name}${JSON.stringify(node.attrs)}/`;
    if (node.isTextblock) out.push({ key: `¶${own}`, pos, text: "\n", block: node });
    let at = pos + 1;
    node.forEach((child) => {
      visit(child, at, own);
      at += child.nodeSize;
    });
  };
  let pos = 0;
  for (let index = 0; index < doc.childCount; index += 1) {
    if (index >= first && index < last) visit(doc.child(index), pos, "");
    pos += doc.child(index).nodeSize;
  }
  return out;
}

export type Insertion = {
  /** The added characters, atoms' text and textblock breaks, in order. */
  text: string;
  /** Characters before the writing point that the addition took the place of. */
  removed: string;
  /** A textblock was opened. */
  breaks: boolean;
};

const emptyParagraph = (token: Token) => token.block?.type.name === "paragraph" && token.block.childCount === 0;

/**
 * What turns `before` into `after` by adding at the writing point `pos`
 * (replacing only what follows `from`), or null when anything else changed.
 */
export function insertionAt(before: PmNode, after: PmNode, from: number, pos: number): Insertion | null {
  // Unchanged top-level blocks are the same objects: only the middle is read.
  const shared = Math.min(before.childCount, after.childCount);
  let head = 0;
  let headSize = 0;
  while (head < shared && before.child(head) === after.child(head) && headSize + before.child(head).nodeSize <= from - 1) {
    headSize += before.child(head).nodeSize;
    head += 1;
  }
  let tail = 0;
  let tailStart = before.content.size;
  while (
    tail < shared - head
    && before.child(before.childCount - 1 - tail) === after.child(after.childCount - 1 - tail)
    && tailStart - before.child(before.childCount - 1 - tail).nodeSize >= pos
  ) {
    tailStart -= before.child(before.childCount - 1 - tail).nodeSize;
    tail += 1;
  }
  const old = tokens(before, head, before.childCount - tail);
  const next = tokens(after, head, after.childCount - tail);
  const start = old.filter((token) => token.pos < from).length;
  const end = old.filter((token) => token.pos < pos).length;
  const stop = next.length - (old.length - end);
  if (stop < start) return null;
  for (let index = end; index < old.length; index += 1) if (next[index - end + stop]!.key !== old[index]!.key) return null;
  for (let index = 0; index < start; index += 1) if (next[index]!.key !== old[index]!.key) return null;
  const added = next.slice(start, stop);
  const removed = old.slice(start, end);
  return {
    text: added.map((token) => token.text).join(""),
    removed: removed.map((token) => token.text).join(""),
    breaks: added.some((token) => token.text === "\n"),
  };
}

/** Whether two documents show the same writing: empty paragraphs and trailing spaces aside. */
export function showsSame(left: PmNode, right: PmNode): boolean {
  const shown = (doc: PmNode) => {
    const out: string[] = [];
    const all = tokens(doc);
    // Read backwards so each token knows whether its line has anything after it.
    let ended = true;
    let written = false;
    for (let index = all.length - 1; index >= 0; index -= 1) {
      const token = all[index]!;
      if (token.text === "\n") {
        if (written || !emptyParagraph(token)) out.push(token.key);
        ended = true;
        written = false;
        continue;
      }
      if (ended && token.text === " ") continue;
      ended = false;
      written = true;
      out.push(token.key);
    }
    return out;
  };
  const a = shown(left);
  const b = shown(right);
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

export type DraftLockOptions = {
  refused: (editor: Editor, kind: DraftRefusal) => void;
  /** Plain text for the writing point, taken as Markdown source. */
  paste: (editor: Editor, text: string) => void;
};

/** Turn the lock on at document position `pos`, or off with null. */
export function lockDraft(transaction: Transaction, pos: number | null): Transaction {
  return transaction.setMeta(draftKey, { pos });
}

/** Put the caret back at the writing point before new input lands. */
function caretToPoint(view: EditorView) {
  const lock = draftKey.getState(view.state);
  if (!lock) return;
  const { selection } = view.state;
  if (selection.empty && selection.from === lock.pos) return;
  view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(lock.pos), -1)).scrollIntoView());
}

/** A long press swaps the letter just typed for an accented one; nothing else replaces. */
function isAccentSwap(view: EditorView, event: InputEvent, lock: Lock): boolean {
  const range = event.getTargetRanges()[0];
  if (!range) return false;
  const from = view.posAtDOM(range.startContainer, range.startOffset);
  const to = view.posAtDOM(range.endContainer, range.endOffset);
  return to === lock.pos && from === lock.pos - 1 && /^\p{L}$/u.test(view.state.doc.textBetween(from, to));
}

export function draftLockExtension(options: DraftLockOptions) {
  return Extension.create({
    name: "latticeDraftLock",
    // Ahead of input rules and keymaps, which would rewrite or delete.
    priority: 2000,
    addProseMirrorPlugins() {
      const { editor } = this;
      const refused = (kind: DraftRefusal) => options.refused(editor, kind);
      return [new Plugin<Lock | null>({
        key: draftKey,
        state: {
          init: () => null,
          apply(transaction, lock) {
            const meta = transaction.getMeta(draftKey) as { pos?: number | null; from?: number } | undefined;
            if (meta && meta.pos !== undefined) return meta.pos == null ? null : { pos: meta.pos, from: meta.pos };
            if (!lock) return null;
            const pos = transaction.mapping.map(lock.pos, 1);
            if (meta?.from !== undefined) return { pos, from: meta.from };
            // A composition keeps its start, and so does the repair that may follow it.
            const composed = !transaction.docChanged || transaction.getMeta("composition") !== undefined;
            return { pos, from: composed ? transaction.mapping.map(lock.from, -1) : pos };
          },
        },
        filterTransaction(transaction, state: EditorState) {
          const lock = draftKey.getState(state);
          if (!lock || !transaction.docChanged || transaction.getMeta(CANONICAL)) return true;
          if (insertionAt(state.doc, transaction.doc, lock.from, lock.pos)) return true;
          refused("delete");
          return false;
        },
        props: {
          handleTextInput(view, _from, _to, text) {
            const lock = draftKey.getState(view.state);
            if (!lock || view.composing) return false;
            view.dispatch(view.state.tr.insertText(text, lock.pos, lock.pos).scrollIntoView());
            return true;
          },
          handleKeyDown(view, event) {
            if (!draftKey.getState(view.state) || event.isComposing || event.keyCode === 229) return false;
            if (event.key === "Backspace" || event.key === "Delete") {
              refused("delete");
              return true;
            }
            const typing = event.key === "Enter" || (event.key.length === 1 && !event.metaKey && !event.ctrlKey);
            if (typing) caretToPoint(view);
            return false;
          },
          handlePaste(view, event) {
            if (!draftKey.getState(view.state)) return false;
            const text = event.clipboardData?.getData("text/plain");
            if (text) options.paste(editor, text.replace(/\r\n?/g, "\n"));
            return true;
          },
          handleDrop(view) {
            return Boolean(draftKey.getState(view.state));
          },
          handleDOMEvents: {
            cut(view, event) {
              if (!draftKey.getState(view.state)) return false;
              event.preventDefault();
              refused("cut");
              return true;
            },
            dragstart(view, event) {
              if (!draftKey.getState(view.state)) return false;
              event.preventDefault();
              return true;
            },
            compositionstart(view) {
              caretToPoint(view);
              const lock = draftKey.getState(view.state);
              // A new composition starts here, whatever the last one left.
              if (lock) view.dispatch(view.state.tr.setMeta(draftKey, { from: lock.pos }));
              return false;
            },
            beforeinput(view, event) {
              const lock = draftKey.getState(view.state);
              const type = (event as InputEvent).inputType;
              // An input method edits its own marked text; the filter holds it to that.
              if (!lock || view.composing || (event as InputEvent).isComposing || type === "deleteCompositionText") return false;
              if (type === "insertReplacementText" && isAccentSwap(view, event as InputEvent, lock)) {
                view.dispatch(view.state.tr.setMeta(draftKey, { from: lock.pos - 1 }));
                return false;
              }
              const kind: DraftRefusal | null = type.startsWith("history") ? "undo"
                : type === "deleteByCut" ? "cut"
                  : type.startsWith("delete") || type === "insertReplacementText" || type === "insertFromDrop" ? "delete"
                    : null;
              if (!kind) return false;
              event.preventDefault();
              refused(kind);
              return true;
            },
          },
        },
      })];
    },
  });
}
