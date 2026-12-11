import { StringDecoder } from 'node:string_decoder';
import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from '@emdash/shared/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROBE_FAST_INTERVAL_MS,
  PROBE_STEADY_INTERVAL_MS,
  URL_SETTLE_MS,
  wireTerminalUrlDetector,
  type DetectedPreviewUrl,
  type PreviewSourceClosed,
  type TerminalOutputSource,
} from './url-detector';

function fakePty(): TerminalOutputSource & {
  emitData(data: string): void;
  emitExit(): void;
} {
  const dataHandlers: Array<(data: string) => void> = [];
  const exitHandlers: Array<() => void> = [];

  return {
    onData: (handler) => dataHandlers.push(handler),
    onExit: (handler) => exitHandlers.push(handler),
    emitData(data) {
      for (const handler of dataHandlers) handler(data);
    },
    emitExit() {
      for (const handler of exitHandlers) handler();
    },
  };
}

describe('wireTerminalUrlDetector', () => {
  it('reports each localhost URL once with normalized host and path details', () => {
    const pty = fakePty();
    const detected: DetectedPreviewUrl[] = [];
    const closed: PreviewSourceClosed[] = [];

    wireTerminalUrlDetector({
      pty,
      probeLocalPorts: false,
      onDetected: (server) => {
        detected.push(server);
      },
      onSourceClosed: (event) => {
        closed.push(event);
      },
    });

    pty.emitData(
      '\x1b[32mready\x1b[0m http://localhost:3000/app?tab=1#top and http://0.0.0.0:5173/\n'
    );
    pty.emitData('duplicate http://localhost:3000/ignored\n');
    pty.emitData('later https://127.0.0.1:8443/admin and http://[::1]:4173/ipv6\n');
    pty.emitExit();

    expect(detected).toEqual([
      {
        protocol: 'http:',
        host: 'localhost',
        port: 3000,
        urlPath: '/app?tab=1#top',
      },
      {
        protocol: 'http:',
        host: '127.0.0.1',
        port: 5173,
        urlPath: '/',
      },
      {
        protocol: 'https:',
        host: '127.0.0.1',
        port: 8443,
        urlPath: '/admin',
      },
      {
        protocol: 'http:',
        host: '::1',
        port: 4173,
        urlPath: '/ipv6',
      },
    ]);
    expect(closed).toEqual([{ reason: 'pty-exit' }]);
  });

  it('accepts expanded IPv6 loopback but rejects other IPv6 addresses', () => {
    const pty = fakePty();
    const detected: DetectedPreviewUrl[] = [];

    wireTerminalUrlDetector({
      pty,
      probeLocalPorts: false,
      onDetected: (server) => {
        detected.push(server);
      },
    });

    pty.emitData('loopback http://[0:0:0:0:0:0:0:1]:5173/\n');
    pty.emitData('not loopback http://[2001:db8::1]:5173/\n');

    expect(detected).toEqual([
      {
        protocol: 'http:',
        host: '::1',
        port: 5173,
        urlPath: '/',
      },
    ]);
  });

  it('probes IPv6 loopback without URL brackets', async () => {
    const pty = fakePty();
    const probes: Array<{ host: string; port: number }> = [];

    const stop = wireTerminalUrlDetector({
      pty,
      portProbe: async (host, port) => {
        probes.push({ host, port });
        return true;
      },
      onDetected: () => {},
    });

    pty.emitData('ready http://[::1]:5173/\n');
    await vi.waitFor(() => expect(probes).toEqual([{ host: '::1', port: 5173 }]));
    stop();
  });

  it('trims unmatched trailing parentheses from detected preview URLs', () => {
    const pty = fakePty();
    const detected: DetectedPreviewUrl[] = [];

    wireTerminalUrlDetector({
      pty,
      probeLocalPorts: false,
      onDetected: (server) => {
        detected.push(server);
      },
    });

    pty.emitData('Local: (http://localhost:3000/)\n');
    pty.emitData('Balanced path: http://localhost:3001/foo(bar)\n');
    pty.emitData('Extra closing path: http://localhost:3002/foo(bar))\n');

    expect(detected).toEqual([
      {
        protocol: 'http:',
        host: 'localhost',
        port: 3000,
        urlPath: '/',
      },
      {
        protocol: 'http:',
        host: 'localhost',
        port: 3001,
        urlPath: '/foo(bar)',
      },
      {
        protocol: 'http:',
        host: 'localhost',
        port: 3002,
        urlPath: '/foo(bar)',
      },
    ]);
  });
});

