/**
 * The editor's side of a timed draft: following the host's `draft` prop,
 * publishing what is typed at the writing point, and taking canonical text in
 * between. The lock itself is draft-lock.ts.
 */
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import type { VisualMarkdownEditorProps } from "../visual-editor-props";
import { draftKey, lockDraft, showsSame } from "./draft-lock";
import { addAt, draftChange, draftMarkdown, draftPosition, type DraftPoint } from "./draft-publication";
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
  publish: (next: string, expected: string) => boolean;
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
    const pos = draftPosition(editor.state.doc, around.sourceMap(host), at);
    const transaction = lockDraft(editor.state.tr, pos).setSelection(TextSelection.create(editor.state.doc, pos));
    editor.view.dispatch(transaction.scrollIntoView());
    host.draft = { at, doc: editor.state.doc, pos };
  }

  /** Publish drafted Markdown; the document is read again only where it would look different. */
  function commit(host: Host, { next, at }: { next: string; at: number }) {
    const { editor } = host;
    // A refusal brings the host's text back, and the page takes that.
    if (!editor || !host.draft || !host.publish(next, host.accepted)) return false;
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
    const written = change && draftMarkdown(host.accepted, baseline, editor.state.doc, draftKey.getState(editor.state)!.pos, draft.at, change);
    return written ? commit(host, written) : true;
  }

  /** Pasted text goes into the Markdown as it is, never through the document. */
  function paste(host: Host, text: string) {
    around.flush(host);
    const written = host.draft && addAt(host.accepted, host.draft.at, text);
    if (written) commit(host, written);
  }

  /** Canonical text during a draft: take it, then add again what was not yet published. */
  function reconcile(host: Host, text: string) {
    const change = host.dirty && host.draft && host.editor ? draftChange(host.draft, host.editor.state.doc) : null;
    around.load(host, text);
    const written = change && host.draft && addAt(host.accepted, host.draft.at, change.text.replace(/\n/g, "\n\n"), change.removed);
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

  return { place, publish, paste, reconcile, sync };
}
