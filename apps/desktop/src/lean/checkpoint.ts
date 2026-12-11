import { invoke } from "@tauri-apps/api/core";
import type { Drawing, Scope } from "../model";

export type SaveState = { message: string; failed: boolean; pending?: boolean };

const debounce = 550;
const maximumDelay = 2000;

export class Checkpoint {
  private generation = 0;
  private saved = 0;
  private dirtySince = 0;
  private timer = 0;
  private running?: Promise<void>;
  private failure = false;
  private disposed = false;
  private paused = false;
  private committed: Drawing;

  constructor(
    private scope: Scope,
    private revision: number,
    private drawing: Drawing,
    private report: (state: SaveState) => void,
  ) {
    this.committed = { ...drawing };
  }

  changed() {
    this.generation += 1;
    this.dirtySince ||= performance.now();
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
    const generation = this.generation;
    const drawing = { ...this.drawing };
    this.dirtySince = 0;
    // The bridge serializes this snapshot synchronously. Later gestures only update the live scene.
    this.running = invoke<number>("save_drawing", {
      scope: this.scope, expected: this.revision, generation, drawing,
    }).then((revision) => {
      this.saved = generation;
      this.committed = drawing;
      this.revision = revision;
      this.failure = false;
      if (!this.disposed && this.saved === this.generation) this.report({ message: `Drawing saved · checkpoint ${revision}`, failed: false });
    }).catch((error) => {
      this.failure = true;
      if (!this.disposed) this.report({ message: `Drawing save failed. ${String(error)}`, failed: true });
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

  async lastCommitted() {
    await this.running?.catch(() => {});
    return this.committed;
  }

  dispose() {
    this.disposed = true;
    this.stopTimer();
  }

  stopTimer() {
    window.clearTimeout(this.timer);
  }
}
