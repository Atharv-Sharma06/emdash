import { ok } from '@emdash/shared';
import { deferred, waitFor } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { connect } from '../../api/connect';
import { defineContract, liveJob } from '../../api/define';
import { serve } from '../../api/serve';
import { memoryTransportPair } from '../../api/transports/memory';
import { replaceableTransport } from '../../api/transports/replaceable';
import { client } from '../../rpc/client';
import { createController } from '../../rpc/controller';
import { createTestWire } from '../../testing';
import { type LiveJobContext } from '../job';
import { createLiveJobReplicaCache, type ReplicaJobState } from './job';
import { createPlainStore } from './store';

const api = defineContract({
  build: liveJob({
    input: z.object({ name: z.string() }),
    progress: z.object({ step: z.string() }),
    result: z.object({ artifact: z.string() }),
    error: z.object({ message: z.string() }),
  }),
});

type BuildInput = { name: string };
type BuildProgress = { step: string };
type BuildResult = { artifact: string };

describe('createLiveJobReplicaCache', () => {
  it('starts jobs and retains terminal state for later acquire calls', async () => {
    const gate = deferred<void>();
    const { contractClient } = setup(async (input, ctx) => {
      await gate.promise;
      ctx.progress({ step: 'compile' });
      return { artifact: `${input.name}.zip` };
    });
    const jobs = createLiveJobReplicaCache(api.build, contractClient.build, { lingerMs: 100 });
    const lease = await jobs.start({ name: 'desktop' });
    const running = await lease.ready();
    const progress: BuildProgress[] = [];
    running.onProgress((entry) => progress.push(entry));

    gate.resolve();
    await waitFor(() => progress.length === 1);
    await expect(running.result).resolves.toEqual({ artifact: 'desktop.zip' });
    await lease.release();

    const retainedLease = jobs.acquire(running.jobId);
    const retained = await retainedLease.ready();
    expect(retained.getState()).toMatchObject({
      status: 'succeeded',
      result: { artifact: 'desktop.zip' },
    });

    await retainedLease.release();
    await jobs.dispose();
  });

  it('writes job state through to a custom store', async () => {
    const { contractClient } = setup(async (input, ctx) => {
      ctx.progress({ step: 'compile' });
      return { artifact: `${input.name}.zip` };
    });
    const stores: Array<ReturnType<typeof createPlainStore<ReplicaJobState<typeof api.build>>>> =
      [];
    const jobs = createLiveJobReplicaCache(api.build, contractClient.build, {
      store: () => {
        const store = createPlainStore<ReplicaJobState<typeof api.build>>();
        stores.push(store);
        return store;
      },
    });
    const lease = await jobs.start({ name: 'stored' });
    const running = await lease.ready();

    await waitFor(() => running.getState()?.status === 'succeeded');
    expect(stores[0]?.current()).toMatchObject({
      status: 'succeeded',
      result: { artifact: 'stored.zip' },
    });

    await lease.release();
    await jobs.dispose();
  });

  it('serves job state through createController from the local replica', async () => {
    const { contractClient } = setup(async (input) => ({ artifact: `${input.name}.zip` }));
    const jobs = createLiveJobReplicaCache(api.build, contractClient.build);
    const downstream = createTestWire(api, { build: jobs }).client;

    const started = await downstream.build.start({ name: 'served' });
    const handle = downstream.build.handle(started.jobId);

    await waitFor(async () => (await handle.snapshot()).data.status === 'succeeded');
    expect((await handle.snapshot()).data).toMatchObject({
      status: 'succeeded',
      result: { artifact: 'served.zip' },
    });

    await jobs.dispose();
  });
});

