import { gitContract } from '@emdash/core/runtimes/git/api';
import { describe, expect, it } from 'vitest';
import type { GitRuntimeClient } from '@core/services/runtime-broker/api/clients';
import { createRepoFactsCache } from './repo-facts';

/** A git client whose repository model fails every snapshot, as when the runtime errors. */
function failingGitClient(): GitRuntimeClient {
  const failingState = {
    topic: 'repo-facts-test',
    snapshot: () => Promise.reject(new Error('git runtime unavailable')),
    attach: async () => () => {},
    asLiveSource: () => {
      throw new Error('not used');
    },
  };
  return {
    repository: {
      model: {
        kind: 'liveModelClientHandle',
        def: gitContract.repository.model,
        state: () => failingState,
        mutate: () => {
          throw new Error('not used');
        },
      },
    },
  } as unknown as GitRuntimeClient;
}

describe('createRepoFactsCache', () => {
  it('answers every concurrent reader when the subscription fails', async () => {
    const cache = createRepoFactsCache(
      failingGitClient(),
      { kind: 'path', path: '/repo' } as never,
      true
    );

    const results = await Promise.race([
      Promise.all([cache.get(), cache.get(), cache.get()]),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1_000)),
    ]);

    expect(results).toEqual([null, null, null]);
    await cache.dispose();
  });
});
