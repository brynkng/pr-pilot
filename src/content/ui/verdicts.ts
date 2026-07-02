/**
 * U7 — Verdict-capture UI (attaches to the U6 Reader controller).
 *
 * Renders the per-chunk verdict controls (approve / request-changes / comment +
 * an optional note) and a "Submit review" affordance, and records the resulting
 * {@link ReviewVerdict}[] keyed by `chunkId` + `chunkContentHash` (U1). It does
 * NOT restructure U6: it ATTACHES to the {@link ReaderController} the plan gave
 * us — reading `currentChunkId` and following the reader's re-renders — and
 * paints into its OWN container (a sibling of the reader's), so the reader's
 * `replaceChildren()` never wipes the verdict panel and vice-versa.
 *
 * Persistence (KTD5): every verdict change is relayed to the service worker
 * (`save-review-state`), which writes `chrome.storage.local`, so a mid-review SW
 * eviction never loses the reviewer's work. The content script never touches the
 * token or GitHub directly (KTD1/KTD2) — "Submit review" sends a `submit-review`
 * message and the SW does the hunk anchoring + the single batched POST (U7).
 *
 * SECURITY: like U6, every dynamic string (chunk title/path, reviewer note echo,
 * error/warn text) is written via `textContent`/`setAttribute` — never
 * `innerHTML`. The note field is an `<input>`/`<textarea>`, which U6's keydown
 * guard already excludes from navigation shortcuts, so typing is safe.
 */

import type {
  NarrativeManifest,
  PullRequestRef,
  ReviewVerdict,
  ReviewVerdictKind,
} from '../../manifest-model/schema.js';
import type {
  SubmitReviewResponse,
  SaveReviewStateResponse,
} from '../../background/messages.js';
import { SUBMIT_REVIEW, SAVE_REVIEW_STATE } from '../../background/messages.js';
import type { SubmitVerdictReviewResult } from '../../background/github/reviews.js';
import { append, makeButton, makeEl, ownerDocumentOf, type El } from './view.js';
import type { ReaderContainer } from './reader.js';

/** The container the verdict panel renders into (a ShadowRoot/element sibling). */
export type VerdictContainer = ReaderContainer;

/** `part` names the host page (and tests) can target. */
export const VERDICT_PANEL_PART = 'verdict-panel';
/** Data attribute stamping the verdict panel with the chunk it edits. */
export const VERDICT_CHUNK_ATTR = 'data-prnr-verdict-chunk';
/** Data attribute recording the selected verdict kind on the panel. */
export const VERDICT_KIND_ATTR = 'data-prnr-verdict-kind';

/** The three verdict kinds, with their button labels and stable action ids. */
const VERDICT_CHOICES: ReadonlyArray<{ kind: ReviewVerdictKind; label: string; action: string }> = [
  { kind: 'approve', label: 'Approve', action: 'verdict-approve' },
  { kind: 'request-changes', label: 'Request changes', action: 'verdict-request-changes' },
  { kind: 'comment', label: 'Comment', action: 'verdict-comment' },
];

/**
 * The minimal slice of the U6 {@link ReaderController} the verdict UI needs. Kept
 * structural (not the concrete class) so tests can attach to a lightweight fake
 * and so this module never reaches into U6 internals.
 */
export interface ReaderHandle {
  /** Id of the currently-active chunk (drives which verdict the panel edits). */
  readonly currentChunkId: string | undefined;
}

/** The SW messaging surface the verdict UI needs (injectable for tests). */
export interface VerdictMessenger {
  /** Persist verdicts for a PR (relayed to `chrome.storage.local` by the SW). */
  saveState(pr: PullRequestRef, verdicts: ReviewVerdict[]): Promise<SaveReviewStateResponse>;
  /** Submit the recorded verdicts as ONE batched GitHub review (U7). */
  submitReview(
    pr: PullRequestRef,
    verdicts: ReviewVerdict[],
    chunkPaths: Record<string, string>,
  ): Promise<SubmitReviewResponse>;
}

/**
 * The verdict controller. Attaches to the reader (via {@link ReaderHandle}),
 * renders the current chunk's verdict controls into its own container, and keeps
 * the recorded verdicts in a `chunkId → verdict` map (seeded from the manifest).
 *
 * It observes the reader's navigation by having the reader call {@link onReaderRender}
 * after each of its re-renders (the attach point wired in `inject.ts`); no U6
 * source change is required — the reader instance is augmented, not restructured.
 */
