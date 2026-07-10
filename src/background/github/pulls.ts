/**
 * U3 — PR ingestion (service worker).
 *
 * Fetches the raw PR inputs the offscreen analysis (U4) needs, assembles them
 * into {@link RawPrData}, and returns it. All calls route through
 * {@link GithubClient} (auth, concurrency, backoff, scrubbing).
 *
 * What we fetch (KTD, U3 Approach):
 *  - the unified diff (`Accept: application/vnd.github.diff`);
 *  - the file list, paginated to 100/page, capturing `status`,
 *    `previous_filename` (→ `previousPath`), `patch` (tolerating omission on
 *    very large/binary files), and additions/deletions;
 *  - the commit list, paginated;
 *  - `.gitattributes` at the PR head ref (for generated-file detection, U4).
 *
 * `RawPrData` is the shared seam U4 consumes — its shape is fixed here.
 */

import type { PullRequestRef } from '../../manifest-model/schema.js';
import type { GithubClient } from './client.js';
import { GithubApiError } from './client.js';

/** GitHub file-change status as reported by the pulls "list files" endpoint. */
export type FileStatus =
  | 'added'
  | 'removed'
  | 'modified'
  | 'renamed'
  | 'copied'
  | 'changed'
  | 'unchanged';

/**
 * One changed file in the PR, normalized from the GitHub "list files" payload.
 * `patch` is optional: GitHub omits it for binary files and for files whose
 * diff exceeds its size cap — U4 must tolerate its absence.
 */
export interface RawPrFile {
  /** Current path (repo-relative). */
  path: string;
  /** Prior path when `status === 'renamed'` / `'copied'` (GitHub `previous_filename`). */
  previousPath?: string;
  /** File change status. */
  status: FileStatus;
  /** Unified-diff hunk for this file; omitted for binary/oversized diffs. */
  patch?: string;
  /** Lines added. */
  additions: number;
  /** Lines removed. */
  deletions: number;
  /**
   * Full post-change file text at the PR head SHA, when it could be fetched.
   * Present only for non-removed, segmentable-language files under the size cap;
   * lets U4 segment real declarations instead of diff fragments. Omitted (and
   * U4 degrades to a whole-file chunk) otherwise.
   */
  content?: string;
}

/** One commit in the PR, normalized from the GitHub "list commits" payload. */
export interface RawPrCommit {
  sha: string;
  message: string;
}

/**
 * The raw, provenance-free PR inputs assembled by U3 and consumed by the
 * offscreen analysis (U4). This is the shared seam between the two units; its
 * shape is intentionally minimal and stable.
 */
export interface RawPrData {
  /** Identity of the PR, including the HEAD sha the data was fetched against. */
  pr: PullRequestRef;
  /** Every changed file (fully paginated). */
  files: RawPrFile[];
  /** Every commit (fully paginated). */
  commits: RawPrCommit[];
  /** Contents of `.gitattributes` at the head ref, if present. */
  gitattributes?: string;
}

/** Raw shape of a file entry from `GET /repos/{o}/{r}/pulls/{n}/files`. */
interface GithubFileEntry {
  filename: string;
  previous_filename?: string;
  status: string;
  patch?: string;
  additions: number;
  deletions: number;
}

/** Raw shape of a commit entry from `GET /repos/{o}/{r}/pulls/{n}/commits`. */
interface GithubCommitEntry {
  sha: string;
  commit: { message: string };
}

/** Raw shape of a pull-request object from `GET /repos/{o}/{r}/pulls/{n}`. */
interface GithubPullEntry {
  number: number;
  head: { sha: string };
}

const PER_PAGE = 100;

/**
 * Extensions U4 can segment structurally (mirrors `detectLanguage` in
 * `analysis/segment.ts`). Kept as a local allowlist so U3 does NOT import the
 * analysis module (which pulls the ast-grep wasm glue into the SW bundle); the
 * two lists must stay in sync. Files outside this set skip the content fetch —
 * segmentation would ignore their content anyway.
 */
