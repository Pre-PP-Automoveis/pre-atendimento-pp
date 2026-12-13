// Correções de 07/12/2026, a partir da análise do pré-atendimento da PP: carro do anúncio que já saiu do estoque,
// "sim" sem resposta depois da passagem, abertura repetida e proposta de visita para quem o time não atendeu.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { citaVendido, conferirAnuncio, lerCarrosDoAnuncio, notaDoAnuncio, type Veiculo } from "./prompt.ts";
import { horariosDeVisita, MARCA_VISITA, mensagemDeVisita, nomeDeGente, podeProporVisita, soConfirmacao } from "./conversa.ts";

const ANUNCIO_GOL = "Dois Volkswagen Gol no pátio, de duas gerações diferentes. 🚗\n\nGol G5 2012, branco.\nGol G6 2017, vermelho, com rodas de liga leve.\n\nVocê vê os dois no mesmo dia, um do lado do outro.\n\nNo seminovo cada carro é um só.\n\n✅ A melhor avaliação do ABC no seu usado\n📍 Santo André, SP\n#VolkswagenGol #CarrosSantoAndre";
const ANUNCIO_PICAPES = "Duas picapes lado a lado em Santo André, uma de cada marca, com o mesmo valor nas duas. 🚗\n\nNa Pedro Paulo Automóveis a escolha é sua:\n\nSaveiro Cross 1.6 preta, 2013/2014.\nStrada Adventure 1.8 branca, 2015/2016.\n\nAs duas por R$ 64.900.\n\n📍 Rua Juquiá, 275, Paraíso, Santo André";
const ANUNCIO_HATCH = "Carros hatch para você escolher, todos no mesmo pátio. 🚗\n\nVolkswagen Polo 2019.\nToyota Etios 2016.\nChevrolet Onix 2016.\nRenault Sandero 2016.\n\nSão os modelos que mais saem.";
const ANUNCIO_KA = "Dois carros de entrada pra quem quer sair de carro novo gastando pouco. 🚗\n\nFord Ka Class 1.6 2009, prata e câmbio manual, com motor 1.6 de 102 cv.\n\nFord Fiesta Hatch 1.0 2013/2014, prata e câmbio manual.";
const INSTITUCIONAL = "É da região de Santo André e do ABC Paulista? Você acaba de encontrar a Pedro Paulo Automóveis. 🚗\n\nMais de 60 veículos periciados, com diversidade de marcas e modelos, todos com garantia.\n\n✅ Financiamento em até 60x";
const TAXA = "Tem que ser agora: taxa a partir de 1,19% a.m., transferência grátis e tanque cheio.\n\nPedro Paulo Automóveis, só hoje e amanhã (13 e 14 de novembro).";

const carro = (id: string, titulo: string, disponivel = true): Veiculo => ({ id, titulo, disponivel, preco: 34900, km: 1000, leilao: null, laudo_cautelar: null, unico_dono: null, observacoes: null, anuncios: { bndv: "1" } });
/* estoque de 07/12: o G5 está, o G6 foi vendido em 01/12 */
const ESTOQUE = [
  carro("1c0cf407-ea85", "Volkswagen Gol 1.6 (G5) (Flex) 2011/2012 flex"),
  carro("139fadf0-ce45", "Volkswagen Golf Sportline 1.6 (Flex) 2010/2010 flex"),
  carro("aaaa1111-0000", "Volkswagen Saveiro Cross 1.6 2013/2014 flex"),
  carro("bbbb2222-0000", "Fiat Strada Adventure Locker 1.8 8V (Flex) (Cabine Dupla) 2015/2016 flex"),
];

Deno.test("lê os carros de cada anúncio da PP, um por linha", () => {
  assertEquals(lerCarrosDoAnuncio(ANUNCIO_GOL).map((c) => [c.modelo, c.geracao, c.anos.join("/")]), [["gol", "g5", "2012"], ["gol", "g6", "2017"]]);
  assertEquals(lerCarrosDoAnuncio(ANUNCIO_PICAPES).map((c) => [c.modelo, c.anos.join("/")]), [["saveiro", "2013/2014"], ["strada", "2015/2016"]]);
  assertEquals(lerCarrosDoAnuncio(ANUNCIO_HATCH).map((c) => c.modelo), ["polo", "etios", "onix", "sandero"]);
  assertEquals(lerCarrosDoAnuncio(ANUNCIO_KA).map((c) => [c.modelo, c.anos.join("/")]), [["ka", "2009"], ["fiesta", "2013/2014"]]);
  assertEquals(lerCarrosDoAnuncio(INSTITUCIONAL), []);
  assertEquals(lerCarrosDoAnuncio(TAXA), []);
});

