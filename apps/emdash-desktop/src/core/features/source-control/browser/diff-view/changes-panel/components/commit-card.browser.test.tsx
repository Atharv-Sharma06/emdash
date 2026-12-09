import type { GitChange } from '@emdash/core/runtimes/git/api';
import { err, ok } from '@emdash/shared';
import type * as uiPrimitivesModule from '@emdash/ui/react/primitives';
import { makeAutoObservable, runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { type PrStore } from '@core/features/source-control/api/browser/stores/pr-store';
import { portablePath } from '@core/primitives/desktop-runtime/api';
import { type GitCheckoutStore } from '../../../stores/git-checkout-store';
import {
  ChangesViewStore,
  type ExpandedSections,
  type ExpandedSectionsPersistence,
} from '../../stores/changes-view-store';
import { CommitCard } from './commit-card';

const mocks = vi.hoisted(() => ({
  taskView: null as unknown,
  git: null as unknown,
  toastError: vi.fn(),
}));

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<typeof uiPrimitivesModule>()),
  toast: { error: mocks.toastError },
}));

vi.mock('@core/features/tasks/contributions/browser/task-view-context', () => ({
  useTaskViewContext: () => ({ projectId: 'project-1', taskId: 'task-1' }),
}));

vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useTaskComposition: () => mocks.taskView,
  useWorkspace: () => ({ get: () => mocks.git }),
  useWorkspaceId: () => 'workspace-1',
}));

vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => undefined,
}));

vi.mock('@core/features/source-control/api/browser/stores/task-source-control-selectors', () => ({
  getTaskGitCheckoutStore: () => undefined,
}));

vi.mock('@core/manifests/browser/modal-api', () => ({
  useOpenModal: () => vi.fn(),
}));

const change = (path: string): GitChange => ({
  path: portablePath(path),
  status: 'modified',
  additions: 1,
  deletions: 0,
});

/** Stages through an optimistic flip like the real store, then fails the commit (e.g. a hook). */
class FakeGitCheckoutStore {
  unstagedFileChanges: GitChange[] = [change('src/a.ts'), change('src/b.ts')];
  stagedFileChanges: GitChange[] = [];
  isLoading = false;
  error: string | undefined = undefined;
  commit = vi.fn(async (_message: string) => err({ type: 'hook_failed' as const }));

  constructor() {
    makeAutoObservable(this, { commit: false });
  }

  async stageAllFiles() {
    runInAction(() => {
      this.stagedFileChanges = [...this.stagedFileChanges, ...this.unstagedFileChanges];
      this.unstagedFileChanges = [];
    });
    return ok();
  }
}

class FakeSectionsPersistence implements ExpandedSectionsPersistence {
  value: ExpandedSections | undefined = undefined;

  constructor() {
    makeAutoObservable(this);
  }

  set(next: ExpandedSections) {
    this.value = next;
  }
}

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('CommitCard auto-stage', () => {
  let host: HTMLDivElement;
  let root: Root;
  let git: FakeGitCheckoutStore;
  let changesView: ChangesViewStore;

  beforeEach(() => {
    mocks.toastError.mockReset();
    git = new FakeGitCheckoutStore();
    changesView = new ChangesViewStore(
      git as unknown as GitCheckoutStore,
      { pullRequests: [] } as unknown as PrStore,
      new FakeSectionsPersistence()
    );
    mocks.git = git;
    mocks.taskView = {
      diffView: {
        changesView,
        effectiveCommitAction: 'commit',
        setCommitAction: vi.fn(),
      },
      prStore: null,
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    changesView.dispose();
    host.remove();
  });

  // Mirrors the changes panel: a section body mounts only while expanded, the
  // Changed card only while nothing is staged, and the Staged card only while
  // something is staged.
  const Sections = observer(function Sections() {
    const hasUnstaged = git.unstagedFileChanges.length > 0;
    const hasStaged = git.stagedFileChanges.length > 0;
    return (
      <>
        {changesView.expandedSections.unstaged && hasUnstaged && !hasStaged && (
          <section aria-label="Changed">
            <CommitCard autoStage />
          </section>
        )}
        {changesView.expandedSections.staged && hasStaged && (
          <section aria-label="Staged">
            <CommitCard />
          </section>
        )}
      </>
    );
  });

  async function typeDraftAndCommit() {
    await act(async () => root.render(<Sections />));
    expect(changesView.expandedSections.unstaged).toBe(true);

    await userEvent.fill(page.getByPlaceholder('Commit message'), 'feat: keep me');
    await userEvent.fill(page.getByPlaceholder('Description'), 'longer body');
    const commitButton = page.getByRole('button', { name: 'Commit', exact: true }).element();
    await act(async () => {
      commitButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    await vi.waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(git.commit).toHaveBeenCalledWith('feat: keep me\n\nlonger body');
    expect(String(mocks.toastError.mock.calls[0]?.[0])).toContain('Failed to commit changes');
  }

  function stagedDraft() {
    const staged = host.querySelector('section[aria-label="Staged"]');
    return {
      message: staged?.querySelector<HTMLInputElement>('input[placeholder="Commit message"]')
        ?.value,
      description: staged?.querySelector<HTMLTextAreaElement>('textarea[placeholder="Description"]')
        ?.value,
    };
  }

  it('reveals the Staged section when the commit fails after auto-staging', async () => {
    await typeDraftAndCommit();

    expect(changesView.expandedSections.staged).toBe(true);
    expect(stagedDraft()).toEqual({ message: 'feat: keep me', description: 'longer body' });
  });

  it('keeps the typed draft for the Staged card after the Changed card unmounts', async () => {
    await typeDraftAndCommit();

    // Open the Staged section by hand in case it is still collapsed.
    await act(async () => changesView.setExpanded((prev) => ({ ...prev, staged: true })));

    expect(stagedDraft()).toEqual({ message: 'feat: keep me', description: 'longer body' });
  });
});
