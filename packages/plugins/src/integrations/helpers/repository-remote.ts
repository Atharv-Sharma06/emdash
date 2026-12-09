import { err, ok, type Result } from '@emdash/shared';
import type { IntegrationError } from '../types';
import { parseGitRemoteUrl, type ParsedGitRemote } from './git-remote';
import { checkRemoteHostMatchesInstance } from './hosted-instance';

export type RemoteRepository = {
  owner: string;
  repo: string;
  slug: string;
};

/** Parse a repository URL and verify it targets the configured instance host. */
export function resolveInstanceRemote(
  repositoryUrl: string | undefined,
  instanceUrl: string,
  providerName: string
): Result<ParsedGitRemote, IntegrationError> {
  const remoteUrl = repositoryUrl?.trim();
  if (!remoteUrl) {
    return err({
      type: 'invalid_input',
      message: 'Repository URL is required.',
    });
  }

  const remote = parseGitRemoteUrl(remoteUrl);
  if (!remote) {
    return err({
      type: 'invalid_input',
      message: 'Unable to parse repository URL.',
    });
  }

  const hostMatch = checkRemoteHostMatchesInstance(remote.host, instanceUrl, providerName);
  if (!hostMatch.success) return err(hostMatch.error);

  if (!remoteUrl.startsWith('http://') && !remoteUrl.startsWith('https://')) return ok(remote);

  const slug = stripInstanceBasePath(remote.slug, instanceUrl);
  if (!slug) {
    return err({
      type: 'invalid_input',
      message: 'Unable to parse repository URL.',
    });
  }

  return ok({ ...remote, slug });
}

/**
 * HTTP(S) remotes of a sub-path install (e.g. `https://example.com/gitlab/group/repo`) carry the
 * instance base path; the project slug is what follows it. Slugs without the prefix are kept.
 */
function stripInstanceBasePath(slug: string, instanceUrl: string): string | null {
  const basePath = new URL(instanceUrl).pathname.split('/').filter(Boolean).join('/');
  if (!basePath || !slug.startsWith(`${basePath}/`)) return slug;

  const stripped = slug.slice(basePath.length + 1);
  return stripped.split('/').length >= 2 ? stripped : null;
}

/** Resolve an `owner/repo` repository from a remote URL on the configured instance. */
export function resolveRemoteRepository(
  repositoryUrl: string | undefined,
  instanceUrl: string,
  providerName: string
): Result<RemoteRepository, IntegrationError> {
  const remote = resolveInstanceRemote(repositoryUrl, instanceUrl, providerName);
  if (!remote.success) return err(remote.error);

  const parts = remote.data.slug.split('/');
  const [owner, repo] = parts;
  if (parts.length !== 2 || !owner || !repo) {
    return err({
      type: 'invalid_input',
      message: 'Unable to extract owner/repo from remote URL.',
    });
  }

  return ok({ owner, repo, slug: `${owner}/${repo}` });
}
