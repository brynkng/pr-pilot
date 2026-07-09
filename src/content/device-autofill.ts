/**
 * Zero-typing connect: auto-fill the GitHub Device Flow `user_code` on
 * `https://github.com/login/device` (and its interstitial / code pages).
 *
 * GitHub's device flow returns NO `verification_uri_complete` and the device page
 * has NO documented `?user_code=` pre-fill — the code must be entered on the page.
 * So this content script does it for the user. It cannot read the pending code
 * from `chrome.storage.local` directly: the token store pins that area to
 * `TRUSTED_CONTEXTS` (see `background/github/auth.ts`), which locks the WHOLE
 * `storage.local` area against content scripts once a token has been persisted.
 * Instead it asks the **service worker** (a trusted context that CAN read the
 * area) for the pending display code via `browser.runtime.sendMessage`, fills the
 * code field(s), dispatches the `input` + `change` events GitHub's controllers
 * listen for, and clicks **Continue**.
 *
 * Today's flow is three pages (full navigations):
 *  1. `…/login/device` 302→ `…/login/device/select_account` — a "Verify Session"
 *     interstitial with a single `Continue as <user>` submit (NO code inputs). We
 *     auto-click that submit to advance (guarded: only "continue", never
 *     "authorize"; never when a multi-account picker is shown).
 *  2. `…/login/device?skip_account_picker=true` — "Device Activation": single-char
 *     inputs (`maxlength=1`) plus a Continue submit. NOTE GitHub renders a hidden
 *     dash SEPARATOR input mid-row (e.g. `user-code-4`, `readonly`+`d-none`, off
 *     the focus chain), so the inputs are NOT a contiguous `0…7` — {@link
 *     findSplitCodeInputs} excludes the separator and orders by GitHub's own
 *     `data-next` chain. We fill one de-hyphenated char per real box, click Continue.
 *  3. The OAuth grant page — we STOP here: we NEVER click **Authorize** /
 *     **Authorize application**; granting the scope must be a conscious user act.
 *
 * ROBUST TIMING: the inputs (or the interstitial's Continue) can render after
 * `document_idle`, so after confirming a pending code we install a
 * `MutationObserver` that re-attempts on added nodes (bounded by a timeout), plus
 * the historical `turbo:load`/`turbo:render`/`pjax:end`/`popstate` listeners.
 *
 * GRACEFUL DEGRADATION: with no pending code (or a stale one), or when the
 * expected elements are absent, this does nothing and throws nothing — the
 * options page already shows the code for manual entry. Everything is guarded.
 *
 * `browser.*` (webextension-polyfill) is used for messaging so the same code runs
 * on Firefox (KTD7); tests mock it with a lazy delegate to `globalThis.chrome`.
 */

import browser from 'webextension-polyfill';
import {
  GET_PENDING_DEVICE_CODE,
  type GetPendingDeviceCodeRequest,
  type GetPendingDeviceCodeResponse,
} from '../background/messages.js';

/** Stable console prefix so the device-page console shows exactly what happened. */
const LOG = '[prnr-autofill]';

/**
 * Button labels we must NEVER click — clicking "Authorize" would silently grant
 * the OAuth scope. Lower-cased for a case-insensitive substring match against the
 * button's text so "Authorize application" is caught too.
 */
const AUTHORIZE_LABELS = ['authorize'] as const;

/** Button labels that advance a device-flow page WITHOUT granting the scope. */
const CONTINUE_LABELS = ['continue'] as const;

/**
 * Button labels that DENY / cancel the grant. These must NEVER be auto-clicked —
 * GitHub's authorize page (`/login/device/confirmation`) renders BOTH the grant
 * ("Authorize") and the denial ("Cancel") as `<button name="authorize">` submits
 * (value 1 vs 0). The old "any submit that isn't labelled Authorize" rule picked
 * the Cancel button and silently denied access. We exclude these explicitly.
 */
const DENY_LABELS = ['cancel', 'deny', "don't authorize", 'do not authorize'] as const;

/** How long the MutationObserver waits for late-rendered inputs before giving up. */
const OBSERVE_TIMEOUT_MS = 20_000;

