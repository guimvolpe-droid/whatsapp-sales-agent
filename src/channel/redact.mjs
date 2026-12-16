// What the channel stores (LGPD). Card numbers and CPFs are masked in place. A message the flags read as a password
// or health data is not stored at all: a placeholder takes its place. The brain still receives the original text of
// the current message, because it needs it to answer. Same detectors as the brain (maskSensitive, sensitiveKind).
import { maskSensitive, REMOVED } from "../brain/guardrails.mjs";
import { sensitiveKind } from "../brain/flags.mjs";

export { REMOVED };
export const REMOVED_MESSAGE = "[mensagem removida: continha senha ou dado de saúde]";

export function redact(text) {
  const kind = sensitiveKind(text);
  if (kind === "password" || kind === "health") return REMOVED_MESSAGE;
  return maskSensitive(text).text;
}
