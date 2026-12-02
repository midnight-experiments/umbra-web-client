/**
 * What a sync cost: for each phase, the requests it sent, the bytes up and down (bodies only), and its time, split
 * into the time spent waiting for the server and the wallet's own work.
 *
 * The shielded and the Dust syncs run at the same time: each counts to a lane of the sync's meter ({@link Meter.lane}),
 * which has a phase of its own and writes to the same list of phases and requests.
 */

export interface RequestLog {
  readonly phase: string;
  readonly method: string;
  /** The route after the base URL, without its query string's values that could identify nothing anyway. */
  readonly path: string;
  readonly status: number;
  readonly bytesUp: number;
  readonly bytesDown: number;
  readonly ms: number;
  /** When it was sent, in milliseconds after the meter's start. */
  readonly at?: number;
}

export interface PhaseCost {
  readonly phase: string;
  /** When it began, in milliseconds after the meter's start: phases of two lanes overlap. */
  at: number;
  /** HTTP requests of any kind. */
  requests: number;
  /** PIR calls among them (`POST …/query/<name>`). */
  calls: number;
  bytesUp: number;
  bytesDown: number;
  /** Wall time of the phase. */
  ms: number;
  /** Time of it spent in requests (summed: requests sent at the same time each count). */
  networkMs: number;
  /** A short note: how many entries, candidates, coins. */
  note?: string;
}

interface Shared {
  readonly phases: PhaseCost[];
  readonly requests: RequestLog[];
  readonly origin: number;
}

export class Meter {
  readonly phases: PhaseCost[];
  readonly requests: RequestLog[];
  #current: PhaseCost | undefined;
  readonly #now: () => number;
  readonly #origin: number;

  constructor(now: () => number = () => performance.now(), shared?: Shared) {
    this.#now = now;
    this.phases = shared?.phases ?? [];
    this.requests = shared?.requests ?? [];
    this.#origin = shared?.origin ?? now();
  }

  /** A meter writing to this one's phases and requests with a current phase of its own: for work beside other work. */
  lane(): Meter {
    return new Meter(this.#now, { phases: this.phases, requests: this.requests, origin: this.#origin });
  }

  /** Runs `body` as phase `name`; requests made meanwhile on this lane are counted to it. Phases of a lane do not nest. */
  async phase<T>(name: string, body: (note: (text: string) => void) => Promise<T>): Promise<T> {
    const started = this.#now();
    const cost: PhaseCost = { phase: name, at: started - this.#origin, requests: 0, calls: 0, bytesUp: 0, bytesDown: 0, ms: 0, networkMs: 0 };
    const outer = this.#current;
    this.#current = cost;
    this.phases.push(cost);
    try {
      return await body((text) => {
        cost.note = text;
      });
    } finally {
      cost.ms = this.#now() - started;
      this.#current = outer;
    }
  }

  record(log: Omit<RequestLog, "phase" | "at">): void {
    const phase = this.#current;
    this.requests.push({ phase: phase?.phase ?? "(none)", at: this.#now() - log.ms - this.#origin, ...log });
    if (phase === undefined) return;
    phase.requests++;
    if (log.method === "POST") phase.calls++;
    phase.bytesUp += log.bytesUp;
    phase.bytesDown += log.bytesDown;
    phase.networkMs += log.ms;
  }

  /** The sums of every phase; `ms` is the wall time from the first phase's start to the last one's end. */
  totals(): Omit<PhaseCost, "phase" | "note" | "at"> {
    const sum = { requests: 0, calls: 0, bytesUp: 0, bytesDown: 0, ms: 0, networkMs: 0 };
    let first = Number.POSITIVE_INFINITY;
    let last = 0;
    for (const p of this.phases) {
      sum.requests += p.requests;
      sum.calls += p.calls;
      sum.bytesUp += p.bytesUp;
      sum.bytesDown += p.bytesDown;
      sum.networkMs += p.networkMs;
      first = Math.min(first, p.at);
      last = Math.max(last, p.at + p.ms);
    }
    sum.ms = this.phases.length === 0 ? 0 : last - first;
    return sum;
  }
}
