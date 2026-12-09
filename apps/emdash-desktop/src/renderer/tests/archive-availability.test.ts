import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskList } from '@core/features/projects/browser/components/task-view/task-list';
import type {
  ReadyTask,
  TaskListViewModel,
} from '@core/features/projects/browser/components/task-view/task-list-model';
import { TaskRow } from '@core/features/projects/browser/components/task-view/task-row';
import { TaskScope } from '@core/features/tasks/browser/task-scope';
import type { taskViewScope } from '@core/features/tasks/contributions/scopes';
import { SidebarTaskItem } from '@core/features/workbench/browser/sidebar/task-item';
import type { ViewScopeImpl } from '@core/primitives/view-scopes/api';

const mocks = vi.hoisted(() => {
  const task = {
    state: 'provisioned',
    data: { id: 'task-1', projectId: 'project-1', name: 'Offline task', type: 'regular' },
    setPinned: vi.fn((_isPinned: boolean) => Promise.resolve()),
  };
  return {
    task,
    manager: {
      tasks: new Map([[task.data.id, task]]),
      archiveTask: vi.fn((_id: string) => Promise.resolve()),
      restoreTask: vi.fn((_id: string) => Promise.resolve()),
    },
    taskView: { count: 1, selectedIds: new Set(['task-1']), tab: 'active', clear: vi.fn() },
    menu: vi.fn(
      (_props: {
        archiveDisabledReason?: string;
        onArchive(): void;
        onRestore?(): void;
        onPin(): void;
        onUnpin(): void;
      }) => null
    ),
    button: vi.fn(
      (_props: {
        'aria-label'?: string;
        children?: ReactNode;
        disabled?: boolean;
        onClick(): void;
      }) => null
    ),
    toastError: vi.fn(),
    useViewScope: vi.fn((..._args: unknown[]) => ({ instance: undefined })),
    hostAction: vi.fn(() => ({ kind: 'disabled', reason: 'Host disconnected' })),
  };
});

vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskStore: () => mocks.task,
  getRegisteredTaskData: () => mocks.task.data,
  getTaskManagerStore: () => mocks.manager,
  taskHostActionAvailability: mocks.hostAction,
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectViewStore: () => ({ taskView: mocks.taskView }),
}));
vi.mock('@core/features/projects/contributions/browser/project-availability-ui', () => ({
  projectAvailabilityUiContribution: {
    getLiveActionDisabledReason: () => 'Host disconnected',
    defaultLiveActionDisabledReason: 'Host disconnected',
  },
}));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: {
    getLiveActionDisabledReason: () => 'Host disconnected',
    defaultLiveActionDisabledReason: 'Host disconnected',
  },
}));
vi.mock('@core/features/tasks/contributions/browser/task-context-menu', () => ({
  TaskContextMenu: mocks.menu,
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useOpenModal: () => vi.fn(),
  openModal: vi.fn(),
}));
vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: vi.fn() }),
  useViewParams: () => ({ taskId: 'task-1', projectId: 'project-1' }),
  useCurrentViewParams: () => ({ params: { projectId: 'project-1' } }),
  useWorkspaceSlots: () => ({ currentView: 'project' }),
}));
vi.mock('@core/primitives/view-scopes/react', () => ({
  useViewScope: mocks.useViewScope,
  ViewScopeInstanceProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@core/features/source-control/api/browser/stores/task-source-control-selectors', () => ({
  getTaskGitCheckoutStore: () => null,
  getTaskPrAssociationStore: () => ({ pullRequests: [] }),
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: vi.fn(),
}));
vi.mock('@core/features/source-control/api/browser/git-action-handlers', () => ({}));
vi.mock('@core/features/workbench/api/browser/task-composition-selectors', () => ({
  getTaskWorkspace: () => null,
}));
vi.mock('@core/features/workbench/contributions/browser/app-stores', () => ({
  getSidebarStore: vi.fn(),
}));
vi.mock('@core/features/browser/api/browser/browser-controls-registry', () => ({
  browserControlsRegistry: {},
}));
vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({ value: {} }),
}));
vi.mock('@core/features/conversations/api/browser/conversation-selectors', () => ({
  taskAgentStatus: () => 'idle',
  taskConversationStats: () => ({ count: 0 }),
}));
vi.mock('@core/features/agents/contributions/browser/stacked-agent-logos', () => ({
  StackedAgentLogos: () => null,
}));
vi.mock('@core/features/workbench/browser/sidebar/task-sidebar-agent-status', () => ({
  TaskSidebarTrailingSlot: () => null,
}));
vi.mock('@core/features/tasks/contributions/browser/task-git-diff-stats', () => ({
  TaskGitDiffStats: () => null,
}));
vi.mock('@root/src/core/services/pull-requests/api', () => ({ selectCurrentPr: () => null }));
vi.mock('@root/src/core/services/pull-requests/browser/components/pr-badge', () => ({
  PrBadge: () => null,
}));
vi.mock('@core/features/tasks/api/browser/delete-selected-tasks', () => ({
  deleteSelectedTasks: vi.fn(),
}));
vi.mock('@core/primitives/keybindings/browser', () => ({ useSearchFocusHotkeys: vi.fn() }));
vi.mock('@core/primitives/keybindings/browser/shortcut', () => ({ BoundShortcut: () => null }));
vi.mock('@emdash/ui/react/primitives', () => ({
  Button: mocks.button,
  Checkbox: () => null,
  RelativeTime: () => null,
  ToggleGroup: {},
  toast: { error: mocks.toastError },
}));
vi.mock('@emdash/ui/react/components', () => ({
  ListPopoverCard: ({ children }: { children: ReactNode }) => children,
  AgentStatus: () => null,
}));
vi.mock('@emdash/ui/react/patterns', () => ({
  CollectionView: ({ footer }: { footer: ReactNode }) => footer,
  CollectionToolbar: {},
  SortSelect: () => null,
}));
vi.mock('@core/features/projects/browser/components/task-view/task-list-model', () => ({
  createTaskListView: () => ({ Root: ({ children }: { children: ReactNode }) => children }),
}));

