// Owner-facing label of each handoff reason, in pt-BR like the owner. Kept apart from notifier.mjs so the web API
// can use it without importing node:fs.
export const REASON_LABELS = {
  asked_for_person: "pediu para falar com uma pessoa",
  ready_to_close: "quer fechar o pedido",
  concession_request: "pediu desconto ou condição especial",
  price_mismatch: "citou um preço diferente da tabela",
  large_or_custom_deal: "pedido grande ou fora dos pacotes",
  legal_threat: "falou em Procon, advogado ou processo",
  not_in_kb: "perguntou algo que o bot não sabe",
  persistent_frustration: "está frustrado com o atendimento",
  scam_concern: "desconfia de golpe",
  media_unsupported: "mandou mídia que o bot não lê",
  life_risk: "falou de risco à vida",
  bot_error: "o bot teve erro ao responder",
  flag_disputed: "tocou em É um erro no alerta de mensagem sensível ou ofensiva",
};
