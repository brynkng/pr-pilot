/**
 * Config / client-id resolution tests:
 *  - resolveClientId returns the options override when a non-blank one is stored;
 *  - falls back to the baked-in constant otherwise (empty in this build → undefined);
 *  - a blank override is ignored;
 *  - saveClientIdOverride writes a trimmed value and clears on blank input.
 */
import { describe, expect, it } from 'vitest';
import {
  CLIENT_ID_OVERRIDE_STORAGE_KEY,
  GITHUB_OAUTH_CLIENT_ID,
  resolveClientId,
  saveClientIdOverride,
} from '../src/config.js';

/** A tiny in-memory storage area satisfying the config storage surface. */
class MemStorage {
  #data = new Map<string, unknown>();
  async get(key: string): Promise<Record<string, unknown>> {
    return this.#data.has(key) ? { [key]: this.#data.get(key) } : {};
  }
  async set(items: Record<string, unknown>): Promise<void> {
    for (const [k, v] of Object.entries(items)) this.#data.set(k, v);
  }
  async remove(key: string): Promise<void> {
    this.#data.delete(key);
  }
}

describe('resolveClientId', () => {
  it('prefers a non-blank stored override', async () => {
    const storage = new MemStorage();
    await storage.set({ [CLIENT_ID_OVERRIDE_STORAGE_KEY]: '  Iv1.override  ' });
    expect(await resolveClientId(storage)).toBe('Iv1.override');
  });

  it('falls back to the baked-in constant when no override is set', async () => {
    const storage = new MemStorage();
    const resolved = await resolveClientId(storage);
    // The shipped constant is an empty placeholder → undefined here.
    expect(resolved).toBe(GITHUB_OAUTH_CLIENT_ID.trim() || undefined);
  });

  it('ignores a blank override', async () => {
    const storage = new MemStorage();
    await storage.set({ [CLIENT_ID_OVERRIDE_STORAGE_KEY]: '   ' });
    expect(await resolveClientId(storage)).toBe(GITHUB_OAUTH_CLIENT_ID.trim() || undefined);
  });
});

describe('saveClientIdOverride', () => {
  it('stores a trimmed client id', async () => {
    const storage = new MemStorage();
    await saveClientIdOverride('  Iv1.abc  ', storage);
    expect((await storage.get(CLIENT_ID_OVERRIDE_STORAGE_KEY))[CLIENT_ID_OVERRIDE_STORAGE_KEY]).toBe(
      'Iv1.abc',
    );
  });

  it('clears the override when given a blank value', async () => {
    const storage = new MemStorage();
    await saveClientIdOverride('Iv1.abc', storage);
    await saveClientIdOverride('   ', storage);
    expect(
      (await storage.get(CLIENT_ID_OVERRIDE_STORAGE_KEY))[CLIENT_ID_OVERRIDE_STORAGE_KEY],
    ).toBeUndefined();
  });
});