function renderTaskRow(): void {
  const view = {
    useItem: () => ({ id: 'task-1' }),
    useSelection: () => ({ isSelected: () => false }),
  } as unknown as TaskListViewModel;
  renderToStaticMarkup(createElement(TaskRow, { task: mocks.task as unknown as ReadyTask, view }));
}

function renderSurface(surface: string): void {
  if (surface === 'sidebar') {
    renderToStaticMarkup(
      createElement(SidebarTaskItem, { projectId: 'project-1', taskId: 'task-1' })
    );
  } else {
    renderTaskRow();
  }
}

function taskScopeImplementation(): ViewScopeImpl<typeof taskViewScope> {
  renderToStaticMarkup(
    // oxlint-disable-next-line react/no-children-prop -- the node test project is .ts-only; createElement needs TaskScope's required children prop.
    createElement(TaskScope, { projectId: 'project-1', taskId: 'task-1', children: null })
  );
  return mocks.useViewScope.mock.calls[0]?.[1] as unknown as ViewScopeImpl<typeof taskViewScope>;
}

function selectionBarButton(label: string) {
  renderToStaticMarkup(createElement(TaskList));
  const buttons = mocks.button.mock.calls.map(([props]) => props);
  return buttons.find(
    (props) =>
      props['aria-label'] === label ||
      (Array.isArray(props.children) && props.children.includes(label))
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.taskView.selectedIds = new Set(['task-1']);
  mocks.taskView.tab = 'active';
});

