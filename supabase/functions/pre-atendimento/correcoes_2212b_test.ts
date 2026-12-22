// Rodada 2 do juiz de 22/12/2026: corridas entre mensagens seguidas, proposta de visita para quem não vem agora,
// troca perguntada de novo por causa do ano do carro desejado, duas perguntas na mesma mensagem, entrada e saída da conversa.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { naoVemAgora, notasDaConversa, podeProporVisita, respondeuTema, semPerguntaRepetida, umaPerguntaSo } from "./conversa.ts";
import { falouDeCredito, notaDeSaida, seDespedindo } from "./assuntos.ts";
import { eAVez, instantaneo } from "./vez.ts";

type Msg = { autor: string; texto: string };
const TROCA = "Temos dois Fox. O Fox 1.0 2011 está por R$ 34.900. Você pretende dar um carro na troca?";

Deno.test("ano do carro desejado não conta como troca respondida", () => {
  const h = (t: string): Msg[] => [{ autor: "lead", texto: "Fox" }, { autor: "robo", texto: TROCA }, { autor: "lead", texto: t }];
  assertEquals(respondeuTema("troca", h("Vc tem 2014 ou 16")), false);
  assertEquals(respondeuTema("troca", h("Qual valor do gol 2012")), false);
  assertEquals(respondeuTema("troca", h("Qual km e valor do gol 2017?")), false);
  assertEquals(respondeuTema("troca", h("Gol 2012")), true, "carro e ano logo depois da pergunta da troca");
  assertEquals(respondeuTema("troca", h("tenho um onix")), true);
  assertEquals(respondeuTema("troca", [{ autor: "lead", texto: "tem gol 2014?" }]), false, "ano sem a pergunta da troca antes");
});

Deno.test("pergunta da troca sem resposta não volta quando a pessoa perguntou do ano", () => {
  const h: Msg[] = [{ autor: "lead", texto: "Fox" }, { autor: "robo", texto: TROCA }, { autor: "lead", texto: "Vc tem 2014 ou 16" }];
  const nova = "Não temos Fox 2014 nem 2016 no estoque de hoje. Temos o Fiesta SE 2013/2014 por R$ 36.900. Você pretende dar um carro na troca?";
  assertEquals(semPerguntaRepetida(nova, h), "Não temos Fox 2014 nem 2016 no estoque de hoje. Temos o Fiesta SE 2013/2014 por R$ 36.900.");
  assert(notasDaConversa(h, null, null).some((n) => /troca e a pessoa não respondeu/.test(n)), "a nota de não repetir volta a sair");
});

Deno.test("uma pergunta por mensagem: a da triagem fica para depois", () => {
  assertEquals(umaPerguntaSo("Temos o Celta por R$ 26.900. Algum deles chamou sua atenção? Você tem carro na troca?"),
    "Temos o Celta por R$ 26.900. Algum deles chamou sua atenção?");
  assertEquals(umaPerguntaSo("Você tem carro na troca? Como pretende pagar, à vista ou financiado?"), "Você tem carro na troca?");
  assertEquals(umaPerguntaSo("Temos o Celta. Você tem carro na troca?"), "Temos o Celta. Você tem carro na troca?");
  assertEquals(umaPerguntaSo("Quer ver as fotos? Prefere o Fox ou o Polo?"), "Quer ver as fotos? Prefere o Fox ou o Polo?", "sem triagem, não mexe");
});

Deno.test("proposta de visita não sai para quem disse que não vem agora", () => {
  const base = { motivo: "qualificado", consultor: "nenhum", veiculo: "Strada", troca: "não", pagamento: "à vista", pendencias: "nenhuma", resumo: "ok" };
  assert(!podeProporVisita({ ...base, visita: "Está em Alagoas, quer ir à loja só quando voltar; endereço enviado" }));
  assert(!podeProporVisita({ ...base, visita: "Mora no Rio Grande do Norte, não consegue ir à loja; endereço já enviado" }));
  assert(!podeProporVisita({ ...base, visita: "convidado, sem resposta" }, ["[áudio do cliente: Assim que você tiver uma cabine simples, você me dá um retorno?]"]));
  assert(!podeProporVisita({ ...base, visita: "convidado, sem resposta" }, ["No momento tô em Alagoas só quando eu volta"]));
  assert(podeProporVisita({ ...base, visita: "convidado, sem resposta" }, ["ainda tá no estoque?", "estou na dúvida entre os dois", "Fico no aguardo"]));
  assert(podeProporVisita({ ...base, visita: "Quer ir à loja assim que der, sem dia definido; endereço já enviado" }));
  assertEquals(naoVemAgora("vou passar quando sair do trabalho"), false);
});

