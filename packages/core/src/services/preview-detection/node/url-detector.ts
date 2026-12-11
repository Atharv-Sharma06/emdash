import net from 'node:net';
import { recordSpawn } from '@emdash/shared/perf';
import { normalizeTerminalHttpUrl } from '#services/preview-detection/api';

/**
 * Adaptive probe cadence: fast (1 s) until the port first responds — a
 * just-detected server may still be starting — and again after any failure so
 * the second, closing failure lands within ~1 s. Steady-state (15 s) while
 * the server stays up, cutting probe cost 60 → 4 probes/minute per URL.
 */
export const PROBE_FAST_INTERVAL_MS = 1_000;
export const PROBE_STEADY_INTERVAL_MS = 15_000;
const PROBE_TIMEOUT_MS = 500;
const PROBE_FAILURES_TO_CLOSE = 2;
/**
 * A URL can arrive split across PTY reads (`http://localhost:30` + `00/`), and its prefix already
 * matches URL_PATTERN with a wrong port or path. A URL only grows by non-whitespace characters,
 * so wait for a terminator or an idle interval, but never let progress output renew the hold
 * beyond two intervals from the first match.
 */
export const URL_SETTLE_MS = 100;
const URL_PATTERN =
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[[0-9a-f:]+\])(?::\d{2,5})?(?:\/[^\s\x1b]*)?/gi;
const MAX_BUFFER = 4096;
/**
 * tmux redraws its status line, another pane or a scrolled pane by moving the cursor away and
 * then back to the exact cell where the pane's output stopped, so such a redraw can land between
 * two halves of a URL. Hold a URL the cursor jumps away from, put what is drawn elsewhere aside,
 * and continue the URL only if the cursor comes back to the cell right after it. Only absolute
 * cursor positioning makes that cell known, so plain terminal output is never held this way.
 */
