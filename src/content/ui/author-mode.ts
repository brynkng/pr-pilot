/**
 * U10 (feat/author-mode-annotations) — In-extension author mode: an explicit,
 * ungated, local-until-export toggle (R14, R15) that lets the PR's author
 * annotate the SAME manifest the reviewer reads, using the SAME importance/
 * note fields U5-U8 already act on. Turning it on reveals per-chunk controls
 * (importance toggle + note) for whichever chunk the Reader is currently on,
 * plus a single whole-PR note field.
 *
 * Author-mode edits are local until exported (U11): they persist to
 * `chrome.storage.local` keyed by PR identity (`config.ts#authorModeStorageKey`)
 * and are additionally applied DIRECTLY onto the in-memory manifest/chunk
 * objects so the reviewer-facing surfaces (U5 budget pin, U6 noise override,
 * U7 marker/note, U8 banner) preview live — this never writes the repo or
 * touches GitHub/the token (KTD1/KTD2); export (U11) is the only path that
 * produces committable JSON, and only when the author explicitly acts.
 *
 * Visually distinct from the reviewer experience (R15): a dedicated section
 * with its own `part` and a warm/amber accent, never confused with the
 * Authored badge styling reviewers see.
 *
 * SECURITY: author-typed text is exactly as attacker-adjacent as any other PR
 * string once it round-trips through the manifest (a compromised author
 * workstation could type anything) — it renders via the SAME textContent-only
 * U7/U8 surfaces, never innerHTML. The controls here read back the DOM's own
 * `<input>`/`<textarea>` `.value`, never re-parsing user input as markup.
 */

import type { Chunk, NarrativeManifest } from '../../manifest-model/schema.js';
import type { AuthorModeChunkEdit, AuthorModeEdits } from '../../config.js';
import type {
  IntentAnchor,
  IntentCapturedAgainst,
  IntentEntry,
  IntentFile,
} from '../../manifest-model/intent.js';
import { INTENT_SCHEMA_VERSION } from '../../manifest-model/intent.js';
import { append, makeButton, makeEl, ownerDocumentOf, type El } from './view.js';
import type { ReaderContainer } from './reader.js';

/** `part` name for the author-mode panel (host-page/test hook, R15). */
export const AUTHOR_MODE_PART = 'author-mode';

/** The reader surface the author-mode controller reads/reacts to. */
export interface AuthorModeReaderHandle {
  readonly currentChunkId: string | undefined;
  /** Force the reader (and anything wrapping it) to re-render. */
  render(): void;
}

