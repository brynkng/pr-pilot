/**
 * Zero-typing connect: auto-fill the GitHub Device Flow `user_code` on
 * `https://github.com/login/device`.
 *
 * GitHub's device flow returns NO `verification_uri_complete` and the device page
 * has NO documented `?user_code=` pre-fill — the code must be entered on the page.
 * So this content script does it for the user: it reads the pending display
 * `user_code` the service worker wrote to `chrome.storage.local` (see
 * `background/github/pending-code.ts`), fills the code input, dispatches the
 * `input` + `change` events GitHub's JS listens for, and clicks **Continue**.
 *
 * It deliberately STOPS there: it never clicks **Authorize** / **Authorize
 * application** — granting the OAuth scope must be a conscious user action.
 *
 * GRACEFUL DEGRADATION: if there is no pending code (or it is stale), or the
 * expected input/button are absent, this does nothing and throws nothing — the
 * options page already shows the code for manual entry. Everything is guarded.
 *
 * `browser.*` (webextension-polyfill) is used for storage so the same code runs on
 * Firefox (KTD7); tests mock it with a lazy delegate to `globalThis.chrome`.
 */

import browser from 'webextension-polyfill';
import {
  readPendingUserCode,
  type PendingCodeStorage,
} from '../background/github/pending-code.js';

/**
 * Button labels we must NEVER click — clicking "Authorize" would silently grant
 * the OAuth scope. Lower-cased for a case-insensitive substring match against the
 * button's text so "Authorize application" is caught too.
 */
const AUTHORIZE_LABELS = ['authorize'] as const;

/** Button labels that advance the device page from code-entry to the grant step. */
const CONTINUE_LABELS = ['continue'] as const;

/**
 * Marks the document once we have acted, so the SPA/`turbo:load`/`pjax` re-runs
 * (and the initial run) never double-fill or re-click. A dataset flag on
 * `documentElement` survives Turbo's in-place body swaps within the same document.
 */
const DONE_ATTR = 'data-prnr-device-autofilled';

/** The storage surface this script reads the pending code from. */
function defaultStorage(): PendingCodeStorage {
  return browser.storage.local as unknown as PendingCodeStorage;
}

/** Case-insensitive: does `text` contain any of `needles` (already lower-case)? */
function textIncludesAny(text: string | null | undefined, needles: readonly string[]): boolean {
  if (!text) return false;
  const hay = text.toLowerCase();
  return needles.some((n) => hay.includes(n));
}

/** True if `el` is a submit-type button. */
function isSubmit(el: HTMLButtonElement | HTMLInputElement): boolean {
  return el.getAttribute('type')?.toLowerCase() === 'submit';
}

/**
 * Find the input that should receive the user_code. GitHub has historically used
 * a single text input for the 8-char code (e.g. `WDJB-MJHT`). We prefer an
 * explicit `name="user_code"`, then any name/id/placeholder/aria hint of a
 * user/device code, then fall back to the first visible text input in the form —
 * and also collect a split two-field variant if that is what the page renders.
 *
 * Returns the ordered list of inputs to fill (one for the common case; several
 * for the split variant). Empty when nothing suitable is present.
 */
export function findCodeInputs(root: ParentNode): HTMLInputElement[] {
  // 1. The canonical single field.
  const byName = root.querySelector<HTMLInputElement>('input[name="user_code"]');
  if (byName) return [byName];

  // 2. A field whose name/id/placeholder/aria-label hints at a user/device code.
  const hinted = Array.from(root.querySelectorAll<HTMLInputElement>('input')).filter((input) => {
    const hint = [
      input.getAttribute('name'),
      input.getAttribute('id'),
      input.getAttribute('placeholder'),
      input.getAttribute('aria-label'),
      input.getAttribute('autocomplete'),
    ]
      .filter((v): v is string => typeof v === 'string')
      .join(' ')
      .toLowerCase();
    return /user[-_ ]?code|device[-_ ]?code|\bcode\b/.test(hint);
  });
  if (hinted.length > 0) return hinted;

  // 3. Split two-field variant: several short single-char/segment text inputs.
  //    Heuristic — more than one text input inside the same form.
  const textInputs = Array.from(root.querySelectorAll<HTMLInputElement>('input')).filter(
    (input) => {
      const type = input.getAttribute('type');
      return type === null || type.toLowerCase() === 'text';
    },
  );
  if (textInputs.length >= 2) return textInputs;

  // 4. Last resort: the first visible-ish text input.
  const first = textInputs[0];
  return first ? [first] : [];
}

/**
 * Find the Continue/submit button to advance the code-entry form — WITHOUT ever
 * returning an Authorize button. Prefers a submit button whose text is not
 * "Authorize"; else a button whose text is "Continue". Returns `undefined` when
 * only an Authorize (or no) button is present, so the caller stops and leaves the
 * conscious grant to the user.
 */
