import { Terminal } from '@xterm/xterm';
import { describe, expect, it } from 'vitest';
import {
  collectTerminalSearchMatches,
  getNextTerminalSearchIndex,
  type TerminalSearchBufferLike,
  type TerminalSearchBufferLineLike,
  type TerminalSearchMatch,
} from '@core/features/terminals/browser/pty/terminal-search';

class MockBufferLine implements TerminalSearchBufferLineLike {
  constructor(
    private readonly text: string,
    readonly isWrapped: boolean = false
  ) {}

  translateToString(): string {
    return this.text;
  }
}

function makeBuffer(lines: Array<{ text: string; isWrapped?: boolean }>): TerminalSearchBufferLike {
  const bufferLines = lines.map((line) => new MockBufferLine(line.text, line.isWrapped ?? false));
  return {
    length: bufferLines.length,
    getLine: (index: number) => bufferLines[index],
  };
}

async function withTerminal(
  text: string,
  run: (buffer: Terminal['buffer']['active']) => void,
  cols = 80
): Promise<void> {
  const terminal = new Terminal({ cols, rows: 10 });
  try {
    await new Promise<void>((resolve) => terminal.write(text, resolve));
    run(terminal.buffer.active);
  } finally {
    terminal.dispose();
  }
}

function selectedText(
  buffer: Terminal['buffer']['active'],
  cols: number,
  match: TerminalSearchMatch
): string {
  let text = '';
  let row = match.row;
  let start = match.col;
  let remaining = match.length;
  while (remaining > 0) {
    const end = Math.min(cols, start + remaining);
    text += buffer.getLine(row)?.translateToString(false, start, end) ?? '';
    remaining -= end - start;
    row += 1;
    start = 0;
  }
  return text;
}

describe('terminal-search', () => {
  it('finds case-insensitive matches on buffer rows', () => {
    const buffer = makeBuffer([{ text: 'Alpha beta' }, { text: 'beta gamma' }]);

    expect(collectTerminalSearchMatches(buffer, 'BETA')).toEqual<TerminalSearchMatch[]>([
      { row: 0, col: 6, length: 4 },
      { row: 1, col: 0, length: 4 },
    ]);
  });

  it('maps wrapped-line matches back to the physical row and column', () => {
    const buffer = makeBuffer([
      { text: 'Hello ', isWrapped: false },
      { text: 'world', isWrapped: true },
      { text: 'separate line', isWrapped: false },
    ]);

    expect(collectTerminalSearchMatches(buffer, 'world')).toEqual<TerminalSearchMatch[]>([
      { row: 1, col: 0, length: 5 },
    ]);
  });

  it.each([
    ['wide', '修改 hello world', { row: 0, col: 5, length: 5 }],
    ['astral', '🔧 hello world', { row: 0, col: 2, length: 5 }],
    ['zero-width', '́x hello world', { row: 0, col: 3, length: 5 }],
  ])('maps matches to buffer cells after %s characters', async (_kind, text, expected) => {
    await withTerminal(text, (buffer) => {
      const matches = collectTerminalSearchMatches(buffer, 'hello');
      expect(matches).toEqual<TerminalSearchMatch[]>([expected]);
      expect(selectedText(buffer, 80, matches[0]!)).toBe('hello');
    });
  });

  it('sizes matches that contain wide characters in cells', async () => {
    await withTerminal('ab修改cd 修改', (buffer) => {
      const matches = collectTerminalSearchMatches(buffer, 'b修改c');
      expect(matches).toEqual<TerminalSearchMatch[]>([{ row: 0, col: 1, length: 6 }]);
      expect(selectedText(buffer, 80, matches[0]!)).toBe('b修改c');
    });
  });

  it('sizes wrapped matches in cells', async () => {
    await withTerminal(
      '修改修改 hello world',
      (buffer) => {
        const matches = collectTerminalSearchMatches(buffer, 'hello wor');
        expect(matches).toEqual<TerminalSearchMatch[]>([{ row: 0, col: 9, length: 9 }]);
        expect(selectedText(buffer, 12, matches[0]!)).toBe('hello wor');
      },
      12
    );
  });

  it('cycles forward and backward through matches', () => {
    const matches: TerminalSearchMatch[] = [
      { row: 0, col: 1, length: 3 },
      { row: 3, col: 2, length: 3 },
      { row: 7, col: 0, length: 3 },
    ];

    expect(getNextTerminalSearchIndex(matches, null, 'next')).toBe(0);
    expect(getNextTerminalSearchIndex(matches, null, 'prev')).toBe(2);
    expect(getNextTerminalSearchIndex(matches, matches[0], 'next')).toBe(1);
    expect(getNextTerminalSearchIndex(matches, matches[0], 'prev')).toBe(2);
    expect(getNextTerminalSearchIndex(matches, matches[2], 'next')).toBe(0);
  });
});