/** Storage surface the controller needs (matches `config.ts`'s injectable shape). */
export interface AuthorModeStorage {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

/** Options for {@link mountAuthorMode}. */
export interface MountAuthorModeOptions {
  /** Fired after any edit is applied + persisted, so the host can re-sync other panels. */
  onChange?: () => void;
  /**
   * Resolve the `capturedAgainst` snapshot identity for export (U11). The
   * controller has no direct access to `baseSha`/`headBranch` (not part of
   * the reviewer-side manifest contract); the host supplies them, e.g. from
   * best-effort DOM reads mirroring `readHeadShaFromDom`.
   */
  resolveCapturedAgainst?: () => IntentCapturedAgainst;
  /** Resolve the existing committed intent file (if any) to reconcile against on export. */
  resolveExistingIntent?: () => IntentFile | undefined;
  /**
   * Fired with the exported (already reconciled) intent file + its serialized
   * JSON text whenever the author clicks Export. The host performs the actual
   * download/clipboard I/O (feature-detected browser APIs) — this callback
   * exists primarily so tests can inspect the produced payload without a real
   * browser.
   */
  onExport?: (file: IntentFile, text: string) => void;
}

/** A safely-clonable empty edit set. */
function emptyEdits(): AuthorModeEdits {
  return { chunks: {} };
}

/**
 * Apply the full local edit set onto the manifest IN PLACE (U10 live preview):
 * each edited chunk's `important`/`note` are set to the edit's values (an
 * edit that clears a field back to unset removes it), and the manifest's
 * `note` is set from `edits.prNote`. Provenance is bumped to `authored` on any
 * chunk actually touched, matching the merge semantics U3 already applies for
 * committed intent files (KTD-M3: this never touches score/noise/signals).
 */
export function applyAuthorModeEdits(manifest: NarrativeManifest, edits: AuthorModeEdits): void {
  if (edits.prNote !== undefined && edits.prNote.trim().length > 0) {
    manifest.note = edits.prNote;
  }
  const byId = new Map<string, Chunk>(manifest.chunks.map((c) => [c.id, c]));
  for (const [id, edit] of Object.entries(edits.chunks)) {
    const chunk = byId.get(id);
    if (!chunk) continue;
    if (edit.important !== undefined) chunk.important = edit.important;
    if (edit.note !== undefined) chunk.note = edit.note;
    if (edit.important !== undefined || edit.note !== undefined) chunk.provenance = 'authored';
  }
}

// ---------------------------------------------------------------------------
// U11 — Export + two-writer reconcile
// ---------------------------------------------------------------------------

/** Stable identity key for an anchor, matching `enrichWithIntent`'s (path, symbol, lines) semantics. */
function anchorKey(anchor: IntentAnchor): string {
  return `${anchor.path}::${anchor.symbol ?? ''}::${anchor.lines ? anchor.lines.join('-') : ''}`;
}

/** Derive the best-effort anchor for a chunk: path always; symbol/lines when segmentation captured them. */
function anchorForChunk(chunk: Chunk): IntentAnchor {
  const anchor: IntentAnchor = { path: chunk.path };
  const symbol = chunk.changedSymbols?.[0];
  if (symbol !== undefined) anchor.symbol = symbol;
  if (chunk.line !== undefined && chunk.endLine !== undefined) anchor.lines = [chunk.line, chunk.endLine];
  return anchor;
}

/**
 * Build an {@link IntentFile} from the LOCAL author-mode edits alone (U11):
 * one entry per edited chunk (carrying only `important`/`note` — author mode
 * never authors a structured `decision`), plus the root `note` from
 * `edits.prNote`. Pure; does not reconcile against any existing file (see
 * {@link reconcileIntentFiles} for that).
 */
export function buildIntentFileFromEdits(
  manifest: NarrativeManifest,
  edits: AuthorModeEdits,
  capturedAgainst: IntentCapturedAgainst,
): IntentFile {
  const byId = new Map<string, Chunk>(manifest.chunks.map((c) => [c.id, c]));
  const entries: IntentEntry[] = [];
  for (const [chunkId, edit] of Object.entries(edits.chunks)) {
    const chunk = byId.get(chunkId);
    if (!chunk) continue;
    if (edit.important === undefined && edit.note === undefined) continue;
    const entry: IntentEntry = { anchor: anchorForChunk(chunk) };
    if (edit.important !== undefined) entry.important = edit.important;
    if (edit.note !== undefined) entry.note = edit.note;
    entries.push(entry);
  }
  const file: IntentFile = { schemaVersion: INTENT_SCHEMA_VERSION, capturedAgainst, entries };
  if (edits.prNote !== undefined && edits.prNote.trim().length > 0) file.note = edits.prNote;
  return file;
}

/** Fields a reconcile may carry over per-entry (order matters not; last-writer-wins per field). */
const RECONCILABLE_ENTRY_FIELDS = [
  'title',
  'summary',
  'decision',
  'confidence',
  'unit',
  'important',
  'note',
] as const;

/** Merge `incoming`'s touched fields onto `base`, preserving `base`'s untouched fields (U11, AE3). */
function mergeEntryFields(base: IntentEntry, incoming: IntentEntry): IntentEntry {
  const merged: IntentEntry = { ...base, anchor: incoming.anchor };
  for (const field of RECONCILABLE_ENTRY_FIELDS) {
    const value = incoming[field];
    if (value !== undefined) (merged as unknown as Record<string, unknown>)[field] = value;
  }
  return merged;
}

/**
 * Reconcile two writers of the same `docs/intent/<branch>.json` (U11, R6):
 * entries union by anchor identity (path + optional symbol/lines, matching
 * `enrichWithIntent`'s anchor-matching semantics); the SAME anchor merges
 * field-wise, with `incoming`'s touched fields winning per field while
 * `existing`'s untouched fields (e.g. a skill-authored `decision`) are
 * preserved — never dropped (AE3). Distinct anchors from either side both
 * survive (AE4). The root `note` uses `incoming`'s when set, else falls back
 * to `existing`'s. `capturedAgainst` is taken from `incoming` (the freshest
 * snapshot) — pass the SAME `capturedAgainst` into
 * {@link buildIntentFileFromEdits} the caller wants recorded.
 *
 * Pure; never mutates either input. `existing` is `undefined` when no
 * committed file exists yet for this branch (export is then just the local
 * edits, unchanged).
 */
export function reconcileIntentFiles(existing: IntentFile | undefined, incoming: IntentFile): IntentFile {
  const merged = new Map<string, IntentEntry>();
  for (const entry of existing?.entries ?? []) merged.set(anchorKey(entry.anchor), entry);
  for (const entry of incoming.entries) {
    const key = anchorKey(entry.anchor);
    const base = merged.get(key);
    merged.set(key, base ? mergeEntryFields(base, entry) : entry);
  }
  const note = incoming.note !== undefined ? incoming.note : existing?.note;
  const file: IntentFile = {
    schemaVersion: incoming.schemaVersion,
    capturedAgainst: incoming.capturedAgainst,
    entries: [...merged.values()],
  };
  if (note !== undefined) file.note = note;
  return file;
}

/**
 * The author-mode controller. Owns its own container (a sibling of the
 * reader/budget/verdict hosts) so its re-renders never clobber them. Loads any
 * persisted edits on construction, applies them onto the manifest immediately
 * (so a returning author sees their prior annotations previewed without
 * re-entering them), then renders the (initially collapsed/off) toggle.
 */
export class AuthorModeController {
  readonly #container: ReaderContainer;
  readonly #manifest: NarrativeManifest;
  readonly #reader: AuthorModeReaderHandle;
  readonly #storage: AuthorModeStorage;
  readonly #onChange: (() => void) | undefined;
  readonly #options: MountAuthorModeOptions;
  #enabled = false;
  #edits: AuthorModeEdits = emptyEdits();
  #ready = false;
  readonly #hydration: Promise<void>;

