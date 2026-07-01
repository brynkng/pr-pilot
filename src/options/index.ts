/**
 * U2 — Options page controller (token-entry surface).
 *
 * This is the ONLY surface where the fine-grained PAT is entered (KTD2). It runs
 * in the extension context (options page / action popup), so the secret never
 * transits the content-script overlay. The token is written via U3's
 * {@link PatTokenProvider}, which persists it to `chrome.storage.local` pinned to
 * `TRUSTED_CONTEXTS` — inherently unreadable from the page/content-script world.
 *
 * The DOM wiring is factored behind {@link bindOptionsPage} so the save/clear
 * behaviour is testable against a fake storage area without a real document.
 */

import { PatTokenProvider } from '../background/github/auth.js';

/** The subset of an `<input>`/`<button>` surface the controller drives. */
export interface OptionsElements {
  tokenInput: Pick<HTMLInputElement, 'value' | 'type'>;
  saveButton: Pick<HTMLButtonElement, 'disabled'> & {
    addEventListener(type: 'click', handler: () => void): void;
  };
  clearButton: Pick<HTMLButtonElement, 'disabled'> & {
    addEventListener(type: 'click', handler: () => void): void;
  };
  revealButton?: {
    addEventListener(type: 'click', handler: () => void): void;
  };
  /** Renders a status line to the user. `tone` styles success vs failure. */
  setStatus(message: string, tone: 'ok' | 'error' | 'neutral'): void;
}

/** Everything the controller needs, injectable for tests. */
export interface OptionsDeps {
  /** Persists / clears the PAT. Defaults to a `PatTokenProvider` over `storage.local`. */
  provider?: Pick<PatTokenProvider, 'persist' | 'clear'>;
}

/**
 * Wire the options-page behaviour onto the given elements:
 *  - Save: trim the pasted token; reject empty input; otherwise persist via the
 *    provider (→ `chrome.storage.local` @ TRUSTED_CONTEXTS) and clear the field.
 *  - Clear: remove the stored token.
 *  - Reveal (optional): toggle the input between password/text.
 *
 * All storage errors are surfaced to the status line WITHOUT echoing the token.
 * Returns the bound handlers so tests can invoke them directly.
 */
export function bindOptionsPage(
  elements: OptionsElements,
  deps: OptionsDeps = {},
): { save: () => Promise<void>; clear: () => Promise<void> } {
  const provider = deps.provider ?? new PatTokenProvider();

  const save = async (): Promise<void> => {
    const token = elements.tokenInput.value.trim();
    if (token.length === 0) {
      elements.setStatus('Paste a fine-grained token before saving.', 'error');
      return;
    }
    elements.saveButton.disabled = true;
    try {
      await provider.persist(token);
      // Never keep the secret in the DOM after a successful save.
      elements.tokenInput.value = '';
      elements.setStatus('Token saved. It is stored for the service worker only.', 'ok');
    } catch (err) {
      elements.setStatus(`Could not save token: ${errorMessage(err)}`, 'error');
    } finally {
      elements.saveButton.disabled = false;
    }
  };

  const clear = async (): Promise<void> => {
    elements.clearButton.disabled = true;
    try {
      await provider.clear();
      elements.tokenInput.value = '';
      elements.setStatus('Stored token cleared.', 'ok');
    } catch (err) {
      elements.setStatus(`Could not clear token: ${errorMessage(err)}`, 'error');
    } finally {
      elements.clearButton.disabled = false;
    }
  };

  elements.saveButton.addEventListener('click', () => void save());
  elements.clearButton.addEventListener('click', () => void clear());
  elements.revealButton?.addEventListener('click', () => {
    elements.tokenInput.type = elements.tokenInput.type === 'password' ? 'text' : 'password';
  });

  return { save, clear };
}

/** Extract a safe, token-free message from a thrown value. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Bootstrap the real page: resolve the DOM elements and bind the controller.
 * Guarded so importing this module under Node (tests) does not touch `document`.
 */
function bootstrap(): void {
  const doc = (globalThis as { document?: Document }).document;
  if (!doc) return;

  const tokenInput = doc.getElementById('token');
  const saveButton = doc.getElementById('save');
  const clearButton = doc.getElementById('clear');
  const revealButton = doc.getElementById('reveal');
  const statusEl = doc.getElementById('status');
  if (
    !(tokenInput instanceof HTMLInputElement) ||
    !(saveButton instanceof HTMLButtonElement) ||
    !(clearButton instanceof HTMLButtonElement)
  ) {
    return;
  }

  const elements: OptionsElements = {
    tokenInput,
    saveButton,
    clearButton,
    setStatus(message, tone) {
      if (!statusEl) return;
      statusEl.textContent = message;
      statusEl.setAttribute('data-tone', tone);
    },
  };
  if (revealButton instanceof HTMLButtonElement) {
    elements.revealButton = revealButton;
  }

  bindOptionsPage(elements);
}

bootstrap();
