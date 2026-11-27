/**
 * What a sync cost: for each phase, the requests it sent, the bytes up and down (bodies only), and its time, split
 * into the time spent waiting for the server and the wallet's own work.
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
}

export interface PhaseCost {
  readonly phase: string;
  /** HTTP requests of any kind. */
  requests: number;
  /** PIR calls among them (`POST …/query/<name>`). */
  calls: number;
  bytesUp: number;
  bytesDown: number;
  /** Wall time of the phase. */
  ms: number;
  /** Time of it spent in requests. */
  networkMs: number;
  /** A short note: how many entries, candidates, coins. */
  note?: string;
}

export class Meter {
  readonly phases: PhaseCost[] = [];
  readonly requests: RequestLog[] = [];
  #current: PhaseCost | undefined;
  readonly #now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  /** Runs `body` as phase `name`; requests made meanwhile are counted to it. Phases do not nest. */
  async phase<T>(name: string, body: (note: (text: string) => void) => Promise<T>): Promise<T> {
    const cost: PhaseCost = { phase: name, requests: 0, calls: 0, bytesUp: 0, bytesDown: 0, ms: 0, networkMs: 0 };
    const outer = this.#current;
    this.#current = cost;
    this.phases.push(cost);
    const started = this.#now();
    try {
      return await body((text) => {
        cost.note = text;
      });
    } finally {
      cost.ms = this.#now() - started;
      this.#current = outer;
    }
  }

  record(log: Omit<RequestLog, "phase">): void {
    const phase = this.#current;
    this.requests.push({ phase: phase?.phase ?? "(none)", ...log });
    if (phase === undefined) return;
    phase.requests++;
    if (log.method === "POST") phase.calls++;
    phase.bytesUp += log.bytesUp;
    phase.bytesDown += log.bytesDown;
    phase.networkMs += log.ms;
  }

  totals(): Omit<PhaseCost, "phase" | "note"> {
    const sum = { requests: 0, calls: 0, bytesUp: 0, bytesDown: 0, ms: 0, networkMs: 0 };
    for (const p of this.phases) {
      sum.requests += p.requests;
      sum.calls += p.calls;
      sum.bytesUp += p.bytesUp;
      sum.bytesDown += p.bytesDown;
      sum.ms += p.ms;
      sum.networkMs += p.networkMs;
    }
    return sum;
  }
}
