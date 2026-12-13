import type { PullRequestRepositoryClient } from '@emdash/plugins/pull-requests/types';
import { ok } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { systemClock } from '@emdash/shared/scheduling';
import { createStubLogger } from '@emdash/shared/testing';
import { forwardController, type ContractClient } from '@emdash/wire/rpc';
import { snapshot } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pullRequestsContract, type GitPlatformAuthContract } from '../api';
import type { PullRequestEngine } from './engine';
import { PullRequestService } from './pull-request-service';
import { PullRequestStore, pullRequestSqliteStore } from './store';
import { createPullRequestsWireController } from './wire-controller';

const repositoryUrl = 'https://github.com/emdash/emdash';
/** A default history pass on GitHub reads up to 12 pages (300 PRs, 25 per page). */
const HISTORY_PAGES = 12;
/** A slow page: 12 of them take 36 s, longer than the default 30 s call deadline. */
const PAGE_MS = 3_000;
const scopes: Scope[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) await scope.dispose();
  vi.useRealTimers();
});

/**
 * The path of a manual history refresh: the renderer calls main over Wire, main forwards the
 * call to the pull-requests worker over a second Wire connection, and the worker's service
 * reads the history page by page. The pages carry no PRs: only the time the pass takes
 * matters here.
 */
async function harness() {
  const scope = createScope();
  scopes.push(scope);
  const handle = await pullRequestSqliteStore.openTemp();
  scope.add(() => handle.close());
  const store = new PullRequestStore(handle);
  store.registerRepository(repositoryUrl);
  const fetchHistoryPage = vi.fn<PullRequestRepositoryClient['fetchHistoryPage']>(
    async (cursor, signal) => {
      await systemClock.sleep(PAGE_MS, { signal });
      const page = Number(cursor ?? 0) + 1;
      return ok({
        data: {
          prs: [],
          pageInfo: { hasNextPage: page < HISTORY_PAGES, endCursor: String(page) },
        },
        fetchedAt: Date.now(),
      });
    }
  );
  const engine = {
    openRepository: async () =>
      ok({ identity: 'github.com:account', repositoryUrl, fetchHistoryPage }),
  };
  const service = new PullRequestService({
    scope,
    store,
    logger: createStubLogger().logger,
    githubAuth: {} as ContractClient<GitPlatformAuthContract>,
    engine: engine as unknown as PullRequestEngine,
  });
  const state = service.observeRepository(repositoryUrl, scope);
  const worker = createTestWire(
    pullRequestsContract,
    createPullRequestsWireController(service, scope)
  );
  const main = createTestWire(
    pullRequestsContract,
    forwardController(pullRequestsContract, worker.client)
  );
  scope.add(() => worker.dispose());
  scope.add(() => main.dispose());
  return { client: main.client, fetchHistoryPage, store, state: () => snapshot(state).value };
}

describe('createPullRequestsWireController', () => {
  it('finishes a manual history refresh that outlasts the default call deadline', async () => {
    const h = await harness();
    const refresh = h.client.refreshHistory({ repositoryUrl }).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(HISTORY_PAGES * PAGE_MS);

    expect(await refresh).toEqual(ok());
    expect(h.fetchHistoryPage).toHaveBeenCalledTimes(HISTORY_PAGES);
    expect(h.store.getCursor(repositoryUrl, 'full')).toMatchObject({ done: true });
    expect(h.state()).toMatchObject({ phase: 'idle', kind: 'history', outcome: 'success' });
  });

  it('still stops a manual history refresh when the caller aborts', async () => {
    const h = await harness();
    const controller = new AbortController();
    const refresh = h.client
      .refreshHistory({ repositoryUrl }, { signal: controller.signal })
      .catch((error: unknown) => error);

    // The sync card's Cancel, pressed after the default call deadline would have passed.
    await vi.advanceTimersByTimeAsync(31_000);
    const pagesRead = h.fetchHistoryPage.mock.calls.length;
    controller.abort();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(await refresh).toMatchObject({ code: 'CANCELLED' });
    // The abort reached the worker's read, and no further page was requested.
    expect(h.fetchHistoryPage.mock.lastCall?.[1].aborted).toBe(true);
    expect(h.fetchHistoryPage).toHaveBeenCalledTimes(pagesRead);
    expect(h.state()).toMatchObject({ phase: 'idle', kind: 'history', outcome: 'cancelled' });
  });
});
