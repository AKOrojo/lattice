/**
 * Timed drafting in the visual page, rule 1 of the approved feature: "during a
 * draft, local input only adds at the writing point; the text before and after
 * it stays as it was". Checked on every Markdown the editor publishes, over a
 * random mix of typing, composition, Enter, Shift+Enter, paste, refused keys
 * and commands, caret moves and collaborator edits, several of them between
 * two publications, with a fixed seed. What the page shows must also be what
 * the file reads back as.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { draftKey, showsSame } from "./draft-lock";
import { LatticeVisualMarkdownEditor } from "./lattice-visual-editor";
import { openMarkdown } from "./markdown-document";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({ ...(await importOriginal<typeof import("@tauri-apps/api/core")>()), invoke }));

afterEach(cleanup);

/** Blocks the serializer would reflow or restyle if it rewrote them. */
const DOCUMENT = "# Notes on *drift*\n\nA paragraph that the author\nwrapped by hand, with **[a link](u)** in it.\n\n* first item\n* second item\n\n```py\nx = 1\n```\n\n| a | b |\n|---|---|\n| c | d |\n\n> quoted words\n\n- parent\n  - child\n\nLast line, 最后一行。\n";
const POINTS = ["by hand", "in it.", "first item", "x = 1", "| c ", "最后一行。", "Notes on", "quoted words", "second item", "- parent"].map((mark) => DOCUMENT.indexOf(mark) + mark.length);

const LETTERS = /[a-z中文好é]/g;
const word = fc.stringMatching(/^[a-z]{1,4}$/);
const action = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("type" as const), text: fc.oneof(word, fc.constantFrom(" ", "中", "文好", "- ", "# ", "**", "*", "|", "`", "[", "\\", "1. ", "> ", ".", "<b>")) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("enter" as const), shift: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("compose" as const), text: fc.constantFrom("中", "文好", "中文") }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("paste" as const), text: fc.constantFrom("pasted", "two\nlines", "\n\n- list\n", "**bold**") }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("refused" as const), how: fc.constantFrom("Backspace", "Delete", "cut", "deleteRange", "selectAll", "bold", "join") }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("chosen" as const), text: fc.constantFrom("中文", "文好") }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("caret" as const), at: fc.nat(200) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("collaborator" as const), before: fc.boolean(), crossing: fc.boolean() }) },
);

type Action = typeof action extends fc.Arbitrary<infer Value> ? Value : never;

