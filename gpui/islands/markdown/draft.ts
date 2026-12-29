import { useEffect, useMemo, type RefObject } from "react";
import { host } from "../shared/host";
import type { VisualMarkdownEditorProps } from "../../../src/editor/markdown/visual-editor-props";

/** A running timed draft: its writing point in the file, and whether the writer is in the page. */
export type Draft = { at: number; focus: boolean } | null;

type SourceAction = { type: "source"; source: string; draftAt?: number } | { type: "draft"; draft: Draft };

/** The owner's new text, and a draft's start and end. Returns the listeners' stops. */
export function followSource(markEcho: (source: string) => void, sourceRef: RefObject<string>, dispatch: (action: SourceAction) => void, flush: () => void) {
  return [
    // The editor's flush posts its md:change at once, ahead of the answer.
    host().on("md:draft-finish", () => {
      flush();
      host().post("md:draft-finished");
    }),
    host().on("md:draft-card", () => {
      const node = window.getSelection()?.focusNode;
      const line = node instanceof Element ? node : node?.parentElement;
      if (line && line.getBoundingClientRect().bottom > window.innerHeight / 2) line.scrollIntoView({ block: "center" });
    }),
    host().on("doc:source", (payload) => {
      const { source, draftAt } = payload as { source: string; draftAt?: number };
      // While drafting the writing point counts in this very text, so it is taken at once.
      if (draftAt != null) markEcho(source);
      if (source !== sourceRef.current || draftAt != null) dispatch({ type: "source", source, draftAt });
    }),
    host().on("md:draft", (payload) => {
      const { at, source, focus } = payload as { at: number | null; source: string; focus: boolean };
      if (at != null) markEcho(source);
      dispatch({ type: "source", source });
      dispatch({ type: "draft", draft: at == null ? null : { at, focus } });
    }),
  ];
}

/**
 * The editor's `draft` prop, and what the owner hears of the locked page.
 * `bodyStart` is where the text the editor renders begins: front matter is not
 * in the page, so a writing point there leaves the file to the source editor.
 */
export function useDraft(draft: Draft, bodyStart: number, unwritable: boolean): VisualMarkdownEditorProps["draft"] {
  const at = draft ? draft.at - bodyStart : null;
  const focus = draft?.focus ?? false;
  const unavailable = at != null && (at < 0 || unwritable);
  useEffect(() => {
    if (unavailable) host().post("md:draft-unavailable");
  }, [unavailable]);
  // The owner lets a composition finish before the time runs out.
  const drafting = draft != null;
  useEffect(() => {
    if (!drafting) return;
    const report = (event: Event) => host().post("md:draft-composing", { composing: event.type === "compositionstart" });
    document.addEventListener("compositionstart", report);
    document.addEventListener("compositionend", report);
    return () => {
      document.removeEventListener("compositionstart", report);
      document.removeEventListener("compositionend", report);
    };
  }, [drafting]);
  return useMemo(() => (at == null || at < 0 ? null : {
    at,
    focus,
    onRefused: (kind) => host().post("md:draft-refused", { kind }),
  }), [at, focus]);
}
