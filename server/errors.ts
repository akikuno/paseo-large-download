import type { ErrorCode } from "../shared/rpc.ts";

export class DownloadError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, detail = "") {
    super(detail || code);
    this.code = code;
  }
}
