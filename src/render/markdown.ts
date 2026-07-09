/**
 * U10 — Self-rendering Markdown fallback (R17).
 *
 * A no-extension, DOM-change-proof rendering of the narrative: the manifest is
 * rendered to a single self-contained Markdown document that reads as a coherent
 * review when pasted into a PR comment (or exported). It preserves the narrative
 * reading order and the per-chunk ranking reasons, links each chunk to its file
 * on GitHub via a blob/line anchor, and collapses mechanical noise into a
 * `<details>` block — so even with the Reader unavailable, the compression and
 * "why" survive.
 *
 * Pure and DOM-free (depends only on U1's manifest + U5's scores/reasons). GitHub
 * renders a safe subset of HTML in comments, and PR-derived strings (titles,
 * paths, reasons) are attacker-controlled, so every such string is escaped for
 * both Markdown and HTML before it reaches the output (no raw `<`, backtick
 * fences, or pipe can break the structure or inject markup).
 */

import type { Chunk, NarrativeManifest, RankingSignal } from '../manifest-model/schema.js';
import { orderIds, provenanceLabel } from '../content/ui/model.js';

/** Options for {@link renderManifestMarkdown}. */
export interface MarkdownOptions {
  /**
   * Base URL for blob links. Defaults to `https://github.com`. Injectable so a
   * GitHub Enterprise host (or a test) can point elsewhere.
   */
  readonly githubBaseUrl?: string;
}

const DEFAULT_GITHUB_BASE = 'https://github.com';

/**
 * Escape a PR-derived string for safe inline Markdown/HTML: HTML-escape the
 * angle brackets and ampersand (so GitHub never parses injected markup), and
 * neutralize the Markdown/table characters that would otherwise break structure
 * (backtick, pipe). Newlines collapse to spaces so a one-line context stays on
 * one line.
 */
function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '&#96;')
    .replace(/\|/g, '&#124;')
    .replace(/\r?\n/g, ' ')
    .trim();
}

/** Recover the 0-based start line encoded in a chunk id (`path#<line>`), if any. */
function lineFromId(chunkId: string): number | undefined {
  const sep = chunkId.lastIndexOf('#');
  if (sep < 0) return undefined;
  const n = Number.parseInt(chunkId.slice(sep + 1), 10);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Build a GitHub blob link to a chunk's file at the PR head, anchored to its
 * start line when known (`…/blob/<sha>/<path>#L<n>`, 1-based). Falls back to the
 * file (no line anchor) when the line is unknown, and returns `undefined` when
 * there is no head sha to pin against.
 */
export function chunkBlobUrl(
  manifest: NarrativeManifest,
  chunk: Chunk,
  base: string = DEFAULT_GITHUB_BASE,
): string | undefined {
  const { owner, repo, headSha } = manifest.pr;
  if (!headSha) return undefined;
  const path = chunk.path
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const url = `${base}/${owner}/${repo}/blob/${headSha}/${path}`;
  const line0 = lineFromId(chunk.id);
  return line0 !== undefined && line0 >= 0 ? `${url}#L${line0 + 1}` : url;
}

/** Render one ranking signal as a bullet: reason + its precise/heuristic label. */
function signalLine(signal: RankingSignal): string {
  return `  - ${esc(signal.reason)} _(${signal.kind})_`;
}

/** Render a single main-flow chunk as a collapsible section. */
function renderChunk(
  manifest: NarrativeManifest,
  chunk: Chunk,
  position: number,
  total: number,
  base: string,
): string {
  const url = chunkBlobUrl(manifest, chunk, base);
  const titleText = esc(chunk.title);
  const heading = url ? `[${titleText}](${url})` : titleText;
  const scoreText = typeof chunk.score === 'number' ? ` · score ${chunk.score}` : '';
  const lines: string[] = [];
  lines.push('<details>');
  // The summary is the at-a-glance line: position, title (linked), score.
  lines.push(
    `<summary><strong>${position}/${total}</strong> · ${heading}${scoreText} · <em>${provenanceLabel(chunk.provenance)}</em></summary>`,
  );
  lines.push('');
  lines.push(`\`${esc(chunk.path)}\``);
  if (chunk.previousPath) lines.push(`_renamed from_ \`${esc(chunk.previousPath)}\``);
  if (chunk.summary) {
    lines.push('');
    lines.push(esc(chunk.summary));
  }
  if (chunk.signals.length > 0) {
    lines.push('');
    lines.push('Why this ranks:');
    for (const signal of chunk.signals) lines.push(signalLine(signal));
  }
  lines.push('');
  lines.push('</details>');
  return lines.join('\n');
}

/**
 * Render the manifest to a self-contained Markdown review (R17). The main flow
 * follows the narrative (causal) order — the same order the Reader walks — with
 * each chunk a collapsible section carrying its blob link and ranking reasons;
 * mechanical noise is collapsed into a trailing `<details>` with its demotion
 * reasons. Safe for pasting into a GitHub PR comment.
 */
export function renderManifestMarkdown(
  manifest: NarrativeManifest,
  options: MarkdownOptions = {},
): string {
  const base = options.githubBaseUrl ?? DEFAULT_GITHUB_BASE;
  const { owner, repo, number } = manifest.pr;

  const byId = new Map(manifest.chunks.map((c) => [c.id, c] as const));
  const seen = new Set<string>();
  const main: Chunk[] = [];
  // Narrative (causal) order first; skip noise + dangling ids.
  for (const id of orderIds(manifest, 'causal')) {
    if (seen.has(id)) continue;
    const chunk = byId.get(id);
    if (!chunk) continue;
    seen.add(id);
    if (!chunk.noise) main.push(chunk);
  }
  // Any chunk the sequence omitted, in manifest order (still skipping noise).
  for (const chunk of manifest.chunks) {
    if (seen.has(chunk.id)) continue;
    seen.add(chunk.id);
    if (!chunk.noise) main.push(chunk);
  }
  const noise = manifest.chunks.filter((c) => c.noise);

  const out: string[] = [];
  out.push(`# PR Narrative — ${owner}/${repo} #${number}`);
  out.push('');
  out.push(
    main.length > 0
      ? `${main.length} substantive chunk${main.length === 1 ? '' : 's'}, highest-consequence first in reading order. Generated by PR Narrative Reader.`
      : 'No substantive chunks to review. Generated by PR Narrative Reader.',
  );

  if (main.length > 0) {
    out.push('');
    out.push('## Narrative');
    main.forEach((chunk, i) => {
      out.push('');
      out.push(renderChunk(manifest, chunk, i + 1, main.length, base));
    });
  }

  if (noise.length > 0) {
    out.push('');
    out.push('<details>');
    out.push(`<summary>Collapsed as mechanical noise (${noise.length})</summary>`);
    out.push('');
    for (const chunk of noise) {
      const reason = chunk.noise ? ` — ${esc(chunk.noise.reason)} _(${chunk.noise.kind})_` : '';
      out.push(`- \`${esc(chunk.path)}\`${reason}`);
    }
    out.push('');
    out.push('</details>');
  }

  out.push('');
  return out.join('\n');
}
