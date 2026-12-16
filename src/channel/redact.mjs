// The channel masks card numbers and CPFs before it stores a customer message (LGPD). The brain still receives the
// original text of the current message, because it needs it to warn the customer. Same patterns as the brain's
// maskSensitive.
import { maskSensitive, REMOVED } from "../brain/guardrails.mjs";

export { REMOVED };
export function redact(text) {
  return maskSensitive(text).text;
}
