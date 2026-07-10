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
import { branchToSlug } from '../../manifest-model/intent.js';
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
 * Per-file git-history stats derived from a file's recent default-branch commits
 * (U5 HISTORY-TIER heuristics). Structurally identical to U4's `FileHistory`
 * (mirrored, not imported — U3 must not pull the analysis graph into the SW
 * bundle). Populated only when the opt-in history-signals setting is enabled.
 */
export interface RawFileHistory {
  path: string;
  windowDays: number;
  commitCount: number;
  distinctAuthors: number;
  topAuthorShare: number;
  authorIsFirstTimeToucher?: boolean;
  revertCount: number;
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
  /**
   * Per-file git-history stats, present only when the opt-in history-signals
   * setting is enabled (each entry costs an extra "list commits" call). Absent
   * otherwise; U5's history-tier signals then simply do not fire.
   */
  history?: RawFileHistory[];
  /**
   * Raw contents of the committed `docs/intent/<branch-slug>.json` at the head
   * ref, if shipped (Mode 2, KTD-M1). Parsed/validated downstream (offscreen,
   * U2); a missing file is normal (v1-only PR) and simply omits this field.
   */
  intent?: string;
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
  head: { sha: string; ref: string };
  /** The PR author; used by the first-time-author history heuristic. May be absent. */
  user?: { login?: string } | null;
}

/**
 * Raw shape of a commit entry from `GET /repos/{o}/{r}/commits?path=…` (the
 * repo "list commits" endpoint — the file's history, not the PR's commits).
 * `author` is the linked GitHub user (null when unlinked); `commit.author`
 * carries the git author name + ISO date.
 */