// The end of a URL that may still be cut, from its scheme name on: a cut inside `://`, the host
// or the port is held too.
const URL_AT_END = /^https?(?::\/{0,2}(?:[\w.[\]:-]*(?:\/[^\s\x1b]*)?)?)?$/i;
const URL_AT_END_WINDOW = 256;
// What the rest of a URL can start with; anything else (a spinner, a box line) is other output.
const URL_CONTINUATION = /^[\w\-.~:/?#[\]@!$&'()*+,;=%]/;

export type PreviewServerProtocol = 'http:' | 'https:';
export type DirectPreviewServerHost = 'localhost' | '127.0.0.1' | '::1';

export type DetectedPreviewUrl = {
  protocol: PreviewServerProtocol;
  host: DirectPreviewServerHost;
  port: number;
  urlPath: string;
};

export type PreviewSourceClosed =
  | { reason: 'pty-exit' }
  | { reason: 'local-probe-failed'; server: DetectedPreviewUrl };

export type TerminalOutputSource = {
  onData(handler: (data: string) => void): void;
  onExit(handler: () => void): void;
};

export type TerminalPortProbe = (host: string, port: number) => Promise<boolean>;

export function wireTerminalUrlDetector({
  pty,
  probeLocalPorts = true,
  portProbe = isPortOpen,
  onDetected,
  onSourceClosed,
}: {
  pty: TerminalOutputSource;
  probeLocalPorts?: boolean;
  portProbe?: TerminalPortProbe;
  onDetected: (server: DetectedPreviewUrl) => void | Promise<void>;
  onSourceClosed?: (event: PreviewSourceClosed) => void | Promise<void>;
}): () => void {
  let buffer = '';
  // The end of `buffer`, kept apart so checking it never copies the whole buffer.
  let recent = '';
  let stopped = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let pending: { start: number; deadline: number } | undefined;
  const terminal: TerminalStream = { tail: '' };
  // Output while the cursor is away from the end of a URL, and the cell it must come back to. The
  // row is cleared when the screen scrolls in a way the stream cannot follow.
  let away: { row?: number; column: number; drawn: string; deadline: number } | undefined;
  // A control that does not move the cursor ends a URL only once more text follows it.
  let held = false;
  // Right after the cursor came back, controls that do not move it never end the URL, and text
  // continues it only if it starts like the rest of a URL.
  let resumed = false;
  const detected = new Map<string, DetectedPreviewUrl>();
  const stopProbes = new Map<string, () => void>();

  const stop = () => {
    stopped = true;
    buffer = '';
    recent = '';
    pending = undefined;
    away = undefined;
    terminal.tail = '';
    clearTimeout(settleTimer);
    for (const stopProbe of stopProbes.values()) stopProbe();
    stopProbes.clear();
  };

  pty.onExit(() => {
    if (stopped) return;
    stop();
    void onSourceClosed?.({ reason: 'pty-exit' });
  });

  const report = (parsed: DetectedPreviewUrl) => {
    const key = detectedKey(parsed);
    detected.set(key, parsed);
    void onDetected(parsed);
    if (stopped || !probeLocalPorts) return;

    stopProbes.set(
      key,
      startProbe(parsed, portProbe, () => {
        stopProbes.delete(key);
        detected.delete(key);
        // Drop old detections, but keep a newer URL that's still being assembled.
        buffer = pending ? buffer.slice(pending.start) : '';
        recent = buffer.slice(-URL_AT_END_WINDOW);
        if (pending) pending.start = 0;
        void onSourceClosed?.({ reason: 'local-probe-failed', server: parsed });
      })
    );
  };

  // Only hold matches whose start survives the upcoming trim.
  const scan = (flush: boolean, trim = 0) => {
    const settledEnd = flush ? buffer.length : lastWhitespaceIndex(buffer);
    for (const match of buffer.matchAll(URL_PATTERN)) {
      const parsed = parsePreviewUrl(match[0]);
      if (!parsed || detected.has(detectedKey(parsed))) continue;

      if (match.index >= trim && match.index + match[0].length > settledEnd) {
        pending = {
          start: match.index - trim,
          deadline:
            pending?.start === match.index
              ? pending.deadline
              : performance.now() + 2 * URL_SETTLE_MS,
        };
        return;
      }

      report(parsed);
      if (stopped) return;
    }
    pending = undefined;
  };

  // The cursor is back right after the URL: what it drew elsewhere is complete on its own.
  const comeBack = (drawn: string) => {
    away = undefined;
    resumed = true;
    for (const match of drawn.matchAll(URL_PATTERN)) {
      const parsed = parsePreviewUrl(match[0]);
      if (!parsed || detected.has(detectedKey(parsed))) continue;

      report(parsed);
      if (stopped) return;
    }
  };

  const append = (text: string) => {
    buffer += text;
    recent = (recent + text).slice(-URL_AT_END_WINDOW);
  };

  // The cursor did not come back in time, so the URL ended where the cursor left it.
  const stayAway = () => {
    if (!away) return;
    const drawn = away.drawn;
    away = undefined;
    append(` ${drawn}`);
  };

  const schedule = () => {
    clearTimeout(settleTimer);
    const deadline = Math.min(pending?.deadline ?? Infinity, away?.deadline ?? Infinity);
    if (deadline === Infinity) return;
    const delay = Math.min(URL_SETTLE_MS, deadline - performance.now());
    if (delay <= 0) settle();
    else {
      settleTimer = setTimeout(settle, delay);
      settleTimer.unref?.();
    }
  };

  const settle = () => {
    resumed = false;
    if (!away) {
      scan(true);
      return;
    }
    // The held URL ends here; a URL drawn meanwhile still gets its own time to complete.
    stayAway();
    scan(false);
    schedule();
  };

  const onText = (text: string) => {
    if (stopped) return;
    if (away) {
      away.drawn += text;
      if (away.drawn.length > MAX_BUFFER) stayAway();
      return;
    }
    if (held || (resumed && !URL_CONTINUATION.test(text))) append(' ');
    held = false;
    resumed = false;
    append(text);
  };

  const onControl = (output: string, kind: ControlKind, before: CursorCell) => {
    if (stopped) return;
    if (away) {
      away.drawn += output;
      if (
        (kind === 'jump' || kind === 'return') &&
        away.row !== undefined &&
        terminal.row === away.row &&
        terminal.column === away.column
      ) {
        comeBack(away.drawn);
      } else if (away.drawn.length > MAX_BUFFER) stayAway();
      return;
    }
    if (kind === 'invisible') return;
    if (kind === 'hold' || kind === 'break') {
      if (resumed) return;
      if (kind === 'hold') held = true;
      else append(output);
      return;
    }
    resumed = false;
    held = false;
    if (
      kind === 'jump' &&
      before.row !== undefined &&
      before.column !== undefined &&
      endsWithUrl(recent)
    ) {
      away = {
        row: before.row,
        column: before.column,
        drawn: '',
        deadline: performance.now() + 2 * URL_SETTLE_MS,
      };
      return;
    }
    append(output);
  };

  // Keep the held URL's row on the line it moved to, or forget it when that is unknown.
  const onScroll = (top: number | undefined, bottom: number | undefined, lines: number) => {
    if (away?.row === undefined) return;
    if (top === undefined || bottom === undefined || Number.isNaN(lines)) away.row = undefined;
    else if (away.row >= top && away.row <= bottom) {
      const row = away.row + lines;
      away.row = row >= top && row <= bottom ? row : undefined;
    }
  };

  pty.onData((chunk) => {
    if (stopped) return;
    readTerminal(chunk, terminal, onText, onControl, onScroll);
    if (stopped) return;

    if (away && away.deadline <= performance.now()) stayAway();
    const trim = Math.max(0, buffer.length - MAX_BUFFER);
    scan(false, trim);
    buffer = buffer.slice(trim);
    schedule();
  });

  return stop;
}

function endsWithUrl(recent: string): boolean {
  const token = recent.slice(lastWhitespaceIndex(recent) + 1);
  const start = token.toLowerCase().lastIndexOf('http');
  return start >= 0 && URL_AT_END.test(token.slice(start));
}

function lastWhitespaceIndex(value: string): number {
  for (let index = value.length - 1; index >= 0; index--) {
    if (/\s/.test(value[index]!)) return index;
  }
  return -1;
}

// Match an OSC through its first BEL/ST *or end of input*: even repeated unterminated OSCs
// take one pass. Across reads keep only the introducer (and any half of ST), never the payload.
const TERMINAL_CONTROL = new RegExp(
  [
    /(?:\x1b\]|\x9d).*?(\x07|\x1b\\|\x9c|$)/.source,
    /(?:\x1b\[|\x9b)[0-?]*[ -/]*([@-~]|$)/.source,
    /\x1b[ -/]+([0-~]|$)/.source, // Intermediate-byte escapes, including charset designations.
    /(\x1b[=>]|[\x0e\x0f])|\x1b[78M]|\x1b$|\r/.source, // Keypad/shift vs. cursor controls.
  ].join('|'),
  'gs'
);

/**
 * How a control affects the line of text a URL is printed on:
 * - invisible: no effect (colours, charsets, keypad modes);
 * - hold: changes no cell and does not move the cursor (cursor visibility or shape, synchronized
 *   output); it ends a URL only once more text follows;
 * - break: ends the line where the cursor is (erases, titles, cursor save);
 * - return: moves the cursor in a way that never leaves a URL to come back (CR, restore, reverse
 *   index);
 * - jump: a cursor movement that can leave a URL to draw elsewhere and come back.
 */
type ControlKind = 'invisible' | 'hold' | 'break' | 'return' | 'jump';

/**
 * The read state of one terminal stream: an incomplete control, and what is known of the cursor
 * and the scroll region. Unknown values stay undefined until absolute positioning sets them.
 */
type TerminalStream = {
  tail: string;
  row?: number;
  column?: number;
  saved?: CursorCell;
  top?: number;
  bottom?: number;
};
type CursorCell = { row?: number; column?: number };

const CSI_PARTS = /^(?:\x1b\[|\x9b)([0-?]*)([ -/]*)([@-~])$/;
// Private modes that switch or clear the screen, or move the cursor home.
const SCREEN_MODES = new Set(['3', '6', '47', '1047', '1048', '1049']);
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
// Longest incomplete CSI kept across reads; a longer one loses its parameters.
const MAX_CSI_TAIL = 32;
const UNKNOWN_CELL: CursorCell = {};

export function stripTerminalControls(value: string, stream?: { tail: string }): string {
  let output = '';
  const append = (text: string) => {
    output += text;
  };
  readTerminal(value, stream, append, append, () => {});
  return output;
}

function readTerminal(
  value: string,
  stream: TerminalStream | undefined,
  onText: (text: string) => void,
  onControl: (output: string, kind: ControlKind, before: CursorCell) => void,
  onScroll: (top: number | undefined, bottom: number | undefined, lines: number) => void
): void {
  const boundary = stream ? ' ' : '';
  const text = stream ? stream.tail + value : value.replace(/\r/g, '');
  if (stream) stream.tail = '';
  let last = 0;
  const print = (printed: string) => {
    if (stream) advance(stream, printed, onScroll);
    onText(printed);
  };
  for (const match of text.matchAll(TERMINAL_CONTROL)) {
    if (match.index > last) print(text.slice(last, match.index));
    last = match.index + match[0].length;
    const [control, oscEnd, csiFinal, designationFinal, keypadOrShift] = match;
    if (oscEnd === '') {
      if (!stream) {
        print(control);
        continue;
      }
      stream.tail = control.endsWith('\x1b') ? '\x1b]\x1b' : '\x1b]';
      onControl(boundary, 'break', UNKNOWN_CELL);
      continue;
    }
    if (csiFinal === '' || designationFinal === '' || control === '\x1b') {
      if (!stream) {
        print(control);
        continue;
      }
      // A designation needs only ESC and one intermediate to resume at the next byte.
      if (csiFinal !== '') stream.tail = control.slice(0, 2);
      else if (control.length <= MAX_CSI_TAIL) stream.tail = control;
      else {
        // Its parameters are dropped, so its effect on the cursor is unknown.
        stream.tail = '\x1b[';
        stream.row = undefined;
        stream.column = undefined;
      }
      continue;
    }
    if (csiFinal === 'm' || designationFinal || keypadOrShift) {
      onControl('', 'invisible', UNKNOWN_CELL);
      continue;
    }
    if (!stream) {
      onControl(boundary, 'break', UNKNOWN_CELL);
      continue;
    }
    const before = { row: stream.row, column: stream.column };
    const kind = moveCursor(stream, control, csiFinal, onScroll);
    onControl(boundary, kind, before);
  }
  if (last < text.length) print(text.slice(last));
}

function moveCursor(
  stream: TerminalStream,
  control: string,
  csiFinal: string | undefined,
  onScroll: (top: number | undefined, bottom: number | undefined, lines: number) => void
): ControlKind {
  const { row, column } = stream;
  if (control === '\r') {
    stream.column = 1;
    return 'return';
  }
  if (control === '\x1b7') {
    stream.saved = { row, column };
    return 'break';
  }
  if (control === '\x1b8') {
    stream.row = stream.saved?.row;
    stream.column = stream.saved?.column;
    return 'return';
  }
  if (control === '\x1bM') {
    // Reverse index: up one row, or scroll the region down at its top.
    if (row === undefined) return 'return';
    if (row === stream.top) onScroll(stream.top, stream.bottom, 1);
    else stream.row = Math.max(1, row - 1);
    return 'return';
  }
  if (csiFinal === undefined) return 'break';

  const [, params = '', intermediates = ''] = CSI_PARTS.exec(control) ?? [];
  if (intermediates === ' ' && csiFinal === 'q') return 'hold';
  if (params.startsWith('?')) {
    const modes = params.slice(1).split(';');
    return (csiFinal === 'h' || csiFinal === 'l') && !modes.some((mode) => SCREEN_MODES.has(mode))
      ? 'hold'
      : 'break';
  }
  if (intermediates || !/^[\d;]*$/.test(params)) return 'break';

  const [first = '', second = ''] = params.split(';');
  const count = Number(first) || 1;
  switch (csiFinal) {
    case 'A':
    case 'F':
      stream.row = row === undefined ? undefined : up(stream, row, count);
      if (csiFinal === 'F') stream.column = 1;
      return 'jump';
    case 'B':
    case 'e':
    case 'E':
      stream.row = row === undefined ? undefined : down(stream, row, count);
      if (csiFinal === 'E') stream.column = 1;
      return 'jump';
    case 'C':
    case 'a':
      stream.column = column === undefined ? undefined : column + count;
      return 'jump';
    case 'D':
      stream.column = column === undefined ? undefined : Math.max(1, column - count);
      return 'jump';
    case 'G':
    case '`':
      stream.column = count;
      return 'jump';
    case 'd':
      stream.row = count;
      return 'jump';
    case 'H':
    case 'f':
      stream.row = count;
      stream.column = Number(second) || 1;
      return 'jump';
    case 'r':
      // The scroll region; setting it moves the cursor home.
      stream.top = count;
      stream.bottom = Number(second) || undefined;
      stream.row = 1;
      stream.column = 1;
      return 'jump';
    case 's':
      stream.saved = { row, column };
      return 'break';
    case 'u':
      stream.row = stream.saved?.row;
      stream.column = stream.saved?.column;
      return 'return';
    case 'S':
    case 'T':
    case 'L':
    case 'M':
      // Scrolls or inserts lines in a way this stream does not follow.
      onScroll(undefined, undefined, Number.NaN);
      return 'break';
    case 'I':
    case 'Z':
      stream.column = undefined;
      return 'break';
    default:
      return 'break';
  }
}

// Cursor up/down stop at the scroll region's margin when they start inside it.
function up(stream: TerminalStream, row: number, count: number): number {
  const top = stream.top !== undefined && row >= stream.top ? stream.top : 1;
  return Math.max(top, row - count);
}

function down(stream: TerminalStream, row: number, count: number): number {
  const bottom = stream.bottom !== undefined && row <= stream.bottom ? stream.bottom : Infinity;
  return Math.min(bottom, row + count);
}

function advance(
  stream: TerminalStream,
  text: string,
  onScroll: (top: number | undefined, bottom: number | undefined, lines: number) => void
): void {
  if (PRINTABLE_ASCII.test(text)) {
    if (stream.column !== undefined) stream.column += text.length;
    return;
  }
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '\n' || char === '\v' || char === '\f') {
      // Line feed: down one row, or scroll the region up at its bottom.
      if (stream.row === undefined) continue;
      if (stream.row === stream.bottom) onScroll(stream.top, stream.bottom, -1);
      else {
        // Without a known bottom margin, a line feed at the last row scrolls unseen.
        if (stream.bottom === undefined) onScroll(undefined, undefined, Number.NaN);
        stream.row += 1;
      }
      continue;
    }
    if (stream.column === undefined) continue;
    if (char === '\t') stream.column = Math.floor((stream.column - 1) / 8 + 1) * 8 + 1;
    else if (char === '\b') stream.column = Math.max(1, stream.column - 1);
    else if (code >= 0x20) {
      const width = cellWidth(code, char);
      stream.column = width === undefined ? undefined : stream.column + width;
    }
  }
}

