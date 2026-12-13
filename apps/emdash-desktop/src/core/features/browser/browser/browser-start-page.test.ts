import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BrowserStartPage, formatServerAddress } from './browser-start-page';

describe('BrowserStartPage', () => {
  const renderStartPage = (devServerUrls: string[]) =>
    renderToStaticMarkup(createElement(BrowserStartPage, { devServerUrls, onOpenUrl: vi.fn() }));

  it('lists a dev server detected on the IPv6 loopback', () => {
    // previewServerUrl brackets the IPv6 host, and URL.hostname keeps the brackets.
    const html = renderStartPage(['http://[::1]:8000/']);

    expect(html).toContain('Local servers');
    expect(html.match(/<button/g) ?? []).toHaveLength(1);
    expect(html).toContain('[::1]:8000');
  });

  it('titles every loopback server by its port', () => {
    const html = renderStartPage([
      'http://localhost:5173/',
      'http://127.0.0.1:3000/',
      'http://[::1]:8000/',
    ]);

    expect(html).toContain('Port 5173');
    expect(html).toContain('Port 3000');
    expect(html).toContain('Port 8000');
  });

  it('leaves non-loopback URLs out of the list', () => {
    const html = renderStartPage(['http://[2001:db8::1]:5173/', 'https://example.com/']);

    expect(html).not.toContain('Local servers');
  });
});

describe('formatServerAddress', () => {
  it('shows host and port for local dev server URLs', () => {
    expect(formatServerAddress('http://localhost:5174/')).toBe('localhost:5174');
  });

  it('omits the port when the URL uses the protocol default', () => {
    expect(formatServerAddress('https://example.localhost/')).toBe('example.localhost');
  });

  it('falls back to the raw URL when parsing fails', () => {
    expect(formatServerAddress('not a url')).toBe('not a url');
  });
});