/**
 * Marks the document once we have actually filled the code, so the
 * SPA/`turbo:load`/`pjax` re-runs, the observer, and the initial run never
 * double-fill. A dataset flag on `documentElement` survives Turbo's in-place body
 * swaps within the same document. It is set ONLY after a real fill — a
 * no-code/no-input skip must NOT set it, so a later observer fire (or the next
 * page's fresh document) still gets a chance.
 */
const DONE_ATTR = 'data-prnr-device-autofilled';

/** The messaging surface this script needs (injectable for tests). */
export interface DeviceCodeMessenger {
  sendMessage(message: GetPendingDeviceCodeRequest): Promise<GetPendingDeviceCodeResponse>;
}

/** Default messenger backed by `browser.runtime.sendMessage`. */
function defaultMessenger(): DeviceCodeMessenger {
  return {
    sendMessage: (message) =>
      browser.runtime.sendMessage(message) as Promise<GetPendingDeviceCodeResponse>,
  };
}

/**
 * Ask the service worker for the pending display `user_code`, or `null` when
 * absent/stale. Never throws: any messaging failure degrades to `null` (the
 * options page still shows the code for manual entry).
 */
async function fetchPendingCode(messenger: DeviceCodeMessenger): Promise<string | null> {
  try {
    const response = await messenger.sendMessage({
      type: GET_PENDING_DEVICE_CODE,
      target: 'sw',
    });
    const code = response?.code;
    return typeof code === 'string' && code.length > 0 ? code : null;
  } catch {
    return null;
  }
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

/** The clickable text of a button or submit input: value + aria-label + text. */
function buttonText(el: HTMLButtonElement | HTMLInputElement): string {
  const parts = [el.getAttribute('value'), el.getAttribute('aria-label')];
  if (el.tagName.toUpperCase() !== 'INPUT') parts.push(el.textContent);
  return parts.filter((p): p is string => typeof p === 'string').join(' ');
}

/**
 * A `user-code-*` input that is NOT a real code box but a **separator/spacer**.
 * GitHub's current Device Activation page renders NINE inputs `user-code-0…8`
 * where `user-code-4` is a hidden dash separator (`readonly`, `class="d-none"`,
 * no `maxlength`, and — tellingly — isolated from the focus chain: no `data-next`
 * / `data-previous`). It must be excluded, or the 8 code chars get mapped onto 9
 * boxes and everything after the separator is shifted into the wrong box (which
 * both scrambles the submitted code AND breaks the 8-vs-9 completeness check).
 *
 * A real code box is a single editable char cell. Guarded so the unit-test DOM
 * stub (no `readOnly`/`class`) still treats its plain inputs as real boxes.
 */
function isSeparatorBox(input: HTMLInputElement): boolean {
  if (input.readOnly === true || input.disabled === true) return true;
  if (input.getAttribute('readonly') !== null || input.getAttribute('disabled') !== null) return true;
  const cls = input.getAttribute('class');
  if (typeof cls === 'string' && cls.split(/\s+/).includes('d-none')) return true;
  return false;
}

/**
 * A hidden input — never a user-fillable code box. `type=hidden` covers the
 * authorize page's `input[name="user_code"]`; `type` is read via attribute so the
 * test DOM stub (no `.type` property) is handled too.
 */
function isHiddenInput(input: HTMLInputElement): boolean {
  const type = (input.getAttribute('type') ?? input.type ?? '').toLowerCase();
  return type === 'hidden';
}

/**
 * The split single-char code boxes GitHub renders on the code page:
 * `user-code-0 … user-code-N`, matched by `id` OR `name`. Separator boxes (the
 * hidden dash cell) are dropped via {@link isSeparatorBox}. Ordering prefers
 * GitHub's OWN focus chain (`data-next` from the head box that has no
 * `data-previous`) — which defines the exact code-box sequence and inherently
 * skips the separator — and falls back to the trailing numeric index for older
 * single-field layouts and the test stub (which carry no `data-*` chain). Empty
 * when the page has no such boxes.
 */
export function findSplitCodeInputs(root: ParentNode): HTMLInputElement[] {
  const all = Array.from(
    root.querySelectorAll<HTMLInputElement>(
      'input[id^="user-code-"], input[name^="user-code-"]',
    ),
  ).filter((input) => !isSeparatorBox(input));

  const keyOf = (input: HTMLInputElement): string =>
    input.getAttribute('id') ?? input.getAttribute('name') ?? '';

  // Prefer GitHub's own focus chain when the boxes carry it: walk `data-next`
  // from the head (the box with no `data-previous`), which yields exactly the
  // code boxes in entry order and skips any separator not already filtered.
  const hasChain = all.some(
    (i) => i.getAttribute('data-next') !== null || i.getAttribute('data-previous') !== null,
  );
  if (hasChain) {
    const byKey = new Map<string, HTMLInputElement>();
    for (const i of all) {
      const k = keyOf(i);
      if (k) byKey.set(k, i);
    }
    const head = all.find((i) => i.getAttribute('data-previous') === null) ?? all[0];
    const ordered: HTMLInputElement[] = [];
    const seen = new Set<HTMLInputElement>();
    let cur: HTMLInputElement | undefined = head;
    let guard = 0;
    while (cur && guard < 64 && !seen.has(cur)) {
      guard += 1;
      ordered.push(cur);
      seen.add(cur);
      const next = cur.getAttribute('data-next');
      cur = next ? byKey.get(next) : undefined;
    }
    if (ordered.length > 0) return ordered;
  }

  // Fallback: sort by the trailing numeric index (`user-code-<n>`).
  const indexOf = (input: HTMLInputElement): number => {
    const m = /user-code-(\d+)/.exec(keyOf(input));
    return m && m[1] !== undefined ? Number.parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
  };
  return all.sort((a, b) => indexOf(a) - indexOf(b));
}

/**
 * Find the input(s) that should receive the user_code, newest layout first:
 *  1. the split single-char boxes `user-code-0…N` (today's Device Activation page);
 *  2. the canonical single `name="user_code"` field (older layouts);
 *  3. a field whose name/id/placeholder/aria hints at a user/device code.
 * Returns the ordered list to fill (several for the split variant, one otherwise);
 * empty when nothing suitable is present.
 */
export function findCodeInputs(root: ParentNode): HTMLInputElement[] {
  // 1. Today's split single-char boxes.
  const split = findSplitCodeInputs(root);
  if (split.length > 0) return split;

  // 2. The canonical single field (older layouts) — but NEVER a hidden field.
  //    The authorize page (`/login/device/confirmation`) carries a HIDDEN
  //    `input[name="user_code"]`; treating it as a fillable box wrongly put us on
  //    the fill+submit path (which then clicked Cancel). A real entry field is
  //    visible and of type text.
  const byName = root.querySelector<HTMLInputElement>('input[name="user_code"]');
  if (byName && !isHiddenInput(byName)) return [byName];

  // 3. A field whose name/id/placeholder/aria-label hints at a user/device code.
  const hinted = Array.from(root.querySelectorAll<HTMLInputElement>('input'))
    .filter((input) => !isHiddenInput(input))
    .filter((input) => {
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
  return hinted;
}

/**
 * Find the Continue/submit button to advance a device-flow page — WITHOUT ever
 * returning an Authorize button. Prefers a submit whose text is not "Authorize";
 * else a control labelled "Continue" (and not "Authorize"). Returns `undefined`
 * when only an Authorize (or no) button is present, so the caller stops and
 * leaves the conscious grant to the user.
 */
export function findContinueButton(root: ParentNode): HTMLButtonElement | undefined {
  const buttons = Array.from(
    root.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input[type="submit"]'),
  );

  // Never a grant (Authorize) OR a denial (Cancel/Deny) button. GitHub renders
  // the denial as a plain `<button name="authorize" value="0">Cancel</button>`,
  // which is a submit NOT labelled "authorize" — so excluding only Authorize
  // would wrongly pick Cancel (the reported auto-deny bug). Exclude both.
  const isSafe = (b: HTMLButtonElement | HTMLInputElement): boolean =>
    !textIncludesAny(buttonText(b), AUTHORIZE_LABELS) &&
    !textIncludesAny(buttonText(b), DENY_LABELS);

  // Prefer a control explicitly labelled "Continue".
  const labelled = buttons.find((b) => textIncludesAny(buttonText(b), CONTINUE_LABELS) && isSafe(b));
  if (labelled) return labelled as HTMLButtonElement;

  // Otherwise the primary submit — but only if it is neither Authorize nor Deny
  // (covers a localized/absent "Continue" label on the code page).
  const submit = buttons.find((b) => isSubmit(b) && isSafe(b));
  return submit ? (submit as HTMLButtonElement) : undefined;
}

/**
 * The "Verify Session" interstitial's advance control: a submit labelled
 * "Continue as <user>" — a single, benign account confirmation. Returns it ONLY
 * when it is safe to auto-click:
 *  - the label/aria/value contains "continue" and NEVER "authorize";
 *  - there is NOT a multi-account picker (more than one such "Continue as …"
 *    choice) — a real choice is left to the user.
 * `undefined` otherwise.
 */
export function findInterstitialContinue(root: ParentNode): HTMLButtonElement | undefined {
  const candidates = Array.from(
    root.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input[type="submit"]'),
  ).filter(
    (b) =>
      textIncludesAny(buttonText(b), CONTINUE_LABELS) &&
      !textIncludesAny(buttonText(b), AUTHORIZE_LABELS) &&
      !textIncludesAny(buttonText(b), DENY_LABELS),
  );
  // A multi-account picker shows more than one "Continue as …" — don't choose.
  if (candidates.length !== 1) return undefined;
  return candidates[0] as HTMLButtonElement;
}

/** How many settle→top-up passes to run on the split boxes, and the wait each. */
const SPLIT_TOPUP_PASSES = 6;
const SPLIT_SETTLE_MS = 40;

/** `await`-able delay (real timer). Bounds the settle passes below. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Set an input's value the way GitHub's controllers actually observe it. Uses the
 * *native* `HTMLInputElement` value setter (Catalyst/React frameworks override the
 * instance setter and only react to a native-set value + a real `InputEvent`),
 * focuses the box first (segmented inputs key off focus), and dispatches
 * `input` (`inputType: 'insertText'`) + `change`. Every access is guarded so the
 * unit-test DOM stub (no real `HTMLInputElement`/`InputEvent`/`focus`) still works.
 */
function fillInput(input: HTMLInputElement, value: string): void {
  input.focus?.();
  let set = false;
  try {
    if (typeof HTMLInputElement !== 'undefined') {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) {
        setter.call(input, value);
        set = true;
      }
    }
  } catch {
    // fall through to the plain assignment
  }
  if (!set) input.value = value;
  const inputEvent =
    typeof InputEvent === 'function'
      ? new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value })
      : new Event('input', { bubbles: true });
  input.dispatchEvent(inputEvent);
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * Fill the split single-char boxes with one de-hyphenated char each — but ONLY
 * boxes that don't already hold their target char, so re-running this is a
 * cheap, idempotent top-up (it never disturbs a correctly-filled box, so it
 * won't re-trigger the controller's focus dance on those). Returns `true` when
 * every box now matches its target char.
 */
function fillSplitBoxes(boxes: HTMLInputElement[], code: string): boolean {
  const chars = code.replace(/-/g, '').split('');
  boxes.forEach((box, i) => {
    const ch = chars[i];
    if (ch === undefined) return;
    if (box.value === ch) return; // already correct — leave it be
    fillInput(box, ch);
  });
  return boxes.every((box, i) => chars[i] === undefined || box.value === chars[i]);
}

/**
 * PRIMARY split-fill: simulate a **paste** of the whole code into the first box.
 * GitHub's segmented code input has a paste handler that reads the clipboard text,
 * strips separators, and distributes the characters across every box THROUGH its
 * own controller — so all boxes are set AND registered atomically. This sidesteps
 * the per-box focus-advance race that repeatedly cleared the last box (leaving a
 * 7/8 code that GitHub rejects). Returns whether the boxes now hold the full code.
 *
 * Guarded for the unit-test DOM stub (no `ClipboardEvent`/`DataTransfer`): there
 * it dispatches nothing and simply reports "not filled", so the caller falls back
 * to the per-box path — preserving the existing test behaviour.
 */
function pasteIntoFirstBox(boxes: HTMLInputElement[], code: string): boolean {
  const first = boxes[0];
  const chars = code.replace(/-/g, '').split('');
  if (first && typeof ClipboardEvent === 'function' && typeof DataTransfer === 'function') {
    try {
      first.focus?.();
      const data = new DataTransfer();
      data.setData('text/plain', code); // hyphenated, as displayed — GitHub strips it
      first.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    } catch {
      // ignore — the completeness check below decides whether to fall back
    }
  }
  return boxes.every((box, i) => chars[i] === undefined || box.value === chars[i]);
}

/** The outcome of a single autofill attempt (for tests + the observer/de-dupe). */
export type AutofillResult =
  | { action: 'filled'; clickedContinue: boolean; inputs: number }
  | { action: 'advanced-interstitial' }
  | { action: 'failure-page' }
  | { action: 'reached-authorize' }
  | { action: 'skipped'; reason: 'no-code' | 'no-input' | 'already-done' };

/** The id of the injected notice bar, so we only ever add one. */
const NOTICE_ID = 'prnr-device-failure-notice';

/**
 * True when we're on GitHub's device-flow FAILURE page
 * (`/login/device/failure?reason=…`). No code boxes ever render there, so the
 * autofill should stop and explain — not arm an observer that can only time out.
 */
export function isFailurePage(doc: Document): boolean {
  const path = doc.location?.pathname ?? '';
  return path.includes('/login/device/failure');
}

/**
 * True on GitHub's device **authorization/confirmation** page — where the user
 * grants (or denies) the scope. The autofill MUST stop here and touch nothing:
 * granting is a conscious user act, and the page's Cancel button must never be
 * auto-clicked. Detected by URL (`/login/device/confirmation`) OR the presence
 * of the grant control (`button[name="authorize"]`), so a layout/URL change on
 * one axis still trips the guard.
 */
export function isAuthorizePage(doc: Document): boolean {
  const path = doc.location?.pathname ?? '';
  if (path.includes('/login/device/confirmation')) return true;
  try {
    return doc.querySelector('button[name="authorize"], input[name="authorize"]') !== null;
  } catch {
    return false;
  }
}

/**
 * Best-effort: drop a small, self-explanatory notice bar on the failure page so
 * the user isn't left staring at GitHub's bare error. Safe DOM only (textContent
 * + an inline style string; never innerHTML), de-duped by {@link NOTICE_ID}, and
 * fully guarded — a convenience banner must never throw.
 */
function showFailureNotice(doc: Document): void {
  try {
    if (!doc.body || doc.getElementById?.(NOTICE_ID)) return;
    const bar = doc.createElement('div');
    bar.id = NOTICE_ID;
    bar.setAttribute(
      'style',
      'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#9a3412;color:#fff;' +
        'padding:10px 16px;font:600 13px/1.45 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;' +
        'text-align:center;box-shadow:0 1px 6px rgba(0,0,0,.35);',
    );
    bar.textContent =
      'PR Narrative Reader — GitHub’s device page returned an error. This usually happens after ' +
      'several rapid attempts; wait a minute, then click “Connect GitHub” again.';
    doc.body.appendChild(bar);
  } catch {
    // best-effort UI — never surface an error from a convenience banner
  }
}

/**
 * The single-attempt core: fetch the pending code and, if present/fresh, either
 * advance the "Verify Session" interstitial or fill the code boxes + Continue,
 * depending on which page we are on. Returns a small result describing what
 * happened (useful for tests + the observer). Never throws — all failure modes
 * degrade to a no-op outcome.
 *
 * @param doc        The device page document.
 * @param messenger  How the pending code is fetched from the SW (injectable).
 */
export async function tryAutofillDeviceCode(
  doc: Document,
  messenger: DeviceCodeMessenger = defaultMessenger(),
): Promise<AutofillResult> {
  try {
    // De-dupe a real fill across the initial run + SPA/turbo/pjax/observer fires
    // within this doc. (A no-code/no-input skip never sets the flag.)
    const flag = doc.documentElement;
    if (flag && flag.getAttribute(DONE_ATTR) === '1') {
      return { action: 'skipped', reason: 'already-done' };
    }

    // GitHub's device FAILURE page: no code boxes will ever render here, so
    // surface a clear notice + log instead of silently waiting/timing out.
    if (isFailurePage(doc)) {
      console.warn(
        `${LOG} on GitHub device FAILURE page (${doc.location?.search ?? ''}) — the flow was ` +
          'rejected, usually a temporary cooldown after repeated attempts. Wait a minute and click Connect again.',
      );
      showFailureNotice(doc);
      return { action: 'failure-page' };
    }

    // GitHub's AUTHORIZE/confirmation page: the code is already accepted and the
    // user must consciously grant. STOP — never fill, never click (its Cancel
    // button must not be auto-denied, its Authorize must be a user act).
    if (isAuthorizePage(doc)) {
      console.warn(`${LOG} on the authorize page — stopping; click Authorize yourself to grant access`);
      return { action: 'reached-authorize' };
    }

    const code = await fetchPendingCode(messenger);
    if (!code) {
      console.warn(`${LOG} no pending code from service worker — skipping (not in an active connect flow, or SW didn't return it)`);
      return { action: 'skipped', reason: 'no-code' };
    }
    console.warn(`${LOG} got pending code from service worker`);

    const inputs = findCodeInputs(doc);
    if (inputs.length === 0) {
      // No code boxes: maybe we are on the "Verify Session" interstitial. If a
      // single "Continue as <user>" submit is present, advance to the code page.
      // Gated on the pending code above so a manual visit is never auto-advanced.
      const interstitial = findInterstitialContinue(doc);
      if (interstitial) {
        console.warn(`${LOG} on interstitial — advancing via "Continue as …"`);
        interstitial.click();
        return { action: 'advanced-interstitial' };
      }
      console.warn(`${LOG} no code inputs and no interstitial Continue yet — waiting`);
      return { action: 'skipped', reason: 'no-input' };
    }

    console.warn(`${LOG} found ${inputs.length} code input(s) — filling`);
    // Commit to filling THIS document once: set the de-dupe flag BEFORE the async
    // settle loop so a concurrent observer/turbo re-fire cannot double-fill.
    flag?.setAttribute(DONE_ATTR, '1');

    let complete: boolean;
    if (inputs.length > 1) {
      // Segmented boxes. PRIMARY: paste the whole code into the first box — the
      // OTP paste handler distributes AND registers every char atomically through
      // its own controller, avoiding the per-box focus-advance race that kept
      // clearing the LAST box (leaving a 7/8 code GitHub rejects). FALLBACK:
      // per-box typing. Then a few settle passes re-query (elements may be
      // replaced on re-render) and re-apply until the whole code is present.
      const targetFull = code.replace(/-/g, '');
      let boxes = inputs;
      if (!pasteIntoFirstBox(boxes, code)) fillSplitBoxes(boxes, code);
      for (let pass = 0; pass < SPLIT_TOPUP_PASSES; pass += 1) {
        await delay(SPLIT_SETTLE_MS);
        const fresh = findSplitCodeInputs(doc);
        if (fresh.length >= 2) boxes = fresh;
        if (boxes.map((b) => b.value).join('') === targetFull.slice(0, boxes.length)) break;
        if (!pasteIntoFirstBox(boxes, code)) fillSplitBoxes(boxes, code);
      }
      complete = boxes.map((b) => b.value).join('') === targetFull.slice(0, boxes.length);
      console.warn(
        complete
          ? `${LOG} filled all ${boxes.length} boxes (paste)`
          : `${LOG} could NOT fully fill boxes — left for manual entry (type the last char)`,
      );
    } else {
      const only = inputs[0];
      if (only) fillInput(only, code);
      complete = true; // single field — nothing to segment-verify
      console.warn(`${LOG} filled single code field`);
    }

    // Advance the form — but NEVER click Authorize, and never submit a PARTIAL
    // code. If only an Authorize button is present, or the code isn't fully in,
    // we stop and leave the next (conscious) step to the user.
    const button = complete ? findContinueButton(doc) : undefined;
    if (button) {
      button.click();
      console.warn(`${LOG} clicked Continue`);
      return { action: 'filled', clickedContinue: true, inputs: inputs.length };
    }
    console.warn(`${LOG} did not click Continue (partial code or no Continue button)`);
    return { action: 'filled', clickedContinue: false, inputs: inputs.length };
  } catch {
    // Graceful degradation: the options page still shows the code for manual
    // entry. Never surface an error from a best-effort convenience.
    return { action: 'skipped', reason: 'no-code' };
  }
}

/**
 * Install the autofill lifecycle: attempt now, re-attempt on GitHub's
 * SPA/`turbo:load`/`pjax` navigations, and — crucially — arm a `MutationObserver`
 * on `document` that re-attempts when nodes are added (the code boxes and the
 * interstitial's Continue can render after `document_idle`). The observer is
 * bounded by {@link OBSERVE_TIMEOUT_MS} and disconnected once we have filled the
 * code (or advanced the interstitial and the doc navigates away). De-duping (the
 * `DONE_ATTR` flag) guarantees a single fill even though several triggers fire.
 * Returns a disposer that removes the listeners + observer (used by tests).
 */
export function installDeviceAutofill(
  ctx: { window: Window; document: Document } = { window, document },
  messenger: DeviceCodeMessenger = defaultMessenger(),
): () => void {
  let observer: MutationObserver | undefined;
  // `ctx.window` is the DOM Window, whose setTimeout returns a number (not a
  // Node Timeout), so type the handle as number.
  let timeoutId: number | undefined;
  let disposed = false;

  const teardownObserver = (): void => {
    if (observer) {
      observer.disconnect();
      observer = undefined;
    }
    if (timeoutId !== undefined) {
      ctx.window.clearTimeout(timeoutId);
      timeoutId = undefined;
    }
  };

  const attempt = (): void => {
    void tryAutofillDeviceCode(ctx.document, messenger).then((result) => {
      // Terminal states: filled, the authorize page (user grants next), or the
      // failure page — stop observing in all of them.
      if (
        result.action === 'filled' ||
        result.action === 'failure-page' ||
        result.action === 'reached-authorize'
      ) {
        teardownObserver();
      }
    });
  };

  // GitHub navigations that can swap the device page in place.
  ctx.window.addEventListener('turbo:load', attempt);
  ctx.window.addEventListener('turbo:render', attempt);
  ctx.window.addEventListener('pjax:end', attempt);
  ctx.window.addEventListener('popstate', attempt);

  // Arm the observer only when there IS a pending code AND the expected elements
  // are not yet present — so a manual visit (no pending code) never observes, and
  // a page that is already fillable does not spin up an observer needlessly.
  const armObserver = (): void => {
    if (disposed || observer || typeof MutationObserver === 'undefined') return;
    const ObserverCtor =
      (ctx.window as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver ??
      MutationObserver;
    observer = new ObserverCtor(() => attempt());
    observer.observe(ctx.document, { childList: true, subtree: true });
    console.warn(`${LOG} observer armed (waiting for inputs/interstitial)`);
    timeoutId = ctx.window.setTimeout(() => {
      console.warn(`${LOG} observer timeout — giving up`);
      teardownObserver();
    }, OBSERVE_TIMEOUT_MS);
  };

  // Initial attempt (document_idle). If it could not act yet but there is a
  // pending code, arm the observer to catch a late render.
  void tryAutofillDeviceCode(ctx.document, messenger).then((result) => {
    if (result.action === 'filled') {
      teardownObserver();
      return;
    }
    // Terminal (failure page, or the authorize page we deliberately stop on) or a
    // manual visit (no pending code): nothing more will render, so don't observe.
    if (result.action === 'failure-page' || result.action === 'reached-authorize') return;
    if (result.action === 'skipped' && result.reason === 'no-code') return;
    // 'no-input' (boxes/interstitial not there yet) or 'advanced-interstitial'
    // (the code page is loading) — watch for the elements to appear.
    armObserver();
  });

  return () => {
    disposed = true;
    teardownObserver();
    ctx.window.removeEventListener('turbo:load', attempt);
    ctx.window.removeEventListener('turbo:render', attempt);
    ctx.window.removeEventListener('pjax:end', attempt);
    ctx.window.removeEventListener('popstate', attempt);
  };
}

// Bootstrap when running as a real content script (no-op under Node/tests).
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  console.warn(`${LOG} content script loaded @ ${location.href}`);
  installDeviceAutofill();
}
