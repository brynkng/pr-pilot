/**
 * U3 auth tests (plan §U3 test scenarios):
 *  - token stored via the options-page path persists at TRUSTED_CONTEXTS;
 *  - it is retrievable from the (trusted) service worker;
 *  - it is NOT readable from a simulated non-SW / content-script (untrusted)
 *    context;
 *  - blank/absent tokens resolve to undefined; clear() removes it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { PatTokenProvider, PAT_STORAGE_KEY, TOKEN_ACCESS_LEVEL } from '../../../src/background/github/auth.js';
import { FakeStorageArea, installChromeStorage, uninstallChrome } from './helpers.js';

afterEach(() => uninstallChrome());

describe('PatTokenProvider', () => {
  it('persists a token pinned to TRUSTED_CONTEXTS and reads it back in the SW', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const provider = new PatTokenProvider(area as unknown as chrome.storage.StorageArea);

    await provider.persist('ghp_secretTokenValue');

    // Access level is pinned to trusted-only.
    expect(area.setAccessLevelCalls).toBeGreaterThan(0);
    expect(area.accessLevel).toBe(TOKEN_ACCESS_LEVEL);
    // Stored under the documented key.
    expect((await area.get(PAT_STORAGE_KEY))[PAT_STORAGE_KEY]).toBe('ghp_secretTokenValue');
    // Retrievable from the trusted (service-worker) context.
    expect(await provider.getToken()).toBe('ghp_secretTokenValue');
  });

  it('is NOT readable from a non-SW (untrusted / content-script) context', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const provider = new PatTokenProvider(area as unknown as chrome.storage.StorageArea);
    await provider.persist('ghp_secretTokenValue');

    // Simulate the content-script world reading storage.local.
    area.callerContext = 'untrusted';
    await expect(provider.getToken()).rejects.toThrow(/not allowed from this context/i);
  });

  it('resolves undefined when unset and after clear(), and trims blanks', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const provider = new PatTokenProvider(area as unknown as chrome.storage.StorageArea);

    expect(await provider.getToken()).toBeUndefined();

    await area.set({ [PAT_STORAGE_KEY]: '   ' });
    expect(await provider.getToken()).toBeUndefined();

    await provider.persist('ghp_x');
    expect(await provider.getToken()).toBe('ghp_x');
    await provider.clear();
    expect(await provider.getToken()).toBeUndefined();
  });

  it('defaults to chrome.storage.local when no area is injected', async () => {
    const area = new FakeStorageArea();
    installChromeStorage(area);
    const provider = new PatTokenProvider(); // uses chrome.storage.local
    await provider.persist('ghp_default');
    expect(await provider.getToken()).toBe('ghp_default');
    expect(area.accessLevel).toBe(TOKEN_ACCESS_LEVEL);
  });
});
