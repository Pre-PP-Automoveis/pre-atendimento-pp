// Trajeto, catálogo, carro financiado na troca e "está caro" (Kauan, 13/12/2026).
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { achouCaro, carroFinanciadoNaTroca, falaDoTurno, notasDoAssunto, pediuCatalogo, perguntaComoChegar } from "./assuntos.ts";
import { polir, semLinks } from "./conversa.ts";
import { type Loja, promptSistema } from "./prompt.ts";

const END = "Rua Juquiá, 275, Paraíso, Santo André, SP, CEP 09190-675";
const SITE = "https://ppautomoveis.com.br/";
const loja = { endereco: END, site: SITE };
const lead = (texto: string) => ({ autor: "lead", texto });
const robo = (texto: string) => ({ autor: "robo", texto });

Deno.test("reconhece pergunta de trajeto e de onde fica a loja, e não confunde com faixa de preço", () => {
  for (const t of ["Como faço pra chegar aí? Saindo de Mauá", "Onde fica", "A onde fica", "Estão localizados na onde", "manda a localização",
    "vou de ônibus, é longe da estação?", "Qual o endereço?", "[áudio do cliente: Aonde fica a loja de vocês?]", "como chego na loja"]) assert(perguntaComoChegar(t), t);
  for (const t of ["tem algo perto de 30 mil?", "quero o i30", "como vou pagar? financiado", "Ok obrigado"]) assertEquals(perguntaComoChegar(t), false, t);
});

Deno.test("reconhece pedido de catálogo, lista e fotos de todos, e não confunde com avalista", () => {
  for (const t of ["Tem catálogo", "tem lista?", "manda as fotos de todos", "quero ver todos os carros", "Podi mi envia o catálogo Por favor", "tem site?"]) assert(pediuCatalogo(t), t);
  for (const t of ["Avalista é a mesma coisa né", "manda as fotos do i30", "quero ver o carro", "[áudio do cliente: Eu tô vendo o site de vocês, entrei pelo Facebook]"]) assertEquals(pediuCatalogo(t), false, t);
});

Deno.test("reconhece carro financiado na troca, mas não a forma de pagamento financiada", () => {
  for (const t of ["Vocês quitam meu carro financiado?", "Falta 7 pest a paga", "E 9 parcela p quitar", "meu carro ainda está alienado",
    "Quero dar meu HB20 financiado na troca", "pega meu Onix 2019 financiado?", "Aceitam carro financiado na troca?", "[áudio do cliente: o Palio tem sete prestação para quitar, né?]"]) assert(carroFinanciadoNaTroca(t), t);
  for (const t of ["Financiado", "3 mil de entrada e o restante financiado", "Financiado, não tenho carro pra dar na troca", "quero um carro financiado em 48x"]) assertEquals(carroFinanciadoNaTroca(t), false, t);
});

Deno.test("reconhece 'está caro', mas não IPVA caro, 'não é caro' nem a palavra carro", () => {
  for (const t of ["i30 caro demais", "Ta caro", "A esse é muito caro", "achei meio salgado", "muito puxado esse valor"]) assert(achouCaro(t), t);
  for (const t of ["o IPVA desse carro é muito caro?", "não é caro não", "quero um carro", "Caroliny", "Ia ver quanto ficava, o seguro é caro"]) assertEquals(achouCaro(t), false, t);
});

Deno.test("a fala do turno junta as mensagens do lead desde a última resposta da Bia", () => {
  assertEquals(falaDoTurno([lead("oi"), robo("Qual carro?"), lead("i30"), lead("caro demais")]).trim(), "i30\ncaro demais");
});

Deno.test("trajeto: a nota manda o endereço completo de novo, mesmo já enviado, e proíbe inventar distância", () => {
  const n = notasDoAssunto([lead("quero o i30"), robo(`Fica o convite: ${END}.`), lead("como chego aí saindo de São Bernardo?")], loja);
  assertEquals(n.length, 1);
  assertStringIncludes(n[0], END);
  assertStringIncludes(n[0], "mesmo que já tenha mandado");
  assertStringIncludes(n[0], "Não fale de distância");
});

