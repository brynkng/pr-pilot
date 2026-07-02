/**
 * U2/U3.1 options-page (token-intake) tests:
 *  - the options page writes the pasted token via GithubUserTokenProvider.persistPat
 *    to chrome.storage.local pinned at TRUSTED_CONTEXTS (as the structured credential);
 *  - after save, the token is cleared from the input (never lingers in the DOM);
 *  - the SAME storage is unreadable from a simulated content-script (untrusted)
 *    context — the token never reaches the page world (KTD2);
 *  - empty input is rejected; clear() removes the stored credential;
 *  - a storage failure surfaces to the status line without echoing the token.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { bindOptionsPage, type OptionsElements } from '../../src/options/index.js';
import {
  GithubUserTokenProvider,
  USER_TOKEN_STORAGE_KEY,
  TOKEN_ACCESS_LEVEL,
} from '../../src/background/github/auth.js';
import { FakeStorageArea, installChromeStorage, uninstallChrome } from '../background/github/helpers.js';

afterEach(() => uninstallChrome());

/** A fake element surface capturing status + handlers, driven directly. */
function fakeElements(): OptionsElements & {
  clicks: { save: () => void; clear: () => void; reveal: () => void };
  lastStatus: { message: string; tone: string };
  input: { value: string; type: string };
} {
  const handlers: Record<string, () => void> = {};
  const input = { value: '', type: 'password' };
  const lastStatus = { message: '', tone: '' };
  const els: OptionsElements = {
    tokenInput: input,
    saveButton: {
      disabled: false,
      addEventListener(_t, h) {
        handlers['save'] = h;
      },
    },
    clearButton: {
      disabled: false,
      addEventListener(_t, h) {
        handlers['clear'] = h;
      },
    },
    revealButton: {
      addEventListener(_t, h) {
        handlers['reveal'] = h;
      },
    },
    setStatus(message, tone) {
      lastStatus.message = message;
      lastStatus.tone = tone;
    },
  };
  return {
    ...els,
    input,
    lastStatus,
    clicks: {
      save: () => handlers['save']?.(),
      clear: () => handlers['clear']?.(),
      reveal: () => handlers['reveal']?.(),
    },
  };
}

describe('options page token intake', () => {
  it('persists the pasted token at TRUSTED_CONTEXTS (structured credential) and clears the field', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const els = fakeElements();
    const provider = new GithubUserTokenProvider({
      storage: area as unknown as chrome.storage.StorageArea,
    });
    const { save } = bindOptionsPage(els, { provider });

    els.input.value = '  github_pat_secret123  ';
    await save();

    // Stored (trimmed) as the structured credential under the new key, pinned
    // trusted-only, and readable back through the provider.
    const stored = JSON.parse(String((await area.get(USER_TOKEN_STORAGE_KEY))[USER_TOKEN_STORAGE_KEY])) as {
      source: string;
      accessToken: string;
    };
    expect(stored).toEqual({ source: 'pat', accessToken: 'github_pat_secret123' });
    expect(await provider.getToken()).toBe('github_pat_secret123');
    expect(area.accessLevel).toBe(TOKEN_ACCESS_LEVEL);
    expect(area.setAccessLevelCalls).toBeGreaterThan(0);
    // The secret does not linger in the input after a successful save.
    expect(els.input.value).toBe('');
    expect(els.lastStatus.tone).toBe('ok');
  });

  it('is NOT readable from a simulated content-script (untrusted) context', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const els = fakeElements();
    const provider = new GithubUserTokenProvider({
      storage: area as unknown as chrome.storage.StorageArea,
    });
    const { save } = bindOptionsPage(els, { provider });

    els.input.value = 'github_pat_secret123';
    await save();

    // The content-script world tries to read storage.local.
    area.callerContext = 'untrusted';
    const contentScriptProvider = new GithubUserTokenProvider({
      storage: area as unknown as chrome.storage.StorageArea,
    });
    await expect(contentScriptProvider.getToken()).rejects.toThrow(/not allowed from this context/i);
  });

  it('rejects an empty token with an error status and no write', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const els = fakeElements();
    const provider = new GithubUserTokenProvider({
      storage: area as unknown as chrome.storage.StorageArea,
    });
    const { save } = bindOptionsPage(els, { provider });

    els.input.value = '   ';
    await save();

    expect(els.lastStatus.tone).toBe('error');
    expect((await area.get(USER_TOKEN_STORAGE_KEY))[USER_TOKEN_STORAGE_KEY]).toBeUndefined();
  });

  it('clear() removes the stored credential', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const els = fakeElements();
    const provider = new GithubUserTokenProvider({
      storage: area as unknown as chrome.storage.StorageArea,
    });
    const { save, clear } = bindOptionsPage(els, { provider });

    els.input.value = 'github_pat_secret123';
    await save();
    expect(await provider.getToken()).toBe('github_pat_secret123');

    await clear();
    expect((await area.get(USER_TOKEN_STORAGE_KEY))[USER_TOKEN_STORAGE_KEY]).toBeUndefined();
    expect(await provider.getToken()).toBeUndefined();
    expect(els.lastStatus.tone).toBe('ok');
  });

  it('surfaces a storage failure without echoing the token', async () => {
    const failing = {
      async persistPat(_token: string): Promise<void> {
        throw new Error('quota exceeded');
      },
      async clear(): Promise<void> {},
    };
    const els = fakeElements();
    const { save } = bindOptionsPage(els, { provider: failing });

    els.input.value = 'github_pat_super_secret';
    await save();

    expect(els.lastStatus.tone).toBe('error');
    expect(els.lastStatus.message).toContain('quota exceeded');
    // The token value must never appear in a surfaced status message.
    expect(els.lastStatus.message).not.toContain('github_pat_super_secret');
  });
});
