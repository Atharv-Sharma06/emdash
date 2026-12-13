import { toast } from '@emdash/ui/react/primitives';
import type { GitRepositoryStore } from '@core/features/source-control/api/browser/stores/git-repository-store';
import {
  formatFetchErrorDetail,
  formatPullErrorDetail,
  formatPushErrorDetail,
} from '@core/features/source-control/api/git-error-messages';
import type { GitCheckoutStore } from '../../browser/stores/git-checkout-store';

/**
 * Fetches the base remote and, when the current branch tracks another configured remote,
 * that remote too. Ahead and behind are counted against the branch's own upstream, which
 * a fetch of the base remote does not refresh for a branch published to another remote.
 */
export async function runGitFetch(repository: GitRepositoryStore, upstreamRemote: string | null) {
  const base = await repository.fetchRemote();
  // Checked after the base fetch, which loads the remote list when it was missing. The
  // upstream is fetched only by remote name: `branch.<name>.remote` can also hold a URL.
  const tracked =
    upstreamRemote !== null &&
    upstreamRemote !== repository.baseRemote?.name &&
    repository.remotes.some((remote) => remote.name === upstreamRemote)
      ? await repository.fetchRemote(undefined, { remote: upstreamRemote })
      : null;
  // The first failure is the one reported.
  const result = base.success && tracked !== null ? tracked : base;
  if (!result.success) {
    toast.error(`Failed to fetch remote changes: ${formatFetchErrorDetail(result.error)}`);
  }
  return result;
}

export async function runGitPull(git: GitCheckoutStore) {
  const result = await git.pull();
  if (!result.success) {
    toast.error(`Failed to pull changes: ${formatPullErrorDetail(result.error)}`);
  }
  return result;
}

export async function runGitPush(git: GitCheckoutStore) {
  const result = await git.push();
  if (!result.success) {
    toast.error(`Failed to push: ${formatPushErrorDetail(result.error)}`);
  }
  return result;
}

export async function runGitPublishCurrentBranch(git: GitCheckoutStore) {
  const result = await git.publishCurrentBranch();
  if (!result.success) {
    toast.error(`Failed to publish branch: ${formatPushErrorDetail(result.error)}`);
  }
  return result;
}
