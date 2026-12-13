import { defineContract, type LiveModelProvider } from '@emdash/wire/rpc';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitContract } from './contract';

/** The checkout mutations, each with a valid input. */
const checkoutMutations = {
  stage: { paths: ['src/index.ts'] },
  unstage: { paths: ['src/index.ts'] },
  stageAll: {},
  unstageAll: {},
  revert: { paths: ['src/index.ts'] },
  revertAll: {},
  commit: { message: 'Add index' },
} as const;

type CheckoutMutation = keyof typeof checkoutMutations;

const checkoutModelContract = defineContract({ model: gitContract.checkout.model });

const checkout = { checkout: { root: { kind: 'posix' }, segments: ['repo'] } } as const;

/** A host whose git is still working: a slow commit hook, or a fetch ahead in the lane. */
function busyHost() {
  const started = vi.fn();
  const model: LiveModelProvider<typeof checkoutModelContract.model> = {
    kind: 'liveModelProvider',
    contract: checkoutModelContract.model,
    resolveState: () => null,
    runMutation: () =>
      new Promise<never>(() => {
        started();
      }),
  };
  const wire = createTestWire(checkoutModelContract, { model });
  return { wire, started };
}

function mutate(client: ReturnType<typeof busyHost>['wire']['client'], name: CheckoutMutation) {
  const invoke = client.model.mutate as (name: string, envelope: unknown) => Promise<unknown>;
  return invoke(name, { key: checkout, input: checkoutMutations[name] });
}

describe('git checkout call deadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(Object.keys(checkoutMutations) as CheckoutMutation[])(
    '%s waits for git work that outlasts the default call deadline',
    async (name) => {
      const host = busyHost();
      try {
        let outcome: unknown = 'pending';
        void mutate(host.wire.client, name).then(
          (value) => (outcome = value),
          (error: unknown) => (outcome = error)
        );

        await vi.advanceTimersByTimeAsync(10 * 60_000);

        expect(host.started).toHaveBeenCalledOnce();
        expect(outcome).toBe('pending');
      } finally {
        await host.wire.dispose();
      }
    }
  );

  it('still reports a lost host connection as a transport failure', async () => {
    const host = busyHost();
    try {
      const pending = mutate(host.wire.client, 'commit').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(60_000);

      host.wire.pair.disconnect();

      expect(await pending).toMatchObject({
        code: 'DISCONNECTED',
        message: 'Wire transport disconnected',
      });
    } finally {
      await host.wire.dispose();
    }
  });
});
