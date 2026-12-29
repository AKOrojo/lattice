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
import { draftKey, inTable, lineBefore, lineIsEmpty, lockDraft, showsSame, withoutEmptyLine } from "./draft-lock";
import { addAt, asMarkdown, draftChange, draftMarkdown, draftPosition, type DraftPoint, type DraftWrite } from "./draft-publication";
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

/** Nothing follows `pos` in its top-level block, and that block is not code, whose blank lines are its own. */
function endsItsBlock(doc: PmNode, pos: number): boolean {
  const $pos = doc.resolve(pos);
  if ($pos.parent.type.spec.code || $pos.pos !== $pos.end()) return false;
  for (let depth = $pos.depth; depth > 1; depth -= 1) if ($pos.after(depth) !== $pos.end(depth - 1)) return false;
  return true;
}

export function draftHost<Host extends DraftHost>(around: Surroundings<Host>) {
  /** Put the writing point at Markdown offset `at` and the caret on it. */
  function place(host: Host, at: number) {
    const { editor } = host;
    if (!editor || editor.isDestroyed || !host.baseline) return;
    const { state } = editor;
    const pos = draftPosition(state.doc, around.sourceMap(host), at);
    const transaction = state.tr.setMeta(CANONICAL, true).setMeta("addToHistory", false);
    let { doc } = state;
    let caret = pos;
    const { from, empty } = state.selection;
    if (empty && lineIsEmpty(doc, from) && lineBefore(doc, from) === pos) {
      // The writer stands on a new line under the point: what is typed goes there.
      doc = withoutEmptyLine(doc, from) ?? doc;
      if (doc !== state.doc) caret = from;
    } else if (at > 0 && endsItsBlock(doc, pos) && /\n\r?$/.test(host.accepted.slice(0, at)) && /^(\r?\n|$)/.test(host.accepted.slice(at))) {
      // Started on a blank line of the source, which the page does not draw: show it.
      const $pos = doc.resolve(pos);
      const after = $pos.depth ? $pos.after(1) : pos;
      transaction.insert(after, state.schema.nodes.paragraph!.create());
      caret = after + 1;
    }
    transaction.setSelection(TextSelection.create(transaction.doc, caret));
    editor.view.dispatch(lockDraft(transaction, caret).scrollIntoView());
    host.draft = { at, doc: caret === pos ? editor.state.doc : doc, pos };
  }

  /** Publish drafted Markdown; the document is read again only where it would look different. */
  function commit(host: Host, { next, at, replaced }: DraftWrite) {
    const { editor } = host;
    // A refusal brings the host's text back, and the page takes that.
    if (!editor || !host.draft || !host.publish(next, host.accepted, { at: host.draft.at, replaced })) return false;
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
    const written = draftMarkdown(host.accepted, baseline, editor.state.doc, pos, draft.at, change);
    return written ? commit(host, written) : true;
  }

  /** A new line with nothing typed on it yet: an empty one, or a line break just made. */
  function pending(editor: Editor, change: { breaks: boolean; text: string }) {
    const { pos } = draftKey.getState(editor.state)!;
    if (change.breaks && lineIsEmpty(editor.state.doc, pos)) return true;
    return change.text.includes("\\\n") && editor.state.doc.resolve(pos).nodeBefore?.type.name === "hardBreak";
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
    if (!change?.text.endsWith("\\\n")) return;
    let from = pos;
    while (editor.state.doc.resolve(from).nodeBefore?.type.name === "hardBreak") from -= 1;
    if (from === pos) return;
    host.dirty = false;
    editor.view.dispatch(editor.state.tr.delete(from, pos).setMeta(CANONICAL, true));
  }

  /** Pasted text goes into the Markdown as it is, never through the document. */
  function paste(host: Host, text: string) {
    around.flush(host);
    // A table row is one line.
    const cell = host.editor && inTable(host.editor.state.doc, draftKey.getState(host.editor.state)!.pos);
    const written = host.draft && addAt(host.accepted, host.draft.at, cell ? text.replace(/\n+/g, " ") : text);
    if (written) commit(host, written);
  }

  /** Canonical text during a draft: take it, then add again what was not yet published. */
  function reconcile(host: Host, text: string) {
    const { editor } = host;
    const change = host.dirty && host.draft && editor ? draftChange(host.draft, editor.state.doc) : null;
    const line = change != null && pending(editor!, change);
    around.load(host, text);
    if (line) {
      // eslint-disable-next-line lingui/no-unlocalized-strings -- a ProseMirror key name
      editor!.commands.keyboardShortcut("Enter");
      return;
    }
    const written = change && host.draft && addAt(host.accepted, host.draft.at, asMarkdown(change.text), change.removed);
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

  return { place, publish, enter, paste, reconcile, sync };
}
