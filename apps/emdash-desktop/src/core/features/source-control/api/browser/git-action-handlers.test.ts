import type {
  CheckoutHeadState,
  CheckoutStatusState,
  GitRemotesState,
} from '@emdash/core/runtimes/git/api';
import { err, ok } from '@emdash/shared';
import { cell, expose, flushStateTurn } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectHostAccess } from '@core/features/projects/api/browser/stores/project-context';
import type { ProjectSettingsStore } from '@core/features/projects/api/browser/stores/project-settings-store';
import type * as SourceControlClientModule from '@core/features/source-control/api/browser/client';
import { sourceControlContract } from '..';
import { runGitFetch } from './git-action-handlers';
import { GitRepositoryStore } from './stores/git-repository-store';

const mocks = vi.hoisted(() => ({
  fetchRun: vi.fn<(input: { remote: string }) => Promise<unknown>>(),
  sourceControlClient: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@emdash/ui/react/primitives', () => ({ toast: { error: mocks.toastError } }));

vi.mock('@core/features/source-control/api/browser/client', async (importOriginal) => {
  const actual = await importOriginal<typeof SourceControlClientModule>();
  return { ...actual, getSourceControlClient: () => mocks.sourceControlClient() };
});

vi.mock('@core/features/repository/api/client', () => ({
  getRepositoryClient: async () => ({
    resolveProvider: async () => ({ success: false, error: { type: 'no_remote' } }),
  }),
}));

// A fork setup: pull requests target `upstream`, branches are published to `origin`.
const remotes: GitRemotesState = {
  remotes: [
    { name: 'upstream', url: 'https://github.com/acme/repo.git' },
    { name: 'origin', url: 'https://github.com/me/repo.git' },
  ],
};
const settings = {
  domains: { gitIdentity: { stored: { baseRemote: 'upstream', pushRemote: 'origin' } } },
} as unknown as ProjectSettingsStore;
const host: ProjectHostAccess = {
  state: { kind: 'ready', hostGeneration: 1 },
  liveAction: { kind: 'enabled' },
  observe: (observation) =>
    observation.kind === 'never-observed'
      ? { kind: 'unavailable' }
      : { kind: 'fresh', value: observation.value, observedAt: observation.observedAt },
  requireLive: vi.fn(),
  recover: vi.fn(),
};

let wire: ReturnType<typeof createSourceControlWire> | undefined;

describe('runGitFetch', () => {
  beforeEach(() => {
    mocks.fetchRun.mockResolvedValue(ok({ output: '' }));
    wire = createSourceControlWire();
    mocks.sourceControlClient.mockImplementation(async () => wire!.client);
  });

  afterEach(async () => {
    await wire?.dispose();
    wire = undefined;
    vi.clearAllMocks();
  });

  it('also fetches the remote the current branch tracks when it is not the base remote', async () => {
    const repository = await startRepository();

    const result = await runGitFetch(repository, 'origin');

    expect(result.success).toBe(true);
    expect(fetchedRemotes()).toEqual(['upstream', 'origin']);
    expect(mocks.toastError).not.toHaveBeenCalled();
    repository.dispose();
  });

  it('fetches only the base remote for a branch without a remote upstream', async () => {
    const repository = await startRepository();

    await runGitFetch(repository, null);

    expect(fetchedRemotes()).toEqual(['upstream']);
    repository.dispose();
  });

  it('fetches the base remote once when the current branch tracks it', async () => {
    const repository = await startRepository();

    await runGitFetch(repository, 'upstream');

    expect(fetchedRemotes()).toEqual(['upstream']);
    repository.dispose();
  });

  it('does not fetch an upstream that is not a configured remote', async () => {
    const repository = await startRepository();

    // `branch.<name>.remote` holds a URL after `git push -u <url>`.
    await runGitFetch(repository, 'https://github.com/me/repo.git');

    expect(fetchedRemotes()).toEqual(['upstream']);
    repository.dispose();
  });

  it('finds the tracked remote in a remote list that the base fetch had to load', async () => {
    // The first bind fails, so the store has no remote list until the fetch binds again.
    mocks.sourceControlClient.mockRejectedValueOnce(new Error('runtime unavailable'));
    const repository = await startRepository();
    expect(repository.remotes).toEqual([]);

    await runGitFetch(repository, 'origin');

    expect(fetchedRemotes()).toEqual(['upstream', 'origin']);
    repository.dispose();
  });

  it('reports a failed fetch of the tracked remote', async () => {
    failFetchOf('origin');
    const repository = await startRepository();

    const result = await runGitFetch(repository, 'origin');

    expect(result.success).toBe(false);
    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
      'Failed to fetch remote changes: Cannot reach the repository.'
    );
    repository.dispose();
  });

  it('still fetches the tracked remote when the base remote fails', async () => {
    failFetchOf('upstream');
    const repository = await startRepository();

    const result = await runGitFetch(repository, 'origin');

    expect(fetchedRemotes()).toEqual(['upstream', 'origin']);
    expect(result.success).toBe(false);
    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
      'Failed to fetch remote changes: Cannot reach the repository.'
    );
    repository.dispose();
  });
});

function fetchedRemotes(): string[] {
  return mocks.fetchRun.mock.calls.map(([input]) => input.remote);
}

function failFetchOf(remote: string): void {
  mocks.fetchRun.mockImplementation(async (input) =>
    input.remote === remote
      ? err({ type: 'network_error', message: 'Could not resolve host' })
      : ok({ output: '' })
  );
}

async function startRepository(): Promise<GitRepositoryStore> {
  const repository = new GitRepositoryStore('project-1', settings, host);
  repository.start();
  await waitFor(() => !repository.loading);
  return repository;
}

function createSourceControlWire() {
  const repositoryProvider = expose(sourceControlContract.repository.model, {
    refs: cell({ branches: [], tags: [], remoteHeads: [] }),
    remotes: cell(remotes),
  });
  // The wire needs every live endpoint of the contract; the checkout ones stay unused.
  const checkoutProvider = expose(sourceControlContract.checkout.model, {
    status: cell<CheckoutStatusState>({
      kind: 'ok',
      entries: {},
      summary: { staged: 0, unstaged: 0, conflicted: 0, untracked: 0 },
      operation: 'none',
    }),
    head: cell<CheckoutHeadState>({
      kind: 'detached',
      shortHash: '1234567',
      oid: '1234567890123456789012345678901234567890',
    }),
  });

  return createTestWire(sourceControlContract, {
    repository: {
      model: repositoryProvider,
      getDefaultBranch: vi.fn(async () => ok({ branch: null })),
      fetch: { run: mocks.fetchRun },
    },
    checkout: {
      model: checkoutProvider,
      push: { run: vi.fn() },
      publish: { run: vi.fn() },
      pull: { run: vi.fn() },
    },
  } as never);
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 50; index += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushStateTurn();
    if (predicate()) return;
  }
  expect(predicate()).toBe(true);
}
