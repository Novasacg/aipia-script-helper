export class TtsUpstreamError extends Error {
  readonly status: number;
  /** 429 时上游让等多久再试(Retry-After);没给为 undefined */
  readonly retryAfterMs: number | undefined;
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.name = "TtsUpstreamError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}
