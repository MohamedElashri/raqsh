import { invoke } from "@tauri-apps/api/core";
import type { Drawing, Scope } from "../model";

export type SaveState = { message: string; failed: boolean; pending?: boolean };
type Request = { scope: Scope; expected: number; generation: number; drawing: Drawing };

const debounce = 550;
const maximumDelay = 2000;

export class Checkpoint {
  private generation = 0;
  private saved = 0;
  private dirtySince = 0;
  private timer = 0;
  private inFlight?: Request;
  private running?: Promise<void>;
  private failure = false;
  private disposed = false;
  private paused = false;
  private readonly scope: Scope;
  private revision: number;
  private readonly drawing: Drawing;
  private readonly report: (state: SaveState) => void;
  private readonly write: (request: Request) => Promise<number>;

  constructor(
    scope: Scope,
    revision: number,
    drawing: Drawing,
    report: (state: SaveState) => void,
    write: (request: Request) => Promise<number> = (request) => invoke<number>("save_drawing", request),
    generation = 0,
  ) {
    this.scope = scope;
    this.revision = revision;
    this.drawing = drawing;
    this.report = report;
    this.write = write;
    this.generation = this.saved = generation;
  }

  changed() {
    this.generation += 1;
    this.dirtySince ||= performance.now();
    if (this.failure && this.inFlight) return;
    this.failure = false;
    this.report({ message: "Drawing changes pending", failed: false, pending: true });
    this.schedule();
  }

  private schedule() {
    this.stopTimer();
    if (this.disposed || this.paused || this.running || this.failure || this.saved === this.generation) return;
    const delay = Math.min(debounce, Math.max(0, maximumDelay - (performance.now() - this.dirtySince)));
    this.timer = window.setTimeout(() => { void this.save().catch(() => {}); }, delay);
  }

  private save(): Promise<void> {
    if (this.running) return this.running;
    if (this.saved === this.generation) return Promise.resolve();
    this.stopTimer();
    if (!this.inFlight) {
      this.inFlight = { scope: this.scope, expected: this.revision, generation: this.generation,
        drawing: structuredClone(this.drawing) };
      this.dirtySince = 0;
    }
    const request = this.inFlight;
    this.running = this.write(request).then((revision) => {
      this.inFlight = undefined;
      this.saved = request.generation;
      this.revision = revision;
      this.failure = false;
      if (!this.disposed) this.report(this.saved === this.generation
        ? { message: `Drawing saved · checkpoint ${revision}`, failed: false }
        : { message: "Drawing changes pending", failed: false, pending: true });
    }).catch((error: unknown) => {
      const reply = typeof error === "object" && error !== null ? error as { code?: string; message?: string } : undefined;
      // Only a definitive rejection lets a later edit replace this request.
      if (reply?.code === "invalid_request") this.inFlight = undefined;
      this.failure = true;
      if (!this.disposed) this.report({ message: `Drawing save failed. ${reply?.message ?? String(error)}`, failed: true });
      throw error;
    }).finally(() => {
      this.running = undefined;
      this.schedule();
    });
    return this.running;
  }

  async flush() {
    while (!this.disposed && this.saved < this.generation) {
      if (this.paused && !this.running) throw new Error("Install a licence to save the pending drawing changes.");
      await this.save();
    }
  }

  setPaused(paused: boolean) {
    this.paused = paused;
    this.schedule();
  }

  get savedRevision() { return this.revision; }

  adopt(revision: number) {
    this.stopTimer();
    this.revision = revision;
    this.saved = this.generation;
    this.inFlight = undefined;
    this.failure = false;
    this.report({ message: `Drawing saved · checkpoint ${revision}`, failed: false });
  }

  dispose() {
    this.disposed = true;
    this.stopTimer();
  }

  stopTimer() {
    window.clearTimeout(this.timer);
  }
}
