import type { PassThrough, Readable } from "node:stream";
import { EventEmitter } from "node:events";
export class ZipFile extends EventEmitter {
  outputStream: PassThrough;
  addEmptyDirectory(name: string, options: {mtime: Date}): void;
  addReadStreamLazy(name: string, options: {size: number; mtime: Date; compress: boolean},
    get: (cb: (err: Error | null, data?: Readable) => void) => void): void;
  end(): void;
}
