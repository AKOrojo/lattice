/**
 * Whether words written at an offset of the file read back at the caret: the
 * caret's block is read again with a letter there. Offsets worked out from the
 * source map only say where neighbouring characters are, not which side of the
 * markup between them new words belong on.
 */
import type { Node as PmNode } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import { openMarkdown } from "./markdown-document";
import type { SourceMap } from "./source-map";

/** A private-use letter: it flanks markup as a letter does, and no text holds it. */
const PROBE = "\uE000";
/** A block is read once per offset tried, so a large one is only searched this far. */
const TRIES = 400;

/**
 * What a block shows, as one entry per character, atom and block edge. Marks and
 * attributes are left out, and so is what Markdown cannot hold: spaces and
 * breaks ending a line, and empty paragraphs.
 */
function outline(nodes: readonly PmNode[]): string {
  const out: string[] = [];
  const visit = (node: PmNode) => {
    if (node.isText) out.push(...node.text!);
    else if (node.isLeaf) out.push(`@${node.type.name}`);
    else {
      const open = `<${node.type.name}`;
      out.push(open);
      node.forEach(visit);
      while (out.at(-1) === " " || out.at(-1) === "@hardBreak") out.pop();
      if (out.at(-1) === "<paragraph") out.pop();
      else out.push(">");
    }
  };
  nodes.forEach(visit);
  return out.join("\u0000");
}

const formats = (node: PmNode | null | undefined) => (node?.marks ?? []).map((mark) => mark.type.name).filter((name) => name !== "latticeSource");

/**
 * The offset, nearest `guess`, where a word reads at `head` and takes no format
 * the text before it lacks. `guess` where the block cannot be read on its own.
 */
export function wordsAt(doc: PmNode, map: SourceMap, head: number, guess: number | null): number | null {
  const $head = doc.resolve(head);
  if (!$head.depth || !$head.parent.content.size) return guess;
  const child = $head.index(0);
  const range = map.blockRange(child);
  if (!range) return guess;
  const bom = map.text.startsWith("\uFEFF") ? 1 : 0;
  const from = range.from - bom;
  const block = map.text.slice(range.from, range.to);
  const read = (text: string) => {
    const opened = openMarkdown(text, doc.type.schema, map.baseline.options);
    return "unavailable" in opened ? null : opened.doc;
  };
  // A block that leans on the rest of the file reads differently alone.
  const alone = read(block);
  if (!alone || outline(alone.children) !== outline([doc.child(child)])) return guess;
  const want = outline([new Transform(doc).insert(head, doc.type.schema.text(PROBE)).doc.child(child)]);
  const allowed = formats($head.nodeBefore);
  const holds = (at: number) => {
    const split = at - from;
    const probed = read(block.slice(0, split) + PROBE + block.slice(split));
    if (!probed || outline(probed.children) !== want) return false;
    let gained = false;
    probed.descendants((node) => {
      if (node.isText && node.text!.includes(PROBE)) gained = formats(node).some((name) => !allowed.includes(name));
    });
    return !gained;
  };
  const to = from + block.length;
  const start = Math.min(to, Math.max(from, guess ?? from));
  let tries = 0;
  for (let step = 0; step <= block.length && tries < TRIES; step += 1) {
    for (const at of step ? [start - step, start + step] : [start]) {
      if (at < from || at > to) continue;
      tries += 1;
      if (holds(at)) return at;
    }
  }
  return guess;
}
