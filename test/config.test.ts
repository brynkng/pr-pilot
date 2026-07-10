/**
 * Config / client-id + app-slug resolution tests:
 *  - resolveClientId / resolveAppSlug return the options override when a non-blank
 *    one is stored;
 *  - fall back to the baked-in constant otherwise (empty in this build → undefined);
 *  - a blank override is ignored;
 *  - saveClientIdOverride / saveAppSlugOverride write a trimmed value and clear on
 *    blank input.
 */
import { describe, expect, it } from 'vitest';
import {
  APP_SLUG_OVERRIDE_STORAGE_KEY,
  CLIENT_ID_OVERRIDE_STORAGE_KEY,
  GITHUB_APP_SLUG,
  GITHUB_OAUTH_CLIENT_ID,
  resolveAppSlug,
  resolveClientId,
  saveAppSlugOverride,
  saveClientIdOverride,
  HISTORY_SIGNALS_ENABLED_STORAGE_KEY,
  loadHistorySignalsEnabled,
  saveHistorySignalsEnabled,
  AUTO_OPEN_ENABLED_STORAGE_KEY,
  loadAutoOpenEnabled,
  saveAutoOpenEnabled,
  authorModeStorageKey,
  loadAuthorModeEdits,
  saveAuthorModeEdits,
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

describe('resolveAppSlug', () => {
  it('prefers a non-blank stored override', async () => {
    const storage = new MemStorage();
    await storage.set({ [APP_SLUG_OVERRIDE_STORAGE_KEY]: '  my-app  ' });
    expect(await resolveAppSlug(storage)).toBe('my-app');
  });

  it('falls back to the baked-in constant when no override is set', async () => {
    const storage = new MemStorage();
    // The shipped constant is an empty placeholder → undefined here.
    expect(await resolveAppSlug(storage)).toBe(GITHUB_APP_SLUG.trim() || undefined);
  });

  it('ignores a blank override', async () => {
    const storage = new MemStorage();
    await storage.set({ [APP_SLUG_OVERRIDE_STORAGE_KEY]: '   ' });
    expect(await resolveAppSlug(storage)).toBe(GITHUB_APP_SLUG.trim() || undefined);
  });
});

describe('saveAppSlugOverride', () => {
  it('stores a trimmed slug', async () => {
    const storage = new MemStorage();
    await saveAppSlugOverride('  pr-pilot  ', storage);
    expect((await storage.get(APP_SLUG_OVERRIDE_STORAGE_KEY))[APP_SLUG_OVERRIDE_STORAGE_KEY]).toBe(
      'pr-pilot',
    );
  });

  it('clears the override when given a blank value', async () => {
    const storage = new MemStorage();
    await saveAppSlugOverride('my-app', storage);
    await saveAppSlugOverride('   ', storage);
    expect(
      (await storage.get(APP_SLUG_OVERRIDE_STORAGE_KEY))[APP_SLUG_OVERRIDE_STORAGE_KEY],
    ).toBeUndefined();
  });
});

describe('auto-open preference', () => {
  it('defaults to ON when unset or storage is unreadable', async () => {
    expect(await loadAutoOpenEnabled(new MemStorage())).toBe(true);
    const throwing = {
      get: async (): Promise<Record<string, unknown>> => {
        throw new Error('storage unavailable');
      },
    };
    expect(await loadAutoOpenEnabled(throwing)).toBe(true);
  });

  it('round-trips a disabled preference', async () => {
    const storage = new MemStorage();
    await saveAutoOpenEnabled(false, storage);
    expect(
      (await storage.get(AUTO_OPEN_ENABLED_STORAGE_KEY))[AUTO_OPEN_ENABLED_STORAGE_KEY],
    ).toBe(false);
    expect(await loadAutoOpenEnabled(storage)).toBe(false);
  });

  it('ignores a non-boolean stored value', async () => {
    const storage = new MemStorage();
    await storage.set({ [AUTO_OPEN_ENABLED_STORAGE_KEY]: 'nope' });
    expect(await loadAutoOpenEnabled(storage)).toBe(true);
  });
});

describe('history-signals preference', () => {
  it('defaults to OFF when unset or storage is unreadable', async () => {
    expect(await loadHistorySignalsEnabled(new MemStorage())).toBe(false);
    const throwing = {
      get: async (): Promise<Record<string, unknown>> => {
        throw new Error('storage unavailable');
      },
    };
    expect(await loadHistorySignalsEnabled(throwing)).toBe(false);
  });

  it('round-trips an enabled preference', async () => {
    const storage = new MemStorage();
    await saveHistorySignalsEnabled(true, storage);
    expect(
      (await storage.get(HISTORY_SIGNALS_ENABLED_STORAGE_KEY))[HISTORY_SIGNALS_ENABLED_STORAGE_KEY],
    ).toBe(true);
    expect(await loadHistorySignalsEnabled(storage)).toBe(true);
  });

  it('ignores a non-boolean stored value', async () => {
    const storage = new MemStorage();
    await storage.set({ [HISTORY_SIGNALS_ENABLED_STORAGE_KEY]: 'yes' });
    expect(await loadHistorySignalsEnabled(storage)).toBe(false);
  });
});

describe('authorModeStorageKey / loadAuthorModeEdits / saveAuthorModeEdits (feat/author-mode-annotations U10)', () => {
  const pr = { owner: 'octocat', repo: 'hello-world', number: 42 };

  it('keys the storage entry by PR identity', () => {
    expect(authorModeStorageKey(pr)).toBe('authorMode.edits.octocat/hello-world/42');
  });

  it('defaults to an empty edit set when unset', async () => {
    const storage = new MemStorage();
    expect(await loadAuthorModeEdits(pr, storage)).toEqual({ chunks: {} });
  });

  it('round-trips a saved edit set', async () => {
    const storage = new MemStorage();
    await saveAuthorModeEdits(pr, { prNote: 'note', chunks: { a: { important: true, note: 'aside' } } }, storage);
    expect(await loadAuthorModeEdits(pr, storage)).toEqual({
      prNote: 'note',
      chunks: { a: { important: true, note: 'aside' } },
    });
  });

  it('defensively normalizes a malformed stored value rather than throwing', async () => {
    const storage = new MemStorage();
    await storage.set({
      [authorModeStorageKey(pr)]: { prNote: 42, chunks: { a: { important: 'yes', note: 7 }, b: 'not an object' } },
    });
    expect(await loadAuthorModeEdits(pr, storage)).toEqual({ chunks: { a: {} } });
  });

  it('falls back to an empty edit set when storage is unreadable', async () => {
    const throwing = {
      async get(): Promise<Record<string, unknown>> {
        throw new Error('unavailable');
      },
    };
    expect(await loadAuthorModeEdits(pr, throwing)).toEqual({ chunks: {} });
  });
});
