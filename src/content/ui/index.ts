/**
 * U6 — Reader UI barrel.
 *
 * Public surface of the Reader UI, consumed by `content/inject.ts`'s
 * {@link renderManifest} seam (and, later, by U7 to attach verdict controls to
 * the per-chunk hook the controller exposes). Keeping the entry point here means
 * `inject.ts` imports one module and never reaches into the internals.
 */

export { mountReader, ReaderController, KEY_BINDINGS, KEYBOARD_HELP } from './reader.js';
export type { ReaderContainer } from './reader.js';
export {
  CHUNK_ID_ATTR,
  CURRENT_CHUNK_ATTR,
  READER_PART,
} from './view.js';
export type { OrderMode } from './model.js';
export {
  mountVerdicts,
  makeVerdictMessenger,
  VerdictController,
  VERDICT_PANEL_PART,
  VERDICT_CHUNK_ATTR,
  VERDICT_KIND_ATTR,
} from './verdicts.js';
export type { VerdictMessenger, ReaderHandle } from './verdicts.js';
export { renderRecap, RECAP_PART } from './recap.js';
export { renderPrNote, PR_NOTE_PART } from './pr-note.js';
export { ensureOverlayChrome, measureOverlayInsets, DOCKS } from './overlay.js';
export type { Dock, OverlayInsets } from './overlay.js';
export {
  mountBudget,
  planBudget,
  budgetTargetCount,
  BudgetController,
  BUDGET_PANEL_PART,
  SAFE_STOP_PART,
  DEFAULT_MINUTES_PER_CHUNK,
} from './budget.js';
export type { Budget, BudgetPlan, BudgetedChunk, BudgetOptions } from './budget.js';
export {
  mountAuthorMode,
  applyAuthorModeEdits,
  buildIntentFileFromEdits,
  reconcileIntentFiles,
  AuthorModeController,
  AUTHOR_MODE_PART,
} from './author-mode.js';
export type {
  AuthorModeReaderHandle,
  AuthorModeStorage,
  MountAuthorModeOptions,
} from './author-mode.js';
