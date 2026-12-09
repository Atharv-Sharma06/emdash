import {
  projectWorkspaceOpenInTaskDisabledReason,
  type ProjectWorkspaceRow,
} from '@core/primitives/workspaces/api';

export type ProjectWorkspaceOption = {
  key: string;
  workspaceId: string | null;
  kind: 'repository' | 'worktree';
  path: string;
  branchName: string | null;
  linesAdded: number | null;
  linesDeleted: number | null;
  taskName: string | null;
  isLive: boolean;
  linkedTaskCount: number;
  disabledReason?: string;
};

export function projectWorkspaceOption(row: ProjectWorkspaceRow): ProjectWorkspaceOption {
  const preferredTask = row.tasks.find((task) => !task.archivedAt) ?? row.tasks[0];
  const disabledReason = projectWorkspaceOpenInTaskDisabledReason(row);
  return {
    key: `${row.projectId}\0${row.workspaceId ?? row.path}`,
    workspaceId: row.workspaceId,
    kind: row.kind === 'root' ? 'repository' : 'worktree',
    path: row.path,
    branchName: row.branch ?? null,
    linesAdded: row.gitStats?.added ?? null,
    linesDeleted: row.gitStats?.removed ?? null,
    taskName: preferredTask?.name ?? null,
    isLive: row.hasActiveSessions,
    linkedTaskCount: row.tasks.length,
    ...(disabledReason ? { disabledReason } : {}),
  };
}

/**
 * Finds the worktree that already has `selectedBranch` checked out. Legacy rows may carry a
 * remote-qualified name ("origin/main"); that prefix is ignored only when it names one of
 * the project's remotes, so a local branch such as "feature/login" never matches "login".
 */
export function findBranchConflict(
  options: readonly ProjectWorkspaceOption[],
  selectedBranch: string,
  remoteNames: readonly string[]
): ProjectWorkspaceOption | null {
  return (
    options.find((option) => {
      if (option.kind === 'repository' || option.disabledReason) return false;
      const branch = option.branchName;
      if (!branch) return false;
      if (branch === selectedBranch) return true;
      const slash = branch.indexOf('/');
      return (
        slash > 0 &&
        remoteNames.includes(branch.slice(0, slash)) &&
        branch.slice(slash + 1) === selectedBranch
      );
    }) ?? null
  );
}