export function findContinueButton(root: ParentNode): HTMLButtonElement | undefined {
  const buttons = Array.from(
    root.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input[type="submit"]'),
  );

  // A submit control that is NOT an Authorize button (covers the code-entry form's
  // primary submit even when its label is localized/absent).
  const submit = buttons.find(
    (b) => isSubmit(b) && !textIncludesAny(buttonText(b), AUTHORIZE_LABELS),
  );
  if (submit) return submit as HTMLButtonElement;

  // Otherwise a button explicitly labelled "Continue" (and never "Authorize").
  const labelled = buttons.find(
    (b) =>
      textIncludesAny(buttonText(b), CONTINUE_LABELS) &&
      !textIncludesAny(buttonText(b), AUTHORIZE_LABELS),
  );
  return labelled ? (labelled as HTMLButtonElement) : undefined;
}

/** The clickable text of a button or submit input (value for inputs). */
function buttonText(el: HTMLButtonElement | HTMLInputElement): string {
  if (el.tagName.toUpperCase() === 'INPUT') {
    return el.getAttribute('value') ?? '';
  }
  return el.textContent ?? '';
}

/**
 * Set an input's value and dispatch the `input` + `change` events GitHub's JS
 * (React/Catalyst controllers) listens for, so the entry is registered rather
 * than sitting as an unnoticed DOM value. Setting `input.value` is the safe DOM
 * path (never `innerHTML`).
 */
function fillInput(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * The single-attempt core: read the pending code and, if present/fresh and the
 * expected elements exist, fill + Continue. Returns a small result describing
 * what happened (useful for tests + de-dupe). Never throws — all failure modes
 * degrade to a no-op outcome.
 *
 * @param doc      The device page document.
 * @param storage  Where the pending user_code is read from (injectable for tests).
 * @param now      Clock for the freshness check (injectable for tests).
 */
export async function tryAutofillDeviceCode(
  doc: Document,
  storage: PendingCodeStorage = defaultStorage(),
  now: () => number = Date.now,
): Promise<
  | { action: 'filled'; clickedContinue: boolean }
  | { action: 'skipped'; reason: 'no-code' | 'no-input' | 'already-done' }
> {
  try {
    // De-dupe across the initial run + SPA/turbo/pjax re-fires within this doc.
    const flag = doc.documentElement;
    if (flag && flag.getAttribute(DONE_ATTR) === '1') {
      return { action: 'skipped', reason: 'already-done' };
    }

    const pending = await readPendingUserCode(storage, now);
    if (!pending) return { action: 'skipped', reason: 'no-code' };

    const inputs = findCodeInputs(doc);
    if (inputs.length === 0) return { action: 'skipped', reason: 'no-input' };

    // A split multi-field variant gets one character per box; the common single
    // field gets the whole code.
    if (inputs.length > 1) {
      const chars = pending.code.replace(/-/g, '').split('');
      inputs.forEach((input, i) => {
        const ch = chars[i];
        if (ch !== undefined) fillInput(input, ch);
      });
    } else {
      const only = inputs[0];
      if (only) fillInput(only, pending.code);
    }

    // Mark done BEFORE clicking: clicking Continue navigates/reloads, and even if
    // it does not we must never re-fill on a subsequent observer fire.
    flag?.setAttribute(DONE_ATTR, '1');

    // Advance the form — but NEVER click Authorize. If only an Authorize button
    // is present we stop here and leave the conscious grant to the user.
    const button = findContinueButton(doc);
    if (button) {
      button.click();
      return { action: 'filled', clickedContinue: true };
    }
    return { action: 'filled', clickedContinue: false };
  } catch {
    // Graceful degradation: the options page still shows the code for manual
    // entry. Never surface an error from a best-effort convenience.
    return { action: 'skipped', reason: 'no-code' };
  }
}

/**
 * Install the autofill lifecycle: attempt now, and re-attempt on GitHub's
 * SPA/`turbo:load`/`pjax` navigations within the device page. De-duping (the
 * `DONE_ATTR` flag) guarantees a single fill even though several triggers may
 * fire. Returns a disposer that removes the listeners (used by tests).
 */
export function installDeviceAutofill(
  ctx: { window: Window; document: Document } = { window, document },
  storage: PendingCodeStorage = defaultStorage(),
): () => void {
  const attempt = (): void => {
    void tryAutofillDeviceCode(ctx.document, storage);
  };

  // GitHub navigations that can swap the device page in place.
  ctx.window.addEventListener('turbo:load', attempt);
  ctx.window.addEventListener('turbo:render', attempt);
  ctx.window.addEventListener('pjax:end', attempt);
  ctx.window.addEventListener('popstate', attempt);

  // Initial attempt (document_idle — the form is present).
  attempt();

  return () => {
    ctx.window.removeEventListener('turbo:load', attempt);
    ctx.window.removeEventListener('turbo:render', attempt);
    ctx.window.removeEventListener('pjax:end', attempt);
    ctx.window.removeEventListener('popstate', attempt);
  };
}

// Bootstrap when running as a real content script (no-op under Node/tests).
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  installDeviceAutofill();
}
