/**
 * U3 pulls tests (plan §U3 test scenarios):
 *  - paginated file fetch assembles the FULL set (follows Link: rel="next");
 *  - a file with an omitted `patch` is tolerated (previousPath likewise);
 *  - unknown status degrades without crashing;
 *  - `.gitattributes` at head ref returns text, and 404 → undefined;
 *  - fetchRawPrData assembles the RawPrData seam (pr/files/commits/gitattributes);
 *  - (Mode 2, U3) fetchIntent: matching listing, direct-fetch fallback, 404 → undefined.
 */
import { describe, expect, it, vi } from 'vitest';
import { GithubClient } from '../../../src/background/github/client.js';
import type { TokenProvider } from '../../../src/background/github/auth.js';
import {
  computeFileHistory,
  fetchCommits,
  fetchFileContent,
  fetchFiles,
  fetchGitattributes,
  fetchIntent,
  fetchRawPrData,
  fetchUnifiedDiff,
  parseNextLink,
  type RawPrData,
} from '../../../src/background/github/pulls.js';
import { jsonResponse, textResponse } from './helpers.js';

/** A 404 JSON response, as GitHub returns for a missing contents-API path. */
const notFound = (): Response => new Response('{"message":"Not Found"}', { status: 404 });

const tokens: TokenProvider = { getToken: async () => 'ghp_test' };
const clientWith = (fetchImpl: typeof fetch): GithubClient =>
  new GithubClient(tokens, { fetchImpl, maxRetries: 0 });

describe('parseNextLink', () => {
  it('extracts the rel="next" URL', () => {
    const link =
      '<https://api.github.com/repositories/1/pulls/1/files?per_page=100&page=2>; rel="next", ' +
      '<https://api.github.com/repositories/1/pulls/1/files?per_page=100&page=3>; rel="last"';
    expect(parseNextLink(link)).toBe(
      'https://api.github.com/repositories/1/pulls/1/files?per_page=100&page=2',
    );
    expect(parseNextLink(null)).toBeUndefined();
    expect(parseNextLink('<https://x>; rel="last"')).toBeUndefined();
  });
});

describe('fetchFiles', () => {
  it('assembles the full paginated set following the Link header', async () => {
    const page1 = [
      { filename: 'a.ts', status: 'modified', patch: '@@ -1 +1 @@', additions: 1, deletions: 1 },
      { filename: 'b.ts', status: 'added', patch: '@@ +1 @@', additions: 5, deletions: 0 },
    ];
    const page2 = [
      {
        filename: 'c.ts',
        previous_filename: 'old-c.ts',
        status: 'renamed',
        patch: '@@ -1 +1 @@',
        additions: 0,
        deletions: 0,
      },
    ];
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(page1, {
          headers: { link: '<https://api.github.com/next-page>; rel="next"' },
        }),
      )
      .mockResolvedValueOnce(jsonResponse(page2)); // no Link → last page

    const files = await fetchFiles(clientWith(fetchImpl), 'o', 'r', 1);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // second request follows the absolute Link URL
    expect(fetchImpl.mock.calls[1]![0]).toBe('https://api.github.com/next-page');
    expect(files.map((f) => f.path)).toEqual(['a.ts', 'b.ts', 'c.ts']);
    // rename carries previousPath
    expect(files[2]).toMatchObject({ path: 'c.ts', previousPath: 'old-c.ts', status: 'renamed' });
    // first page request uses per_page=100
    expect(String(fetchImpl.mock.calls[0]![0])).toContain('per_page=100');
  });

  it('tolerates an omitted patch (binary / oversized) and omits previousPath', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse([
        { filename: 'image.png', status: 'added', additions: 0, deletions: 0 }, // no patch
      ]),
    );
    const files = await fetchFiles(clientWith(fetchImpl), 'o', 'r', 1);
    expect(files).toHaveLength(1);
    expect(files[0]!.patch).toBeUndefined();
    expect('patch' in files[0]!).toBe(false); // omitted, not set to undefined
    expect('previousPath' in files[0]!).toBe(false);
  });

  it('degrades an unknown status to "modified" without crashing', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse([{ filename: 'x', status: 'quantum-superposed', additions: 1, deletions: 0 }]),
    );
    const files = await fetchFiles(clientWith(fetchImpl), 'o', 'r', 1);
    expect(files[0]!.status).toBe('modified');
  });
});