const SEGMENTABLE_EXT = /\.(d\.ts|tsx?|mts|cts|jsx?|mjs|cjs|jsonc?)$/i;

/** Skip fetching content for files larger than this (keep analysis bounded). */
const MAX_CONTENT_BYTES = 512 * 1024;

/** Cap on how many files we fetch full content for (pathological-PR backstop). */
const MAX_CONTENT_FETCHES = 400;

/** Coerce an unknown status string into our closed `FileStatus` union. */
function toFileStatus(status: string): FileStatus {
  switch (status) {
    case 'added':
    case 'removed':
    case 'modified':
    case 'renamed':
    case 'copied':
    case 'changed':
    case 'unchanged':
      return status;
    default:
      // Unknown/new status values degrade to 'modified' so ranking still runs.
      return 'modified';
  }
}

/** Parse an RFC 5988 `Link` header and return the URL for `rel="next"`, if any. */
export function parseNextLink(linkHeader: string | null): string | undefined {
  if (!linkHeader) return undefined;
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="?next"?/i);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

/**
 * Follow GitHub pagination from a starting path, decoding each page as `T[]`
 * and concatenating. Honors the `Link: rel="next"` header (absolute URLs), so
 * it works regardless of total count without guessing page numbers.
 */
async function paginate<T>(client: GithubClient, startPath: string): Promise<T[]> {
  const items: T[] = [];
  let next: string | undefined = startPath;
  while (next) {
    const response = await client.request(next);
    const page = (await response.json()) as T[];
    items.push(...page);
    next = parseNextLink(response.headers.get('link'));
  }
  return items;
}

/** Fetch the PR object to resolve its current HEAD sha (pinned into RawPrData). */
export async function fetchPullRef(
  client: GithubClient,
  owner: string,
  repo: string,
  number: number,
): Promise<PullRequestRef> {
  const pull = await client.requestJson<GithubPullEntry>(`/repos/${owner}/${repo}/pulls/${number}`);
  return { owner, repo, number, headSha: pull.head.sha };
}

/** Fetch the unified diff for the PR (`Accept: application/vnd.github.diff`). */
export async function fetchUnifiedDiff(
  client: GithubClient,
  owner: string,
  repo: string,
  number: number,
): Promise<string> {
  return client.requestText(`/repos/${owner}/${repo}/pulls/${number}`, {
    accept: 'application/vnd.github.diff',
  });
}

/**
 * Fetch all changed files (paginated to 100/page), normalized to
 * {@link RawPrFile}. Tolerates an omitted `patch` (binary/oversized files).
 */
export async function fetchFiles(
  client: GithubClient,
  owner: string,
  repo: string,
  number: number,
): Promise<RawPrFile[]> {
  const raw = await paginate<GithubFileEntry>(
    client,
    `/repos/${owner}/${repo}/pulls/${number}/files?per_page=${PER_PAGE}`,
  );
  return raw.map((entry) => {
    const file: RawPrFile = {
      path: entry.filename,
      status: toFileStatus(entry.status),
      additions: entry.additions,
      deletions: entry.deletions,
    };
    // Omit optional fields when absent (exactOptionalPropertyTypes).
    if (typeof entry.patch === 'string') file.patch = entry.patch;
    if (typeof entry.previous_filename === 'string') file.previousPath = entry.previous_filename;
    return file;
  });
}

/** Fetch all commits (paginated to 100/page), normalized to {@link RawPrCommit}. */
export async function fetchCommits(
  client: GithubClient,
  owner: string,
  repo: string,
  number: number,
): Promise<RawPrCommit[]> {
  const raw = await paginate<GithubCommitEntry>(
    client,
    `/repos/${owner}/${repo}/pulls/${number}/commits?per_page=${PER_PAGE}`,
  );
  return raw.map((entry) => ({ sha: entry.sha, message: entry.commit.message }));
}

