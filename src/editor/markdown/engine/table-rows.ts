export type TableRows = { cells: { from: number; to: number }[] }[];

/** The table's source rows (header, delimiter, body…) with each cell's content range, block-relative. */
export function tableRows(source: string, rowCount: number): TableRows | null {
  const lines: { from: number; text: string }[] = [];
  let from = 0;
  for (const text of source.split("\n")) {
    lines.push({ from, text });
    from += text.length + 1;
  }
  // The table is the block's last rows; a layout comment may come before it.
  const tableLines = lines.filter((line) => line.text.trim() !== "").slice(-(rowCount + 1));
  if (tableLines.length !== rowCount + 1) return null;
  return tableLines.map(({ from: lineFrom, text }) => {
    const cells: { from: number; to: number }[] = [];
    const leading = /^\s*\|/.exec(text);
    let start = leading ? leading[0].length : 0;
    let index = start;
    while (index <= text.length) {
      const char = text[index];
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char === "|" || index === text.length) {
        const cell = { from: lineFrom + start, to: lineFrom + index };
        if (!(index === text.length && text.slice(start).trim() === "" && cells.length)) cells.push(cell);
        start = index + 1;
      }
      index += 1;
    }
    return { cells };
  });
}
