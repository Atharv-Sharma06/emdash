import { ok, type Result } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineContract, liveModel, liveState, mutation, procedure } from '../api/define';
import { WireError } from '../api/protocol';
import { expose } from '../state/bridge/expose';
import { remote } from '../state/bridge/remote';
import { cell } from '../state/core';
import { createTestWire } from '../testing';
import { forwardController } from './forward';

const contract = defineContract({
  /** Host work with no fixed bound, e.g. `git worktree add` on a large repository. */
  unbounded: procedure({ input: z.string(), output: z.string(), callTimeoutMs: 0 }),
  quick: procedure({ input: z.string(), output: z.string() }),
});

/** Handlers that settle only when the test finishes them, by input. */
function slowHandlers() {
  const finishers = new Map<string, () => void>();
  const settleLater = (input: string) =>
    new Promise<string>((resolve) => {
      finishers.set(input, () => resolve(`done ${input}`));
    });
  return {
    impl: { unbounded: settleLater, quick: settleLater },
    finish: (input: string) => finishers.get(input)?.(),
  };
}

async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true)
  );
  await vi.advanceTimersByTimeAsync(ms);
  return settled;
}

describe('procedure call deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('replaces the connection default with the procedure deadline', async () => {
    const handlers = slowHandlers();
    const wire = createTestWire(contract, handlers.impl);
    try {
      const unbounded = wire.client.unbounded('a');
      const quick = wire.client.quick('b').catch((error: unknown) => error);

      expect(await settledWithin(unbounded, 10 * 60_000)).toBe(false);
      expect(await quick).toMatchObject({ code: 'TIMEOUT' });

      handlers.finish('a');
      await expect(unbounded).resolves.toBe('done a');
    } finally {
      await wire.dispose();
    }
  });

  it('lets a per-call timeout override the procedure deadline', async () => {
    const wire = createTestWire(contract, slowHandlers().impl);
    try {
      const call = wire.client.unbounded('a', { timeoutMs: 5_000 }).catch((error) => error);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await call).toMatchObject({ code: 'TIMEOUT' });
    } finally {
      await wire.dispose();
    }
  });

  it('still rejects a call without a deadline when the transport disconnects', async () => {
    const wire = createTestWire(contract, slowHandlers().impl);
    try {
      const call = wire.client.unbounded('a').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);

      wire.pair.disconnect();

      const error = await call;
      expect(error).toBeInstanceOf(WireError);
      expect(error).toMatchObject({ code: 'DISCONNECTED' });
    } finally {
      await wire.dispose();
    }
  });

  it('keeps the procedure deadline across a forwarding hop', async () => {
    const handlers = slowHandlers();
    const worker = createTestWire(contract, handlers.impl);
    const server = createTestWire(contract, forwardController(contract, worker.client));
    try {
      const unbounded = server.client.unbounded('a');
      // The caller waits; the server's hop to the worker keeps its own 30s default.
      const quick = server.client.quick('b', { timeoutMs: 0 }).catch((error) => error);

      expect(await settledWithin(unbounded, 10 * 60_000)).toBe(false);
      expect(await quick).toMatchObject({ code: 'TIMEOUT' });

      handlers.finish('a');
      await expect(unbounded).resolves.toBe('done a');
    } finally {
      await server.dispose();
      await worker.dispose();
    }
  });
});

const modelContract = defineContract({
  model: liveModel({
    key: z.string(),
    states: { count: liveState({ data: z.number() }) },
    mutations: {
      /** Host work with no fixed bound, e.g. a `git commit` that runs a slow hook. */
      unbounded: mutation({
        input: z.object({}),
        data: z.string(),
        error: z.never(),
        callTimeoutMs: 0,
      }),
      quick: mutation({ input: z.object({}), data: z.string(), error: z.never() }),
    },
  }),
});

/** A model whose mutations settle only when the test finishes them, by key. */
function slowModel() {
  const finishers = new Map<string, () => void>();
  const settleLater = ({ key }: { key: string }) =>
    new Promise<Result<string, never>>((resolve) => {
      finishers.set(key, () => resolve(ok(`done ${key}`)));
    });
  return {
    impl: {
      model: expose(
        modelContract.model,
        { count: cell(0) },
        { mutations: { unbounded: settleLater, quick: settleLater } }
      ),
    },
    finish: (key: string) => finishers.get(key)?.(),
  };
}

describe('live-model mutation call deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('replaces the connection default with the mutation deadline', async () => {
    const model = slowModel();
    const wire = createTestWire(modelContract, model.impl);
    try {
      const unbounded = wire.client.model.mutate('unbounded', { key: 'a', input: {} });
      const quick = wire.client.model
        .mutate('quick', { key: 'b', input: {} })
        .catch((error: unknown) => error);

      expect(await settledWithin(unbounded, 10 * 60_000)).toBe(false);
      expect(await quick).toMatchObject({ code: 'TIMEOUT' });

      model.finish('a');
      await expect(unbounded).resolves.toMatchObject({ success: true, data: { data: 'done a' } });
    } finally {
      await wire.dispose();
    }
  });

  it('lets a per-call timeout override the mutation deadline', async () => {
    const wire = createTestWire(modelContract, slowModel().impl);
    try {
      const call = wire.client.model
        .mutate('unbounded', { key: 'a', input: {} }, { timeoutMs: 5_000 })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await call).toMatchObject({ code: 'TIMEOUT' });
    } finally {
      await wire.dispose();
    }
  });

  it('applies the mutation deadline to calls made through a remote model', async () => {
    const model = slowModel();
    const wire = createTestWire(modelContract, model.impl);
    const scope = createScope();
    try {
      const member = remote(modelContract.model, wire.client.model, { scope })('a');
      const unbounded = member.mutations.unbounded({});

      expect(await settledWithin(unbounded, 10 * 60_000)).toBe(false);

      model.finish('a');
      await expect(unbounded).resolves.toMatchObject({
        result: { success: true, data: { data: 'done a' } },
      });
    } finally {
      await scope.dispose();
      await wire.dispose();
    }
  });

  it('keeps the mutation deadline across a forwarding hop', async () => {
    const model = slowModel();
    const worker = createTestWire(modelContract, model.impl);
    const server = createTestWire(modelContract, forwardController(modelContract, worker.client));
    try {
      const unbounded = server.client.model.mutate('unbounded', { key: 'a', input: {} });
      // The caller waits; the server's hop to the worker keeps its own 30s default.
      const quick = server.client.model
        .mutate('quick', { key: 'b', input: {} }, { timeoutMs: 0 })
        .catch((error: unknown) => error);

      expect(await settledWithin(unbounded, 10 * 60_000)).toBe(false);
      expect(await quick).toMatchObject({ code: 'TIMEOUT' });

      model.finish('a');
      await expect(unbounded).resolves.toMatchObject({ success: true, data: { data: 'done a' } });
    } finally {
      await server.dispose();
      await worker.dispose();
    }
  });
});
