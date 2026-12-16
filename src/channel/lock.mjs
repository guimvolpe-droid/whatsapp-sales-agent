// Per-conversation serial queue inside one process. Two messages of the same conversation never run
// the brain at the same time, so the session is never read and written by two turns at once.
// A multi-instance deployment needs the same guarantee from shared storage (a Durable Object, a row lock, a queue).
export function createLocks() {
  const tails = new Map();
  return async function withLock(key, fn) {
    const prev = tails.get(key) || Promise.resolve();
    let release;
    const mine = new Promise((r) => (release = r));
    const tail = prev.then(() => mine);
    tails.set(key, tail);
    await prev;
    try { return await fn(); } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}
