/**
 * A tiny, dependency-free DOM stub for the content-script tests. It implements
 * ONLY the surface `src/content/inject.ts` touches (createElement, attachShadow,
 * getElementById, textContent, appendChild/replaceChildren, addEventListener/
 * dispatchEvent, a manual MutationObserver). This keeps the extension tests free
 * of a jsdom/happy-dom dependency (the plan calls for a chrome/browser mock, not
 * a full DOM). NOT a `.test.ts`, so vitest's `include` skips it.
 */

/** A minimal element node. */
export class FakeElement {
  tagName: string;
  id = '';
  readonly #attrs = new Map<string, string>();
  readonly children: FakeElement[] = [];
  #text = '';
  shadowRoot: FakeShadowRoot | null = null;
  readonly ownerDocument: FakeDocument;

  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  setAttribute(name: string, value: string): void {
    if (name === 'id') this.id = value;
    this.#attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    if (name === 'id') return this.id || null;
    return this.#attrs.has(name) ? (this.#attrs.get(name) as string) : null;
  }

  attachShadow(_init: { mode: 'open' | 'closed' }): FakeShadowRoot {
    const root = new FakeShadowRoot(this.ownerDocument);
    this.shadowRoot = root;
    return root;
  }

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    this.ownerDocument._register(child);
    return child;
  }

  replaceChildren(...nodes: FakeElement[]): void {
    this.children.length = 0;
    for (const n of nodes) this.appendChild(n);
  }

  get textContent(): string {
    return this.#text;
  }
  set textContent(value: string) {
    this.#text = value;
    // Setting textContent clears children (DOM semantics).
    this.children.length = 0;
  }

  /** Recursively collect textContent (for assertions). */
  collectText(): string {
    let out = this.#text;
    for (const c of this.children) out += c.collectText();
    return out;
  }

  querySelector(_selector: string): FakeElement | null {
    return null; // inject.ts's DOM-sha read is optional; tests don't rely on it
  }
}

/** A shadow root behaves like an element container with an ownerDocument. */
export class FakeShadowRoot extends FakeElement {
  constructor(ownerDocument: FakeDocument) {
    super('#shadow-root', ownerDocument);
  }
}

/** A minimal document: element factory + id registry + a body. */
export class FakeDocument {
  readonly #byId = new Map<string, FakeElement>();
  readonly body: FakeElement;

  constructor() {
    this.body = new FakeElement('body', this);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  getElementById(id: string): FakeElement | null {
    return this.#byId.get(id) ?? null;
  }

  querySelector(_selector: string): FakeElement | null {
    return null;
  }

  /** Register an element (and its subtree) by id so getElementById finds it. */
  _register(el: FakeElement): void {
    if (el.id) this.#byId.set(el.id, el);
    for (const c of el.children) this._register(c);
  }
}

/** A manual MutationObserver: `trigger()` invokes the callback synchronously. */
export class FakeMutationObserver {
  #cb: () => void;
  observing = false;
  constructor(cb: () => void) {
    this.#cb = cb;
  }
  observe(_target: unknown, _opts: unknown): void {
    this.observing = true;
  }
  disconnect(): void {
    this.observing = false;
  }
  trigger(): void {
    this.#cb();
  }
}

/** A minimal window: event registry + location + MutationObserver ctor. */
export class FakeWindow {
  readonly #listeners = new Map<string, Set<() => void>>();
  location: { pathname: string };
  /** The single observer instance created by installMountLifecycle (if any). */
  lastObserver: FakeMutationObserver | undefined;
  readonly MutationObserver: new (cb: () => void) => FakeMutationObserver;

  constructor(pathname: string) {
    this.location = { pathname };
    const self = this;
    this.MutationObserver = class extends FakeMutationObserver {
      constructor(cb: () => void) {
        super(cb);
        self.lastObserver = this;
      }
    };
  }

  addEventListener(type: string, handler: () => void): void {
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
    this.#listeners.get(type)?.add(handler);
  }

  removeEventListener(type: string, handler: () => void): void {
    this.#listeners.get(type)?.delete(handler);
  }

  /** Dispatch a synthetic event to all registered handlers. */
  dispatch(type: string): void {
    for (const h of this.#listeners.get(type) ?? []) h();
  }

  /** Count listeners for a type (test assertions on disposer cleanup). */
  listenerCount(type: string): number {
    return this.#listeners.get(type)?.size ?? 0;
  }
}
