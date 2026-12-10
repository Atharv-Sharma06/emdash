type CellLike = {
  getChars(): string;
  getWidth(): number;
};

type BufferLineWithCells = {
  length: number;
  getCell(index: number): CellLike | undefined;
};

/** The buffer cells that render one UTF-16 unit of a line's text. */
export type CellSpan = {
  /** 1-based column of the first cell. */
  column: number;
  /** Number of cells. */
  width: number;
};

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/**
 * Maps UTF-16 offsets in `text`, the line's `translateToString()` output, to the cells that
 * render them. xterm emits one string per cell, so a wide (CJK) character is one unit across two
 * cells and an astral character (emoji) is two units in one cell. Lines without cell access map
 * one unit per cell. The map is built on first lookup.
 */
export function cellSpanMapForLine(line: object, text: string): (offset: number) => CellSpan {
  if (!hasCellAccess(line)) return oneCellPerUnit;

  let spanAt: ((offset: number) => CellSpan) | undefined;
  return (offset) => {
    spanAt ??= buildSpanLookup(line, text);
    return spanAt(offset);
  };
}

/** Maps UTF-16 offsets in `text`, the line's `translateToString()` output, to 1-based columns. */
export function columnMapForLine(line: object, text: string): (offset: number) => number {
  const spanAt = cellSpanMapForLine(line, text);
  return (offset) => spanAt(offset).column;
}

function oneCellPerUnit(offset: number): CellSpan {
  return { column: offset + 1, width: 1 };
}

function buildSpanLookup(line: BufferLineWithCells, text: string): (offset: number) => CellSpan {
  // Each printable ASCII character fills one narrow cell, so most rows skip the cell walk.
  if (PRINTABLE_ASCII.test(text)) return oneCellPerUnit;

  // Walk cells like xterm's translateToString: a wide character skips the cell it covers, and
  // any other cell, even a zero-width one (e.g. a combining mark at column 1), is one string.
  const offsetSpans: CellSpan[] = [];
  let cellIndex = 0;
  while (cellIndex < line.length) {
    const cell = line.getCell(cellIndex);
    const span = { column: cellIndex + 1, width: cell?.getWidth() || 1 };
    const chars = cell?.getChars() || ' ';
    for (let i = 0; i < chars.length; i += 1) {
      offsetSpans.push(span);
    }
    cellIndex += span.width;
  }
  return (offset) => offsetSpans[offset] ?? oneCellPerUnit(offset);
}

function hasCellAccess(line: object): line is BufferLineWithCells {
  return (
    'length' in line &&
    'getCell' in line &&
    typeof (line as BufferLineWithCells).length === 'number' &&
    typeof (line as BufferLineWithCells).getCell === 'function'
  );
}
