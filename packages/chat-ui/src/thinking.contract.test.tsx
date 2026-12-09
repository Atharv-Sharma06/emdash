import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatContext } from '@/chat-context';
import { createChatView } from '@/chat-view';
import type { ToolNode, TranscriptThinking, TranscriptTurn } from '@/model';
import { createChatState } from '@/state/chat-state';

const nextPaint = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

/** Tracks the 1s timer intervals that are still live (created and not yet cleared). */
function trackSecondIntervals(): Set<number> {
  const live = new Set<number>();
  const originalSet = window.setInterval.bind(window);
  const originalClear = window.clearInterval.bind(window);
  vi.spyOn(window, 'setInterval').mockImplementation(((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    const id = originalSet(handler, timeout, ...args);
    if (timeout === 1000) live.add(id);
    return id;
  }) as typeof window.setInterval);
  vi.spyOn(window, 'clearInterval').mockImplementation(((id?: number) => {
    if (id !== undefined) live.delete(id);
    originalClear(id);
  }) as typeof window.clearInterval);
  return live;
}

function activeTurn(status: TranscriptThinking['status'], startedAt: number): TranscriptTurn {
  const read: Extract<ToolNode, { kind: 'execute-tool-call' }> = {
    kind: 'execute-tool-call',
    id: 'execute-1',
    seq: 0,
    toolCallId: 'tool-execute-1',
    title: 'git status',
    inputSummary: 'Show working tree status',
    command: 'git status',
    outputText: 'On branch main',
    status: 'done',
  };
  const thinking: TranscriptThinking = {
    kind: 'thinking',
    id: 'thinking-1',
    seq: 1,
    segmentId: 'segment-1',
    status,
    text: 'Weighing the next edit after reading the working tree.',
    startedAt,
    ...(status === 'done' ? { durationMs: 3000 } : {}),
  };
  return { id: 'turn-1', seq: 0, initiator: 'agent', items: [read, thinking] };
}

async function mountActiveThinking() {
  const context = createChatContext();
  const state = createChatState(context);
  const startedAt = Date.now();
  state.transcript.activeTurn.set(activeTurn('thinking', startedAt), 'generating');

  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:400px;';
  document.body.appendChild(host);
  const view = createChatView({ context, state, parent: host });

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    view.dispose();
    state.dispose();
    context.dispose();
    host.remove();
  };
  cleanups.push(dispose);

  await nextPaint();
  const header = host.querySelector<HTMLElement>('[data-collapse-id="thinking-1"]');
  if (!header) throw new Error('Thinking header did not render');
  return { dispose, header, startedAt, state };
}

describe('thinking header timer contract', () => {
  it('keeps one elapsed timer while session updates churn the active units', async () => {
    const live = trackSecondIntervals();
    const { dispose, header, state } = await mountActiveThinking();
    expect(live.size).toBe(1);

    for (let i = 0; i < 10; i += 1) {
      state.session.setPermissions([]);
      await nextPaint();
    }

    expect(live.size).toBe(1);
    expect(header.textContent).toContain('Thinking');

    dispose();
    expect(live.size).toBe(0);
  });

  it('clears the elapsed timer when the step finishes', async () => {
    const live = trackSecondIntervals();
    const { startedAt, state } = await mountActiveThinking();

    for (let i = 0; i < 5; i += 1) {
      state.session.setPermissions([]);
      await nextPaint();
    }

    state.transcript.activeTurn.set(activeTurn('done', startedAt), 'generating');
    await nextPaint();

    expect(live.size).toBe(0);
  });

  it('keeps counting while session updates arrive faster than once a second', async () => {
    const { header, state } = await mountActiveThinking();

    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      state.session.setPermissions([]);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await nextPaint();

    const match = /Thinking (\d+)s/.exec(header.textContent ?? '');
    expect(Number(match?.[1] ?? 0)).toBeGreaterThanOrEqual(2);
  });
});