  constructor(
    container: ReaderContainer,
    manifest: NarrativeManifest,
    reader: AuthorModeReaderHandle,
    storage: AuthorModeStorage,
    options: MountAuthorModeOptions = {},
  ) {
    this.#container = container;
    this.#manifest = manifest;
    this.#reader = reader;
    this.#storage = storage;
    this.#onChange = options.onChange;
    this.#options = options;
    this.render();
    this.#hydration = this.#hydrate();
  }

  /**
   * Build the export payload (U11): the local edits, reconciled against the
   * existing committed intent file (if `resolveExistingIntent` is supplied),
   * under the `capturedAgainst` the host resolves. Pure computation; the
   * actual download/clipboard I/O is feature-detected in {@link render}'s
   * export button handler / `onExport`.
   */
  buildExport(capturedAgainst: IntentCapturedAgainst, existing?: IntentFile): { file: IntentFile; text: string } {
    const local = buildIntentFileFromEdits(this.#manifest, this.#edits, capturedAgainst);
    const file = reconcileIntentFiles(existing, local);
    return { file, text: JSON.stringify(file, null, 2) };
  }

  /** Run the export: resolve capturedAgainst/existing via options, then hand off to `onExport`. */
  #runExport(): void {
    const resolveCapturedAgainst = this.#options.resolveCapturedAgainst;
    if (!resolveCapturedAgainst) return; // nothing to export against without a snapshot identity
    const capturedAgainst = resolveCapturedAgainst();
    const existing = this.#options.resolveExistingIntent?.();
    const { file, text } = this.buildExport(capturedAgainst, existing);
    this.#options.onExport?.(file, text);
  }

  /** Whether author mode is currently toggled on (R15 — an explicit, visible state). */
  get enabled(): boolean {
    return this.#enabled;
  }

  /** The current in-memory edit set (for tests/inspection; also the export input, U11). */
  get edits(): AuthorModeEdits {
    return this.#edits;
  }

  /** Await persisted-edit hydration (tests only need this; production renders optimistically). */
  get whenReady(): Promise<void> {
    return this.#hydration;
  }

