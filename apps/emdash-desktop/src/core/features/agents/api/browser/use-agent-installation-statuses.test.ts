import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { asAgentProviderId } from '@emdash/plugins/agents/types';
import { ok } from '@emdash/shared';
import { defineContract } from '@emdash/wire/rpc';
import { createTestWire } from '@emdash/wire/testing';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentInstallationStatus,
  AgentPayload,
  DependencyStatus,
} from '@core/primitives/agents/api';
import { agentsContract } from '../contract';
import { useAgentInstallationStatuses } from './use-agent-installation-statuses';
import { useAgents } from './use-agents';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let wire: ReturnType<typeof createAgentsWire> | undefined;

vi.mock('@core/features/agents/api/browser/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAgentsClient: async () => wire!.client,
}));

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));

describe('useAgentInstallationStatuses', () => {
  let dom: JSDOM;
  let root: Root;
  let container: HTMLDivElement;
  let queryClient: QueryClient;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);

    queryClient = new QueryClient();
    container = dom.window.document.getElementById('root') as HTMLDivElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    act(() => root.unmount());
    queryClient.clear();
    await wire?.dispose();
    wire = undefined;
    vi.unstubAllGlobals();
    dom.window.close();
  });

  // Settings → Agents groups its rows by the status in the agents list, not the statuses query.
  const listed = () => container.querySelector('[data-testid="agents-list"]')?.textContent;
  const statuses = () => container.querySelector('[data-testid="statuses"]')?.textContent;

  // Waits out every query and mutation, plus the tick on which react-query notifies its observers,
  // inside act so the renders they schedule are flushed on return.
  const settle = () =>
    act(async () => {
      await vi.waitFor(() => expect(queryClient.isFetching() + queryClient.isMutating()).toBe(0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

  async function renderMissingAgent() {
    wire = createAgentsWire();
    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(Probe)
        )
      );
    });
    await settle();
    expect(listed()).toBe('missing');
    expect(statuses()).toBe('missing');
  }

  async function click(action: 'refresh' | 'install') {
    const button = container.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
    await act(async () => button?.click());
    await settle();
  }

  it('refetches the agents list after Refresh re-probes the host', async () => {
    await renderMissingAgent();

    await click('refresh');

    expect(statuses()).toBe('available');
    expect(listed()).toBe('available');
  });

  it('refetches the agents list after an install succeeds', async () => {
    await renderMissingAgent();

    await click('install');

    expect(statuses()).toBe('available');
    expect(listed()).toBe('available');
  });
});

function Probe() {
  const { data: agents } = useAgents(LOCAL_HOST_REF);
  const { data: statuses, probeAll, install } = useAgentInstallationStatuses(LOCAL_HOST_REF);
  return React.createElement(
    'div',
    {},
    React.createElement('span', { 'data-testid': 'agents-list' }, agents?.[0]?.status ?? ''),
    React.createElement('span', { 'data-testid': 'statuses' }, statuses?.[0]?.status ?? ''),
    React.createElement('button', { 'data-action': 'refresh', onClick: () => probeAll() }),
    React.createElement('button', {
      'data-action': 'install',
      onClick: () => install({ id: asAgentProviderId('fake-agent') }),
    })
  );
}

function createAgentsWire() {
  // Like the host, both reads project the one dependency snapshot, which a probe or an install
  // rewrites.
  let status: DependencyStatus = 'missing';
  const installation = (): AgentInstallationStatus => ({
    id: 'fake-agent',
    status,
    version: null,
    latestVersion: null,
    updateAvailable: false,
    command: status === 'available' ? '/usr/local/bin/fake-agent' : null,
    installations: [],
    used: { kind: 'auto' },
    usedId: 'auto',
    installOptions: [],
  });
  const contract = defineContract({
    list: agentsContract.list,
    listAgentInstallationStatus: agentsContract.listAgentInstallationStatus,
    probeAll: agentsContract.probeAll,
    install: agentsContract.install,
  });
  return createTestWire(contract, {
    list: async () => ok([{ ...installation(), name: 'Fake Agent' } as AgentPayload]),
    listAgentInstallationStatus: async () => ok([installation()]),
    probeAll: async () => {
      status = 'available';
      return ok();
    },
    install: {
      run: async () => {
        status = 'available';
        return ok(installation());
      },
    },
  });
}
