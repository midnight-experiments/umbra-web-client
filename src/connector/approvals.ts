/**
 * The wallet's approvals of a dApp's calls: queued, one shown at a time, each resolved by the user's choice only.
 *
 * A dApp's page can cover or shrink the wallet's frame, or show it for a moment under the user's pointer, so that a
 * click meant for the page lands on Approve. Where the browser reports whether the frame is really visible (the
 * `IntersectionObserver` with `trackVisibility`, Chromium), the buttons of an approval work only once the frame has
 * been visible and uncovered for half a second with that approval on it; elsewhere they work at once.
 */

import { ConnectorError } from "./bridge.js";

/** What a call asks the user to approve: the dApp's origin, and what the call does in a few lines. */
export interface ApprovalRequest {
  readonly origin: string;
  readonly title: string;
  readonly lines: readonly string[];
}

export interface Approvals {
  /** The user's choice: true to approve. Rejects with the reason given to `clear` when the approvals are cleared. */
  ask(request: ApprovalRequest): Promise<boolean>;
  /** Refuses every approval shown or waiting with `ConnectorError(code, reason)`, and shows nothing. */
  clear(code: "Disconnected" | "InternalError", reason: string): void;
}

/** The approval on the screen, as the screen draws it. */
export interface Shown {
  readonly request: ApprovalRequest;
  /** Whether its buttons work now. */
  readonly armed: boolean;
  /** Approvals waiting behind it. */
  readonly behind: number;
  /** The user's choice; ignored, and false, while the buttons do not work. */
  decide(approve: boolean): boolean;
}

/** Tells whether the wallet's screen is visible and uncovered, each time that changes; the returned function stops it. */
export type VisibilityWatch = (onChange: (visible: boolean) => void) => () => void;

export interface Timers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ApprovalQueueOptions {
  /** Draws the approval on the screen, or nothing when none waits. */
  readonly present: (shown: Shown | undefined) => void;
  /** Absent where the browser cannot tell: the buttons then work at once. */
  readonly visibility?: VisibilityWatch | undefined;
  readonly timers?: Timers;
  /** How long the screen must have been visible with an approval on it before its buttons work. */
  readonly armAfterMs?: number;
}

export const ARM_AFTER_MS = 500;

interface Waiting {
  readonly request: ApprovalRequest;
  resolve(approve: boolean): void;
  reject(error: Error): void;
}

export class ApprovalQueue implements Approvals {
  readonly #options: ApprovalQueueOptions;
  readonly #timers: Timers;
  readonly #queue: Waiting[] = [];
  #visible = false;
  #armed = false;
  #timer: unknown;
  #stopWatching: (() => void) | undefined;

  constructor(options: ApprovalQueueOptions) {
    this.#options = options;
    this.#timers = options.timers ?? { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };
  }

  ask(request: ApprovalRequest): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.#queue.push({ request, resolve, reject });
      if (this.#queue.length === 1) this.#showHead();
      else this.#present();
    });
  }

  clear(code: "Disconnected" | "InternalError", reason: string): void {
    const waiting = this.#queue.splice(0);
    this.#disarm();
    this.#stopWatching?.();
    this.#stopWatching = undefined;
    this.#visible = false;
    this.#options.present(undefined);
    for (const entry of waiting) entry.reject(new ConnectorError(code, reason));
  }

  /** A new approval at the head: its buttons wait for their own half second. */
  #showHead(): void {
    this.#disarm();
    if (this.#queue.length === 0) {
      this.#stopWatching?.();
      this.#stopWatching = undefined;
      this.#visible = false;
      this.#options.present(undefined);
      return;
    }
    const watch = this.#options.visibility;
    if (watch === undefined) this.#armed = true;
    else if (this.#stopWatching === undefined) this.#stopWatching = watch((visible) => this.#onVisible(visible));
    else if (this.#visible) this.#startTimer();
    this.#present();
  }

  #onVisible(visible: boolean): void {
    this.#visible = visible;
    this.#disarm();
    if (visible && this.#queue.length > 0) this.#startTimer();
    this.#present();
  }

  #startTimer(): void {
    this.#timer = this.#timers.setTimeout(() => {
      this.#timer = undefined;
      this.#armed = true;
      this.#present();
    }, this.#options.armAfterMs ?? ARM_AFTER_MS);
  }

  #disarm(): void {
    if (this.#timer !== undefined) this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#armed = false;
  }

  #present(): void {
    const head = this.#queue[0];
    if (head === undefined) return;
    this.#options.present({
      request: head.request,
      armed: this.#armed,
      behind: this.#queue.length - 1,
      decide: (approve) => {
        if (!this.#armed || this.#queue[0] !== head) return false;
        this.#queue.shift();
        head.resolve(approve);
        this.#showHead();
        return true;
      },
    });
  }
}

/**
 * The browser's report of whether `element` is visible and uncovered (`IntersectionObserver` with
 * `trackVisibility`); undefined where the browser does not report it.
 */
export function browserVisibility(element: Element): VisibilityWatch | undefined {
  if (typeof IntersectionObserver === "undefined" || typeof IntersectionObserverEntry === "undefined" || !("isVisible" in IntersectionObserverEntry.prototype)) return undefined;
  return (onChange) => {
    const observer = new IntersectionObserver(
      (entries) => {
        const last = entries.at(-1) as (IntersectionObserverEntry & { isVisible?: boolean }) | undefined;
        if (last !== undefined) onChange(last.isIntersecting && last.isVisible === true);
      },
      // `delay` of at least 100 ms is what the browser requires to track visibility.
      { threshold: [1], trackVisibility: true, delay: 100 } as IntersectionObserverInit,
    );
    observer.observe(element);
    return () => observer.disconnect();
  };
}