describe('createLiveJobReplicaCache across a reconnect', () => {
  /** A host process: the jobs it starts exist only in its controller, and run until `finish`. */
  function startHost(finish = new Promise<void>(() => {})) {
    const controller = createController(api, {
      build: {
        run: async (input) => {
          await finish;
          return ok({ artifact: `${input.name}.zip` });
        },
        toError: () => ({ message: 'failed' }),
      },
    });
    return {
      /** A new link to this process. */
      link() {
        const pair = memoryTransportPair();
        serve(pair.right, controller);
        return pair.left;
      },
    };
  }

  /** Starts a job over a link that can be replaced, as the link to a restartable host is. */
  async function startJob(host: ReturnType<typeof startHost>) {
    const transport = replaceableTransport();
    transport.install(host.link());
    const connection = connect(transport);
    const build = client(api, connection).build;
    const jobs = createLiveJobReplicaCache(api.build, build);
    const lease = await jobs.start({ name: 'desktop' });
    const job = await lease.ready();
    // A second listener on the job's topic: the topic is attached once this resolves, and it
    // records what the connection reports when it reattaches the topic.
    const reattachErrors: string[] = [];
    await build.handle(job.jobId).attach(() => {}, {
      onReattachError: (error, context) => reattachErrors.push(`${error.code}:${context.retrying}`),
    });
    return {
      transport,
      job,
      reattachErrors,
      async dispose() {
        await lease.release();
        await jobs.dispose();
        connection.dispose();
      },
    };
  }

  it('rejects the result of a running job whose host restarted and no longer knows it', async () => {
    const { transport, job, reattachErrors, dispose } = await startJob(startHost());

    // The host process is replaced by one that never started this job.
    transport.install(startHost().link());

    await expect(job.result).rejects.toMatchObject({ name: 'WireError', code: 'NOT_FOUND' });
    expect(reattachErrors).toEqual(['NOT_FOUND:false']);
    await dispose();
  });

  it('keeps a job running when a reattach fails because the link dropped again', async () => {
    const gate = deferred<void>();
    const host = startHost(gate.promise);
    const { transport, job, reattachErrors, dispose } = await startJob(host);

    // The new link drops before the reattach is answered; the next link reattaches.
    transport.install(host.link());
    transport.detach();
    await waitFor(() => reattachErrors.length === 1);
    transport.install(host.link());
    gate.resolve();

    await expect(job.result).resolves.toEqual({ artifact: 'desktop.zip' });
    expect(reattachErrors).toEqual(['DISCONNECTED:true']);
    await dispose();
  });
});

describe('createLiveJobReplicaCache with a result that carries a __proto__ key', () => {
  const looseApi = defineContract({
    build: liveJob({
      input: z.object({ name: z.string() }),
      progress: z.object({ step: z.string() }),
      result: z.looseObject({ artifact: z.string() }),
      error: z.object({ message: z.string() }),
    }),
  });

  it('mirrors the state downstream as a whole value without polluting or swapping prototypes', async () => {
    const upstream = createTestWire(looseApi, {
      build: {
        run: async () =>
          ok(
            JSON.parse('{"artifact":"x.zip","__proto__":{"isAdmin":true}}') as { artifact: string }
          ),
        toError: () => ({ message: 'failed' }),
      },
    }).client;
    const jobs = createLiveJobReplicaCache(looseApi.build, upstream.build);
    const downstream = createTestWire(looseApi, { build: jobs }).client;

    const started = await downstream.build.start({ name: 'served' });
    const handle = downstream.build.handle(started.jobId);
    await waitFor(async () => (await handle.snapshot()).data.status === 'succeeded');

    const final = (await handle.snapshot()).data;
    if (final.status !== 'succeeded') throw new Error(`expected succeeded, got ${final.status}`);
    const result = final.result as Record<string, unknown>;
    expect(result.artifact).toBe('x.zip');
    expect(result.isAdmin).toBeUndefined();
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
    await jobs.dispose();
  });
});

function setup(
  run: (input: BuildInput, ctx: LiveJobContext<BuildProgress>) => Promise<BuildResult> | BuildResult
) {
  const wire = createTestWire(api, {
    build: {
      run: async (input, ctx) => ok(await run(input as BuildInput, ctx)),
      toError: (error) => ({
        message: error instanceof Error ? error.message : String(error),
      }),
    },
  });
  return { contractClient: wire.client };
}
