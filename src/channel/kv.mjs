// Key-value backends with the Cloudflare KV surface the channel uses:
// get(key) -> string|null, put(key, value, { expirationTtl? }), delete(key), list({ prefix }).
// A Cloudflare KV binding fits the same surface. The dev server and the tests use these two.
import { mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";

export function memoryKV({ now = () => Date.now() } = {}) {
  const store = new Map();
  const alive = (key) => {
    const rec = store.get(key);
    if (!rec) return null;
    if (rec.expiresAt && rec.expiresAt <= now()) { store.delete(key); return null; }
    return rec;
  };
  return {
    _store: store,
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
export function fileKV(dir, { now = () => Date.now() } = {}) {
  mkdirSync(dir, { recursive: true });
  const file = (key) => join(dir, encodeURIComponent(key) + ".json");
  const read = (key) => {
    const f = file(key);
    if (!existsSync(f)) return null;
    const rec = JSON.parse(readFileSync(f, "utf8"));
    if (rec.expiresAt && rec.expiresAt <= now()) { try { unlinkSync(f); } catch {} return null; }
    return rec;
  };
  return {
    async get(key) { return read(key)?.value ?? null; },
    async put(key, value, opts = {}) {
      const expiresAt = opts.expirationTtl ? now() + opts.expirationTtl * 1000 : null;
      const tmp = file(key) + ".tmp";
      writeFileSync(tmp, JSON.stringify({ value: String(value), expiresAt }));
      renameSync(tmp, file(key));
    },
    async delete(key) { try { unlinkSync(file(key)); } catch {} },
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