describe('fetchCommits', () => {
  it('normalizes sha + message across pages', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse([{ sha: 's1', commit: { message: 'first' } }], {
          headers: { link: '<https://api.github.com/commits-2>; rel="next"' },
        }),
      )
      .mockResolvedValueOnce(jsonResponse([{ sha: 's2', commit: { message: 'second' } }]));
    const commits = await fetchCommits(clientWith(fetchImpl), 'o', 'r', 1);
    expect(commits).toEqual([
      { sha: 's1', message: 'first' },
      { sha: 's2', message: 'second' },
    ]);
  });
});

describe('fetchUnifiedDiff', () => {
  it('requests the raw diff via the diff Accept header', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(textResponse('diff --git a/x b/x'));
    const diff = await fetchUnifiedDiff(clientWith(fetchImpl), 'o', 'r', 1);
    expect(diff).toBe('diff --git a/x b/x');
    const headers = (fetchImpl.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(headers['Accept']).toBe('application/vnd.github.diff');
  });
});

describe('fetchGitattributes', () => {
  it('returns raw .gitattributes text at the ref', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(textResponse('*.min.js linguist-generated'));
    const text = await fetchGitattributes(clientWith(fetchImpl), 'o', 'r', 'deadbeef');
    expect(text).toBe('*.min.js linguist-generated');
    expect(String(fetchImpl.mock.calls[0]![0])).toContain('/contents/.gitattributes?ref=deadbeef');
  });

  it('returns undefined when .gitattributes is absent (404)', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{"message":"Not Found"}', { status: 404 }));
    const text = await fetchGitattributes(clientWith(fetchImpl), 'o', 'r', 'deadbeef');
    expect(text).toBeUndefined();
  });

  it('propagates a non-404 error', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{"message":"boom"}', { status: 500 }));
    await expect(fetchGitattributes(clientWith(fetchImpl), 'o', 'r', 'deadbeef')).rejects.toThrow();
  });
});

describe('fetchFileContent', () => {
  it('fetches raw file text at the ref via the raw Accept header', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(textResponse('export const x = 1;'));
    const text = await fetchFileContent(clientWith(fetchImpl), 'o', 'r', 'sha1', 'src/a.ts');
    expect(text).toBe('export const x = 1;');
    expect(String(fetchImpl.mock.calls[0]![0])).toContain('/contents/src/a.ts?ref=sha1');
    const headers = (fetchImpl.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(headers['Accept']).toBe('application/vnd.github.raw');
  });

  it('returns undefined on any failure (404 / symlink / too large) — content is best-effort', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{"message":"Not Found"}', { status: 404 }));
    expect(await fetchFileContent(clientWith(fetchImpl), 'o', 'r', 'sha1', 'x.ts')).toBeUndefined();
  });
});

