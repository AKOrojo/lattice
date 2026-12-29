/**
 * Timed drafting in the visual page, rule 1 of the approved feature: "during a
 * draft, local input only adds at the writing point; the text before and after
 * it stays as it was". Checked on every Markdown the editor publishes, over a
 * random mix of typing, composition, Enter, paste, refused keys, caret moves
 * and collaborator edits, with a fixed seed.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LatticeVisualMarkdownEditor } from "./lattice-visual-editor";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({ ...(await importOriginal<typeof import("@tauri-apps/api/core")>()), invoke }));

afterEach(cleanup);

/** Blocks the serializer would reflow or restyle if it rewrote them. */
const DOCUMENT = "# Notes on *drift*\n\nA paragraph that the author\nwrapped by hand, with **[a link](u)** in it.\n\n* first item\n* second item\n\n```py\nx = 1\n```\n\n| a | b |\n|---|---|\n| c | d |\n\nLast line, 最后一行。\n";
const POINTS = ["by hand", "in it.", "first item", "x = 1", "| c ", "最后一行。", "Notes on"].map((mark) => DOCUMENT.indexOf(mark) + mark.length);

const LETTERS = /[a-z中文好é]/g;
const word = fc.stringMatching(/^[a-z]{1,4}$/);
const action = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("type" as const), text: fc.oneof(word, fc.constantFrom(" ", "中", "文好", "- ", "# ", "**", "*", "|", "`", "[", "\\", "1. ", "> ", ".", "<b>")) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("enter" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("compose" as const), text: fc.constantFrom("中", "文好", "中文") }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("paste" as const), text: fc.constantFrom("pasted", "two\nlines", "\n\n- list\n", "**bold**") }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("refused" as const), how: fc.constantFrom("Backspace", "Delete", "cut", "deleteRange", "selectAll", "bold", "join") }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("caret" as const), at: fc.nat(200) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("collaborator" as const), before: fc.boolean() }) },
);

type Action = typeof action extends fc.Arbitrary<infer Value> ? Value : never;

function run(start: number) {
  const file = { text: DOCUMENT, at: start };
  const violations: string[] = [];
  let typed = "";
  let flush: () => boolean = () => true;
  const publish = (next: string, expected: string) => {
    const head = file.text.slice(0, file.at);
    const tail = file.text.slice(file.at);
    if (expected !== file.text || next.length < file.text.length || !next.startsWith(head) || !next.endsWith(tail)) {
      violations.push(JSON.stringify({ head, tail, next }));
      return false;
    }
    file.text = next;
    file.at = next.length - tail.length;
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
  const key = (name: string) => {
    const event = new KeyboardEvent("keydown", { key: name });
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
      key("Enter");
    } else if (item.kind === "compose") {
      page.dom.dispatchEvent(new CompositionEvent("compositionstart"));
      const from = page.state.selection.from;
      // Marked text first, then the commit replacing it.
      page.dispatch(page.state.tr.insertText("zhong", from).setMeta("composition", 1));
      page.dispatch(page.state.tr.insertText(item.text, from, from + 5).setMeta("composition", 1));
      page.dom.dispatchEvent(new CompositionEvent("compositionend", { data: item.text }));
      typed += item.text;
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
    } else if (item.before) {
      file.text = `Added above.\n\n${file.text}`;
      file.at += "Added above.\n\n".length;
      rerender(view());
    } else {
      file.text = `${file.text}\nAdded below.\n`;
      rerender(view());
    }
  };
  return { file, violations, settle, step, typed: () => typed, editor };
}

describe("drafting in the visual page", () => {
  it("only ever adds at the writing point", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...POINTS), fc.array(action, { minLength: 1, maxLength: 14 }), async (start, actions) => {
        cleanup();
        const draft = run(start);
        await draft.settle();
        for (const item of actions) {
          act(() => draft.step(item));
          // Composition publishes once it has ended.
          await draft.settle();
          if (item.kind === "compose") {
            await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
            await draft.settle();
          }
          expect(draft.violations).toEqual([]);
        }
        // Nothing typed is lost or written twice.
        const added = draft.file.text.replace(/Added (above|below)\./g, "");
        const expected = DOCUMENT.match(LETTERS)!.length + (draft.typed().match(LETTERS)?.length ?? 0);
        expect(added.match(LETTERS)?.length).toBe(expected);
      }),
      { seed: 0x4c41_5454, numRuns: 150 },
    );
  }, 120_000);
});