// Wide emoji in the otherwise narrow dingbat arrows.
const WIDE_DINGBATS = new Set([0x2795, 0x2796, 0x2797, 0x27b0, 0x27bf]);

// Combining marks and format characters, whose width terminals handle differently.
const ZERO_WIDTH = /[\p{Mn}\p{Me}\p{Cf}]/u;

/**
 * Cells a code point takes, or undefined where terminals may disagree (most emoji and symbols).
 * Only used to find the column a URL ends at; an unknown width just turns rejoining off.
 */
function cellWidth(code: number, char: string): number | undefined {
  if (code < 0x7f) return 1;
  if (code < 0xa0) return 0;
  if (code >= 0x300 && ZERO_WIDTH.test(char)) return undefined;
  if (code < 0x1100) return 1;
  // Punctuation, arrows, maths, box drawing and shapes such as ▲, ┃ and ➜.
  if ((code >= 0x2010 && code <= 0x22ff) || (code >= 0x2400 && code <= 0x25fc)) return 1;
  if (code >= 0x2794 && code <= 0x27bf) return WIDE_DINGBATS.has(code) ? 2 : 1;
  if (
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) {
    return 2;
  }
  return undefined;
}

function parsePreviewUrl(raw: string): DetectedPreviewUrl | null {
  try {
    const url = new URL(normalizeTerminalHttpUrl(raw));
    const protocol = url.protocol === 'https:' ? 'https:' : 'http:';
    const host = normalizeHost(url.hostname);
    if (!host) return null;
    const port = Number(url.port) || (protocol === 'https:' ? 443 : 80);
    const urlPath = `${url.pathname || '/'}${url.search}${url.hash}`;
    return { protocol, host, port, urlPath };
  } catch {
    return null;
  }
}

