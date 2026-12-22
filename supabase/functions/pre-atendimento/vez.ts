// Quem responde quando o lead manda várias mensagens seguidas. Cada mensagem que chega roda o seu processamento, em paralelo:
// só o da mais nova responde, e o turno lê o histórico depois de anotar a mensagem que responde.

/* espera o lead terminar de digitar e diz se esta mensagem ainda é a última dele na conversa */
export async function eAVez(msgWaId: string, ultimaWaId: () => Promise<string | null | undefined>, esperar: () => Promise<unknown>) {
  await esperar();
  return (await ultimaWaId()) === msgWaId;
}

/* Anota a última mensagem do lead ANTES de ler o histórico. Na ordem inversa, uma mensagem que chegasse entre as duas
   leituras virava a "respondida" sem estar no histórico, e a conferência antes do envio deixava passar uma resposta à
   mensagem anterior (Raphael, 22/12/2026: "Boa noite" e o Veloster 8 s depois, duas apresentações e duas respostas). */
export async function instantaneo<H>(ultimaId: () => Promise<number | null | undefined>, lerHistorico: () => Promise<H>) {
  const respondendo = await ultimaId();
  const historico = await lerHistorico();
  return { respondendo, historico };
}