interface GithubHistoryCommit {
  commit: { author?: { name?: string; date?: string } | null; message: string };
  author?: { login?: string } | null;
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

/** The PR's head identity: sha (pinned into RawPrData) + branch name (Mode 2 intent lookup). */
interface PullHead {
  headSha: string;
  headRef: string;
}

/** Fetch the PR object, resolving both its HEAD sha and HEAD branch name in one call. */
async function fetchPullHead(
  client: GithubClient,
  owner: string,
  repo: string,
  number: number,
): Promise<PullHead> {
  const pull = await client.requestJson<GithubPullEntry>(`/repos/${owner}/${repo}/pulls/${number}`);
  return { headSha: pull.head.sha, headRef: pull.head.ref };
}

/** Fetch the PR object to resolve its current HEAD sha (pinned into RawPrData). */
export async function fetchPullRef(
  client: GithubClient,
  owner: string,
  repo: string,
  number: number,
): Promise<PullRequestRef> {
  const head = await fetchPullHead(client, owner, repo, number);
  return { owner, repo, number, headSha: head.headSha };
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
/** Cap on how many files we fetch git history for (extra call per file). */
const MAX_HISTORY_FETCHES = 300;

/** Default window for the history stats, in days. Overridable per call. */
const DEFAULT_HISTORY_WINDOW_DAYS = 90;

/** Milliseconds in a day. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** True when a commit message marks a revert (Meta RADAR revert-rate proxy). */
function isRevertMessage(message: string): boolean {
  return /^\s*Revert\b/i.test(message) || /This reverts commit/i.test(message);
}

/**
 * Fetch a file's recent history on the default branch (`GET /repos/{o}/{r}/
 * commits?path=…`), most-recent 100. Window filtering happens in
 * {@link computeFileHistory}, so this stays a single bounded page.
 */
export async function fetchFileHistoryCommits(
  client: GithubClient,
  owner: string,
  repo: string,
  path: string,
): Promise<GithubHistoryCommit[]> {
  const response = await client.request(
    `/repos/${owner}/${repo}/commits?path=${encodeContentsPath(path)}&per_page=${PER_PAGE}`,
  );
  return (await response.json()) as GithubHistoryCommit[];
}

/**
 * Fetch the PR author's login (used by the first-time-author history heuristic),
 * or `undefined` when it cannot be resolved. Best-effort — a failure just leaves
 * the first-time-author signal off.
 */
export async function fetchPrAuthor(
  client: GithubClient,
  owner: string,
  repo: string,
  number: number,
): Promise<string | undefined> {
  try {
    const pull = await client.requestJson<GithubPullEntry>(`/repos/${owner}/${repo}/pulls/${number}`);
    const login = pull.user?.login;
    return typeof login === 'string' && login.length > 0 ? login : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Derive {@link RawFileHistory} from a file's raw commit list (PURE — exported
 * for tests). Keeps only commits within the window, then computes change
 * frequency, author concentration, first-time-author, and revert counts.
 *
 * @param opts.nowMs    Injected clock (epoch ms) so the window is deterministic.
 * @param opts.prAuthor PR author login; when given, drives `authorIsFirstTimeToucher`.
 */
export function computeFileHistory(
  path: string,
  commits: readonly GithubHistoryCommit[],
  opts: { windowDays: number; nowMs: number; prAuthor?: string },
): RawFileHistory {
  const cutoff = opts.nowMs - opts.windowDays * DAY_MS;
  const inWindow = commits.filter((c) => {
    const raw = c.commit.author?.date;
    if (raw === undefined) return true; // no date → cannot exclude; count it.
    const ms = Date.parse(raw);
    return Number.isNaN(ms) || ms >= cutoff;
  });

  const authorCounts = new Map<string, number>();
  let prAuthorTouched = false;
  for (const c of inWindow) {
    const login = c.author?.login;
    const identity = login ?? c.commit.author?.name ?? '(unknown)';
    authorCounts.set(identity, (authorCounts.get(identity) ?? 0) + 1);
    if (opts.prAuthor !== undefined && login === opts.prAuthor) prAuthorTouched = true;
  }

  const commitCount = inWindow.length;
  let topCount = 0;
  for (const n of authorCounts.values()) if (n > topCount) topCount = n;
  const topAuthorShare = commitCount > 0 ? Math.round((topCount / commitCount) * 1e4) / 1e4 : 0;
  const revertCount = inWindow.filter((c) => isRevertMessage(c.commit.message)).length;

  const history: RawFileHistory = {
    path,
    windowDays: opts.windowDays,
    commitCount,
    distinctAuthors: authorCounts.size,
    topAuthorShare,
    revertCount,
  };
  // Only assert first-time-toucher when we know the PR author AND the file has
  // history (a brand-new file with no history is not a "first touch" risk).
  if (opts.prAuthor !== undefined && commitCount > 0) {
    history.authorIsFirstTimeToucher = !prAuthorTouched;
  }
  return history;
}

/**
 * Fetch and compute per-file history for every non-removed file (bounded by
 * {@link MAX_HISTORY_FETCHES}). Best-effort per file: a failed history fetch is
 * omitted rather than failing the whole analysis. Concurrency is bounded by the
 * client's own request pool.
 */
export async function fetchHistories(
  client: GithubClient,
  owner: string,
  repo: string,
  files: readonly RawPrFile[],
  opts: { windowDays: number; nowMs: number; prAuthor?: string },
): Promise<RawFileHistory[]> {
  const targets = files.filter((f) => f.status !== 'removed').slice(0, MAX_HISTORY_FETCHES);
  const results = await Promise.all(
    targets.map(async (file) => {
      try {
        const commits = await fetchFileHistoryCommits(client, owner, repo, file.path);
        return computeFileHistory(file.path, commits, opts);
      } catch {
        return undefined;
      }
    }),
  );
  return results.filter((h): h is RawFileHistory => h !== undefined);
}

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

/**
 * Fetch the committed `docs/intent/<branch-slug>.json` at the PR's head ref
 * (Mode 2, KTD-M1). Discovery: list `docs/intent/` at `headRef` via the
 * contents API and match the slug derived from `headRef` against the listing;
 * if the directory listing 404s or does not contain the expected filename,
 * fall back to a direct fetch by slug (covers a listing quirk or a branch that
 * was since renamed but whose file is still there under its original slug).
 * Returns `undefined` when no intent file is found (a v1-only PR — normal).
 * Non-404 errors propagate, mirroring {@link fetchGitattributes}.
 */
export async function fetchIntent(
  client: GithubClient,
  owner: string,
  repo: string,
  headRef: string,
): Promise<string | undefined> {
  const filename = `${branchToSlug(headRef)}.json`;
  const dirPath = `/repos/${owner}/${repo}/contents/docs/intent?ref=${encodeURIComponent(headRef)}`;

  try {
    const listing = await client.requestJson<unknown>(dirPath);
    if (Array.isArray(listing) && listing.some((e) => isContentEntryNamed(e, filename))) {
      return await fetchIntentFileByName(client, owner, repo, headRef, filename);
    }
    // Listing succeeded but did not include the expected file — try the
    // direct-fetch fallback below rather than giving up immediately.
  } catch (err) {
    if (!(err instanceof GithubApiError) || err.status !== 404) throw err;
    // No docs/intent/ directory at all — fall through to the direct fetch.
  }
  return fetchIntentFileByName(client, owner, repo, headRef, filename);
}

/** True when a GitHub contents-API listing entry has the given `name`. */
function isContentEntryNamed(entry: unknown, name: string): boolean {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    (entry as Record<string, unknown>)['name'] === name
  );
}

/** Direct fetch of one `docs/intent/<filename>` file's raw contents; `undefined` on 404. */
async function fetchIntentFileByName(
  client: GithubClient,
  owner: string,
  repo: string,
  ref: string,
  filename: string,
): Promise<string | undefined> {
  try {
    return await client.requestText(
      `/repos/${owner}/${repo}/contents/docs/intent/${filename}?ref=${encodeURIComponent(ref)}`,
      { accept: 'application/vnd.github.raw' },
    );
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
/** Options for {@link fetchRawPrData}. All optional; history is off by default. */
export interface FetchRawPrDataOptions {
  /**
   * When true, additionally fetch per-file git history and attach `history`
   * (one extra "list commits" call per changed file). Off by default — the
   * caller reads the opt-in setting and passes it through.
   */
  includeHistory?: boolean;
  /** History window in days (default {@link DEFAULT_HISTORY_WINDOW_DAYS}). */
  historyWindowDays?: number;
  /** Injectable clock (epoch ms) for deterministic window math in tests. */
  nowMs?: number;
}

export async function fetchRawPrData(
  client: GithubClient,
  owner: string,
  repo: string,
  number: number,
  options: FetchRawPrDataOptions = {},
): Promise<RawPrData> {
  const head = await fetchPullHead(client, owner, repo, number);
  const pr: PullRequestRef = { owner, repo, number, headSha: head.headSha };
  const [files, commits, gitattributes, intent] = await Promise.all([
    fetchFiles(client, owner, repo, number),
    fetchCommits(client, owner, repo, number),
    fetchGitattributes(client, owner, repo, pr.headSha),
    fetchIntent(client, owner, repo, head.headRef),
  ]);

  // Enrich files with full content at the head ref (best-effort, in place).
  await attachFileContents(client, owner, repo, pr.headSha, files);

  const data: RawPrData = { pr, files, commits };
  if (gitattributes !== undefined) data.gitattributes = gitattributes;
  if (intent !== undefined) data.intent = intent;

  // Opt-in per-file git history (extra API calls). Best-effort; a failure to
  // resolve the author or any file's history never fails the analysis.
  if (options.includeHistory) {
    const windowDays = options.historyWindowDays ?? DEFAULT_HISTORY_WINDOW_DAYS;
    const nowMs = options.nowMs ?? Date.now();
    const prAuthor = await fetchPrAuthor(client, owner, repo, number);
    const history = await fetchHistories(client, owner, repo, files, {
      windowDays,
      nowMs,
      ...(prAuthor !== undefined ? { prAuthor } : {}),
    });
    if (history.length > 0) data.history = history;
  }

  return data;
}
