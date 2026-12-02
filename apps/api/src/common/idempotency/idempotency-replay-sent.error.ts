/**
 * Thrown by IdempotencyInterceptor once the replayed response has already
 * been written to the wire by `writeReplay`.
 *
 * Nest finishes every request by awaiting `lastValueFrom` on the interceptor
 * pipeline (`RouterExecutionContext.createHandleResponseFn`), which needs
 * either an emission or an error:
 *
 * - returning `EMPTY` rejects with RxJS `EmptyError`, which used to fall into
 *   AllExceptionsFilter and attempt a *second* send → `ERR_HTTP_HEADERS_SENT`;
 * - emitting a value makes Nest call `applicationRef.reply()` again → same
 *   double-send (the Express adapter does not check `headersSent`).
 *
 * So the replay path errors with this marker instead, and
 * AllExceptionsFilter recognises it (and any already-sent response) and
 * returns without touching the response.
 */
export class IdempotencyReplaySentError extends Error {
  constructor() {
    super('Idempotency replay response already written');
    this.name = 'IdempotencyReplaySentError';
  }
}