  /** Toggle author mode on/off (R14/R15 — the explicit, visible switch). */
  toggle(force?: boolean): void {
    this.#enabled = force ?? !this.#enabled;
    this.render();
  }

  /** Programmatically set a chunk's importance (mirrors the checkbox `change` handler). */
  setChunkImportant(chunkId: string, important: boolean): void {
    this.#editChunk(chunkId, { important });
  }

  /** Programmatically set a chunk's note (mirrors the textarea `input` handler). */
  setChunkNote(chunkId: string, note: string): void {
    this.#editChunk(chunkId, { note });
  }

  /** Programmatically set the whole-PR note (mirrors the textarea `input` handler). */
  setPrNote(note: string): void {
    this.#editPrNote(note);
  }

  /** Run the export (mirrors the Export button's click handler). */
  export(): void {
    this.#runExport();
  }

  /** Load any persisted edits for this PR and apply them onto the manifest. */
  async #hydrate(): Promise<void> {
    try {
      const key = this.#storageKey();
      const record = await this.#storage.get(key);
      const stored = record[key];
      if (stored && typeof stored === 'object') {
        this.#edits = normalizeLoaded(stored as Partial<AuthorModeEdits>);
      }
    } catch {
      // Storage unavailable — start with an empty edit set (nothing to preview).
    }
    applyAuthorModeEdits(this.#manifest, this.#edits);
    this.#ready = true;
    this.render();
    this.#reader.render();
    this.#onChange?.();
  }

  #storageKey(): string {
    const { owner, repo, number } = this.#manifest.pr;
    return `authorMode.edits.${owner}/${repo}/${number}`;
  }