function normalizeHost(host: string): DirectPreviewServerHost | null {
  if (host === 'localhost') return 'localhost';
  if (host === '127.0.0.1' || host === '0.0.0.0') return '127.0.0.1';
  if (host === '[::1]') return '::1';
  return null;
}

function detectedKey(server: DetectedPreviewUrl): string {
  return `${server.protocol}:${server.port}`;
}

function isPortOpen(host: string, port: number): Promise<boolean> {
  recordSpawn('probe');
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function startProbe(
  server: DetectedPreviewUrl,
  portProbe: TerminalPortProbe,
  onClosed: () => void
): () => void {
  let stopped = false;
  let consecutiveFailures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = async () => {
    if (stopped) return;
    const open = await portProbe(server.host, server.port);
    if (stopped) return;
    if (open) {
      consecutiveFailures = 0;
    } else {
      consecutiveFailures++;
      if (consecutiveFailures >= PROBE_FAILURES_TO_CLOSE) {
        stopped = true;
        onClosed();
        return;
      }
    }
    timer = setTimeout(
      () => {
        void tick();
      },
      open ? PROBE_STEADY_INTERVAL_MS : PROBE_FAST_INTERVAL_MS
    );
  };

  timer = setTimeout(() => {
    void tick();
  }, 0);

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
