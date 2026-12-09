import { EventEmitter } from 'node:events';
import * as os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';

type FakeResponse = { status: number; chunks: Buffer[]; headers?: Record<string, string> };

const network = vi.hoisted(() => ({
  responses: new Map<string, FakeResponse>(),
  requested: [] as string[],
}));

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

vi.mock('@emdash/shared/logger', () => ({
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

vi.mock('node:https', () => ({
  get: (url: string, _options: unknown, onResponse: (res: EventEmitter) => void) => {
    network.requested.push(url);
    const req = Object.assign(new EventEmitter(), {
      setTimeout: () => req,
      destroy: (error?: Error) => req.emit('error', error),
    });
    const parsed = new URL(url);
    const response = network.responses.get(parsed.searchParams.get('cursor') ?? '');
    queueMicrotask(() => {
      const res = Object.assign(new EventEmitter(), {
        statusCode: response?.status ?? 404,
        headers: response?.headers ?? {},
        resume: () => res,
      });
      onResponse(res);
      for (const chunk of response?.chunks ?? []) res.emit('data', chunk);
      res.emit('end');
    });
    return req;
  },
}));

function registryPage(names: string[], nextCursor?: string) {
  return {
    servers: names.map((name) => ({
      server: {
        name: `io.example/${name}`,
        title: `${name} — server ✓`,
        description: `Описание ${name} 🚀`,
        websiteUrl: `https://example.com/${name}`,
        remotes: [{ type: 'streamable-http', url: `https://example.com/${name}/mcp` }],
      },
      _meta: { 'io.modelcontextprotocol.registry/official': { isLatest: true } },
    })),
    metadata: { nextCursor, count: names.length },
  };
}

/** Splits the JSON body inside a multi-byte character to exercise chunk boundaries. */
function splitInsideMultibyte(body: unknown): Buffer[] {
  const bytes = Buffer.from(JSON.stringify(body), 'utf8');
  const emoji = bytes.indexOf(Buffer.from('🚀', 'utf8'));
  return [bytes.subarray(0, emoji + 2), bytes.subarray(emoji + 2)];
}

describe('CatalogService MCP registry', () => {
  afterEach(() => {
    network.responses.clear();
    network.requested.length = 0;
  });

  it('reads wrapped v0.1 entries across pages and decodes split UTF-8', async () => {
    network.responses.set('', {
      status: 200,
      chunks: splitInsideMultibyte(registryPage(['alpha'], 'c1')),
    });
    network.responses.set('c1', {
      status: 200,
      chunks: splitInsideMultibyte(registryPage(['beta'])),
    });
    const { CatalogService } = await import('./catalog-service');

    const catalog = await new CatalogService().getMcpCatalog({
      featuredOnly: false,
      registryBaseUrl: 'https://registry.test',
    });

    expect(network.requested).toHaveLength(2);
    const alpha = catalog.find((entry) => entry.key === 'alpha');
    const beta = catalog.find((entry) => entry.key === 'beta');
    expect(alpha).toMatchObject({
      name: 'alpha — server ✓',
      description: 'Описание alpha 🚀',
      docsUrl: 'https://example.com/alpha',
      defaultConfig: { type: 'http', url: 'https://example.com/alpha/mcp' },
    });
    expect(beta?.description).toBe('Описание beta 🚀');
  });

  it('maps npm packages from the camelCase registry schema', async () => {
    network.responses.set('', {
      status: 200,
      chunks: [
        Buffer.from(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: 'io.example/npm-tool',
                  description: 'npm tool',
                  packages: [
                    {
                      registryType: 'npm',
                      identifier: '@example/npm-tool',
                      version: '1.2.3',
                      packageArguments: [{ type: 'positional', value: '--stdio' }],
                    },
                  ],
                },
              },
            ],
            metadata: { count: 1 },
          })
        ),
      ],
    });
    const { CatalogService } = await import('./catalog-service');

    const catalog = await new CatalogService().getMcpCatalog({
      featuredOnly: false,
      registryBaseUrl: 'https://registry-npm.test',
    });

    expect(catalog.find((entry) => entry.key === 'npm-tool')?.defaultConfig).toEqual({
      command: 'npx',
      args: ['-y', '@example/npm-tool@1.2.3', '--stdio'],
    });
  });
});