Deno.test("anúncio dos dois Gol: o G5 está no estoque, o G6 já foi vendido (e o Golf não confunde)", () => {
  const { noEstoque, vendidos } = conferirAnuncio(ANUNCIO_GOL, ESTOQUE);
  assertEquals(noEstoque.map((n) => n.veiculo.id), ["1c0cf407-ea85"]);
  assertEquals(vendidos.map((v) => v.rotulo), ["Gol G6 2017"]);
  const nota = notaDoAnuncio(ANUNCIO_GOL, ESTOQUE)!;
  assertStringIncludes(nota, "já foi vendido Gol G6 2017");
  assertStringIncludes(nota, "Gol G5 2012 [1c0cf407]");
  /* carro com "disponível: não" também conta como fora do estoque */
  assertEquals(conferirAnuncio(ANUNCIO_GOL, [carro("1c0cf407-ea85", "Volkswagen Gol 1.6 (G5) (Flex) 2011/2012 flex", false)]).vendidos.length, 2);
});

Deno.test("anúncio com tudo no estoque não gera nota", () => {
  assertEquals(notaDoAnuncio(ANUNCIO_PICAPES, ESTOQUE), null);
  assertEquals(notaDoAnuncio(INSTITUCIONAL, ESTOQUE), null);
});

Deno.test("resposta que oferece o G6 vendido volta para ser reescrita; a que diz que foi vendido sai", () => {
  const { vendidos } = conferirAnuncio(ANUNCIO_GOL, ESTOQUE);
  /* Adriana, 06/12, e Maria Goret, 01/12 */
  assert(citaVendido("Temos sim o Gol G5 2012, com 173.812 km, por R$ 34.900, e também um Gol G6 2017 na loja. Qual dos dois chamou mais a sua atenção?", vendidos));
  assert(citaVendido("Por nada. O Gol G6 2017, vermelho, com rodas de liga leve, também está disponível, por R$ 34.900.", vendidos));
  /* Cloves e Oliveira, 06 e 07/12: certo */
  assert(!citaVendido("Temos o Gol G5 2012, por R$ 34.900, e o Gol G6 2017, já foi vendido.", vendidos));
  assert(!citaVendido("Temos o Gol G5 2012, por R$ 34.900, com 173.812 km. O Gol G6 2017, com rodas de liga leve, infelizmente já foi vendido.", vendidos));
  assert(!citaVendido("Temos o Gol G5 2012 branco, por R$ 34.900.", vendidos));
});

Deno.test("Cloves, 06/12: 'Sim' depois de uma oferta da Bia é resposta, não confirmação", () => {
  const oferta = [{ autor: "robo", texto: "Se preferir, posso te enviar as fotos do Voyage ou do Up para você dar uma olhada." }, { autor: "lead", texto: "Sim" }];
  assertEquals(soConfirmacao(oferta), false);
  assertEquals(soConfirmacao([{ autor: "robo", texto: "Você pretende pagar à vista ou financiar?" }, { autor: "lead", texto: "ok" }]), false);
  /* depois de uma despedida, continua sem resposta */
  assertEquals(soConfirmacao([{ autor: "robo", texto: "Um consultor continua a conversa assim que a loja abrir." }, { autor: "lead", texto: "Sim" }]), true);
});

const PP = { dom: null, seg: ["09:00", "18:30"], ter: ["09:00", "18:30"], qua: ["09:00", "18:30"], qui: ["09:00", "18:30"], sex: ["09:00", "18:30"], sab: ["09:00", "18:30"] } as Record<string, [string, string] | null>;
const dias = (...d: string[]) => d.map((dia, i) => ({ dia, iso: `2026-12-${String(8 + i).padStart(2, "0")}` }));

Deno.test("horários da proposta de visita", () => {
  /* segunda, 09:48, quando o rodízio do Cloves esgotou */
  assertEquals(horariosDeVisita(PP, { dia: "seg", hhmm: "09:48" }, dias("ter", "qua")), ["hoje às 16h", "amanhã às 10h"]);
  /* segunda, 15h: hoje já não dá */
  assertEquals(horariosDeVisita(PP, { dia: "seg", hhmm: "15:00" }, dias("ter", "qua")), ["amanhã às 10h", "amanhã às 16h"]);
  /* sábado à tarde: domingo fechado, vai para segunda */
  assertEquals(horariosDeVisita(PP, { dia: "sab", hhmm: "15:00" }, dias("dom", "seg")), ["segunda às 10h", "segunda às 16h"]);
  /* amanhã é feriado: pula */
  assertEquals(horariosDeVisita(PP, { dia: "seg", hhmm: "16:00" }, dias("ter", "qua"), (iso) => iso === "2026-12-08"), ["quarta às 10h", "quarta às 16h"]);
});

