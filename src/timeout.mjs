// Timeouts shared by the brain, the channel and the providers. Both helpers clear their timer when the work
// settles, so a finished call never leaves a timer behind.

// Rejects with Error(message) when `promise` has not settled after `ms`. The work itself keeps running.
export function withTimeout(promise, ms, message = `timeout after ${ms} ms`) {
  let timer;
  const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

// Calls fn(signal) with an AbortSignal that aborts after `ms`. For fetch, which then stops the request itself.
export async function withAbortAfter(ms, fn) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
