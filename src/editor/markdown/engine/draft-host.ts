/**
 * The editor's side of a timed draft: following the host's `draft` prop,
 * publishing what is typed at the writing point, and taking canonical text in
 * between. The lock itself is draft-lock.ts.
 */
import type { Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import type { VisualMarkdownEditorProps } from "../visual-editor-props";
import { CANONICAL } from "./canonical-meta";
import { afterChild, blockAbove, caretPlace, emptyLine, spacesOnly } from "./draft-caret";
import { draftKey, inTable, lineBefore, lineIsEmpty, lockDraft, showsSame, withoutEmptyLine } from "./draft-lock";
import { addAt, asMarkdown, atPoint, draftChange, draftMarkdown, draftPosition, type DraftPoint, type DraftWrite } from "./draft-publication";
import { adoptNodes, openMarkdown, type MarkdownBaseline } from "./markdown-document";
import { openOptions } from "./open-options";
import type { SourceMap } from "./source-map";

export type DraftHost = {
  props: VisualMarkdownEditorProps;
  editor: Editor | null;
  draft: DraftPoint | null;
  accepted: string;
  baseline: MarkdownBaseline | null;
  dirty: boolean;
  publish: (next: string, expected: string, draft?: { at: number; replaced: string }) => boolean;
};

/** What the draft asks of the editor around it. */
type Surroundings<Host> = {
  load: (host: Host, text: string) => void;
  sourceMap: (host: Host) => SourceMap | null;
  /** Write a pending edit now, composition or not. */
  flush: (host: Host) => void;
  /** New Markdown is the host's: repaint and report against it. */
  published: (host: Host) => void;
};

export function draftHost<Host extends DraftHost>(around: Surroundings<Host>) {
  /** Put the writing point at Markdown offset `at` and the caret on it. */
  function place(host: Host, at: number) {
    const { editor } = host;
    if (!editor || editor.isDestroyed || !host.baseline) return;
    // A line of spaces is an empty one to the file; show it as one.
    const spaces = editor.state.selection.empty ? spacesOnly(editor.state.doc, editor.state.selection.from) : null;
    if (spaces) {
      editor.view.dispatch(editor.state.tr.delete(spaces.from, spaces.to).setMeta(CANONICAL, true).setMeta("addToHistory", false));
      // The block around it keeps its place in the file.
      host.baseline = adoptNodes(host.baseline, editor.state.doc);
    }
    const { state } = editor;
    const pos = draftPosition(state.doc, around.sourceMap(host), at);
    const transaction = state.tr.setMeta(CANONICAL, true).setMeta("addToHistory", false);
    const map = around.sourceMap(host);
    const { from, empty } = state.selection;
    let caret = pos;
    // What the file holds, and where in it the writing point is, when the caret's line is not in it.
    let written: { doc: PmNode; pos: number } | null = null;
    const onEmpty = empty && lineIsEmpty(state.doc, from);
    const here = empty && map ? caretPlace(state.doc, map, from) : null;
    const mine = here?.at === at;
    // The caret already stands at the point: on a line with words, or an empty one
    // the file holds (a list item, quote line, heading, cell or code block).
    const held = mine && (!onEmpty || inTable(state.doc, from) || emptyLine(state.doc, map!, from) != null);
    const stripped = onEmpty && !held && (mine || lineBefore(state.doc, from) === pos) ? withoutEmptyLine(state.doc, from) : null;
    if (mine && here!.cut) {
      // The file ends the line before the break: the break is typed with the first words.
      caret = from;
      written = here!.cut;
    } else if (held) {
      caret = from;
      written = { doc: state.doc, pos: from };
    } else if (stripped) {
      // The writer stands on a new line under the point: what is typed goes there.
      caret = from;
      written = { doc: stripped.doc, pos: stripped.at };
    } else if (map) {
      // Started on a blank line of the source, which the page does not draw, or
      // after a rule or formula, which takes no words: show a line under it.
      const above = blockAbove(state.doc, map, (_, end) => end <= at);
      const blank = /\n\r?$/.test(host.accepted.slice(0, at)) && /^(\r?\n|$)/.test(host.accepted.slice(at));
      if (above && !host.accepted.slice(above.end, at).trim() && (blank || (above.end === at && state.doc.child(above.child).isAtom))) {
        const after = afterChild(state.doc, above.child);
        transaction.insert(after, state.schema.nodes.paragraph!.create());
        caret = after + 1;
        written = { doc: state.doc, pos: after };
      }
    }
    transaction.setSelection(TextSelection.create(transaction.doc, caret));
    editor.view.dispatch(lockDraft(transaction, caret).scrollIntoView());
    // Only where the draft starts: a marker the writer types later is completed by their own typing.
    const lead = host.draft ? host.draft.lead : mine && !stripped ? here!.lead : undefined;
    const guard = host.draft ? host.draft.guard : here?.guard;
    host.draft = { at, lead, guard, ...(written ?? { doc: editor.state.doc, pos }) };
  }

  /** Publish drafted Markdown; the document is read again only where it would look different. */
  function commit(host: Host, { next, at, replaced }: DraftWrite) {
    const { editor } = host;
    // A refusal brings the host's text back, and the page takes that.
    if (!editor || !host.draft || !host.publish(next, host.accepted, { at: host.draft.at, replaced })) return false;
    // The line has its words now.
    host.draft = { ...host.draft, lead: undefined };
    const opened = openMarkdown(next, editor.schema, openOptions(host.props));
    if ("unavailable" in opened || !showsSame(opened.doc, editor.state.doc)) {
      around.load(host, next);
      place(host, at);
      return true;
    }
    host.accepted = next;
    host.baseline = adoptNodes(opened.baseline, editor.state.doc);
    host.draft = { at, doc: editor.state.doc, pos: draftKey.getState(editor.state)!.pos };
    around.published(host);
    return true;
  }

  function publish(host: Host): boolean {
    const { editor, baseline, draft } = host;
    if (!editor || !baseline || !draft) return true;
    host.dirty = false;
    const change = draftChange(draft, editor.state.doc);
    const { pos } = draftKey.getState(editor.state)!;
    if (change && pending(editor, change)) {
      host.dirty = true;
      return true;
    }
    if (!change) {
      // Anything the page shows that could not be worked out as typing was never written.
      if (!showsSame(draft.doc, editor.state.doc)) reload(host);
      return true;
    }
    const written = draftMarkdown(host.accepted, baseline, editor.state.doc, pos, draft, change);
    return written ? commit(host, written) : true;
  }

  /** The caret's line was made since the last publication, so the file holds none of it. */
  function unwritten(host: Host, doc: PmNode) {
    return Boolean(host.draft && draftChange(host.draft, doc)?.breaks);
  }

  /** A new line with nothing typed on it yet: an empty one, or a line break just made. */
  function pending(editor: Editor, change: { breaks: boolean; text: string }) {
    const { pos } = draftKey.getState(editor.state)!;
    if (change.breaks && lineIsEmpty(editor.state.doc, pos)) return true;
    return change.text.includes("\\\n") && brokenFrom(editor.state.doc, pos) < pos;
  }

  /** Where the line breaks ending at `pos`, with any spaces after them, begin; `pos` without one. */
  function brokenFrom(doc: PmNode, pos: number) {
    const $pos = doc.resolve(pos);
    const line = $pos.parent.textBetween(0, $pos.parentOffset, undefined, (leaf) => (leaf.type.name === "hardBreak" ? "\n" : "\uFFFC"));
    return pos - (/\n[ \t\n]*$/.exec(line)?.[0].length ?? 0);
  }

  function reload(host: Host) {
    const at = host.draft!.at;
    around.load(host, host.accepted);
    place(host, at);
  }

  /**
   * Write what is typed before Enter moves on. A line break with nothing after
   * it was never written; a new paragraph takes its place.
   */
  function enter(host: Host, paragraph: boolean) {
    around.flush(host);
    const { editor, draft } = host;
    if (!paragraph || !editor || !draft) return;
    const change = draftChange(draft, editor.state.doc);
    const { pos } = draftKey.getState(editor.state)!;
    if (!/\\\n[ \t]*$/.test(change?.text ?? "")) return;
    const from = brokenFrom(editor.state.doc, pos);
    if (from === pos) return;
    host.dirty = false;
    editor.view.dispatch(editor.state.tr.delete(from, pos).setMeta(CANONICAL, true));
  }

  /** Pasted text goes into the Markdown as it is, never through the document. */
  function paste(host: Host, text: string) {
    around.flush(host);
    // A table row is one line.
    const cell = host.editor && inTable(host.editor.state.doc, draftKey.getState(host.editor.state)!.pos);
    const written = host.draft && addAt(host.accepted, host.draft.at, atPoint(host.accepted, host.draft, cell ? text.replace(/\n+/g, " ") : text, Boolean(cell)));
    if (written) commit(host, written);
  }

  /** Canonical text during a draft: take it, then add again what was not yet published. */
  function reconcile(host: Host, text: string) {
    const { editor } = host;
    const change = host.dirty && host.draft && editor ? draftChange(host.draft, editor.state.doc) : null;
    const line = change != null && pending(editor!, change);
    const cell = change != null && inTable(editor!.state.doc, draftKey.getState(editor!.state)!.pos);
    around.load(host, text);
    if (line) {
      // eslint-disable-next-line lingui/no-unlocalized-strings -- a ProseMirror key name
      editor!.commands.keyboardShortcut("Enter");
      return;
    }
    const written = change && host.draft && addAt(host.accepted, host.draft.at, atPoint(host.accepted, host.draft, asMarkdown(change.text), cell), change.removed);
    if (written) commit(host, written);
  }

  /** Follow the host's draft prop: lock on its start, publish and unlock on its end. */
  function sync(host: Host) {
    const { editor, props } = host;
    if (!editor || editor.isDestroyed || Boolean(props.draft) === Boolean(host.draft)) return;
    around.flush(host);
    if (props.draft) {
      place(host, props.draft.at);
      if (props.draft.focus) editor.view.focus();
      return;
    }
    host.draft = null;
    editor.view.dispatch(lockDraft(editor.state.tr, null));
  }

  return { place, publish, enter, paste, reconcile, sync, unwritten };
}