describe('fetchRawPrData (the U4 seam)', () => {
  it('attaches full file content (at the head ref) for segmentable files only', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((url) => {
      const u = String(url);
      if (u.includes('/pulls/7/files')) {
        return Promise.resolve(
          jsonResponse([
            { filename: 'src/x.ts', status: 'modified', patch: '@@', additions: 2, deletions: 1 },
            { filename: 'img.png', status: 'added', additions: 0, deletions: 0 }, // no patch → skipped
            { filename: 'gone.ts', status: 'removed', patch: '@@', additions: 0, deletions: 9 }, // removed → skipped
          ]),
        );
      }
      if (u.includes('/pulls/7/commits')) return Promise.resolve(jsonResponse([]));
      if (u.includes('/contents/.gitattributes')) return Promise.resolve(new Response('{}', { status: 404 }));
      if (u.includes('/contents/src/x.ts')) {
        expect(u).toContain('ref=headsha123'); // pinned to the resolved head sha
        return Promise.resolve(textResponse('export const x = 1;'));
      }
      if (u.includes('/contents/docs/intent')) {
        // No intent file shipped in this fixture — a v1-only PR.
        return Promise.resolve(notFound());
      }
      if (u.endsWith('/pulls/7') || u.endsWith('/pulls/7?')) {
        return Promise.resolve(jsonResponse({ number: 7, head: { sha: 'headsha123', ref: 'my-branch' } }));
      }
      throw new Error(`unexpected url ${u}`);
    });

    const data = await fetchRawPrData(clientWith(fetchImpl), 'o', 'r', 7);

    expect(data.files.find((f) => f.path === 'src/x.ts')!.content).toBe('export const x = 1;');
    // removed files (no head content) and patchless binaries are not fetched.
    expect(data.files.find((f) => f.path === 'gone.ts')!.content).toBeUndefined();
    expect(data.files.find((f) => f.path === 'img.png')!.content).toBeUndefined();
  });


  it('assembles pr + files + commits + gitattributes', async () => {
    // Route by URL so files/commits/contents/pull resolve independently.
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((url) => {
      const u = String(url);
      if (u.endsWith('/pulls/7') || u.endsWith('/pulls/7?')) {
        return Promise.resolve(jsonResponse({ number: 7, head: { sha: 'headsha123', ref: 'my-branch' } }));
      }
      if (u.includes('/pulls/7/files')) {
        return Promise.resolve(
          jsonResponse([{ filename: 'src/x.ts', status: 'modified', patch: '@@', additions: 2, deletions: 1 }]),
        );
      }
      if (u.includes('/pulls/7/commits')) {
        return Promise.resolve(jsonResponse([{ sha: 'c1', commit: { message: 'do a thing' } }]));
      }
      if (u.includes('/contents/.gitattributes')) {
        expect(u).toContain('ref=headsha123'); // pinned to the resolved head sha
        return Promise.resolve(textResponse('* text=auto'));
      }
      if (u.includes('/contents/docs/intent')) {
        // No intent file shipped in this fixture — a v1-only PR.
        return Promise.resolve(notFound());
      }
      // Best-effort full-content fetch (attachFileContents); absent here is fine.
      if (u.includes('/contents/src/x.ts')) return Promise.resolve(notFound());
      throw new Error(`unexpected url ${u}`);
    });

    const data: RawPrData = await fetchRawPrData(clientWith(fetchImpl), 'o', 'r', 7);

    expect(data.pr).toEqual({ owner: 'o', repo: 'r', number: 7, headSha: 'headsha123' });
    expect(data.files).toMatchObject([
      { path: 'src/x.ts', status: 'modified', patch: '@@', additions: 2, deletions: 1 },
    ]);
    expect(data.commits).toEqual([{ sha: 'c1', message: 'do a thing' }]);
    expect(data.gitattributes).toBe('* text=auto');
    expect('intent' in data).toBe(false);
  });

  it('omits gitattributes and intent when neither is shipped (404)', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((url) => {
      const u = String(url);
      if (u.includes('/contents/.gitattributes')) return Promise.resolve(notFound());
      if (u.includes('/contents/docs/intent')) return Promise.resolve(notFound());
      if (u.includes('/files')) return Promise.resolve(jsonResponse([]));
      if (u.includes('/commits')) return Promise.resolve(jsonResponse([]));
      return Promise.resolve(jsonResponse({ number: 7, head: { sha: 'h', ref: 'my-branch' } }));
    });
    const data = await fetchRawPrData(clientWith(fetchImpl), 'o', 'r', 7);
    expect('gitattributes' in data).toBe(false);
    expect('intent' in data).toBe(false);
  });

  it('lands the intent file on RawPrData.intent when one is shipped', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((url) => {
      const u = String(url);
      if (u.includes('/contents/.gitattributes')) return Promise.resolve(notFound());
      if (u.includes('/contents/docs/intent?')) {
        // Directory listing includes the matching branch-slug file.
        return Promise.resolve(jsonResponse([{ name: 'my-branch.json' }]));
      }
      if (u.includes('/contents/docs/intent/my-branch.json')) {
        return Promise.resolve(textResponse('{"schemaVersion":1,"entries":[]}'));
      }
      if (u.includes('/files')) return Promise.resolve(jsonResponse([]));
      if (u.includes('/commits')) return Promise.resolve(jsonResponse([]));
      return Promise.resolve(jsonResponse({ number: 7, head: { sha: 'h', ref: 'my-branch' } }));
    });
    const data = await fetchRawPrData(clientWith(fetchImpl), 'o', 'r', 7);
    expect(data.intent).toBe('{"schemaVersion":1,"entries":[]}');
  });
});