export class VerdictController {
  readonly #container: VerdictContainer;
  readonly #manifest: NarrativeManifest;
  readonly #reader: ReaderHandle;
  readonly #messenger: VerdictMessenger;
  /** chunkId → recorded verdict. The source of truth for what will be submitted. */
  readonly #verdicts = new Map<string, ReviewVerdict>();
  /** chunkId → repo-relative file path (from the manifest), for SW-side anchoring. */
  readonly #chunkPaths: Record<string, string> = {};
  /** Draft note text per chunk, so switching chunks/kinds preserves an unsent note. */
  readonly #drafts = new Map<string, string>();
  /** Last submit outcome, surfaced in the panel (success/warn/failure). */
  #status: { kind: 'idle' | 'submitting' | 'submitted' | 'warn' | 'error'; message: string } = {
    kind: 'idle',
    message: '',
  };

  constructor(
    container: VerdictContainer,
    manifest: NarrativeManifest,
    reader: ReaderHandle,
    messenger: VerdictMessenger,
  ) {
    this.#container = container;
    this.#manifest = manifest;
    this.#reader = reader;
    this.#messenger = messenger;
    // Seed recorded verdicts + the chunk→path map from the manifest.
    for (const v of manifest.verdicts) this.#verdicts.set(v.chunkId, v);
    for (const chunk of manifest.chunks) this.#chunkPaths[chunk.id] = chunk.path;
    this.render();
  }

  // --- queryable state (tests + inject wiring) ---------------------------

  /** The verdicts recorded so far, in a stable (chunk) order. */
  get verdicts(): ReviewVerdict[] {
    return this.#manifest.chunks
      .map((c) => this.#verdicts.get(c.id))
      .filter((v): v is ReviewVerdict => v !== undefined);
  }

  /** The verdict recorded for a chunk, if any. */
  verdictFor(chunkId: string): ReviewVerdict | undefined {
    return this.#verdicts.get(chunkId);
  }

  // --- verdict recording -------------------------------------------------

  /**
   * Record (or update) the verdict for a chunk and persist. The content hash is
   * captured from the chunk at record time (KTD5) so the verdict survives a
   * rebase/force-push (U8 reconciles it). Re-selecting the SAME kind clears the
   * verdict (a toggle-off), so a mis-click is undoable.
   */
  setVerdict(chunkId: string, kind: ReviewVerdictKind): void {
    const chunk = this.#manifest.chunks.find((c) => c.id === chunkId);
    if (!chunk) return;
    const existing = this.#verdicts.get(chunkId);
    if (existing && existing.kind === kind && (existing.note ?? '') === this.#draftFor(chunkId)) {
      // Same kind + same note already recorded → toggle it off.
      this.#verdicts.delete(chunkId);
    } else {
      const note = this.#draftFor(chunkId);
      const verdict: ReviewVerdict = { chunkId, chunkContentHash: chunk.contentHash, kind };
      if (note.length > 0) verdict.note = note;
      this.#verdicts.set(chunkId, verdict);
    }
    void this.#persist();
    this.render();
  }

  /**
   * Update the draft note for a chunk (from the note field). If a verdict is
   * already recorded for the chunk, its note is updated + persisted immediately;
   * otherwise the draft is held until a verdict kind is chosen.
   */
  setNote(chunkId: string, note: string): void {
    this.#drafts.set(chunkId, note);
    const existing = this.#verdicts.get(chunkId);
    if (existing) {
      const updated: ReviewVerdict = {
        chunkId: existing.chunkId,
        chunkContentHash: existing.chunkContentHash,
        kind: existing.kind,
      };
      if (note.trim().length > 0) updated.note = note;
      this.#verdicts.set(chunkId, updated);
      void this.#persist();
    }
    // Do not re-render here: re-rendering would recreate the field and drop focus
    // mid-typing. The field's value is already what the user sees.
  }

  /** The current draft note for a chunk (recorded note wins if no live draft). */
  #draftFor(chunkId: string): string {
    const draft = this.#drafts.get(chunkId);
    if (draft !== undefined) return draft.trim();
    return this.#verdicts.get(chunkId)?.note?.trim() ?? '';
  }

  // --- submission --------------------------------------------------------

  /**
   * Submit the recorded verdicts as ONE batched review (U7). Delegates the hunk
   * anchoring + POST to the SW; interprets the typed result: `submitted` → show
   * the review URL; `head-moved` → warn (verdicts kept, nothing submitted);
   * `failed` → keep verdicts and offer re-submit. Never loses verdicts.
   */
  async submit(): Promise<void> {
    const verdicts = this.verdicts;
    this.#status = { kind: 'submitting', message: 'Submitting review…' };
    this.render();
    let response: SubmitReviewResponse;
    try {
      response = await this.#messenger.submitReview(this.#manifest.pr, verdicts, this.#chunkPaths);
    } catch (err) {
      this.#status = {
        kind: 'error',
        message: `Could not submit review: ${err instanceof Error ? err.message : String(err)}`,
      };
      this.render();
      return;
    }
    if (!response.ok) {
      this.#status = { kind: 'error', message: `Could not submit review: ${response.error}` };
      this.render();
      return;
    }
    this.#applyResult(response.result);
    this.render();
  }

  /** Map a typed submit result to the panel's surfaced status. */
  #applyResult(result: SubmitVerdictReviewResult): void {
    switch (result.status) {
      case 'submitted':
        this.#status = {
          kind: 'submitted',
          message: `Review submitted (${result.event}): ${result.review.htmlUrl}`,
        };
        return;
      case 'head-moved':
        this.#status = {
          kind: 'warn',
          message:
            'The PR moved since you started (new commits pushed). Your verdicts were kept — ' +
            're-submit to review against the latest revision.',
        };
        return;
      case 'failed': {
        const code = result.httpStatus ? ` (HTTP ${result.httpStatus})` : '';
        this.#status = {
          kind: 'error',
          message: `Review not submitted${code}: ${result.error}. Your verdicts were kept — you can re-submit.`,
        };
        return;
      }
      default: {
        const exhaustive: never = result;
        this.#status = { kind: 'error', message: String(exhaustive) };
      }
    }
  }

  /** Persist verdicts to the SW (→ chrome.storage.local). Swallows relay errors. */
  async #persist(): Promise<void> {
    try {
      await this.#messenger.saveState(this.#manifest.pr, this.verdicts);
    } catch {
      // A failed persist must not break the UI; the in-memory map is still the
      // source of truth for this session and submit reads from it directly.
    }
  }

  // --- reader attach -----------------------------------------------------

  /**
   * Called by the attach shim after the reader re-renders (navigation, order
   * toggle, etc.), so the verdict panel tracks the reader's current chunk. Kept
   * as a public method the shim in `inject.ts` invokes — no U6 source change.
   */
  onReaderRender(): void {
    this.render();
  }

  // --- rendering ---------------------------------------------------------

  /** Re-render the verdict panel for the reader's current chunk. Idempotent. */
  render(): void {
    const doc = ownerDocumentOf(this.#container);
    const container = this.#container as unknown as {
      replaceChildren: (...nodes: unknown[]) => void;
      appendChild: (n: unknown) => unknown;
    };
    container.replaceChildren();

    const panel = makeEl(doc, 'section', {
      className: 'prnr-verdicts',
      attrs: { part: VERDICT_PANEL_PART },
    });

    const chunkId = this.#reader.currentChunkId;
    if (chunkId === undefined) {
      // Nothing selected (empty/all-noise PR) — only the submit summary applies.
      append(panel, this.#renderSummary(doc));
      container.appendChild(panel);
      return;
    }

    panel.setAttribute(VERDICT_CHUNK_ATTR, chunkId);
    const recorded = this.#verdicts.get(chunkId);
    if (recorded) panel.setAttribute(VERDICT_KIND_ATTR, recorded.kind);

    append(
      panel,
      this.#renderHeading(doc),
      this.#renderChoices(doc, chunkId, recorded?.kind),
      this.#renderNoteField(doc, chunkId),
      this.#renderSummary(doc),
    );
    container.appendChild(panel);
  }

  /** Heading naming the verdict panel. */
  #renderHeading(doc: Parameters<typeof makeEl>[0]): El {
    return makeEl(doc, 'h3', {
      text: 'Your verdict for this chunk',
      className: 'prnr-verdicts-heading',
    });
  }

  /** The three verdict-kind buttons; the active one is marked via data attr. */
  #renderChoices(
    doc: Parameters<typeof makeEl>[0],
    chunkId: string,
    active: ReviewVerdictKind | undefined,
  ): El {
    const group = makeEl(doc, 'div', {
      className: 'prnr-verdict-choices',
      attrs: { part: 'verdict-choices', role: 'group', 'aria-label': 'Verdict' },
    });
    for (const choice of VERDICT_CHOICES) {
      const isActive = active === choice.kind;
      const btn = makeButton(doc, {
        text: isActive ? `${choice.label} ✓` : choice.label,
        action: choice.action,
        className: isActive ? 'prnr-btn prnr-verdict-active' : 'prnr-btn',
        onClick: () => this.setVerdict(chunkId, choice.kind),
      });
      btn.setAttribute('data-verdict-kind', choice.kind);
      btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      append(group, btn);
    }
    return group;
  }

  /** The optional note field (a textarea — excluded from U6's keydown shortcuts). */
  #renderNoteField(doc: Parameters<typeof makeEl>[0], chunkId: string): El {
    const wrap = makeEl(doc, 'div', { className: 'prnr-verdict-note', attrs: { part: 'verdict-note' } });
    const id = `prnr-note-${chunkId}`;
    append(
      wrap,
      makeEl(doc, 'label', {
        text: 'Note (optional) — becomes the inline comment',
        className: 'prnr-verdict-note-label',
        attrs: { for: id },
      }),
    );
    const field = makeEl(doc, 'textarea', {
      className: 'prnr-verdict-note-input',
      attrs: { id, part: 'verdict-note-input', rows: '3', 'data-verdict-note-for': chunkId },
    });
    // Seed the field's current value via the DOM value property (feature-detected;
    // the test stub records textContent, the browser uses .value).
    const withValue = field as unknown as { value?: string };
    const current = this.#drafts.get(chunkId) ?? this.#verdicts.get(chunkId)?.note ?? '';
    if ('value' in field) withValue.value = current;
    else field.textContent = current;
    // Wire input → draft update (feature-detected; stub calls setNote directly).
    const withListener = field as unknown as {
      addEventListener?: (type: string, handler: (ev: unknown) => void) => void;
    };
    if (typeof withListener.addEventListener === 'function') {
      withListener.addEventListener('input', (ev: unknown) => {
        const value = (ev as { target?: { value?: string } }).target?.value ?? '';
        this.setNote(chunkId, value);
      });
    }
    append(wrap, field);
    return wrap;
  }

  /** The submit affordance + a summary of recorded verdicts + last status. */
  #renderSummary(doc: Parameters<typeof makeEl>[0]): El {
    const summary = makeEl(doc, 'div', {
      className: 'prnr-verdict-summary',
      attrs: { part: 'verdict-summary' },
    });
    const count = this.#verdicts.size;
    append(
      summary,
      makeEl(doc, 'p', {
        text:
          count === 0
            ? 'No verdicts recorded yet.'
            : `${count} verdict${count === 1 ? '' : 's'} recorded.`,
        className: 'prnr-verdict-count',
        attrs: { part: 'verdict-count', 'data-verdict-count': String(count) },
      }),
    );
    const submitBtn = makeButton(doc, {
      text: this.#status.kind === 'submitting' ? 'Submitting…' : 'Submit review',
      action: 'submit-review',
      className: 'prnr-btn prnr-btn-submit',
      onClick: () => void this.submit(),
    });
    if (this.#status.kind === 'submitting') submitBtn.setAttribute('aria-disabled', 'true');
    append(summary, submitBtn);

    if (this.#status.message.length > 0) {
      append(
        summary,
        makeEl(doc, 'p', {
          // Status text (may include an error/URL) — textContent, never parsed.
          text: this.#status.message,
          className: `prnr-verdict-status prnr-verdict-status-${this.#status.kind}`,
          attrs: { part: 'verdict-status', 'data-status': this.#status.kind, role: 'status' },
        }),
      );
    }
    return summary;
  }
}

/** Default messenger backed by `browser.runtime.sendMessage`. Wired in inject.ts. */
export function makeVerdictMessenger(
  send: (message: unknown) => Promise<unknown>,
): VerdictMessenger {
  return {
    saveState: (pr, verdicts) =>
      send({ type: SAVE_REVIEW_STATE, target: 'sw', pr, verdicts }) as Promise<SaveReviewStateResponse>,
    submitReview: (pr, verdicts, chunkPaths) =>
      send({ type: SUBMIT_REVIEW, target: 'sw', pr, verdicts, chunkPaths }) as Promise<SubmitReviewResponse>,
  };
}

/**
 * Mount the verdict UI into a container and attach it to a reader handle. Returns
 * the controller so `inject.ts` can wire the reader's re-render → `onReaderRender`.
 */
export function mountVerdicts(
  container: VerdictContainer,
  manifest: NarrativeManifest,
  reader: ReaderHandle,
  messenger: VerdictMessenger,
): VerdictController {
  return new VerdictController(container, manifest, reader, messenger);
}
