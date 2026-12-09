import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useConfirmDeleteProject } from './use-confirm-delete-project';

const mocks = vi.hoisted(() => ({
  openModal: vi.fn(),
  deleteProject: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@core/manifests/browser/modal-api', () => ({
  useOpenModal: () => mocks.openModal,
}));

vi.mock('@core/features/automations/api/browser/client', () => ({
  getAutomationsClient: async () => ({ list: async () => [] }),
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectManagerStore: () => ({ deleteProject: mocks.deleteProject }),
}));

vi.mock('@emdash/ui/react/primitives', () => ({
  toast: { error: mocks.toastError },
}));

describe('useConfirmDeleteProject', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.openModal.mockResolvedValue({ success: true });
    mocks.deleteProject.mockResolvedValue(undefined);
  });

  it('reports a failed deletion and skips onDeleted', async () => {
    mocks.deleteProject.mockRejectedValueOnce(new Error('cascade failed'));
    const onDeleted = vi.fn();
    const confirm = useConfirmDeleteProject();

    await expect(
      confirm({ projectId: 'p1', projectLabel: 'P', onDeleted })
    ).resolves.toBeUndefined();

    expect(mocks.deleteProject).toHaveBeenCalledWith('p1');
    expect(mocks.toastError).toHaveBeenCalledWith('Could not delete project', {
      description: 'cascade failed',
    });
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it('calls onDeleted only after the deletion settles', async () => {
    let resolveDelete: () => void = () => {};
    mocks.deleteProject.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveDelete = resolve;
      })
    );
    const onDeleted = vi.fn();
    const confirm = useConfirmDeleteProject();

    const pending = confirm({ projectId: 'p1', projectLabel: 'P', onDeleted });
    await vi.waitFor(() => expect(mocks.deleteProject).toHaveBeenCalledWith('p1'));
    expect(onDeleted).not.toHaveBeenCalled();

    resolveDelete();
    await pending;

    expect(onDeleted).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('does not delete when the confirmation is cancelled', async () => {
    mocks.openModal.mockResolvedValueOnce({ success: false });
    const onDeleted = vi.fn();
    const confirm = useConfirmDeleteProject();

    await confirm({ projectId: 'p1', projectLabel: 'P', onDeleted });

    expect(mocks.deleteProject).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
  });
});
