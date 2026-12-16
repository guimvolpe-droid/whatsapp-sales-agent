// Key-value backends with the Cloudflare KV surface the channel uses:
// get(key) -> string|null, put(key, value, { expirationTtl? }), delete(key), list({ prefix }).
// A Cloudflare KV binding fits the same surface. The dev server and the tests use these two.
import { mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";

export function memoryKV({ now = () => Date.now() } = {}) {
  const store = new Map();
  const alive = (key) => {
    const record = store.get(key);
    if (!record) return null;
    if (record.expiresAt && record.expiresAt <= now()) { store.delete(key); return null; }
    return record;
  };
  return {
    async get(key) { return alive(key)?.value ?? null; },
    async put(key, value, opts = {}) {
      const expiresAt = opts.expirationTtl ? now() + opts.expirationTtl * 1000 : null;
      store.set(key, { value: String(value), expiresAt });
    },
    async delete(key) { store.delete(key); },
    async list({ prefix = "" } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix) && alive(k)).map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

// One JSON file per key under `dir`. Survives a dev server restart so the demo keeps its conversations.
// Deleting a file that is already gone is fine. Any other error surfaces.
function unlinkIfExists(path) {
  try { unlinkSync(path); } catch (err) { if (err.code !== "ENOENT") throw err; }
}

export function fileKV(dir, { now = () => Date.now() } = {}) {
  mkdirSync(dir, { recursive: true });
  const file = (key) => join(dir, encodeURIComponent(key) + ".json");
  const read = (key) => {
    const path = file(key);
    if (!existsSync(path)) return null;
    const record = JSON.parse(readFileSync(path, "utf8"));
    if (record.expiresAt && record.expiresAt <= now()) { unlinkIfExists(path); return null; }
    return record;
  };
  return {
    async get(key) { return read(key)?.value ?? null; },
    async put(key, value, opts = {}) {
      const expiresAt = opts.expirationTtl ? now() + opts.expirationTtl * 1000 : null;
      const partialFile = file(key) + ".tmp";
      writeFileSync(partialFile, JSON.stringify({ value: String(value), expiresAt }));
      renameSync(partialFile, file(key)); // atomic on the same file system: a reader never sees half a JSON
    },
    async delete(key) { unlinkIfExists(file(key)); },
    async list({ prefix = "" } = {}) {
      const keys = readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => decodeURIComponent(f.slice(0, -5)))
        .filter((k) => k.startsWith(prefix) && read(k))
        .map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}
