// Parte de API da Bia, 13/12/2026: custo do cache por prazo, cache do histórico e resposta cortada no limite de tokens.
import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import type Anthropic from "npm:@anthropic-ai/sdk";
import { CORTADA, custoDaResposta, montarMensagens, rodarTurno } from "./conversa.ts";

const M = 1_000_000;

Deno.test("custo: gravação de 1 h a 2x e de 5 min a 1,25x; sem detalhe, tudo como 1 h", () => {
  const base = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
  const com = custoDaResposta("claude-sonnet-5-5", { ...base, cache_creation_input_tokens: 2 * M, cache_creation: { ephemeral_1h_input_tokens: M, ephemeral_5m_input_tokens: M } } as unknown as Anthropic.Usage);
  assertAlmostEquals(com, 2 * 2 + 2 * 1.25, 1e-9);
  const sem = custoDaResposta("claude-sonnet-5-5", { ...base, cache_creation_input_tokens: M } as unknown as Anthropic.Usage);
  assertAlmostEquals(sem, 4, 1e-9);
  const leitura = custoDaResposta("claude-sonnet-5-5", { ...base, cache_creation_input_tokens: 0, cache_read_input_tokens: M } as unknown as Anthropic.Usage);
  assertAlmostEquals(leitura, 0.1, 1e-9);
});

Deno.test("histórico: marcação de cache no texto do lead, antes do contexto do turno (que fica fora do cache)", () => {
  const ms = montarMensagens([{ autor: "lead", texto: "Oi" }, { autor: "robo", texto: "Olá" }, { autor: "lead", texto: "Tem Gol?" }], "[contexto]")!;
  const ult = ms[ms.length - 1].content as Anthropic.TextBlockParam[];
  assertEquals(ult.map((b) => b.text), ["Tem Gol?", "[contexto]"]);
  assertEquals(ult[0].cache_control, { type: "ephemeral" });
  assertEquals(ult[1].cache_control, undefined);
});

/* cliente falso: devolve as respostas na ordem e guarda o que recebeu */
function falso(respostas: Partial<Anthropic.Message>[]) {
  const pedidos: Anthropic.MessageCreateParams[] = [];
  const cliente = { messages: { create: (b: Anthropic.MessageCreateParams) => { pedidos.push(structuredClone(b)); return Promise.resolve({ model: "claude-sonnet-5-5", usage: { input_tokens: 10, output_tokens: 10 }, ...respostas.shift() }); } } };
  return { cliente: cliente as unknown as Anthropic, pedidos };
}

Deno.test("resposta cortada no limite de tokens não sai pela metade: ela escreve de novo, curta", async () => {
  const { cliente, pedidos } = falso([
    { stop_reason: "max_tokens", content: [{ type: "text", text: "Temos o Gol 2012 por R$ 34.900 e também o", citations: null }] as Anthropic.ContentBlock[] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Temos o Gol 2012 por R$ 34.900.", citations: null }] as Anthropic.ContentBlock[] },
  ]);
  const t = await rodarTurno({ cliente, modelo: "claude-sonnet-5-5", sistema: "s", messages: montarMensagens([{ autor: "lead", texto: "Tem Gol?" }], "[c]")!, aoEncaminhar: () => Promise.resolve(null) });
  assertEquals(t.textos, ["Temos o Gol 2012 por R$ 34.900."]);
  const ultima = pedidos[1].messages[pedidos[1].messages.length - 1].content as Anthropic.TextBlockParam[];
  assertEquals(ultima[0].text, CORTADA);
});

Deno.test("cortada sem nenhum texto (só pensamento) não manda mensagem vazia à API", async () => {
  const { cliente, pedidos } = falso([
    { stop_reason: "max_tokens", content: [] as Anthropic.ContentBlock[] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Temos sim.", citations: null }] as Anthropic.ContentBlock[] },
  ]);
  const t = await rodarTurno({ cliente, modelo: "claude-sonnet-5-5", sistema: "s", messages: montarMensagens([{ autor: "lead", texto: "Tem Gol?" }], "[c]")!, aoEncaminhar: () => Promise.resolve(null) });
  assertEquals(t.textos, ["Temos sim."]);
  for (const m of pedidos[1].messages) assert(Array.isArray(m.content) ? m.content.length > 0 : m.content.length > 0);
});

import { semMencaoDeRobo } from "./conversa.ts";
Deno.test("câmbio automático não é atendimento automático: a frase do carro fica (picapes do anúncio, 13/12/2026)", () => {
  const h = [{ autor: "lead", texto: "Olá! Tenho interesse e quero mais informações, por favor." }];
  const picapes = "As duas picapes do anúncio estão disponíveis, e cada uma custa R$ 64.900. A Saveiro Cross 1.6 2013/2014 é preta, com 150.000 km e câmbio manual. A Strada Adventure 1.8 2015/2016 é branca, com 159.751 km e câmbio automático. Qual das duas chamou mais a sua atenção?";
  assertEquals(semMencaoDeRobo(picapes, h), picapes);
  const juntas = "As duas picapes do anúncio estão disponíveis: a Saveiro Cross 2013/2014, com câmbio manual, e a Strada Adventure 2015/2016, com 159.751 km e câmbio automático. As duas custam R$ 64.900.";
  assertEquals(semMencaoDeRobo(juntas, h), juntas);
  assertEquals(semMencaoDeRobo("A Spin é automática e está por R$ 61.900.", h), "A Spin é automática e está por R$ 61.900.");
  /* falando do atendimento continua saindo */
  assertEquals(semMencaoDeRobo("Isso aqui é automático. A Spin está por R$ 61.900.", h), "A Spin está por R$ 61.900.");
  assertEquals(semMencaoDeRobo("Este atendimento é automático. A Spin está por R$ 61.900.", h), "A Spin está por R$ 61.900.");
});
