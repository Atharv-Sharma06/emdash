import { cellSpanMapForLine, type CellSpan } from './buffer-cell-columns';

export interface TerminalSearchBufferLineLike {
  isWrapped?: boolean;
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

export interface TerminalSearchBufferLike {
  length: number;
  getLine(index: number): TerminalSearchBufferLineLike | undefined;
}

export interface TerminalSearchMatch {
  row: number;
  col: number;
  length: number;
}

interface PhysicalLineSegment {
  row: number;
  startIndex: number;
  textLength: number;
  cellAt: (offset: number) => CellSpan;
}

interface CellPosition {
  segmentIndex: number;
  /** 0-based first cell. */
  start: number;
  /** 0-based cell after the last. */
  end: number;
}

interface LogicalLine {
  text: string;
  segments: PhysicalLineSegment[];
}

function buildLogicalLines(buffer: TerminalSearchBufferLike): LogicalLine[] {
  const logicalLines: LogicalLine[] = [];
  let current: LogicalLine | null = null;

  for (let index = 0; index < buffer.length; index += 1) {
    const line = buffer.getLine(index);
    if (!line) continue;

    const text = line.translateToString(false);
    if (!current || !line.isWrapped) {
      if (current) logicalLines.push(current);
      current = { text: '', segments: [] };
    }

    current.segments.push({
      row: index,
      startIndex: current.text.length,
      textLength: text.length,
      cellAt: cellSpanMapForLine(line, text),
    });
    current.text += text;
  }

  if (current) logicalLines.push(current);

  return logicalLines;
}

function resolveCellPosition(segments: PhysicalLineSegment[], index: number): CellPosition {
  for (let segmentIndex = segments.length - 1; segmentIndex >= 0; segmentIndex -= 1) {
    const segment = segments[segmentIndex];
    if (index >= segment.startIndex) {
      const span = segment.cellAt(index - segment.startIndex);
      return { segmentIndex, start: span.column - 1, end: span.column - 1 + span.width };
    }
  }

  return { segmentIndex: 0, start: 0, end: 0 };
}

function segmentCellCount(segment: PhysicalLineSegment): number {
  if (segment.textLength === 0) return 0;
  const lastSpan = segment.cellAt(segment.textLength - 1);
  return lastSpan.column - 1 + lastSpan.width;
}

/** Maps a match in a logical line's text to the cells `Terminal.select` expects. */
function resolveMatch(
  segments: PhysicalLineSegment[],
  startIndex: number,
  endIndex: number
): TerminalSearchMatch {
  const first = resolveCellPosition(segments, startIndex);
  const last = resolveCellPosition(segments, endIndex - 1);
  let length = last.end - first.start;
  for (let index = first.segmentIndex; index < last.segmentIndex; index += 1) {
    length += segmentCellCount(segments[index]);
  }

  return {
    row: segments[first.segmentIndex]?.row ?? 0,
    col: first.start,
    length,
  };
}

export function collectTerminalSearchMatches(
  buffer: TerminalSearchBufferLike,
  query: string
): TerminalSearchMatch[] {
  if (!query) return [];

  const normalizedQuery = query.toLocaleLowerCase();
  if (!normalizedQuery) return [];

  const matches: TerminalSearchMatch[] = [];
  const logicalLines = buildLogicalLines(buffer);

  for (const logicalLine of logicalLines) {
    const haystack = logicalLine.text.toLocaleLowerCase();
    let fromIndex = 0;

    while (fromIndex <= haystack.length - normalizedQuery.length) {
      const matchIndex = haystack.indexOf(normalizedQuery, fromIndex);
      if (matchIndex === -1) break;

      matches.push(
        resolveMatch(logicalLine.segments, matchIndex, matchIndex + normalizedQuery.length)
      );

      fromIndex = matchIndex + Math.max(1, normalizedQuery.length);
    }
  }

  return matches;
}

function compareMatchPosition(left: TerminalSearchMatch, right: TerminalSearchMatch): number {
  if (left.row !== right.row) return left.row - right.row;
  if (left.col !== right.col) return left.col - right.col;
  return left.length - right.length;
}

function findExactCurrentMatchIndex(
  matches: TerminalSearchMatch[],
  currentMatch: TerminalSearchMatch | null
): number {
  if (!currentMatch) return -1;

  return matches.findIndex(
    (candidate) =>
      candidate.row === currentMatch.row &&
      candidate.col === currentMatch.col &&
      candidate.length === currentMatch.length
  );
}

export function getNextTerminalSearchIndex(
  matches: TerminalSearchMatch[],
  currentMatch: TerminalSearchMatch | null,
  direction: 'next' | 'prev'
): number {
  if (matches.length === 0) return -1;

  const currentMatchIndex = findExactCurrentMatchIndex(matches, currentMatch);
  if (currentMatchIndex === -1 && currentMatch) {
    if (direction === 'prev') {
      for (let index = matches.length - 1; index >= 0; index -= 1) {
        if (compareMatchPosition(matches[index], currentMatch) < 0) {
          return index;
        }
      }
      return matches.length - 1;
    }

    const nextIndex = matches.findIndex(
      (candidate) => compareMatchPosition(candidate, currentMatch) > 0
    );
    return nextIndex === -1 ? 0 : nextIndex;
  }

  if (currentMatchIndex === -1) {
    return direction === 'prev' ? matches.length - 1 : 0;
  }

  if (direction === 'prev') {
    return currentMatchIndex === 0 ? matches.length - 1 : currentMatchIndex - 1;
  }

  return currentMatchIndex === matches.length - 1 ? 0 : currentMatchIndex + 1;
}