Deno.test("mensagem da proposta de visita", () => {
  const m = mensagemDeVisita({ nome: "Cloves", carroDito: true, opcoes: ["hoje às 16h", "amanhã às 10h"], endereco: "Rua Juquiá, 275, Paraíso, Santo André, SP", enderecoJaFoi: true })!;
  assertEquals(m, `Cloves, para adiantar o seu atendimento: fica melhor você vir conhecer o carro aqui na loja hoje às 16h ou amanhã às 10h? Se outro dia for melhor, me diga qual que eu ${MARCA_VISITA}.`);
  const sem = mensagemDeVisita({ nome: null, carroDito: false, opcoes: ["segunda às 10h", "segunda às 16h"], endereco: "Rua Juquiá, 275", enderecoJaFoi: false })!;
  assertStringIncludes(sem, "Para adiantar o seu atendimento: fica melhor você vir conhecer os carros aqui na loja segunda às 10h ou às 16h?");
  assertStringIncludes(sem, "Estamos na Rua Juquiá, 275.");
  assert(!/—/.test(m + sem), "sem travessão");
  assertEquals(mensagemDeVisita({ nome: null, carroDito: true, opcoes: ["hoje às 16h"], endereco: null, enderecoJaFoi: false }), null);
});

Deno.test("quem recebe a proposta de visita", () => {
  const base = { veiculo: "Gol G5 2012", troca: "não", pagamento: "financiamento", pendencias: "nenhuma", resumo: "Quer o Gol." };
  assert(podeProporVisita({ ...base, motivo: "qualificado", visita: "convidado, sem resposta" }));
  assert(podeProporVisita({ ...base, motivo: "tempo_esgotado", visita: "não perguntado" }));
  assert(!podeProporVisita({ ...base, motivo: "qualificado", visita: "disse que vem sábado" }), "já disse quando vem");
  assert(!podeProporVisita({ ...base, motivo: "fora_do_escopo", visita: "não perguntado" }), "pós-venda, documento, fornecedor");
  assert(!podeProporVisita({ ...base, motivo: "pediu_pessoa", visita: "não perguntado" }));
  assert(!podeProporVisita({ ...base, motivo: "fora_do_escopo", visita: "não perguntado", resumo: "O robô ficou indisponível no meio do atendimento; retome a conversa do começo." }));
  assert(!podeProporVisita(null));
});

Deno.test("nome de gente para a proposta", () => {
  assertEquals(nomeDeGente("oliveira"), "Oliveira");
  assertEquals(nomeDeGente("605552"), "");
  assertEquals(nomeDeGente("Cloves Gomes"), "Cloves");
});

Deno.test("texto do anúncio guardado numa linha só, como chega na conversa", () => {
  const plano = "Pp Garage 37. Dois Volkswagen Gol no pátio, de duas gerações diferentes. Gol G5 2012, branco. Gol G6 2017, vermelho, com rodas de liga leve. Você vê os dois no mesmo dia.";
  assertEquals(conferirAnuncio(plano, ESTOQUE).vendidos.map((v) => v.rotulo), ["Gol G6 2017"]);
  const picapes = "Pp Garage 37. Duas picapes lado a lado em Santo André. Na Pedro Paulo Automóveis a escolha é sua: Saveiro Cross 1.6 preta, 2013/2014. Strada Adventure 1.8 branca, 2015/2016. As duas por R$ 64.900.";
  assertEquals(conferirAnuncio(picapes, ESTOQUE).noEstoque.map((n) => n.carro.modelo), ["saveiro", "strada"]);
});

Deno.test("motor do anúncio tem de bater: Fiesta Hatch 1.0 não é o Fiesta SE 1.6", () => {
  const so16 = [carro("cccc3333-0000", "Ford FIESTA SE 1.6 8V FLEX 5P 2013/2014 flex"), carro("dddd4444-0000", "Ford Ka Class 1.6 (Flex) 2008/2009 flex")];
  const r = conferirAnuncio(ANUNCIO_KA, so16);
  assertEquals(r.noEstoque.map((n) => n.carro.modelo), ["ka"]);
  assertEquals(r.vendidos.map((v) => v.rotulo), ["Ford Fiesta Hatch 1.0 2013/2014"]);
});