describe('URLs split across output chunks', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function detectorHarness() {
    const pty = fakePty();
    const detected: DetectedPreviewUrl[] = [];
    const stop = wireTerminalUrlDetector({
      pty,
      probeLocalPorts: false,
      onDetected: (server) => {
        detected.push(server);
      },
    });
    return { pty, detected, stop };
  }

  const vite = (port: number) =>
    `  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m${port}\x1b[22m/\x1b[39m\n`;
  const link = (end: string) =>
    `\x1b]8;;http://localhost:9000/hidden${end}http://localhost:5173/app\x1b]8;;${end}\n`;
  const inlineColors: [string, string, string][] = [
    ['cyan port', 'Local: http://localhost:\x1b[36m5173\x1b[0m/\n', '5173/'],
    [
      'compound SGR',
      '  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[0m:   \x1b[36mhttp://localhost:\x1b[1;36m5173\x1b[0;36m/app/\x1b[0m\n',
      '5173/app/',
    ],
    [
      'nested chalk',
      'Local: \x1b[36mhttp://localhost:\x1b[1m\x1b[33m5173\x1b[39m\x1b[22m/app\x1b[39m\n',
      '5173/app',
    ],
    ['bold colon', 'Local: \x1b[36mhttp://localhost\x1b[1m:5173\x1b[22m/\x1b[39m\n', '5173/'],
    [
      'separate host and port colors',
      'Local: \x1b[36mhttp://localhost\x1b[39m:\x1b[32m5173\x1b[39m/\n',
      '5173/',
    ],
    [
      'full reset after bold port',
      'Local: http://localhost:\x1b[1m5173\x1b[0m/app/\n',
      '5173/app/',
    ],
    [
      'styled path',
      'Local: \x1b[36mhttp://localhost:3000/\x1b[1mapp\x1b[22m/docs\x1b[39m\n',
      '3000/app/docs',
    ],
    [
      'underlined origin and dim path',
      'Local: \x1b[4mhttp://localhost:3000\x1b[24m\x1b[2m/api\x1b[22m\n',
      '3000/api',
    ],
  ];
  describe.each([
    ...inlineColors,
    ...inlineColors.map(([name, banner, address]) => [
      `${name} with charset after each reset`,
      banner.replace(/\x1b\[(?:0(?:;\d+)*|22|24|39)?m/g, '$&\x1b(B'),
      address,
    ]),
    // Raw tmux PTY reads, including the bytes outside the URL.
    [
      'captured local Vite',
      '\x1b[1;10r\x1b[1;1H\x1b[2;10r\x1b[9S\x1b[1;1H\x1b[K\r\n' +
        '  \x1b[32m\x1b[1mVITE\x1b(B\x1b[m\x1b[32m v7.3.8\x1b[39m  \x1b[2mready in \x1b(B\x1b[m\x1b[1m202\x1b(B\x1b[m ms' +
        '\x1b[1;11r\x1b[4;1H  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b(B\x1b[m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b(B\x1b[m\x1b[36m/app/\r\n\x1b(B\x1b[m',
      '5173/app/',
    ],
    [
      'captured remote Vite',
      '  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b(B\x1b[m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b(B\x1b[m\x1b[36m/app/\r\n' +
        '\x1b[39m\x1b[2m  \x1b[32m➜\x1b[39m  \x1b[1mNetwork\x1b(B\x1b[m\x1b[2m: use \x1b(B\x1b[m\x1b[1m--host\x1b(B\x1b[m\x1b[2m to expose\r\n' +
        '\x1b(B\x1b[m\x1b[32m\x1b[2m  ➜\x1b[39m  press \x1b(B\x1b[m\x1b[1mh + enter\x1b(B\x1b[m\x1b[2m to show help\r\n\x1b(B\x1b[m',
      '5173/app/',
    ],
    ['OSC 8 (ST)', link('\x1b\\'), '5173/app'],
    ['OSC 8 (BEL)', link('\x07'), '5173/app'],
    // Reconstructed color-on banners from the frameworks' output formats, not live captures.
    ['Vite', vite(5173), '5173/'],
    [
      'Next.js',
      '  \x1b[35m\x1b[1m▲ Next.js 15.1.0\x1b[22m\x1b[39m\n  - Local:        http://localhost:3000\n',
      '3000/',
    ],
    ['Astro', '  \x1b[32m┃\x1b[39m Local    \x1b[36mhttp://localhost:4321/\x1b[39m\n', '4321/'],
    [
      'webpack-dev-server',
      '<i> [webpack-dev-server] Loopback: \x1b[36mhttp://localhost:8080/\x1b[39m\n',
      '8080/',
    ],
    [
      'Nuxt / listhen',
      '  \x1b[32m➜\x1b[39m Local:    \x1b[36m\x1b[4mhttp://localhost:\x1b[1m3000\x1b[22m/\x1b[24m\x1b[39m\n',
      '3000/',
    ],
    ['Remix (Vite)', vite(5173), '5173/'],
    ['ng serve', vite(4200), '4200/'],
  ])('%s', (_name, banner, address) => {
    function check(chunks: string[]) {
      const { pty, detected, stop } = detectorHarness();
      for (const chunk of chunks) pty.emitData(chunk);
      const url = new URL(`http://localhost:${address}`);
      const expected = [
        {
          protocol: url.protocol,
          host: url.hostname,
          port: Number(url.port),
          urlPath: url.pathname,
        },
      ];
      expect(detected).toEqual(expected);
      vi.runAllTimers();
      stop();
      expect(detected).toEqual(expected);
    }

    it('reports exactly the visible URL unsplit', () => check([banner]));
    it('reports exactly the visible URL at every byte split', () => {
      const bytes = Buffer.from(banner);
      for (let i = 0; i <= bytes.length; i++) {
        const decoder = new StringDecoder('utf8');
        check([decoder.write(bytes.subarray(0, i)), decoder.end(bytes.subarray(i))]);
      }
    });
  });

  it.each([22, 24])('joins the captured tmux port reads %i ms apart', (gap) => {
    const { pty, detected } = detectorHarness();
    pty.emitData('\x1b[36mhttp://localhost:\x1b[1m30\x1b(B\x1b[m');
    vi.advanceTimersByTime(gap);
    expect(detected).toEqual([]);
    pty.emitData('\x1b[36m\x1b[1m00\x1b(B\x1b[m\x1b[36m/app/\r\n\x1b(B\x1b[m');
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/app/' },
    ]);
    vi.runAllTimers();
    expect(detected).toHaveLength(1);
  });

  // Raw tmux 3.4 reads. tmux positions every line it draws, so the cursor column is known, and it
  // puts the cursor back on the exact cell where the pane's output stopped after drawing elsewhere.
  const url5173 = { protocol: 'http:', host: 'localhost', port: 5173, urlPath: '/app/' };
  const statusLine =
    '\x1b[30m\x1b[42m\x1b[24;1H[0] 0:node*                        "vm" 12:34 11-Dec-26\x1b(B\x1b[m';
  const tmuxReturns: [string, string][] = [
    ['a status line redraw', `\x1b[?25l${statusLine}\x1b[?12l\x1b[?25h\x1b[4;31H`],
    ['a redraw while the pane hides its cursor', `${statusLine}\x1b[4;31H`],
    ['a redraw that only changes rows first', `\x1b[?25l\x1b[24d${statusLine}\x1b[?25h\x1b[4;31H`],
    ['synchronized output', `\x1b[?2026h\x1b[?25l${statusLine}\x1b[?25h\x1b[4;31H\x1b[?2026l`],
    ['a cursor shape', `\x1b[?25l${statusLine}\x1b[?25h\x1b[5 q\x1b[4;31H`],
    ['a cursor colour', `\x1b[?25l${statusLine}\x1b[?25h\x1b[4;31H\x1b]12;rgb:80/00/00\x07`],
  ];

  it.each(tmuxReturns)('continues a URL around %s', (_case, redraw) => {
    for (const reads of [
      ['\x1b[4;1H  Local:   http://localhost:51', redraw, '73/app/\r\n'],
      [`\x1b[4;1H  Local:   http://localhost:51${redraw}73/app/\r\n`],
    ]) {
      const { pty, detected, stop } = detectorHarness();
      for (const read of reads) {
        pty.emitData(read);
        vi.advanceTimersByTime(10);
      }
      expect(detected).toEqual([url5173]);
      vi.runAllTimers();
      expect(detected).toEqual([url5173]);
      stop();
    }
  });

  it('continues a URL cut before its port', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData('\x1b[4;1H  Local:   http://localhost');
    pty.emitData(`\x1b[?25l${statusLine}\x1b[?25h\x1b[4;28H`);
    pty.emitData(':5173/app/\r\n');
    expect(detected).toEqual([url5173]);
  });

  it('continues a URL in a full pane, where tmux scrolls before printing the rest', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData('\x1b[1;5r\x1b[5;1H  - Local:   http://localhost:500');
    vi.advanceTimersByTime(30);
    pty.emitData('\x1b[1;5r\x1b[5;1H\n\x1b[4;34H5/app/\r\n\x1b[K\x1b[1;6r\x1b[5;1H');
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 5005, urlPath: '/app/' },
    ]);
  });

  it('continues a URL in a pane that is not the active one', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData(
      '\x1b[H  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b(B\x1b[m:   \x1b[36mhttp://localhost:' +
        '\x1b[1m5000\x1b(B\x1b[m\x1b[36m/\x1b[60C\x1b(B\x1b[m'
    );
    vi.advanceTimersByTime(10);
    pty.emitData('\x1b[37G\x1b[36mapp/\x1b[56C\x1b(B\x1b[m');
    vi.runAllTimers();
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 5000, urlPath: '/app/' },
    ]);
  });

  it.each([
    [
      'a new window',
      '\x1b[?25l\x1b[H\x1b[K\r\n\x1b[K\x1b[30m\x1b[42m\r\n[0] 0:bash- 1:bash*\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[1;1H',
      'dev@box:~/app$ ',
    ],
    [
      'another pane',
      '\x1b[?25l\x1b[40C│\x1b[2;81H│\x1b(B\x1b[m\x1b[30m\x1b[42m\r\n[0] 0:bash*\x1b(B\x1b[m\x1b[?25h\x1b[24;82H',
      '[api] GET /health 200 3ms\x1b[25;82H',
    ],
  ])('does not continue a URL with text the cursor moves to after %s', (_case, redraw, after) => {
    const { pty, detected } = detectorHarness();
    pty.emitData('\x1b[3;1H  - Local:   http://localhost:5000/app/');
    vi.advanceTimersByTime(9);
    pty.emitData(redraw);
    vi.advanceTimersByTime(4);
    pty.emitData(after);
    vi.runAllTimers();
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 5000, urlPath: '/app/' },
    ]);
  });

  it('does not continue a URL with a spinner drawn right after it', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData('\x1b[24;82H  ➜  Local:   http://localhost:9000/app/\x1b[H');
    vi.advanceTimersByTime(10);
    pty.emitData('\x1b[24;122H⠼ Starting dev server\x1b[K');
    vi.runAllTimers();
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 9000, urlPath: '/app/' },
    ]);
  });

  it('reports a URL the cursor jumps away from by the hold limit, without text from elsewhere', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData('\x1b[3;1Hhttp://localhost:5173/\x1b[5;1HCompiling...');
    expect(detected).toEqual([]);
    vi.advanceTimersByTime(2 * URL_SETTLE_MS);
    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 5173, urlPath: '/' }]);
    vi.runAllTimers();
    expect(detected).toHaveLength(1);
  });

  // Other output drawn on another row, at the column right after the URL: tmux and GNU screen
  // with stacked panes, and vim's ruler.
  it.each([
    [
      'a stacked tmux pane',
      [
        '\x1b[19;1H  - Local:   http://localhost:5048/app/',
        '\x1b[1;19r\x1b[19;1H\n\x1b[K\x1b[1;40r\x1b[19;1H',
        '\x1b[28;40H0\x1b[19;1H',
      ],
      { port: 5048, urlPath: '/app/' },
    ],
    [
      'a stacked tmux pane printing digits',
      [
        '\x1b[19;1H   - Local:        http://localhost:3000',
        '\x1b[1;19r\x1b[19;1H\n\x1b[K\x1b[1;40r\x1b[19;1H',
        '\x1b[28;41H1\x1b[19;1H',
        '\x1b[28;42H2\x1b[19;1H',
      ],
      { port: 3000, urlPath: '/' },
    ],
    [
      'a GNU screen region',
      ['\x1b[16;1H   - Local:        http://localhost:3015', '\x1b[21;41H0\x1b[16;41H'],
      { port: 3015, urlPath: '/' },
    ],
    [
      "vim's ruler",
      [
        '\x1b[?25l\x1b[1;23r\x1b[23;1H\r\n\x1b[1;24r\x1b[23;1Hsee http://localhost:8135/r/35' +
          '\x1b[24;31H\x1b[K\x1b[24;31H14,1\x1b[11C7%\x1b[1;1H\x1b[?25h',
      ],
      { port: 8135, urlPath: '/r/35' },
    ],
  ])('does not continue a URL with text drawn on another row by %s', (_case, reads, url) => {
    const { pty, detected } = detectorHarness();
    for (const read of reads) {
      pty.emitData(read);
      vi.advanceTimersByTime(5);
    }
    vi.runAllTimers();
    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', ...url }]);
  });

  it('continues a URL whose cursor return was cut across reads', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData(
      '\x1b[4;1H  Local:   http://localhost:51\x1b[?25l\x1b[24;1H[0] 0:node*\x1b[?25h\x1b[4;3'
    );
    pty.emitData('1H73/app/\r\n');
    expect(detected).toEqual([url5173]);
  });

  it('gives a URL drawn while the cursor is away its own time to complete', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData('\x1b[3;1HLocal: http://localhost:5173/\x1b[10;1HOther: ');
    vi.advanceTimersByTime(90);
    pty.emitData('http://localhost:3');
    vi.advanceTimersByTime(90);
    pty.emitData('0');
    vi.advanceTimersByTime(30);
    pty.emitData('00/\r\n');
    vi.runAllTimers();
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 5173, urlPath: '/' },
      { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' },
    ]);
  });

  it('stops reporting when disposed by onDetected while the cursor comes back', () => {
    const pty = fakePty();
    const detected: DetectedPreviewUrl[] = [];
    const stop = wireTerminalUrlDetector({
      pty,
      probeLocalPorts: false,
      onDetected: (server) => {
        detected.push(server);
        stop();
      },
    });
    pty.emitData(
      '\x1b[3;1Hhttp://localhost:51\x1b[24;1Hhttp://localhost:4000/ \x1b[3;20H73/' +
        '\x1b[5;1Hhttp://localhost:6\x1b[24;1Hhttp://localhost:7000/ \x1b[5;19H'
    );
    vi.runAllTimers();
    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 4000, urlPath: '/' }]);
  });

  it('reports a URL drawn by a full tmux redraw', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData(
      '\x1b[?25l\x1b[H  Local:   http://localhost:5173/app/\x1b[K\r\n\x1b[K\r\n' +
        '\x1b[30m\x1b[42m\r\n[0] 0:node*\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[2;1H'
    );
    expect(detected).toEqual([url5173]);
  });

  it.each(['\x1b[?25h', '\x1b[?2026l', '\x1b[2 q'])(
    'ends a URL at %j once more text follows',
    (control) => {
      const { pty, detected } = detectorHarness();
      pty.emitData(`http://localhost:5173/${control}`);
      pty.emitData('Compiling...\n');
      expect(detected).toEqual([
        { protocol: 'http:', host: 'localhost', port: 5173, urlPath: '/' },
      ]);
    }
  );

  it('keeps a spinner that hides the cursor across reads in line', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData('\x1b[?25l⠋ starting\r\x1b[K  Local:   http://localhost:30');
    vi.advanceTimersByTime(10);
    pty.emitData('00/\r\n');
    pty.emitData('\x1b[?25h');
    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' }]);
  });

  it.each([
    '\x1b(B',
    '\x1b(0',
    '\x1b)0',
    '\x1b*A',
    '\x1b+B',
    '\x1b /~',
    '\x1b=',
    '\x1b>',
    '\x0e',
    '\x0f',
  ])('keeps %j transparent even one byte per read', (control) => {
    const { pty, detected } = detectorHarness();
    pty.emitData('http://localhost:30');
    for (const byte of control) pty.emitData(byte);
    pty.emitData('00/app/\n');
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/app/' },
    ]);
  });

  it('never scans OSC payload, even across idle, overflow and a split string terminator', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData('\x1b]8;;http://localhost:9000/hidden');
    vi.advanceTimersByTime(200);
    pty.emitData('x'.repeat(5000) + 'http://localhost:9999/private\x1b');
    vi.advanceTimersByTime(200);
    expect(detected).toEqual([]);
    pty.emitData('\\http://localhost:5173/app\x1b]8;;\x1b\\Ready');
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 5173, urlPath: '/app' },
    ]);
  });

  it('does not report a phantom port when a colored URL is split inside an escape', () => {
    const { pty, detected } = detectorHarness();

    pty.emitData('  ➜  Local:   http://localhost:\x1b[1');
    pty.emitData('m5173\x1b[22m');
    pty.emitData('/app/\x1b[39m');
    vi.advanceTimersByTime(1_000);

    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 5173, urlPath: '/app/' },
    ]);
  });

  it('keeps inline styling in a split scheme or host transparent', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData('ht\x1b[1mtp://local\x1b[36m');
    pty.emitData('host:3000/app\x1b[0m');
    vi.advanceTimersByTime(URL_SETTLE_MS - 1);
    expect(detected).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/app' },
    ]);
  });

  it('does not report a partial port or path', () => {
    const { pty, detected } = detectorHarness();

    pty.emitData('ready http://localhost:30');
    pty.emitData('00/ap');
    pty.emitData('p\n');
    vi.advanceTimersByTime(1_000);

    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/app' },
    ]);
  });

  it('does not report a host whose port has not arrived yet', () => {
    const { pty, detected } = detectorHarness();

    pty.emitData('ready http://127.0.0.1');
    pty.emitData(':8000/ done\n');
    vi.advanceTimersByTime(1_000);

    expect(detected).toEqual([{ protocol: 'http:', host: '127.0.0.1', port: 8000, urlPath: '/' }]);
  });

  it('reports a URL at the end of the output once the output goes idle', () => {
    const { pty, detected } = detectorHarness();

    pty.emitData('ready http://localhost:30');
    vi.advanceTimersByTime(URL_SETTLE_MS - 1);
    pty.emitData('00/');
    vi.advanceTimersByTime(URL_SETTLE_MS - 1);
    expect(detected).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' }]);
  });

  it('does not keep Node alive just to settle a URL', () => {
    const timer = vi.spyOn(globalThis, 'setTimeout');
    try {
      const { pty } = detectorHarness();
      pty.emitData('http://localhost:3000/');
      expect(timer.mock.lastCall?.[1]).toBe(URL_SETTLE_MS);
      expect(timer.mock.results.at(-1)?.value.hasRef()).toBe(false);
    } finally {
      timer.mockRestore();
    }
  });

  it.each(['.', '\x1b[0m'])('reports within 200 ms even with continuous %j output', (progress) => {
    const { pty, detected } = detectorHarness();
    pty.emitData('http://localhost:30');
    for (const chunk of ['00/', progress, progress]) {
      vi.advanceTimersByTime(50);
      pty.emitData(chunk);
    }
    vi.advanceTimersByTime(50);
    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' }]);
  });

  it('does not turn a split invalid port into a preview', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData('http://localhost:9000');
    pty.emitData('0\n');
    vi.advanceTimersByTime(200);
    expect(detected).toEqual([]);
  });

  it.each(['/\r', '/\x1b[2K', '/\x1b[5;1H', '/\x1b]0;title\x07', '/\x1b7', '/\x1b8', '/\x1bM'])(
    'reports immediately at %j without fusing subsequent text into the URL',
    (ending) => {
      const { pty, detected } = detectorHarness();
      pty.emitData(`http://localhost:5173${ending}`);
      const expected = [{ protocol: 'http:', host: 'localhost', port: 5173, urlPath: '/' }];
      expect(detected).toEqual(expected);
      pty.emitData('Compiling...\n');
      vi.advanceTimersByTime(200);
      expect(detected).toEqual(expected);
    }
  );

  // More than the detector keeps between chunks (4096 characters).
  const buildOutput = 'built assets/chunk-0123456789.js\n'.repeat(160);

  it('reports a URL held back at the end of a chunk when the next chunk overflows the buffer', () => {
    const { pty, detected } = detectorHarness();

    pty.emitData('ready http://localhost:3000/');
    pty.emitData(`\n${buildOutput}`);

    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' }]);
    vi.advanceTimersByTime(URL_SETTLE_MS);
    expect(detected).toHaveLength(1);
  });

  it('reports a URL followed by more output than the buffer holds in the same chunk', () => {
    const { pty, detected } = detectorHarness();

    pty.emitData(`ready http://localhost:3000/\n${buildOutput}`);

    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' }]);
  });

  it.each([
    ['/', '.'],
    ['', 'x'],
  ])('reports a pending URL ending in %j before %j output evicts it', (path, fill) => {
    const { pty, detected } = detectorHarness();
    pty.emitData(`http://localhost:3000${path}`);
    pty.emitData(fill.repeat(5000));
    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' }]);
  });

  it('keeps waiting when a trim cuts only the text before a split URL', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData(`${'x'.repeat(5000)} http://localhost:30`);
    pty.emitData('00/app\n');
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/app' },
    ]);
  });

  it.each(['stop', 'exit'])('drops a pending URL on %s', (action) => {
    const { pty, detected, stop } = detectorHarness();

    pty.emitData('ready http://localhost:3000/');
    if (action === 'exit') pty.emitExit();
    else stop();
    expect(detected).toEqual([]);
    stop();
    pty.emitData('ignored http://localhost:5173/\n');
    vi.advanceTimersByTime(200);
    expect(detected).toEqual([]);
  });

  it('does not continue reporting or start probes if disposed by onDetected', () => {
    const pty = fakePty();
    const portProbe = vi.fn(async () => true);
    const onDetected = vi.fn(() => stop());
    const stop: () => void = wireTerminalUrlDetector({ pty, portProbe, onDetected });
    pty.emitData('http://localhost:3000/ http://localhost:5173/\n');
    vi.advanceTimersByTime(200);
    expect(onDetected).toHaveBeenCalledTimes(1);
    expect(portProbe).not.toHaveBeenCalled();
  });
});

