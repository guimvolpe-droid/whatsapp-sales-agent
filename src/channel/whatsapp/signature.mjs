// Webhook signature check with WebCrypto (Node 20+ and edge runtimes).
// Meta WhatsApp Cloud API: X-Hub-Signature-256: sha256=<hex HMAC-SHA256(app secret, raw body)>
// Checked on the raw body, before JSON parsing, in constant time.

export async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time comparison: the time taken does not reveal how many leading characters matched.
export function safeEqual(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyMeta(rawBody, header, appSecret) {
  if (!appSecret || !header || !header.startsWith("sha256=")) return false;
  return safeEqual(header.slice(7).toLowerCase(), await hmacHex(appSecret, rawBody));
}