describe('fetchIntent (Mode 2, U3)', () => {
  it('fetches the raw intent file when the directory listing matches the branch slug', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((url) => {
      const u = String(url);
      if (u.includes('/contents/docs/intent?')) {
        return Promise.resolve(
          jsonResponse([{ name: 'other-branch.json' }, { name: 'feat-thing.json' }]),
        );
      }
      if (u.includes('/contents/docs/intent/feat-thing.json')) {
        return Promise.resolve(textResponse('{"raw":"contents"}'));
      }
      throw new Error(`unexpected url ${u}`);
    });
    const text = await fetchIntent(clientWith(fetchImpl), 'o', 'r', 'feat/thing');
    expect(text).toBe('{"raw":"contents"}');
  });

  it('falls back to a direct fetch by slug when the listing 404s (no docs/intent/ dir)', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((url) => {
      const u = String(url);
      if (u.includes('/contents/docs/intent?')) return Promise.resolve(notFound());
      if (u.includes('/contents/docs/intent/feat-thing.json')) {
        return Promise.resolve(textResponse('{"direct":"fetch"}'));
      }
      throw new Error(`unexpected url ${u}`);
    });
    const text = await fetchIntent(clientWith(fetchImpl), 'o', 'r', 'feat/thing');
    expect(text).toBe('{"direct":"fetch"}');
  });

  it('falls back to a direct fetch when the listing succeeds but omits the expected file', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((url) => {
      const u = String(url);
      if (u.includes('/contents/docs/intent?')) return Promise.resolve(jsonResponse([{ name: 'unrelated.json' }]));
      if (u.includes('/contents/docs/intent/feat-thing.json')) {
        return Promise.resolve(textResponse('{"fallback":"hit"}'));
      }
      throw new Error(`unexpected url ${u}`);
    });
    const text = await fetchIntent(clientWith(fetchImpl), 'o', 'r', 'feat/thing');
    expect(text).toBe('{"fallback":"hit"}');
  });

  it('returns undefined when no intent file exists anywhere (both 404)', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(notFound()));
    const text = await fetchIntent(clientWith(fetchImpl), 'o', 'r', 'feat/thing');
    expect(text).toBeUndefined();
  });

  it('derives the filename from the branch slug (slashes/case collapsed)', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((url) => {
      const u = String(url);
      if (u.includes('/contents/docs/intent/feat-narrative-mode2-intent.json')) {
        return Promise.resolve(textResponse('{"ok":true}'));
      }
      return Promise.resolve(notFound());
    });
    const text = await fetchIntent(clientWith(fetchImpl), 'o', 'r', 'Feat/Narrative-Mode2-Intent');
    expect(text).toBe('{"ok":true}');
  });
});

describe('computeFileHistory (pure)', () => {
  const NOW = Date.parse('2026-07-01T00:00:00Z');
  const hc = (login: string | undefined, date: string, message = 'x') => ({
    commit: { author: { name: login ?? 'Someone', date }, message },
    author: login !== undefined ? { login } : null,
  });

  it('counts in-window commits, distinct authors, and top-author share', () => {
    const commits = [
      hc('alice', '2026-06-20T00:00:00Z'),
      hc('alice', '2026-06-25T00:00:00Z'),
      hc('bob', '2026-06-26T00:00:00Z'),
      hc('carol', '2026-01-01T00:00:00Z'), // outside the 90-day window → excluded
    ];
    const h = computeFileHistory('src/a.ts', commits, { windowDays: 90, nowMs: NOW });
    expect(h.commitCount).toBe(3);
    expect(h.distinctAuthors).toBe(2);
    expect(h.topAuthorShare).toBeCloseTo(2 / 3, 4);
    expect(h.revertCount).toBe(0);
    // No PR author supplied → the first-time-toucher flag is left unset.
    expect(h.authorIsFirstTimeToucher).toBeUndefined();
  });

  it('flags a first-time author (PR author absent from the file history)', () => {
    const commits = [hc('alice', '2026-06-20T00:00:00Z'), hc('bob', '2026-06-21T00:00:00Z')];
    expect(
      computeFileHistory('p', commits, { windowDays: 90, nowMs: NOW, prAuthor: 'zoe' })
        .authorIsFirstTimeToucher,
    ).toBe(true);
    expect(
      computeFileHistory('p', commits, { windowDays: 90, nowMs: NOW, prAuthor: 'alice' })
        .authorIsFirstTimeToucher,
    ).toBe(false);
  });

  it('counts reverts from commit messages', () => {
    const commits = [
      hc('alice', '2026-06-20T00:00:00Z', 'Revert "add feature"'),
      hc('bob', '2026-06-21T00:00:00Z', 'This reverts commit abc123'),
      hc('carol', '2026-06-22T00:00:00Z', 'normal change'),
    ];
    expect(computeFileHistory('p', commits, { windowDays: 90, nowMs: NOW }).revertCount).toBe(2);
  });
});

