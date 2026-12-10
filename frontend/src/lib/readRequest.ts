/** Silent retries for reads: first call plus three more, with exponential backoff. */
export const READ_RETRY_LIMIT = 3;

/** 1s, 2s, 4s, capped at 8s. */
export function readRetryDelay(attempt: number): number {
  return Math.min(8_000, 1_000 * 2 ** Math.max(0, attempt));
}

/**
 * Reads (GET or otherwise idempotent) retry quietly. Timeouts, 5xx, 408, 429 and
 * network failures are transient and retry; other 4xx, auth/schema errors and
 * user cancellation do not. Never use this for a non-idempotent write.
 */
export function shouldRetryRead(failureCount: number, error: unknown): boolean {
  if (failureCount >= READ_RETRY_LIMIT) return false;
  const e = error as { code?: string; status?: number; statusCode?: number; name?: string; message?: string } | null;
  if (e?.code === 'SESSION_UNAVAILABLE') return false;
  // A deadline abort from the read queue is a timeout and retries. A caller abort does not.
  if (e?.name === 'AbortError' && e?.code !== 'READ_TIMEOUT') return false;
  if (['42501', '42703', 'PGRST301', 'PGRST302'].includes(e?.code ?? '')) return false;
  const status = Number(e?.status ?? e?.statusCode ?? 0);
  if (status >= 400 && status < 500) return status === 408 || status === 429;
  if (/session is unavailable/i.test(e?.message ?? '')) return false;
  return true;
}

/** Imperative form of the same policy for reads that are not React Query hooks. */
export async function retryRead<T>(
  task: () => Promise<T>,
  delay: (attempt: number) => Promise<void> = (attempt) => new Promise(r => setTimeout(r, readRetryDelay(attempt))),
): Promise<T> {
  for (let failures = 0; ; failures++) {
    try { return await task(); } catch (error) {
      if (!shouldRetryRead(failures, error)) throw error;
      await delay(failures);
    }
  }
}

function abortError(code?: string) { const e = new Error('Read timed out or was cancelled') as Error & { code?: string }; e.name = 'AbortError'; if (code) e.code = code; return e; }

/** Bound concurrent reads, including time spent waiting. Cancelled queued work
 * never starts a database request when a screen has already moved on.
 */
export function createReadQueue(maxConcurrent = 4) {
  let active = 0;
  const waiting: Array<() => void> = [];
  function drain() { while (active < maxConcurrent && waiting.length) waiting.shift()!(); }
  return function run<T>(task: (signal: AbortSignal) => Promise<T>, upstream?: AbortSignal | null, timeoutMs = 15_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      let started = false;
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const cleanup = () => { clearTimeout(timer); upstream?.removeEventListener('abort', onUpstream); };
      const abort = (code?: string) => {
        if (!settled) {
          settled = true;
          const index = waiting.indexOf(start);
          if (index >= 0) waiting.splice(index, 1);
          cleanup(); reject(abortError(code));
          // A transport may ignore cancellation. Settle the caller now, but keep
          // its slot until the transport ends so actual concurrency stays bounded.
          controller.abort();
        }
      };
      const onUpstream = () => abort();
      const start = () => {
        if (settled) return;
        started = true; active++;
        void Promise.resolve().then(() => {
          if (controller.signal.aborted) throw abortError();
          return task(controller.signal);
        }).then(value => {
          if (!settled) resolve(value);
        }, error => {
          if (!settled) reject(error);
        }).finally(() => {
          settled = true; cleanup(); active--; drain();
        });
      };
      timer = setTimeout(() => abort('READ_TIMEOUT'), timeoutMs);
      upstream?.addEventListener('abort', onUpstream, { once: true });
      if (upstream?.aborted) { abort(); return; }
      waiting.push(start); drain();
    });
  };
}
