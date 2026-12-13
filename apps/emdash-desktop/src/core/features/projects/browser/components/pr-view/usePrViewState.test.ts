import { ok } from '@emdash/shared';
import type { ContractClient } from '@emdash/wire/rpc';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ListPullRequestsInput,
  PullRequestFilters,
  PullRequestsContract,
} from '@root/src/core/services/pull-requests/api';
import { createPullRequestListView } from '@root/src/core/services/pull-requests/browser/pull-request-list-view';
import type { PullRequestsStore } from '@root/src/core/services/pull-requests/browser/pull-requests-store';
import { usePrViewState } from './usePrViewState';

type PrViewState = ReturnType<typeof usePrViewState>;

const mocks = vi.hoisted(() => ({
  store: undefined as
    | Pick<PullRequestsStore, 'listView' | 'filterOptions' | 'syncState'>
    | undefined,
}));

vi.mock('@root/src/core/services/pull-requests/browser', () => ({
  usePullRequestsStore: () => mocks.store,
}));
vi.mock('@core/features/integrations/api/browser/use-project-account', () => ({
  useProjectAccount: () => null,
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => undefined,
}));

const REPOSITORY_URL = 'https://github.com/acme/repo';

describe('usePrViewState', () => {
  let dom: JSDOM;
  let root: Root;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    root = createRoot(dom.window.document.getElementById('root') as HTMLDivElement);
  });

  afterEach(() => {
    act(() => root.unmount());
    mocks.store = undefined;
    vi.unstubAllGlobals();
    dom.window.close();
  });

  // Mounts the hook like the PR view does: the hook in the parent, the list view root below it.
  async function renderPrViewState() {
    const listPullRequests = vi.fn(async (_input: ListPullRequestsInput) =>
      ok({ prs: [], nextCursor: null })
    );
    const listView = createPullRequestListView({
      client: { listPullRequests } as unknown as ContractClient<PullRequestsContract>,
      getRepositoryUrls: () => [REPOSITORY_URL],
    });
    mocks.store = {
      listView,
      filterOptions: { authors: [], labels: [], assignees: [] },
      syncState: () => undefined,
    };
    let state: PrViewState | undefined;
    function Harness() {
      state = usePrViewState('project-1', REPOSITORY_URL, 'github');
      return React.createElement(listView.Root, null, null);
    }
    await act(async () => root.render(React.createElement(Harness)));
    return {
      async update(change: (state: PrViewState) => void) {
        await act(async () => {
          if (!state) throw new Error('usePrViewState was not rendered.');
          change(state);
        });
      },
      requestedFilters: () => listPullRequests.mock.calls.at(-1)?.[0].filters,
    };
  }

  it.each<{
    filter: string;
    selected: PullRequestFilters;
    select: (state: PrViewState) => void;
    clear: (state: PrViewState) => void;
  }>([
    {
      filter: 'author',
      selected: { authorUserIds: ['user-1'] },
      select: (state) => state.setSelectedAuthorLogin('user-1'),
      clear: (state) => state.setSelectedAuthorLogin(null),
    },
    {
      filter: 'label',
      selected: { labelNames: ['bug'] },
      select: (state) => state.setSelectedLabelNames(['bug']),
      clear: (state) => state.removeLabel('bug'),
    },
    {
      filter: 'assignee',
      selected: { assigneeUserIds: ['user-2'] },
      select: (state) => state.setSelectedAssigneeLogin('user-2'),
      clear: (state) => state.setSelectedAssigneeLogin(null),
    },
  ])(
    'clearing the $filter filter reloads the list without it',
    async ({ selected, select, clear }) => {
      const view = await renderPrViewState();
      expect(view.requestedFilters()).toEqual({ status: 'open' });

      await view.update(select);
      expect(view.requestedFilters()).toEqual({ status: 'open', ...selected });

      await view.update(clear);
      expect(view.requestedFilters()).toEqual({ status: 'open' });
    }
  );
});