describe('cursor tracking cost', () => {
  // Times the same read shape at N and 8N: linear work grows about 8x, quadratic about 64x.
  it.each([
    ['cursor hides', (size: number) => '\x1b[?25l.'.repeat(size / 7)],
    ['one long private mode', (size: number) => `\x1b[?${'25;'.repeat(size / 3)}h`],
    [
      'cursor moves after a URL',
      (size: number) => `\r\nhttp://localhost:3000${'\x1b[5;5Hx'.repeat(size / 7)}`,
    ],
    ['cursor moves after plain text', (size: number) => `\r\n${'x\x1b[5;5H'.repeat(size / 7)}`],
    [
      'cursor moves after a run of schemes',
      (size: number) =>
        `\x1b[1;1H${`${'http:'.repeat(51)}!${'\x1b[C'.repeat(128)}`.repeat(Math.ceil(size / 640))}`,
    ],
  ])(
    'reads %s in linear time',
    (_shape, read) => {
      const growth = measureGrowth(
        (size) => {
          const pty = fakePty();
          const stop = wireTerminalUrlDetector({
            pty,
            probeLocalPorts: false,
            onDetected: () => {},
          });
          pty.emitData(read(size));
          stop();
        },
        { size: 7_000 }
      );
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );
});

describe('adaptive probe cadence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function probeHarness(responses: boolean[]) {
    const pty = fakePty();
    const closed: PreviewSourceClosed[] = [];
    const probeTimes: number[] = [];
    const start = Date.now();

    const stop = wireTerminalUrlDetector({
      pty,
      portProbe: async () => {
        probeTimes.push(Date.now() - start);
        return responses.length > 0 ? responses.shift()! : true;
      },
      onDetected: () => {},
      onSourceClosed: (event) => {
        closed.push(event);
      },
    });

    pty.emitData('ready http://localhost:3000/\n');
    return { pty, closed, probeTimes, stop };
  }

  it('probes at the fast cadence until the first success, then relaxes to steady-state', async () => {
    // Server still starting: one failed probe, then up.
    const { probeTimes, closed, stop } = probeHarness([false, true, true, true]);

    await vi.advanceTimersByTimeAsync(PROBE_FAST_INTERVAL_MS);
    expect(probeTimes).toEqual([0, PROBE_FAST_INTERVAL_MS]);

    // After the first success, nothing fires for the rest of the steady interval…
    await vi.advanceTimersByTimeAsync(PROBE_STEADY_INTERVAL_MS - 1);
    expect(probeTimes).toHaveLength(2);

    // …then the steady-state probe lands.
    await vi.advanceTimersByTimeAsync(1);
    expect(probeTimes).toEqual([
      0,
      PROBE_FAST_INTERVAL_MS,
      PROBE_FAST_INTERVAL_MS + PROBE_STEADY_INTERVAL_MS,
    ]);
    expect(closed).toEqual([]);
    stop();
  });

  it('a server that is up immediately is confirmed by the instant first probe', async () => {
    const { probeTimes, stop } = probeHarness([true, true]);

    await vi.advanceTimersByTimeAsync(0);
    expect(probeTimes).toEqual([0]);

    await vi.advanceTimersByTimeAsync(PROBE_STEADY_INTERVAL_MS);
    expect(probeTimes).toEqual([0, PROBE_STEADY_INTERVAL_MS]);
    stop();
  });

  it('snaps back to the fast cadence on a failure so the closing failure lands ~1 s later', async () => {
    // Healthy at 0 and 15 s, dies before 30 s: fail at 30 s, closing fail at 31 s.
    const { probeTimes, closed, stop } = probeHarness([true, true, false, false]);

    await vi.advanceTimersByTimeAsync(2 * PROBE_STEADY_INTERVAL_MS + PROBE_FAST_INTERVAL_MS);
    expect(probeTimes).toEqual([
      0,
      PROBE_STEADY_INTERVAL_MS,
      2 * PROBE_STEADY_INTERVAL_MS,
      2 * PROBE_STEADY_INTERVAL_MS + PROBE_FAST_INTERVAL_MS,
    ]);
    expect(closed).toEqual([
      {
        reason: 'local-probe-failed',
        server: { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' },
      },
    ]);
    stop();
  });

  it('recovers to the steady cadence after a transient single failure', async () => {
    const { probeTimes, closed, stop } = probeHarness([true, false, true, true]);

    await vi.advanceTimersByTimeAsync(PROBE_STEADY_INTERVAL_MS + PROBE_FAST_INTERVAL_MS);
    expect(probeTimes).toEqual([
      0,
      PROBE_STEADY_INTERVAL_MS,
      PROBE_STEADY_INTERVAL_MS + PROBE_FAST_INTERVAL_MS,
    ]);

    await vi.advanceTimersByTimeAsync(PROBE_STEADY_INTERVAL_MS);
    expect(probeTimes).toHaveLength(4);
    expect(probeTimes[3]).toBe(
      PROBE_STEADY_INTERVAL_MS + PROBE_FAST_INTERVAL_MS + PROBE_STEADY_INTERVAL_MS
    );
    expect(closed).toEqual([]);
    stop();
  });

  it('does not re-detect a closed URL from retained output', async () => {
    const pty = fakePty();
    const detected: DetectedPreviewUrl[] = [];
    const closed: PreviewSourceClosed[] = [];
    const stop = wireTerminalUrlDetector({
      pty,
      portProbe: async () => false,
      onDetected: (server) => {
        detected.push(server);
      },
      onSourceClosed: (event) => {
        closed.push(event);
      },
    });

    pty.emitData('ready http://localhost:3000/\n');
    await vi.advanceTimersByTimeAsync(PROBE_FAST_INTERVAL_MS);
    expect(detected).toHaveLength(1);
    expect(closed).toEqual([
      {
        reason: 'local-probe-failed',
        server: { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' },
      },
    ]);

    pty.emitData('$ ');
    expect(detected).toHaveLength(1);

    pty.emitData('ready http://localhost:3000/\n');
    expect(detected).toHaveLength(2);
    stop();
  });

  it('does not clear a newer pending match when pruning a failed probe', async () => {
    const pty = fakePty();
    const onDetected = vi.fn<(server: DetectedPreviewUrl) => void>();
    const stop = wireTerminalUrlDetector({ pty, portProbe: async () => false, onDetected });
    pty.emitData('http://localhost:3000/\n');
    await vi.advanceTimersByTimeAsync(PROBE_FAST_INTERVAL_MS - 1);
    pty.emitData('http://localhost:51');
    await vi.advanceTimersByTimeAsync(1);
    pty.emitData('73/app\n');
    expect(onDetected.mock.calls.map(([url]) => url.port)).toEqual([3000, 5173]);
    stop();
  });

  it('stops probing on pty exit', async () => {
    const { pty, probeTimes, closed } = probeHarness([true, true, true]);

    await vi.advanceTimersByTimeAsync(PROBE_STEADY_INTERVAL_MS);
    expect(probeTimes).toHaveLength(2);

    pty.emitExit();
    await vi.advanceTimersByTimeAsync(10 * PROBE_STEADY_INTERVAL_MS);
    expect(probeTimes).toHaveLength(2);
    expect(closed).toEqual([{ reason: 'pty-exit' }]);
  });
});
