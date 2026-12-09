import type { StatOptions } from 'node:fs';
import type * as nodeFs from 'node:fs/promises';
import { link, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ok } from '@emdash/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveRootIdentity } from '#runtimes/files/node/allocation/identity';
import { RootResource } from '#runtimes/files/node/root/root-resource';
import { relativePath, runtimeRoot } from '#runtimes/files/node/testing/paths';
import type { IWatchService } from '#services/fs-watch/api';
import { copyBetweenRoots, moveBetweenRoots } from './mutation-ops';

// Emulates a case-insensitive, case-preserving volume (default APFS on macOS, NTFS on
// Windows) on any host: a missing name falls back to the directory entry that matches it
// ignoring case, exactly as those filesystems resolve lookups.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof nodeFs>();
  const { basename, dirname, join } = await import('node:path');
  async function lstat(target: string, options?: StatOptions) {
    try {
      return await actual.lstat(target, options);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const wanted = basename(target).toLowerCase();
      const entries = await actual.readdir(dirname(target)).catch(() => [] as string[]);
      const match = entries.find((entry) => entry.toLowerCase() === wanted);
      if (match === undefined) throw error;
      return actual.lstat(join(dirname(target), match), options);
    }
  }
  return { ...actual, lstat };
});

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('moveBetweenRoots on a case-insensitive volume', () => {
  it('renames a file to a name that differs only by letter case', async () => {
    const { root, rootPath } = await createRoot();
    await writeFile(path.join(rootPath, 'readme.md'), 'docs');

    const result = await moveBetweenRoots(
      { root, path: relativePath('readme.md') },
      { root, path: relativePath('README.md') }
    );

    expect(result).toEqual(
      ok({
        source: [{ kind: 'delete', path: 'readme.md' }],
        target: [{ kind: 'create', path: 'README.md' }],
      })
    );
    await expect(readdir(rootPath)).resolves.toEqual(['README.md']);
  });

  it('renames a folder to a name that differs only by letter case', async () => {
    const { root, rootPath } = await createRoot();
    await mkdir(path.join(rootPath, 'Src'));
    await writeFile(path.join(rootPath, 'Src/index.ts'), 'export {};');

    const result = await moveBetweenRoots(
      { root, path: relativePath('Src') },
      { root, path: relativePath('src') }
    );

    expect(result).toMatchObject({ success: true });
    await expect(readdir(rootPath)).resolves.toEqual(['src']);
    await expect(readdir(path.join(rootPath, 'src'))).resolves.toEqual(['index.ts']);
  });

  it('still rejects a destination that is a hard link stored under that exact name', async () => {
    const { root, rootPath } = await createRoot();
    await writeFile(path.join(rootPath, 'a.txt'), 'shared');
    await link(path.join(rootPath, 'a.txt'), path.join(rootPath, 'b.txt'));

    const result = await moveBetweenRoots(
      { root, path: relativePath('a.txt') },
      { root, path: relativePath('b.txt') }
    );

    expect(result).toMatchObject({
      success: false,
      error: { type: 'already-exists', path: 'b.txt' },
    });
    await expect(readdir(rootPath).then((names) => names.sort())).resolves.toEqual([
      'a.txt',
      'b.txt',
    ]);
  });

  it('still rejects a case variant of a hard link stored under another name', async () => {
    const { root, rootPath } = await createRoot();
    await writeFile(path.join(rootPath, 'a.txt'), 'shared');
    await link(path.join(rootPath, 'a.txt'), path.join(rootPath, 'b.txt'));

    const result = await moveBetweenRoots(
      { root, path: relativePath('a.txt') },
      { root, path: relativePath('B.txt') }
    );

    expect(result).toMatchObject({
      success: false,
      error: { type: 'already-exists', path: 'B.txt' },
    });
    await expect(readdir(rootPath).then((names) => names.sort())).resolves.toEqual([
      'a.txt',
      'b.txt',
    ]);
  });

  it('still rejects a destination that is a different entry', async () => {
    const { root, rootPath } = await createRoot();
    await writeFile(path.join(rootPath, 'one.txt'), 'one');
    await writeFile(path.join(rootPath, 'two.txt'), 'two');

    const result = await moveBetweenRoots(
      { root, path: relativePath('one.txt') },
      { root, path: relativePath('TWO.txt') }
    );

    expect(result).toMatchObject({
      success: false,
      error: { type: 'already-exists', path: 'TWO.txt' },
    });
  });

  it('still rejects copying onto a case variant of the source', async () => {
    const { root, rootPath } = await createRoot();
    await writeFile(path.join(rootPath, 'readme.md'), 'docs');

    const result = await copyBetweenRoots(
      { root, path: relativePath('readme.md') },
      { root, path: relativePath('README.md') }
    );

    expect(result).toMatchObject({
      success: false,
      error: { type: 'already-exists', path: 'README.md' },
    });
    await expect(readdir(rootPath)).resolves.toEqual(['readme.md']);
  });
});

async function createRoot(): Promise<{ root: RootResource; rootPath: string }> {
  const rootPath = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-mutation-ops-')));
  cleanups.push(() => rm(rootPath, { recursive: true, force: true }));
  const identity = await resolveRootIdentity(runtimeRoot(rootPath));
  if (!identity.success) throw new Error(`Unable to resolve test root: ${identity.error.type}`);
  const root = await RootResource.create({ identity: identity.data, watcher: noopWatcher() });
  cleanups.push(() => root.dispose());
  return { root, rootPath };
}

function noopWatcher(): IWatchService {
  return {
    watch: () => ({ ready: async () => ok(undefined), release: async () => {} }),
    dispose: async () => {},
  };
}