describe('archive UI availability for provisioned tasks on an unreachable host', () => {
  it('enables and executes the task archive command', () => {
    const implementation = taskScopeImplementation();
    const command = implementation['task.archive']({ projectId: 'project-1', taskId: 'task-1' });
    expect(command.availability?.()).toEqual({ kind: 'enabled' });
    command.execute(undefined, 'keybinding');
    expect(mocks.manager.archiveTask).toHaveBeenCalledWith('task-1');
  });

  it.each(['sidebar', 'project row'])('enables archive in the %s context menu', (surface) => {
    renderSurface(surface);
    const props = mocks.menu.mock.calls[0]![0];
    expect(props.archiveDisabledReason).toBeUndefined();
    props.onArchive();
    expect(mocks.manager.archiveTask).toHaveBeenCalledWith('task-1');
  });

  it('enables bulk archive with a provisioned task selected', () => {
    const archive = selectionBarButton('Archive');
    expect(archive).toBeDefined();
    expect(archive?.disabled).not.toBe(true);
    archive?.onClick();
    expect(mocks.manager.archiveTask).toHaveBeenCalledWith('task-1');
    expect(mocks.taskView.clear).toHaveBeenCalledOnce();
  });
});

describe('task action failures surface a toast', () => {
  it.each(['sidebar', 'project row'])('reports a failed archive from the %s', async (surface) => {
    mocks.manager.archiveTask.mockRejectedValueOnce(new Error('db locked'));
    renderSurface(surface);
    mocks.menu.mock.calls[0]![0].onArchive();
    await vi.waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Could not archive task', {
        description: 'db locked',
      })
    );
  });

  it('reports a failed restore from the project row', async () => {
    mocks.manager.restoreTask.mockRejectedValueOnce(new Error('db locked'));
    renderTaskRow();
    mocks.menu.mock.calls[0]![0].onRestore?.();
    await vi.waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Could not restore task', {
        description: 'db locked',
      })
    );
  });

  it.each(['sidebar', 'project row'])(
    'reports failed pin and unpin from the %s',
    async (surface) => {
      mocks.task.setPinned
        .mockRejectedValueOnce(new Error('db locked'))
        .mockRejectedValueOnce(new Error('db locked'));
      renderSurface(surface);
      const props = mocks.menu.mock.calls[0]![0];
      props.onPin();
      props.onUnpin();
      await vi.waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(2));
      expect(mocks.toastError).toHaveBeenCalledWith('Could not pin task', {
        description: 'db locked',
      });
      expect(mocks.toastError).toHaveBeenCalledWith('Could not unpin task', {
        description: 'db locked',
      });
    }
  );

  it('reports a failed pin from the task.pin command', async () => {
    mocks.task.setPinned.mockRejectedValueOnce(new Error('db locked'));
    taskScopeImplementation()
      ['task.pin']({ projectId: 'project-1', taskId: 'task-1' })
      .execute(undefined, 'keybinding');
    expect(mocks.task.setPinned).toHaveBeenCalledWith(true);
    await vi.waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Could not pin task', {
        description: 'db locked',
      })
    );
  });

  it('reports a failed archive from the task.archive command', async () => {
    mocks.manager.archiveTask.mockRejectedValueOnce(new Error('db locked'));
    taskScopeImplementation()
      ['task.archive']({ projectId: 'project-1', taskId: 'task-1' })
      .execute(undefined, 'keybinding');
    await vi.waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Could not archive task', {
        description: 'db locked',
      })
    );
  });

  it.each([
    { tab: 'active', label: 'Archive', action: 'archiveTask', verb: 'archive' },
    { tab: 'archived', label: 'Restore', action: 'restoreTask', verb: 'restore' },
  ] as const)('reports failed bulk $verb with one toast', async ({ tab, label, action, verb }) => {
    mocks.taskView.tab = tab;
    mocks.taskView.selectedIds = new Set(['task-1', 'task-2']);
    mocks.manager[action]
      .mockRejectedValueOnce(new Error('db locked'))
      .mockRejectedValueOnce(new Error('db locked'));
    const button = selectionBarButton(label);
    expect(button).toBeDefined();
    button?.onClick();
    expect(mocks.manager[action]).toHaveBeenCalledWith('task-1');
    expect(mocks.manager[action]).toHaveBeenCalledWith('task-2');
    expect(mocks.taskView.clear).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(`Could not ${verb} 2 tasks`, {
        description: 'db locked',
      })
    );
    await Promise.resolve();
    expect(mocks.toastError).toHaveBeenCalledOnce();
  });
});
