// What the channel stores never keeps a card number or a CPF (LGPD). The brain receives the original text of the
// current message (it needs it to warn the customer) and returns meta.maskedText. When the brain fails before that,
// this local mask is the fallback. Same patterns as the brain's maskSensitive.
import { maskSensitive, REMOVED } from "../brain/guardrails.mjs";

export { REMOVED };
export function redact(text) {
  return maskSensitive(text).text;
}
