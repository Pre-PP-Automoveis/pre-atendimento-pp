// Correções do juiz de 22/12/2026 (66 conversas reais de 13 a 22/12): teto de valor, entrada e crédito, e pergunta repetida.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { falouDeCredito } from "./assuntos.ts";
import { notasDaConversa } from "./conversa.ts";
import { notaDoTeto, tetoDito, type Veiculo } from "./prompt.ts";

const carro = (titulo: string, preco: number): Veiculo => ({ id: titulo.padEnd(8, "x"), titulo, disponivel: true, preco, km: 1, leilao: null, laudo_cautelar: null, unico_dono: null, observacoes: null, anuncios: {} });
const estoque = [carro("Honda CG 160 FAN 2022/2023", 16900), carro("Chevrolet Celta 2008/2008", 26900), carro("Ford Ka Class 2008/2009", 27900), carro("Fiat Punto 2013/2013", 39900), carro("VW Polo 2012/2012", 44900)];

Deno.test("teto: valor dito vira número, hora, km, parcela e entrada não", () => {
  assertEquals(tetoDito("Um carro de até 40 mil reais"), 40000);
  assertEquals(tetoDito("Carros até 45"), 45000);
  assertEquals(tetoDito("entre 40 e 50 mil"), 50000);
  assertEquals(tetoDito("até R$ 13.000,00"), 13000);
  for (const t of ["até 18 horas", "até 150 mil km", "até 700 por mês", "pago até 60x", "até amanhã", "5 mil de entrada"]) assertEquals(tetoDito(t), null, t);
});

Deno.test("teto: só oferece o que cabe (até 15% acima) e avisa quando é moto", () => {
  const n = notaDoTeto([{ autor: "lead", texto: "tenho no máximo 30 mil" }], estoque)!;
  assertStringIncludes(n, "Celta"); assertStringIncludes(n, "Ka Class");
  assert(!n.includes("Punto"));
  assert(!n.includes("CG 160"));
  assertStringIncludes(notaDoTeto([{ autor: "lead", texto: "pode ser moto também, até 30 mil" }], estoque)!, "é moto");
  /* só a moto cabe e a pessoa quer carro: nenhum carro na faixa, com o carro mais em conta */
  assertStringIncludes(notaDoTeto([{ autor: "lead", texto: "Tem carro até 15 mil" }], estoque)!, "Nenhum carro");
  const nada = notaDoTeto([{ autor: "lead", texto: "até 9 mil" }], estoque)!;
  assertStringIncludes(nada, "Nenhum carro");
  assertStringIncludes(nada, "mais em conta da loja é Chevrolet Celta"); /* o Celta, não a moto nem o Ka */
  assertEquals(notaDoTeto([{ autor: "lead", texto: "qual o valor do polo?" }], estoque), null);
  /* só no turno em que o valor foi dito */
  assertEquals(notaDoTeto([{ autor: "lead", texto: "até 30 mil" }, { autor: "robo", texto: "Temos o Celta." }, { autor: "lead", texto: "tem foto?" }], estoque), null);
});

Deno.test("entrada, parcela e situação de crédito vão ao consultor; carro de entrada é troca", () => {
  for (const t of ["sem entrada da pra financiar?", "Aceita quanto de entrada", "tenho 5 mil de entrada", "pago 700 por mês", "meu nome tá sujo", "Pq tenho cartão crediário", "quanto fica a parcela?", "financiar 50% do etios"]) assert(falouDeCredito(t), t);
  for (const t of ["aceita carro de entrada?", "dou meu carro como entrada", "quero financiar", "qual o valor?"]) assert(!falouDeCredito(t), t);
});

Deno.test("\"N\" logo depois da pergunta da troca é resposta, e duas perguntas sem resposta encerram o assunto", () => {
  const curta = notasDaConversa([{ autor: "robo", texto: "Temos o Ka. Você tem algum carro para dar na troca?" }, { autor: "lead", texto: "N" }], null, null);
  assert(curta.some((n) => n.includes("já respondeu sobre carro na troca")));
  const duas = notasDaConversa([
    { autor: "robo", texto: "Temos o Ka. Você tem algum carro para dar na troca?" }, { autor: "lead", texto: "e o polo?" },
    { autor: "robo", texto: "O Polo está por R$ 44.900." }, { autor: "lead", texto: "ok" },
    { autor: "robo", texto: "Fica o convite. Você pensa em dar um carro na troca?" }, { autor: "lead", texto: "tem foto?" },
  ], null, null);
  assert(duas.some((n) => n.includes("duas vezes") && n.includes("carro na troca")));
});
