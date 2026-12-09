import '@emdash/ui/style.css';
import { Dialog } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { DeletePreflightResult } from '@core/primitives/tasks/api/tasks';
import { DeleteTaskModal } from './delete-task-modal';

const mocks = vi.hoisted(() => ({
  getDeletePreflight: vi.fn(),
}));

vi.mock('@core/features/tasks/api/browser/client', () => ({
  getTasksWireClient: async () => ({ getDeletePreflight: mocks.getDeletePreflight }),
}));
vi.mock('@core/features/tasks/api/browser/hooks/useTaskSettings', () => ({
  useTaskSettings: () => ({ deleteBranchByDefault: false }),
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  taskHostActionAvailability: () => ({ kind: 'enabled' }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useModalController: () => ({ complete: vi.fn(), dismiss: vi.fn() }),
}));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({ projectAvailabilityUi: {} }));
vi.mock('@core/primitives/keybindings/browser/confirm-button', async () => ({
  ConfirmButton: (await import('@emdash/ui/react/primitives')).Button,
}));

const args = { projectId: 'project-1', tasks: [{ taskId: 'task-1', taskName: 'Task One' }] };

function preflight(
  stakes: Partial<DeletePreflightResult['tasks'][number]> = {}
): DeletePreflightResult {
  return {
    tasks: [
      {
        taskId: 'task-1',
        hasWorktree: true,
        hasUncommittedChanges: false,
        hasDeletableBranch: false,
        hostReachable: true,
        unpushedCommits: 0,
        ...stakes,
      },
    ],
  };
}

let root: Root;
let host: HTMLDivElement;
let client: QueryClient;

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  // Production uses a default QueryClient, so the default gcTime applies here as well.
  client = new QueryClient();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
});

async function renderModal(open: boolean) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        {open && (
          <Dialog.Root open>
            <Dialog.Content>
              <DeleteTaskModal {...args} />
            </Dialog.Content>
          </Dialog.Root>
        )}
      </QueryClientProvider>
    )
  );
}

it('reads fresh delete stakes every time the dialog opens', async () => {
  mocks.getDeletePreflight.mockResolvedValueOnce(preflight());
  await renderModal(true);
  await expect.element(page.getByRole('button', { name: 'Delete', exact: true })).toBeEnabled();
  expect(document.body.textContent).not.toContain('uncommitted changes');
  expect(document.body.textContent).not.toContain('unpushed');

  // Cancel, then let the agent dirty the worktree and commit before the dialog reopens.
  await renderModal(false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  let resolveFresh: (value: DeletePreflightResult) => void = () => {};
  mocks.getDeletePreflight.mockReturnValueOnce(
    new Promise<DeletePreflightResult>((resolve) => {
      resolveFresh = resolve;
    })
  );
  await renderModal(true);

  // Delete must not be confirmable against the previous snapshot.
  await expect.poll(() => mocks.getDeletePreflight).toHaveBeenCalledTimes(2);
  await expect.element(page.getByRole('button', { name: 'Loading...' })).toBeDisabled();
  expect(page.getByRole('button', { name: 'Delete', exact: true }).query()).toBeNull();

  await act(async () =>
    resolveFresh(preflight({ hasUncommittedChanges: true, unpushedCommits: 2 }))
  );
  await expect.element(page.getByRole('button', { name: 'Delete', exact: true })).toBeEnabled();
  expect(document.body.textContent).toContain(
    '"Task One" has uncommitted changes that will be lost.'
  );
  expect(document.body.textContent).toContain('"Task One" has 2 unpushed commits.');
});