  /** Persist the current edit set (fire-and-forget; failures degrade to local-only for this session). */
  #persist(): void {
    void this.#storage.set({ [this.#storageKey()]: this.#edits }).catch(() => {
      /* local-only for this session if storage write fails */
    });
  }

  /** Apply an edit to a single chunk, persist, preview, and notify. */
  #editChunk(chunkId: string, patch: Partial<AuthorModeChunkEdit>): void {
    const existing = this.#edits.chunks[chunkId] ?? {};
    const merged: AuthorModeChunkEdit = { ...existing, ...patch };
    this.#edits = { ...this.#edits, chunks: { ...this.#edits.chunks, [chunkId]: merged } };
    applyAuthorModeEdits(this.#manifest, this.#edits);
    this.#persist();
    this.#reader.render();
    this.render();
    this.#onChange?.();
  }

  /** Edit the whole-PR note. */
  #editPrNote(note: string): void {
    this.#edits = { ...this.#edits, prNote: note };
    applyAuthorModeEdits(this.#manifest, this.#edits);
    this.#persist();
    this.#reader.render();
    this.render();
    this.#onChange?.();
  }

  /** Re-render the panel. Idempotent; safe to call before hydration completes. */
  render(): void {
    const doc = ownerDocumentOf(this.#container);
    const container = this.#container as unknown as {
      replaceChildren: (...nodes: unknown[]) => void;
      appendChild: (n: unknown) => unknown;
    };
    container.replaceChildren();

    const panel = makeEl(doc, 'section', {
      className: this.#enabled ? 'prnr-author-mode prnr-author-mode-on' : 'prnr-author-mode',
      attrs: { part: AUTHOR_MODE_PART, 'aria-label': 'Author mode', 'data-author-mode': String(this.#enabled) },
    });

    append(
      panel,
      makeButton(doc, {
        text: this.#enabled ? 'Author mode: On ✎' : 'Author mode',
        action: 'author-mode-toggle',
        className: this.#enabled ? 'prnr-btn prnr-author-toggle prnr-author-toggle-on' : 'prnr-btn prnr-author-toggle',
        onClick: () => {
          this.#enabled = !this.#enabled;
          this.render();
        },
      }),
    );

    if (this.#enabled && this.#ready) {
      append(panel, this.#renderPrNoteField(doc));
      const chunkSection = this.#renderCurrentChunkSection(doc);
      if (chunkSection) append(panel, chunkSection);
      append(
        panel,
        makeButton(doc, {
          text: 'Export intent file →',
          action: 'author-mode-export',
          className: 'prnr-btn prnr-author-export',
          onClick: () => this.#runExport(),
        }),
      );
    }

    container.appendChild(panel);
  }

  #renderPrNoteField(doc: Parameters<typeof makeEl>[0]): El {
    const wrap = makeEl(doc, 'div', { className: 'prnr-author-field', attrs: { part: 'author-pr-note-field' } });
    append(wrap, makeEl(doc, 'label', { text: 'Whole-PR note', className: 'prnr-author-label' }));
    const textarea = makeEl(doc, 'textarea', {
      className: 'prnr-author-textarea',
      attrs: { part: 'author-pr-note-input', rows: '2' },
    });
    (textarea as unknown as { value: string }).value = this.#edits.prNote ?? '';
    const withListener = textarea as unknown as {
      addEventListener?: (type: string, handler: (ev: { target: { value: string } }) => void) => void;
    };
    if (typeof withListener.addEventListener === 'function') {
      withListener.addEventListener('input', (ev) => this.#editPrNote(ev.target.value));
    }
    append(wrap, textarea);
    return wrap;
  }

  #renderCurrentChunkSection(doc: Parameters<typeof makeEl>[0]): El | undefined {
    const chunkId = this.#reader.currentChunkId;
    if (chunkId === undefined) return undefined;
    const chunk = this.#manifest.chunks.find((c) => c.id === chunkId);
    if (!chunk) return undefined;

    const edit = this.#edits.chunks[chunkId] ?? {};
    const section = makeEl(doc, 'div', {
      className: 'prnr-author-chunk',
      attrs: { part: 'author-chunk-controls', 'data-author-chunk-id': chunkId },
    });

    const importantRow = makeEl(doc, 'label', { className: 'prnr-author-checkbox-row' });
    const checkbox = makeEl(doc, 'input', {
      attrs: { type: 'checkbox', part: 'author-important-toggle' },
    });
    (checkbox as unknown as { checked: boolean }).checked = edit.important === true;
    const checkboxWithListener = checkbox as unknown as {
      addEventListener?: (type: string, handler: (ev: { target: { checked: boolean } }) => void) => void;
    };
    if (typeof checkboxWithListener.addEventListener === 'function') {
      checkboxWithListener.addEventListener('change', (ev) =>
        this.#editChunk(chunkId, { important: ev.target.checked }),
      );
    }
    append(importantRow, checkbox, makeEl(doc, 'span', { text: ' Mark this chunk important' }));
    append(section, importantRow);

    append(section, makeEl(doc, 'label', { text: 'Note for this chunk', className: 'prnr-author-label' }));
    const noteArea = makeEl(doc, 'textarea', {
      className: 'prnr-author-textarea',
      attrs: { part: 'author-note-input', rows: '2' },
    });
    (noteArea as unknown as { value: string }).value = edit.note ?? '';
    const noteWithListener = noteArea as unknown as {
      addEventListener?: (type: string, handler: (ev: { target: { value: string } }) => void) => void;
    };
    if (typeof noteWithListener.addEventListener === 'function') {
      noteWithListener.addEventListener('input', (ev) => this.#editChunk(chunkId, { note: ev.target.value }));
    }
    append(section, noteArea);

    return section;
  }
}

/** Defensively narrow a loaded storage value into a well-formed {@link AuthorModeEdits}. */
function normalizeLoaded(value: Partial<AuthorModeEdits> | AuthorModeEdits): AuthorModeEdits {
  const out: AuthorModeEdits = { chunks: {} };
  if (typeof value.prNote === 'string') out.prNote = value.prNote;
  if (value.chunks && typeof value.chunks === 'object') {
    for (const [id, edit] of Object.entries(value.chunks)) {
      if (!edit || typeof edit !== 'object') continue;
      const e: AuthorModeChunkEdit = {};
      if (typeof edit.important === 'boolean') e.important = edit.important;
      if (typeof edit.note === 'string') e.note = edit.note;
      out.chunks[id] = e;
    }
  }
  return out;
}

/** Mount the author-mode control into a container. Returns the controller. */
export function mountAuthorMode(
  container: ReaderContainer,
  manifest: NarrativeManifest,
  reader: AuthorModeReaderHandle,
  storage: AuthorModeStorage,
  options: MountAuthorModeOptions = {},
): AuthorModeController {
  return new AuthorModeController(container, manifest, reader, storage, options);
}
