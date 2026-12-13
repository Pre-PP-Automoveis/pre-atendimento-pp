// Correções de 13/12/2026, tiradas de 100 conversas reais recentes avaliadas uma a uma (Juiz Opus no scratchpad).
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { notaDepoisDoConvite } from "./conversa.ts";
import { promptSistema } from "./prompt.ts";

const END = "Rua Juquiá, 275, Paraíso, Santo André, SP";
const convite = { autor: "robo" as const, texto: "Fica o convite para conhecer o Celta pessoalmente: Rua Juquiá, 275, Paraíso, Santo André, SP." };

Deno.test("depois do convite, a próxima mensagem da pessoa pede o encaminhamento", () => {
  const n = notaDepoisDoConvite([{ autor: "lead", texto: "quero o celta" }, convite, { autor: "lead", texto: "Obrigado" }], END);
  assert(n);
  assertStringIncludes(n, "encaminhar_ao_vendedor");
  assertStringIncludes(n, "não insista na triagem");
});

Deno.test("sem convite, ou com o convite como última mensagem, não há nota", () => {
  assertEquals(notaDepoisDoConvite([{ autor: "lead", texto: "quero o celta" }], END), null);
  assertEquals(notaDepoisDoConvite([{ autor: "lead", texto: "quero o celta" }, convite], END), null);
  assertEquals(notaDepoisDoConvite([convite, { autor: "lead", texto: "ok" }], null), null);
});

const H = { seg: ["09:00", "18:30"], dom: null };
const p = promptSistema({ id: "x", nome: "Pedro Paulo Automóveis", voz: "", endereco: END, horario: H } as never, []);

Deno.test("troca e pagamento nunca juntas, nem como opções", () => {
  assertStringIncludes(p, "nem em forma de opções");
});

Deno.test("não conta carros da loja nem repete promessa do anúncio", () => {
  assertStringIncludes(p, "Não diga quantos carros ou veículos a loja tem");
});

Deno.test("moto e elétrico da ficha são oferecidos, nunca negados", () => {
  assertStringIncludes(p, "Nunca diga que a loja \"trabalha só com carros\"");
});

import type Anthropic from "npm:@anthropic-ai/sdk";
import { COBRAR_ENCAMINHAMENTO, montarMensagens, rodarTurno } from "./conversa.ts";
function falso(respostas: Partial<Anthropic.Message>[]) {
  const pedidos: Anthropic.MessageCreateParams[] = [];
  const cliente = { messages: { create: (b: Anthropic.MessageCreateParams) => { pedidos.push(structuredClone(b)); return Promise.resolve({ model: "claude-sonnet-5-5", usage: { input_tokens: 10, output_tokens: 10 }, ...respostas.shift() }); } } };
  return { cliente: cliente as unknown as Anthropic, pedidos };
}
const txt = (text: string) => [{ type: "text", text, citations: null }] as Anthropic.ContentBlock[];

Deno.test("depois do convite, turno sem encaminhamento é cobrado uma vez e a despedida é o que sai", async () => {
  const { cliente, pedidos } = falso([
    { stop_reason: "end_turn", content: txt("De nada! Quando quiser, é só passar na loja.") },
    { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "encaminhar_ao_vendedor", input: { motivo: "qualificado", visita: "convidado" } }] as Anthropic.ContentBlock[] },
    { stop_reason: "end_turn", content: txt("Um consultor continua a conversa por aqui, em instantes.") },
  ]);
  let encaminhou = false;
  const t = await rodarTurno({ cliente, modelo: "claude-sonnet-5-5", sistema: "s", cobrarEncaminhamento: true,
    messages: montarMensagens([convite, { autor: "lead", texto: "Obrigado" }], "[c]")!,
    aoEncaminhar: () => { encaminhou = true; return Promise.resolve({ ok: true, vendedor: null }); } });
  assert(encaminhou);
  assertEquals(t.textos, ["Um consultor continua a conversa por aqui, em instantes."]);
  const cobranca = pedidos[1].messages[pedidos[1].messages.length - 1].content as Anthropic.TextBlockParam[];
  assertEquals(cobranca[0].text, COBRAR_ENCAMINHAMENTO);
  assertEquals(pedidos[1].tool_choice, undefined); // a ferramenta fica livre para ela encaminhar
});

Deno.test("cobrança é uma só: se ela não encaminhar, a segunda resposta sai", async () => {
  const { cliente, pedidos } = falso([
    { stop_reason: "end_turn", content: txt("De nada!") },
    { stop_reason: "end_turn", content: txt("Por nada, até breve.") },
  ]);
  const t = await rodarTurno({ cliente, modelo: "claude-sonnet-5-5", sistema: "s", cobrarEncaminhamento: true,
    messages: montarMensagens([convite, { autor: "lead", texto: "Obrigado" }], "[c]")!, aoEncaminhar: () => Promise.resolve(null) });
  assertEquals(pedidos.length, 2);
  assertEquals(t.textos, ["Por nada, até breve."]);
});

import { polir } from "./conversa.ts";
Deno.test("comentário sobre o anúncio sai, mas o pedido terminado em ponto fica", () => {
  assertEquals(polir("O anúncio é geral, então me conta qual carro chamou sua atenção ou que tipo de carro você procura (modelo, faixa de valor).", [], false, null),
    "Me conta qual carro chamou sua atenção ou que tipo de carro você procura (modelo, faixa de valor).");
  assertEquals(polir("O anúncio é geral e não fala de um carro específico. Qual carro você procura?", [], false, null), "Qual carro você procura?");
});