Deno.test("catálogo: a nota manda o site só quando a loja tem site cadastrado", () => {
  const h = [lead("Olá! Tenho interesse"), robo("Qual carro?"), lead("manda as fotos de todos")];
  assertStringIncludes(notasDoAssunto(h, loja)[0], SITE);
  assertEquals(notasDoAssunto(h, { endereco: END, site: null }), []);
});

Deno.test("financiado na troca: a nota pede o carro e o encaminhamento como negociação, sem promessa", () => {
  const h = [lead("vocês quitam meu carro financiado na troca?"), robo("Qual é o carro, o ano e a quilometragem?"), lead("Palio 2016, 90 mil km")];
  const n = notasDoAssunto(h, loja);
  assertEquals(n.length, 1);
  assertStringIncludes(n[0], "motivo negociacao");
  assertStringIncludes(n[0], "sem prometer");
  /* já com o consultor: não pede encaminhamento de novo */
  assertEquals(notasDoAssunto(h, loja, true), []);
});

Deno.test("caro: a nota pede o encaminhamento como negociação e veta desconto", () => {
  const n = notasDoAssunto([lead("quero o i30"), robo("O i30 2010 está por R$ 54.900."), lead("i30 caro demais")], loja);
  assertEquals(n.length, 1);
  assertStringIncludes(n[0], "motivo negociacao");
  assertStringIncludes(n[0], "não ofereça desconto");
  /* "caro" dito antes não volta a disparar quando a pessoa já seguiu a conversa */
  assertEquals(notasDoAssunto([lead("caro"), robo("Entendo."), lead("ok")], loja), []);
});

Deno.test("o site da loja passa pelo filtro de links; outros links continuam saindo", () => {
  const texto = `O estoque completo, com fotos e preços, está no nosso site:\n${SITE}\nQual faixa de valor você procura?`;
  assertEquals(semLinks(texto, SITE), texto);
  assertEquals(semLinks("Veja em https://www.ppautomoveis.com.br/estoque", SITE), "Veja em https://www.ppautomoveis.com.br/estoque");
  assertEquals(semLinks("Veja em www.ppgarage.com.br", SITE), "Veja em");
  assertEquals(semLinks(`Veja em ${SITE}`), "Veja em");
});

Deno.test("o polimento põe o link numa linha só dele e o resto na linha seguinte", () => {
  assertEquals(polir(`O estoque completo está no nosso site: ${SITE} Se me disser a faixa de valor, eu separo as opções.`, [], false),
    `O estoque completo está no nosso site:\n${SITE}\nSe me disser a faixa de valor, eu separo as opções.`);
});

const LOJA: Loja = { id: "x", nome: "Pedro Paulo Automóveis", voz: "", endereco: END, horario: { seg: ["09:00", "18:30"] },
  fatos: "- A loja aceita na troca carro ainda financiado: ela quita o financiamento e o que sobrar do valor do carro entra no pagamento do outro." };

Deno.test("prompt: com site, o catálogo vai pelo site; sem site, segue a regra antiga", () => {
  const com = promptSistema({ ...LOJA, site: SITE }, []);
  assertStringIncludes(com, `estoque completo com fotos e preços, escrevendo o endereço inteiro: ${SITE}`);
  assertEquals(com.includes("Site, catálogo, Instagram ou redes da loja não estão no seu cadastro"), false);
  const sem = promptSistema(LOJA, []);
  assertStringIncludes(sem, "Site, catálogo, Instagram ou redes da loja não estão no seu cadastro");
  assertEquals(sem.includes("ppautomoveis"), false);
});

Deno.test("prompt: trajeto, financiado na troca e caro têm regra", () => {
  const p = promptSistema({ ...LOJA, site: SITE }, []);
  assertStringIncludes(p, "Pergunta de onde fica a loja ou de como chegar");
  assertStringIncludes(p, "Carro financiado na troca");
  assertStringIncludes(p, "Aceitamos sim carro financiado na troca");
  assertStringIncludes(p, "achar o preço caro");
  assert(!p.includes("—"));
  /* loja sem condição cadastrada sobre financiado: sem o exemplo que afirma que a loja quita */
  assertEquals(promptSistema({ ...LOJA, fatos: null }, []).includes("Aceitamos sim carro financiado"), false);
});
