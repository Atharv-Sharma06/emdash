import { createRoot } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClipboard } from './use-clipboard';

describe('createClipboard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('handles a rejected clipboard write without an unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    vi.stubGlobal('navigator', {
      clipboard: { writeText: () => Promise.reject(new Error('Document is not focused.')) },
    });
    try {
      await createRoot(async (dispose) => {
        const clipboard = createClipboard();
        clipboard.copy('text');
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(clipboard.copied()).toBe(false);
        dispose();
      });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('marks copied after a successful write', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: () => Promise.resolve() } });
    await createRoot(async (dispose) => {
      const clipboard = createClipboard();
      clipboard.copy('text');
      await Promise.resolve();
      await Promise.resolve();
      expect(clipboard.copied()).toBe(true);
      dispose();
    });
  });
});