describe('fetchRawPrData with includeHistory', () => {
  it('attaches per-file history when opted in (extra list-commits calls)', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((url) => {
      const u = String(url);
      if (u.includes('/contents/.gitattributes')) {
        return Promise.resolve(new Response('{}', { status: 404 }));
      }
      if (u.includes('/contents/docs/intent')) return Promise.resolve(notFound());
      if (u.includes('/contents/')) return Promise.resolve(textResponse('export const x = 1;'));
      if (u.includes('/commits?path=')) {
        return Promise.resolve(
          jsonResponse([
            { commit: { author: { name: 'Alice', date: '2026-06-20T00:00:00Z' }, message: 'fix' }, author: { login: 'alice' } },
            { commit: { author: { name: 'Bob', date: '2026-06-21T00:00:00Z' }, message: 'Revert "fix"' }, author: { login: 'bob' } },
          ]),
        );
      }
      if (u.includes('/pulls/7/commits')) {
        return Promise.resolve(jsonResponse([{ sha: 'c1', commit: { message: 'do a thing' } }]));
      }
      if (u.includes('/files')) {
        return Promise.resolve(
          jsonResponse([
            { filename: 'src/x.ts', status: 'modified', patch: '@@ -1 +1 @@', additions: 2, deletions: 1 },
          ]),
        );
      }
      // GET /pulls/7 — carries the head sha, head ref, and the PR author.
      return Promise.resolve(
        jsonResponse({ number: 7, head: { sha: 'h', ref: 'my-branch' }, user: { login: 'carol' } }),
      );
    });

    const data = await fetchRawPrData(clientWith(fetchImpl), 'o', 'r', 7, {
      includeHistory: true,
      nowMs: Date.parse('2026-07-01T00:00:00Z'),
    });
    const h = data.history?.find((x) => x.path === 'src/x.ts');
    expect(h).toBeDefined();
    expect(h!.commitCount).toBe(2);
    expect(h!.distinctAuthors).toBe(2);
    expect(h!.revertCount).toBe(1);
    // carol authored the PR but never committed to this file → first-time toucher.
    expect(h!.authorIsFirstTimeToucher).toBe(true);
  });

  it('does not fetch history by default (no extra calls, no history field)', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((url) => {
      const u = String(url);
      if (u.includes('/commits?path=')) throw new Error('should not fetch file history when off');
      if (u.includes('/contents/.gitattributes')) return Promise.resolve(new Response('{}', { status: 404 }));
      if (u.includes('/contents/docs/intent')) return Promise.resolve(notFound());
      if (u.includes('/contents/')) return Promise.resolve(textResponse('x'));
      if (u.includes('/files')) return Promise.resolve(jsonResponse([]));
      if (u.includes('/commits')) return Promise.resolve(jsonResponse([]));
      return Promise.resolve(jsonResponse({ number: 7, head: { sha: 'h', ref: 'my-branch' } }));
    });
    const data = await fetchRawPrData(clientWith(fetchImpl), 'o', 'r', 7);
    expect('history' in data).toBe(false);
  });
});
