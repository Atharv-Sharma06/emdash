import { describe, expect, it } from 'vitest';
import type { LiveSnapshot } from '../../api/channel';
import type { LiveClientHandle } from '../../api/client';
import type { AttachOptions } from '../../api/connect';
import { ReplicaState } from './state';

function fakeHandle(initial: LiveSnapshot<{ count: number }>) {
  let current = initial;
  let attachOptions: AttachOptions | undefined;
  const handle: LiveClientHandle<{ count: number }> = {
    topic: 'test',
    snapshot: async () => structuredClone(current),
    attach: async (_push, options) => {
      attachOptions = options;
      return () => {};
    },
    asLiveSource: () => {
      throw new Error('not used');
    },
  };
  return {
    handle,
    setSnapshot(next: LiveSnapshot<{ count: number }>) {
      current = next;
    },
    reattach() {
      attachOptions?.onReattach?.();
    },
  };
}

describe('ReplicaState', () => {
  it('re-anchors upstream cursor translation after a same-generation resync', async () => {
    const upstream = fakeHandle({ generation: 7, sequence: 5, timestamp: 0, data: { count: 5 } });
    const state = new ReplicaState(upstream.handle);
    await state.ready;
    const firstLocal = state.localCursorFor({ generation: 7, sequence: 5 });
    expect(firstLocal.sequence).toBe(0);

    // The upstream moved on while detached; the reattach resync seeds from a later snapshot
    // within the same upstream generation.
    upstream.setSnapshot({ generation: 7, sequence: 10, timestamp: 0, data: { count: 10 } });
    upstream.reattach();
    await state.refresh();

    const local = state.localCursorFor({ generation: 7, sequence: 10 });
    expect(local.generation).not.toBe(firstLocal.generation);
    expect(local.sequence).toBe(0);
    await state.dispose();
  });
});