Deno.test("entrada em dinheiro é conversa de crédito; carro como entrada é troca", () => {
  assert(falouDeCredito("Prefiro da entrada em dinheiro"));
  assert(falouDeCredito("tenho entrada"));
  assert(falouDeCredito("entrada no pix"));
  assert(!falouDeCredito("da entrada no meu carro"));
  assert(!falouDeCredito("aceita carro de entrada?"));
});

Deno.test("saída da conversa: encaminha já, com o convite na despedida", () => {
  assert(seDespedindo("Ok obrigado"));
  assert(seDespedindo("Ok\nFico no aguardo"));
  assert(!seDespedindo("ok"), "\"ok\" sozinho pode ser resposta");
  assert(!seDespedindo("Sim, obrigado"));
  assert(!seDespedindo("Obrigado, qual o valor?"));
  assert(!seDespedindo("Naoe intetresssei por esses\nAs.obrigado"));
  assert(!seDespedindo("Obrigado. No momento queria um carro um pouco menos rodado"));
  assert(!seDespedindo("Achei caro, obrigado"));
  const end = "Rua Juquiá, 275, Paraíso, Santo André, SP";
  const h: Msg[] = [
    { autor: "lead", texto: "celta ou gol" }, { autor: "robo", texto: "Temos o Celta 2008 por R$ 26.900. Você tem carro na troca?" },
    { autor: "lead", texto: "Ok obrigado" },
  ];
  const n = notaDeSaida(h, end) ?? "";
  assert(/encaminhar_ao_vendedor/.test(n) && n.includes(end), n);
  assert(!(notaDeSaida([...h.slice(0, 2), { autor: "robo", texto: `Fica o convite: ${end}.` }, { autor: "lead", texto: "valeu" }], end) ?? "").includes("Rua Juquiá"), "convite já feito não repete o endereço");
  assertEquals(notaDeSaida([{ autor: "lead", texto: "oi" }, { autor: "robo", texto: "Qual carro você procura?" }, { autor: "lead", texto: "obrigado" }], end), null, "sem carro oferecido, não encaminha");
});

/* banco de mentira: mensagens com id e wa_id, como pa_mensagens */
function banco() {
  const msgs: { id: number; wa_id: string }[] = [];
  return {
    chega: (wa: string) => { msgs.push({ id: msgs.length + 1, wa_id: wa }); },
    ultimaWa: () => Promise.resolve(msgs.at(-1)?.wa_id),
    ultimaId: () => Promise.resolve(msgs.at(-1)?.id),
    ids: () => msgs.map((m) => m.id),
  };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

Deno.test("duas mensagens no mesmo segundo: só a mais nova segue (lembrete e resposta saem uma vez)", async () => {
  const b = banco();
  const esperar = () => new Promise((r) => setTimeout(r, 20));
  b.chega("w1");
  const p1 = eAVez("w1", b.ultimaWa, esperar);
  b.chega("w2");
  const p2 = eAVez("w2", b.ultimaWa, esperar);
  assertEquals(await Promise.all([p1, p2]), [false, true]);
});

Deno.test("turno anota a mensagem que responde antes de ler o histórico", async () => {
  /* a mensagem nova chega no meio da leitura do histórico (o estoque demora): o turno tem de enxergar que não é a vez dele */
  const b = banco();
  b.chega("w1");
  const { respondendo, historico } = await instantaneo(b.ultimaId, async () => { const h = b.ids(); await tick(); b.chega("w2"); return h; });
  assertEquals(historico, [1]);
  assertEquals(respondendo, 1, "o turno responde à mensagem que está no histórico que ele leu");
  assert((await b.ultimaId()) !== respondendo, "a conferência antes do envio vê a mensagem nova e para");
});