function run(start: number) {
  const file = { text: DOCUMENT, at: start };
  const violations: string[] = [];
  let typed = "";
  let flush: () => boolean = () => true;
  // What the native owner does with `md:change`: the addition goes to its own writing point,
  // which a collaborator's text may have moved since the page's `expected`.
  const publish = (next: string, expected: string, draft = { at: -1, replaced: "" }) => {
    const { at, replaced } = draft;
    const head = expected.slice(0, at - replaced.length);
    const tail = expected.slice(at);
    const stale = expected !== file.text;
    const from = file.at - replaced.length;
    if (at < 0 || (!stale && at !== file.at) || file.text.slice(from, file.at) !== replaced || !next.startsWith(head) || !next.endsWith(tail)) {
      violations.push(JSON.stringify({ head, tail, next }));
      return false;
    }
    const added = next.slice(head.length, next.length - tail.length);
    file.text = file.text.slice(0, from) + added + file.text.slice(file.at);
    file.at = from + added.length;
    return true;
  };
  const view = () => (
    <LatticeVisualMarkdownEditor
      text={file.text}
      activePath="notes.md"
      draft={{ at: file.at, onRefused: () => undefined }}
      onChangeMarkdown={publish}
      onFlushPendingChange={(next) => { if (next) flush = next; }}
      onUndo={() => true}
      onRedo={() => true}
    />
  );
  const { rerender } = render(view());
  const { editor } = screen.getByRole("textbox", { name: "Markdown document editor" }) as HTMLElement & { editor: Editor };
  const settle = async () => {
    await act(async () => {
      flush();
      // The host hands its new text back, as the app does.
      rerender(view());
      await Promise.resolve();
    });
  };
  const key = (name: string, shiftKey = false) => {
    const event = new KeyboardEvent("keydown", { key: name, shiftKey });
    editor.view.someProp("handleKeyDown", (handle) => handle(editor.view, event));
  };
  const step = (item: Action) => {
    const { view: page } = editor;
    if (item.kind === "type") {
      for (const character of item.text) {
        key(character);
        const { from, to } = page.state.selection;
        const insert = () => page.state.tr.insertText(character, from, to);
        if (!page.someProp("handleTextInput", (handle) => handle(page, from, to, character, insert))) page.dispatch(insert());
      }
      typed += item.text;
    } else if (item.kind === "enter") {
      const before = editor.state.doc;
      key("Enter", item.shift);
      const { doc, selection } = editor.state;
      if (doc !== before && draftKey.getState(editor.state)!.pos !== selection.from) violations.push("the writing point stayed behind Enter");
    } else if (item.kind === "compose" || item.kind === "chosen") {
      page.dom.dispatchEvent(new CompositionEvent("compositionstart"));
      const from = page.state.selection.from;
      // Marked text first, then the commit replacing it.
      page.dispatch(page.state.tr.insertText("zhong", from).setMeta("composition", 1));
      page.dispatch(page.state.tr.insertText(item.text, from, from + 5).setMeta("composition", 1));
      page.dom.dispatchEvent(new CompositionEvent("compositionend", { data: item.text }));
      typed += item.text;
      if (item.kind === "chosen") {
        // A command on the word just chosen, before anything else is typed.
        const chosen = editor.state.doc;
        editor.commands.setTextSelection({ from, to: from + item.text.length });
        editor.commands.toggleBold();
        if (!editor.state.doc.eq(chosen)) violations.push(`a command changed ${item.text}`);
      }
    } else if (item.kind === "paste") {
      const event = { clipboardData: { getData: () => item.text, items: [], files: [], types: ["text/plain"] }, preventDefault: () => undefined } as unknown as ClipboardEvent;
      page.someProp("handlePaste", (handle) => handle(page, event, page.state.doc.slice(0, 0)));
      typed += item.text;
    } else if (item.kind === "refused") {
      if (item.how === "cut") {
        editor.commands.selectAll();
        page.dom.dispatchEvent(new Event("cut", { bubbles: true, cancelable: true }));
      } else if (item.how === "deleteRange") {
        editor.commands.deleteRange({ from: 1, to: Math.min(12, page.state.doc.content.size) });
      } else if (item.how === "selectAll") {
        editor.commands.selectAll();
        editor.commands.deleteSelection();
      } else if (item.how === "bold") {
        editor.commands.selectAll();
        editor.commands.toggleBold();
      } else if (item.how === "join") {
        editor.commands.joinBackward();
      } else {
        key(item.how);
      }
    } else if (item.kind === "caret") {
      const at = Math.min(item.at + 1, page.state.doc.content.size - 1);
      page.dispatch(page.state.tr.setSelection(TextSelection.near(page.state.doc.resolve(at))));
    } else {
      if (item.before) {
        file.text = `Added above.\n\n${file.text}`;
        file.at += "Added above.\n\n".length;
      } else {
        file.text = `${file.text}\nAdded below.\n`;
      }
      // Crossing: the page publishes against its old text before this arrives.
      if (!item.crossing) rerender(view());
    }
  };
  const rows = () => editor.view.dom.querySelectorAll("tr").length;
  /** The page reads the file as it shows it, a new line still waiting for its words aside. */
  const readsBack = () => {
    const opened = openMarkdown(file.text, editor.schema, {});
    return !("unavailable" in opened) && showsSame(opened.doc, editor.state.doc);
  };
  const waiting = () => {
    const { pos } = draftKey.getState(editor.state)!;
    const $pos = editor.state.doc.resolve(pos);
    return $pos.parent.content.size === 0 || $pos.nodeBefore?.type.name === "hardBreak";
  };
  return { file, violations, settle, step, typed: () => typed, readsBack, waiting, rows, editor };
}

describe("drafting in the visual page", () => {
  it("only ever adds at the writing point", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...POINTS), fc.array(fc.tuple(action, fc.boolean()), { minLength: 1, maxLength: 14 }), async (start, actions) => {
        cleanup();
        const draft = run(start);
        await draft.settle();
        const rows = draft.rows();
        for (const [item, pause] of actions) {
          act(() => draft.step(item));
          expect(draft.rows()).toBe(rows);
          if (pause) await draft.settle();
          expect(draft.violations).toEqual([]);
        }
        await draft.settle();
        await draft.settle();
        expect(draft.violations).toEqual([]);
        if (!draft.waiting()) expect([draft.readsBack(), draft.file.text]).toEqual([true, draft.file.text]);
        // A line break inside a paragraph never ends one.
        if (!draft.typed().includes("\\")) expect(draft.file.text).not.toMatch(/\\\n(\n|$)/);
        // Nothing typed is lost or written twice.
        const added = draft.file.text.replace(/Added (above|below)\.|&#x20;/g, "");
        const expected = DOCUMENT.match(LETTERS)!.length + (draft.typed().match(LETTERS)?.length ?? 0);
        expect(added.match(LETTERS)?.length).toBe(expected);
      }),
      { seed: 0x4c41_5454, numRuns: 150 },
    );
  }, 120_000);
});