/**
 * Fetch `.gitattributes` at a ref via the contents API, returning its raw text
 * or `undefined` when the file does not exist (404). Uses
 * `Accept: application/vnd.github.raw` so no base64 decode is needed. Requires
 * the PAT's `Contents: Read` scope (KTD2). Non-404 errors propagate.
 */
export async function fetchGitattributes(
  client: GithubClient,
  owner: string,
  repo: string,
  ref: string,
): Promise<string | undefined> {
  try {
    return await client.requestText(`/repos/${owner}/${repo}/contents/.gitattributes?ref=${ref}`, {
      accept: 'application/vnd.github.raw',
    });
  } catch (err) {
    if (err instanceof GithubApiError && err.status === 404) return undefined;
    throw err;
  }
}

/** Percent-encode a repo-relative path for the contents API, preserving `/`. */
function encodeContentsPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/**
 * Fetch a file's full raw text at `ref` via the contents API
 * (`Accept: application/vnd.github.raw`). Best-effort: returns `undefined` on
 * ANY failure (404, 403, symlink/submodule, >1MB raw cap, decode error) or when
 * the body exceeds {@link MAX_CONTENT_BYTES} — content is an enrichment, never a
 * reason to fail the whole analysis. Requires the token's `Contents: Read` scope.
 */
export async function fetchFileContent(
  client: GithubClient,
  owner: string,
  repo: string,
  ref: string,
  path: string,
): Promise<string | undefined> {
  try {
    const text = await client.requestText(
      `/repos/${owner}/${repo}/contents/${encodeContentsPath(path)}?ref=${encodeURIComponent(ref)}`,
      { accept: 'application/vnd.github.raw' },
    );
    return text.length > MAX_CONTENT_BYTES ? undefined : text;
  } catch {
    return undefined;
  }
}

/**
 * Fetch full content for every segmentable, non-removed file (bounded by
 * {@link MAX_CONTENT_FETCHES}) and attach it in place. Concurrency is bounded by
 * the client's own request pool. Files that fail or are skipped simply keep
 * `content` undefined, and U4 degrades them to a whole-file chunk.
 */
async function attachFileContents(
  client: GithubClient,
  owner: string,
  repo: string,
  ref: string,
  files: RawPrFile[],
): Promise<void> {
  const targets = files
    .filter((f) => f.status !== 'removed' && f.patch !== undefined && SEGMENTABLE_EXT.test(f.path))
    .slice(0, MAX_CONTENT_FETCHES);
  await Promise.all(
    targets.map(async (file) => {
      const content = await fetchFileContent(client, owner, repo, ref, file.path);
      if (content !== undefined) file.content = content;
    }),
  );
}

/**
 * Fetch and assemble the full {@link RawPrData} for a PR: resolves the HEAD sha,
 * then fetches files, commits, and `.gitattributes` (at that head ref) — the
 * complete raw input set the offscreen analysis (U4) consumes.
 *
 * Files and commits are fetched concurrently (the client bounds the pool);
 * `.gitattributes` is fetched at the pinned head ref so it matches the diff.
 * Full file contents are then fetched (at the same head ref) so U4 segments real
 * declarations rather than diff fragments.
 */
export async function fetchRawPrData(
  client: GithubClient,
  owner: string,
  repo: string,
  number: number,
): Promise<RawPrData> {
  const pr = await fetchPullRef(client, owner, repo, number);
  const [files, commits, gitattributes] = await Promise.all([
    fetchFiles(client, owner, repo, number),
    fetchCommits(client, owner, repo, number),
    fetchGitattributes(client, owner, repo, pr.headSha),
  ]);

  // Enrich files with full content at the head ref (best-effort, in place).
  await attachFileContents(client, owner, repo, pr.headSha, files);

  const data: RawPrData = { pr, files, commits };
  if (gitattributes !== undefined) data.gitattributes = gitattributes;
  return data;
}
