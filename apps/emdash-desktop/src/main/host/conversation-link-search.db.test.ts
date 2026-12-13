/**
 * Linking a conversation into a task from the machine page only rewrites the row's
 * project/task annotation. Typed palette search matches conversations on the task stored in
 * their search index row, so that row has to follow the conversation into its new task.
 */
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationEvents } from '@core/features/conversations/api/node/conversation-events';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import { mapConversationRowToConversation } from '@core/features/conversations/api/node/utils';
import { linkConversationToTask } from '@core/features/conversations/node/link-conversation-to-task';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import { createSearchService, type SearchService } from '@core/features/search/node/search-service';

type Owner = { projectId: string; taskId: string };

describe('linked conversation search', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let service: SearchService;
  let unsubscribe: (() => void)[] = [];

  const source: Owner = { projectId: 'p1', taskId: 't1' };
  const sibling: Owner = { projectId: 'p1', taskId: 't2' };
  const otherProject: Owner = { projectId: 'p2', taskId: 't3' };
  const hostRecord = { id: 'conv-1', title: 'Triage Alpha', location: 'local' } as const;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    fixture.sqlite.exec(`
      INSERT INTO projects (id, name) VALUES ('p1', 'P1'), ('p2', 'P2');
      INSERT INTO tasks (id, project_id, name, status) VALUES
        ('t1', 'p1', 'T1', 'in_progress'),
        ('t2', 'p1', 'T2', 'in_progress'),
        ('t3', 'p2', 'T3', 'in_progress');
    `);
    unsubscribe = [];
    // Keep the real conversation subscriptions, but drop them again after each test.
    const onConversation = conversationEvents.on.bind(conversationEvents);
    vi.spyOn(conversationEvents, 'on').mockImplementation((name, handler) => {
      const off = onConversation(name, handler);
      unsubscribe.push(off);
      return off;
    });
    vi.spyOn(projectEvents, 'on').mockImplementation(() => () => {});
    service = createSearchService({
      db: fixture.db,
      sqlite: fixture.sqlite,
      tasks: { on: vi.fn() },
      acquireWorkspaceRuntime: async () => null,
      searchFileSearchRoot: async () => [],
      getSearchExclusions: async () => [],
    });
    service.initialize();
  });

  afterEach(() => {
    for (const off of unsubscribe) off();
    vi.restoreAllMocks();
    fixture?.close();
  });

  const search = (context: Owner) =>
    service.searchEntities({ kind: 'conversation', query: 'Triage', context });
  const hit = (owner: Owner) => [expect.objectContaining({ id: hostRecord.id, ...owner })];

  it.each([
    ['another task of its project', sibling],
    ['a task of another project', otherProject],
  ])('finds a conversation moved to %s only in that task', async (_label, destination) => {
    // Created in the source task the way createConversation announces it.
    const row = createConversationRegistry(fixture.db).register({ ...hostRecord, ...source });
    const created = mapConversationRowToConversation(row);
    if (!created) throw new Error('expected a task-linked conversation');
    conversationEvents._emit('conversation:created', created);
    await expect(search(source)).resolves.toEqual(hit(source));

    await linkConversationToTask(fixture.db, { conversationId: hostRecord.id, ...destination });

    await expect(search(destination)).resolves.toEqual(hit(destination));
    await expect(search(source)).resolves.toEqual([]);
  });

  it('finds a host conversation that had no task once it is linked into one', async () => {
    // Mirrored from a host snapshot: nothing announced it, so it was never indexed.
    createConversationRegistry(fixture.db).adopt(hostRecord);

    await linkConversationToTask(fixture.db, { conversationId: hostRecord.id, ...sibling });

    await expect(search(sibling)).resolves.toEqual(hit(sibling));
  });
});
