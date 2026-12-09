import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { err, ok, type Result } from '@emdash/shared';
import type { PortableRelativePath } from '#primitives/path/api';
import type { FsError, WritePrecondition } from '#runtimes/files/api';
import { toFsError } from '#runtimes/files/node/api/errors';
import type { RootResource } from '#runtimes/files/node/root/root-resource';
import { strongEtagForHandle } from './metadata';

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export type WriteFileContentOptions = {
  /**
   * Text saves: when the file on disk starts with a UTF-8 BOM and the new bytes do not, keep
   * it. Text content is decoded without the BOM, so a save would otherwise drop it silently.
   */
  preserveUtf8Bom?: boolean;
};

export async function writeFileContent(
  root: RootResource,
  entryPath: PortableRelativePath,
  bytes: Uint8Array,
  precondition: WritePrecondition,
  options: WriteFileContentOptions = {}
): Promise<Result<void, FsError>> {
  const target = await root.paths.resolveFollowed(entryPath);
  if (!target.success) return target;

  return root.runFileMutation(target.data.realPath, async () => {
    try {
      const handle = await open(target.data.realPath, constants.O_RDWR | constants.O_NONBLOCK);
      try {
        const metadata = await handle.stat();
        if (metadata.isDirectory()) return err({ type: 'is-a-directory', path: target.data.path });
        if (!metadata.isFile()) return err(notRegularFile(target.data.path));

        if (precondition.kind === 'etag') {
          const actual = await strongEtagForHandle(handle, metadata.size);
          if (actual !== precondition.etag) {
            return err({
              type: 'etag-mismatch',
              path: target.data.path,
              expected: precondition.etag,
              actual,
            });
          }
        }

        const keepBom =
          options.preserveUtf8Bom === true &&
          !startsWithUtf8Bom(bytes) &&
          (await fileStartsWithUtf8Bom(handle, metadata.size));
        await handle.truncate(0);
        await handle.writeFile(keepBom ? Buffer.concat([UTF8_BOM, bytes]) : bytes);
      } finally {
        await handle.close();
      }
      root.publishKnownChanges([{ kind: 'update', path: target.data.path }]);
      return ok<void>();
    } catch (error) {
      return err(toFsError(error, target.data.path));
    }
  });
}

function startsWithUtf8Bom(bytes: Uint8Array): boolean {
  return (
    bytes.length >= UTF8_BOM.length &&
    bytes[0] === UTF8_BOM[0] &&
    bytes[1] === UTF8_BOM[1] &&
    bytes[2] === UTF8_BOM[2]
  );
}

async function fileStartsWithUtf8Bom(handle: FileHandle, size: number): Promise<boolean> {
  if (size < UTF8_BOM.length) return false;
  const head = Buffer.alloc(UTF8_BOM.length);
  const { bytesRead } = await handle.read(head, 0, head.length, 0);
  return bytesRead === head.length && startsWithUtf8Bom(head);
}

function notRegularFile(path: PortableRelativePath): FsError {
  return { type: 'invalid-path', path, message: 'Path is not a regular file' };
}
