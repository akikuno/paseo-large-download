import { Transfer, type Progress, type Sink } from "./transfer.ts";

export type Target = { workspaceId: string; path: string; name: string; size: number; folder?: boolean };
export type Item = Target & { progress: Progress; job?: Transfer };
type Read = Parameters<Transfer["run"]>[1] & { dispose?: () => void };

export class Downloads {
  private rows: Item[] = [];
  private listeners = new Set<() => void>();
  private running = 0;
  private open: (file: Target, deferred: boolean) => Promise<Sink>;
  private reader: (file: Target) => Read;
  private limit: number;

  constructor(open: (file: Target, deferred: boolean) => Promise<Sink>, reader: (file: Target) => Read, limit = 2) {
    this.open = open;
    this.reader = reader;
    this.limit = limit;
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  snapshot = () => this.rows;
  private notify() {
    this.rows = [...this.rows];
    for (const listener of this.listeners) listener();
  }
  start(file: Target) {
    const old = this.rows.find(r => r.workspaceId === file.workspaceId && r.path === file.path);
    if (old?.job || old?.progress.phase === "queued") return;
    if (old) this.rows = this.rows.filter(r => r !== old);
    this.rows.push({ ...file, progress: { phase: "queued", sent: 0, size: file.size } });
    this.notify();
    this.pump(false);
  }
  remove(row: Item) {
    if (row.job) { row.job.cancel(); return; }
    this.rows = this.rows.filter(r => r !== row);
    this.notify();
  }
  private pump(deferred = true) {
    while (this.running < this.limit) {
      const row = this.rows.find(r => !r.job && r.progress.phase === "queued");
      if (!row) return;
      const job = new Transfer();
      row.job = job;
      this.running++;
      const read = this.reader(row);
      void job.run(() => this.open(row, deferred), read, progress => {
        row.progress = progress;
        this.notify();
      }, row.size).finally(() => {
        read.dispose?.();
        row.job = undefined;
        this.running--;
        if (row.progress.phase === "idle") this.remove(row);
        else this.notify();
        this.pump();
      });
    }
  }
  dispose() {
    this.listeners.clear();
    for (const row of this.rows) row.job?.detach();
    this.rows = [];
  }
}
