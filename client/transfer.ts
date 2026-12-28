import type { ErrorCode } from "../shared/rpc";

export interface Sink {
  write(bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  finish(): Promise<void>;
  restore?(version: string, size: number, block: number): Promise<number>;
  abort(keep?: boolean): Promise<void>;
}
type Read = (offset: number, version: string | null) => Promise<
  { size: number; version: string; data: string } | { error: ErrorCode }
>;
type Phase = "queued" | "idle" | "preparing" | "downloading" | "paused" | "offline" | "saving" | "done" | "openFailed" | "dataFailed" | "writeFailed" | "saveFailed" | "unsupported" | ErrorCode;
export type Progress = { phase: Phase; sent: number; size: number };

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const values = new Int16Array(256).fill(-1);
for (let i = 0; i < alphabet.length; i++) values[alphabet.charCodeAt(i)] = i;
const nativeDecode = (Uint8Array as typeof Uint8Array & {
  fromBase64?: (s: string) => Uint8Array<ArrayBuffer>;
}).fromBase64;

function decode(data: string) {
  if (nativeDecode) return nativeDecode(data);
  const out = new Uint8Array(Math.floor(data.replace(/=+$/, "").length * 3 / 4));
  let bits = 0, count = 0, index = 0;
  for (let i = 0; i < data.length && data[i] !== "="; i++) {
    const value = values[data.charCodeAt(i)] ?? -1;
    if (value < 0) throw Error("Invalid chunk");
    bits = bits << 6 | value;
    count += 6;
    if (count >= 8) out[index++] = bits >> (count -= 8);
  }
  return out;
}

export class Transfer {
  private stopped = false;
  private keep = false;
  private stopRead?: () => void;
  private wake?: () => void;
  private paused = false;
  pause() { this.paused = true; }
  resume() { this.paused = false; this.wake?.(); }
  detach() { this.keep = true; this.cancel(); }
  cancel() { this.stopped = true; this.stopRead?.(); this.resume(); }

  async run(open: () => Promise<Sink>, read: Read, update: (value: Progress) => void, size: number) {
    let sent = 0, version: string | null = null;
    // The first response establishes the version and block size. Keep a bounded
    // window, and always consume by offset, even when later replies arrive first.
    const pending = new Map<number, Promise<Awaited<ReturnType<Read>> | null>>();
    let block = 0;
    function request(offset: number) {
      if (!pending.has(offset)) {
        const expected = version;
        pending.set(offset, Promise.resolve().then(() => read(offset, expected)).catch(() => null));
      }
      return pending.get(offset)!;
    }
    let sink: Sink | undefined;
    let result: Phase = "openFailed";
    let lastPhase: Phase | undefined;
    let lastTime = 0;
    const show = (phase: Phase) => {
      const now = Date.now();
      if (phase === "downloading" && phase === lastPhase && now - lastTime < 100 && now >= lastTime) return;
      lastPhase = phase;
      lastTime = now;
      update({phase, sent, size});
    };
    const wait = (phase: "paused" | "offline") => new Promise<void>(resolve => {
      this.wake = resolve;
      show(phase);
    });
    try {
      show("preparing");
      sink = await open();
      while (!this.stopped) {
        if (this.paused) {
          pending.clear();
          await wait("paused");
          this.wake = undefined;
          continue;
        }
        show("downloading");
        if (this.stopped) break;
        // Release the queue slot even if an RPC never settles. Late replies are ignored.
        const chunk = await new Promise<Awaited<ReturnType<Read>> | null>(resolve => {
          this.stopRead = () => resolve(null);
          void request(sent).then(resolve);
        });
        this.stopRead = undefined;
        pending.delete(sent);
        if (!chunk) {
          pending.clear();
          if (this.stopped) break;
          await wait("offline");
          this.wake = undefined;
          continue;
        }
        if (this.stopped) break;
        if ("error" in chunk) { result = chunk.error; break; }
        if (version !== null && (chunk.version !== version || size !== chunk.size)) {
          result = "changed";
          break;
        }
        version = chunk.version;
        size = chunk.size;
        result = "dataFailed";
        const bytes = decode(chunk.data);
        if (!block) {
          block = bytes.length;
          if (sink.restore && block && block < size) {
            const offset = await sink.restore(version, size, block);
            if (this.stopped) break;
            const grid = block === 768 * 1024 ? block / 2 : block;
            if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size || offset % grid) {
              throw Error("Invalid checkpoint");
            }
            if (offset > 0) {
              sent = offset;
              continue;
            }
          }
        }
        if ((!block && size) || bytes.length !== Math.min(block, size - sent)) throw Error("Invalid length");
        if (!this.paused && block) {
          const windowSize = Math.max(1, Math.min(4, Math.floor(2 * 1024 * 1024 / block)));
          for (let i = 1; i <= windowSize && sent + i * block < size; i++) {
            request(sent + i * block);
          }
        }
        result = "writeFailed";
        if (bytes.length) await sink.write(bytes);
        sent += bytes.length;
        if (sent === size && !this.stopped) {
          show("saving");
          result = "saveFailed";
          await sink.finish();
          sink = undefined;
          result = "done";
          break;
        }
      }
    } catch (e) {
      if (!sink && (e as Error)?.name === "AbortError") result = "idle";
      if ((e as Error)?.message === "unsupported") result = "unsupported";
    } finally {
      await sink?.abort(this.keep || (!this.stopped && result === "zipExpired")).catch(() => {});
      show(this.stopped ? "idle" : result);
    }
  }
}
