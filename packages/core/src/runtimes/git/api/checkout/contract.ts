import {
  defineContract,
  downloadFile,
  fallible,
  liveJob,
  liveModel,
  liveState,
  mutation,
} from '@emdash/wire/rpc';
import { z } from 'zod';
import { gitFileContentStateSchema } from '#runtimes/git/api/checkout/states/content';
import { checkoutHeadStateSchema } from '#runtimes/git/api/checkout/states/head';
import { checkoutStatusStateSchema } from '#runtimes/git/api/checkout/states/status';
import {
  commitErrorSchema,
  downloadErrorSchema,
  gitCommandErrorSchema,
  pullErrorSchema,
  pushErrorSchema,
} from '#runtimes/git/api/errors';
import { transferProgressSchema } from '#runtimes/git/api/schemas';
import { checkoutSelectorSchema } from '#runtimes/git/api/selectors';
import { gitFileContentKeySchema } from './file-content-key';
import {
  blameResultSchema,
  commitFileSchema,
  commitOptionsSchema,
  commitSchema,
  downloadMetaSchema,
  gitChangeSchema,
  gitCommitHashSchema,
  gitFilePathSchema,
  gitLogOptionsSchema,
  safeGitRevisionSchema,
  gitLogResultSchema,
  normalizedDiffTargetSchema,
  pullJobInputSchema,
  publishJobInputSchema,
  pushJobInputSchema,
} from './schemas';

export const gitCheckoutContract = defineContract({
  model: liveModel({
    key: checkoutSelectorSchema,
    states: {
      status: liveState({ data: checkoutStatusStateSchema }),
      head: liveState({ data: checkoutHeadStateSchema }),
    },
    /**
     * Checkout mutations carry no call deadline (`callTimeoutMs: 0`). A commit runs hooks and
     * signing, which have no fixed bound, and every mutation waits its turn in the
     * repository's lane behind a commit, fetch, push or pull. Git finishes them whether or
     * not the caller is still waiting, so a deadline would only report work in progress as
     * failed. A lost connection still rejects the call.
     */
    mutations: {
      stage: mutation({
        input: z.object({ paths: z.array(gitFilePathSchema) }),
        data: z.void(),
        error: gitCommandErrorSchema,
        callTimeoutMs: 0,
      }),
      unstage: mutation({
        input: z.object({ paths: z.array(gitFilePathSchema) }),
        data: z.void(),
        error: gitCommandErrorSchema,
        callTimeoutMs: 0,
      }),
      stageAll: mutation({
        input: z.object({}),
        data: z.void(),
        error: gitCommandErrorSchema,
        callTimeoutMs: 0,
      }),
      unstageAll: mutation({
        input: z.object({}),
        data: z.void(),
        error: gitCommandErrorSchema,
        callTimeoutMs: 0,
      }),
      revert: mutation({
        input: z.object({ paths: z.array(gitFilePathSchema) }),
        data: z.void(),
        error: gitCommandErrorSchema,
        callTimeoutMs: 0,
      }),
      revertAll: mutation({
        input: z.object({}),
        data: z.void(),
        error: gitCommandErrorSchema,
        callTimeoutMs: 0,
      }),
      commit: mutation({
        input: z.object({ message: z.string(), options: commitOptionsSchema.optional() }),
        data: z.object({ hash: z.string() }),
        error: commitErrorSchema,
        callTimeoutMs: 0,
      }),
    },
  }),

  content: liveModel({
    key: gitFileContentKeySchema,
    states: {
      content: liveState({ data: gitFileContentStateSchema }),
    },
    mutations: {},
  }),

  getChangedFiles: fallible({
    input: checkoutSelectorSchema.extend({ target: normalizedDiffTargetSchema }),
    /** `mergeBase`: for a merge-base target, the commit the diff starts from. */
    data: z.object({ files: z.array(gitChangeSchema), mergeBase: z.string().optional() }),
    error: gitCommandErrorSchema,
  }),
  getFile: fallible({
    input: gitFileContentKeySchema,
    data: z.object({ content: z.string().nullable() }),
    error: gitCommandErrorSchema,
  }),
  download: downloadFile({
    input: gitFileContentKeySchema,
    meta: downloadMetaSchema,
    error: downloadErrorSchema,
  }),
  getLog: fallible({
    input: checkoutSelectorSchema.extend({ options: gitLogOptionsSchema.optional() }),
    data: gitLogResultSchema,
    error: gitCommandErrorSchema,
  }),
  getCommit: fallible({
    input: checkoutSelectorSchema.extend({ hash: gitCommitHashSchema }),
    data: z.object({ commit: commitSchema.nullable() }),
    error: gitCommandErrorSchema,
  }),
  getCommitFiles: fallible({
    input: checkoutSelectorSchema.extend({ hash: gitCommitHashSchema }),
    data: z.object({ files: z.array(commitFileSchema) }),
    error: gitCommandErrorSchema,
  }),
  blame: fallible({
    input: checkoutSelectorSchema.extend({
      path: gitFilePathSchema,
      ref: safeGitRevisionSchema.optional(),
    }),
    data: blameResultSchema,
    error: gitCommandErrorSchema,
  }),

  push: liveJob({
    input: pushJobInputSchema,
    progress: transferProgressSchema,
    result: z.object({ output: z.string() }),
    error: pushErrorSchema,
  }),
  publish: liveJob({
    input: publishJobInputSchema,
    progress: transferProgressSchema,
    result: z.object({ output: z.string() }),
    error: pushErrorSchema,
  }),
  pull: liveJob({
    input: pullJobInputSchema,
    progress: transferProgressSchema,
    result: z.object({ output: z.string() }),
    error: pullErrorSchema,
  }),
});

export type GitCheckoutContract = typeof gitCheckoutContract;
