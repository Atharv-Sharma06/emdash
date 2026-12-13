import { ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { ConversationRemovalBroker } from '@core/features/conversations/api/node/operations/conversation-removal';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import type { ConversationProvider } from '@core/features/conversations/api/node/types';
import type { TaskProvider } from '@core/features/projects/api/node/project-provider';
import { deleteConversation } from './deleteConversation';
import { hydrateConversation } from './hydrateConversation';
import { launchTuiConversation } from './launch-tui-conversation';

const PROJECT_ID = 'project-1';
const TASK_ID = 'task-1';
const CONVERSATION_ID = 'conversation-1';

const telemetry = { capture: () => {} };
const reachableHost: ConversationRemovalBroker = {
  client: async () =>
    ok({
      acp: { terminate: async () => {} },
      tuiAgents: { delete: async () => {} },
      conversations: { delete: async () => ok<void>() },
    }),
};

/**
 * Deleting a conversation kills its session and untracks the registry row; the row itself
 * stays. Hydration has to treat that row as gone, or it starts the deleted conversation's
 * agent again with nothing left in the UI to stop it.
 */
describe('hydrating a deleted conversation', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let ensureSession: Mock<ConversationProvider['ensureSession']>;
  let taskSessions: { getTask: () => TaskProvider };

  beforeEach(async () => {
    fixture = await openFixture('empty');
    fixture.sqlite
      .prepare(`INSERT INTO projects (id, name) VALUES (?, ?)`)
      .run(PROJECT_ID, 'Project');
    fixture.sqlite
      .prepare(`INSERT INTO tasks (id, project_id, name, status) VALUES (?, ?, ?, 'running')`)
      .run(TASK_ID, PROJECT_ID, 'Task');

    ensureSession = vi.fn<ConversationProvider['ensureSession']>(async () => ({
      outcome: 'resumed',
    }));
    const task: TaskProvider = {
      taskId: TASK_ID,
      taskBranch: undefined,
      sourceBranch: undefined,
      conversations: {
        ensureSession,
        detachSession: async () => {},
        stopSession: async () => {},
        deleteSession: async () => {},
        destroyAll: async () => {},
        detachAll: async () => {},
      },
    };
    taskSessions = { getTask: () => task };
  });

  afterEach(() => {
    fixture.close();
  });

  function seedConversation(type: 'pty' | 'acp', providerSessionId: string | null): void {
    createConversationRegistry(fixture.db).register({
      id: CONVERSATION_ID,
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      title: 'Claude',
      provider: 'claude',
      type,
      location: 'local',
      sshConnectionId: null,
      providerSessionId,
      config:
        type === 'acp'
          ? { version: '1', type: 'acp' }
          : { version: '1', type: 'pty', initialPrompt: 'hello' },
    });
  }

  /** The task-scoped delete against a reachable host, as the sidebar issues it. */
  async function deleteSeededConversation(): Promise<void> {
    await deleteConversation(
      fixture.db,
      reachableHost,
      PROJECT_ID,
      TASK_ID,
      CONVERSATION_ID,
      telemetry
    );
    expect(createConversationRegistry(fixture.db).getLive(CONVERSATION_ID)).toBeUndefined();
  }

  function hydrate(): Promise<void> {
    return hydrateConversation(
      fixture.db,
      taskSessions,
      PROJECT_ID,
      TASK_ID,
      CONVERSATION_ID,
      telemetry
    );
  }

  it('still resumes a conversation that was not deleted', async () => {
    seedConversation('pty', 'native-session');

    await hydrate();

    expect(ensureSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ mode: 'resume' })
    );
  });

  it.each([
    // Unguarded, this resumes the agent that the delete killed...
    ['a spawned PTY', 'pty', 'native-session'],
    // ...and this starts a fresh agent with the conversation's initial prompt.
    ['a never spawned PTY', 'pty', null],
    // ACP rows return before the launch, so only hydrate's own lookup can reject them.
    ['an ACP', 'acp', 'native-session'],
  ] as const)(
    'refuses to hydrate %s conversation after its deletion',
    async (_kind, type, providerSessionId) => {
      seedConversation(type, providerSessionId);
      await deleteSeededConversation();

      await expect(hydrate()).rejects.toThrow('Conversation not found');
      expect(ensureSession).not.toHaveBeenCalled();
    }
  );

  it('refuses the launch itself, which reads the row again under the launch lock', async () => {
    seedConversation('pty', 'native-session');
    await deleteSeededConversation();

    await expect(
      launchTuiConversation({
        projectId: PROJECT_ID,
        taskId: TASK_ID,
        conversationId: CONVERSATION_ID,
        database: fixture.db,
        telemetry,
        taskSessions,
      })
    ).rejects.toThrow('Conversation not found');
    expect(ensureSession).not.toHaveBeenCalled();
  });
});
