// Quatro assuntos que pedem uma resposta certa da Bia (Kauan, 13/12/2026): como chegar à loja, pedido de catálogo,
// carro financiado na troca ("vocês quitam?") e "está caro". O código reconhece o assunto na fala do lead e põe uma nota
// no contexto do turno (nunca no sistema, que vai em cache); a regra inteira está no prompt (prompt.ts).
type Msg = { autor: string; texto: string };

/* o que a pessoa disse: áudio transcrito conta, marcação do sistema e descrição de foto não */
export const fala = (t: string) => t.replace(/\[[aá]udio do cliente:\s*([^\]]*)\]/gi, " $1 ").replace(/\[[^\]]*\]/g, " ");

/* as mensagens do lead desde a última resposta da Bia (o lead costuma mandar duas ou três seguidas) */
export function falaDoTurno(historico: Msg[]) {
  const i = historico.map((m) => m.autor).lastIndexOf("robo");
  return historico.slice(i + 1).filter((m) => m.autor === "lead").map((m) => fala(m.texto)).join("\n");
}

/* "onde fica?", "como chego aí saindo de Mauá?", "manda a localização", "vou de ônibus" */
export const perguntaComoChegar = (t: string) =>
  /\b(como (eu )?(chego|chegar|fa[cç]o (para|pra|p) chegar|vou at[eé])|trajeto|caminho|localiza[cç][aã]o|localizad[oa]s?|endere[cç]o|qual (o )?bairro|ponto de refer[eê]ncia|de [oô]nibus|de trem|de metr[oô]?|\bgps\b|waze|google maps|fica (longe|perto))\b|(^|\s)[eé] (longe|perto)\b|onde (voc[eê]s )?(fica|ficam|est[aá]o|[eé] a loja)/i.test(fala(t));

/* "manda o catálogo", "tem lista?", "manda as fotos de todos", "quero ver todos os carros" */
export const pediuCatalogo = (t: string) =>
  /\b(cat[aá]logo|lista)\b|\b(tem|t[eê]m|qual [eé] o|qual o|manda|mandar|passa|passar|me envia|envia)( o| um)? site\b|\btodos os (carros|ve[ií]culos|modelos|seminovos)\b|\bfotos? de todos\b|\bestoque (completo|todo|inteiro)\b|\btodo o estoque\b/i.test(fala(t));

/* carro da troca ainda financiado: "vocês quitam?", "falta 7 parcelas", "está alienado", "ainda estou pagando" */
export const carroFinanciadoNaTroca = (t: string) => {
  const s = fala(t);
  return /\bquit(a|am|ar|ou|o|e|ado|ada|a[cç][aã]o)\b|\balienad[oa]\b|\bgravame\b|saldo devedor|\bfalta(m)?\b[^.?!\n]{0,20}\b(parcela|presta[cç]|pest)|ainda (estou|t[oô]|to) pagando|\bfinanciad[oa] (na|de|como|para|pra) (base de )?troca\b|\b(pega|pegam|aceita|aceitam) (carro |moto )?(ainda )?financiad|\b(meu|minha) [\wÀ-ÿ-]+( [\wÀ-ÿ-]+)? (ainda )?((é|e|est[aá]|t[aá]|ta) )?financiad/i.test(s);
};

/* "i30 caro demais", "tá caro", "muito salgado": achou o preço alto. IPVA, seguro e juro caros não são o preço do carro */
export const achouCaro = (t: string) => {
  const s = fala(t);
  if (!/\b(car[oa]s?|salgad[oa]|puxad[oa])\b|fora do (meu )?or[cç]amento/i.test(s)) return false;
  if (/\bn[aã]o (é|e|eh|est[aá]|t[aá]|ta|achei|acho)( t[aã]o| muito| nada)? car[oa]\b|\bnada car[oa]\b/i.test(s)) return false;
  return !/ipva|seguro|juros?|documenta[cç]|transfer[eê]ncia|frete|pe[cç]as?|manuten[cç]/i.test(s);
};

/* entrada, parcela ou a situação de crédito da pessoa: "sem entrada?", "aceita quanto de entrada", "tenho 5 mil de entrada",
   "pago 700 por mês", "nome sujo", "só tenho cartão de crediário". A regra de financiamento manda passar ao consultor na hora,
   mas a Bia seguia oferecendo carro e perguntando da troca, e o lead só saía pelo prazo (4 conversas, juiz de 22/12/2026).
   "carro de entrada" e "dar o carro como entrada" são troca, não entram. "Prefiro da entrada em dinheiro" (Carlos, 16/12/2026)
   também é entrada: a Bia seguia perguntando da troca e, num "ok obrigado", a conversa acabava sem consultor. */
export const falouDeCredito = (t: string) => {
  const s = fala(t).replace(/\b(carro|moto|ve[ií]culo)s? (de|como|na|pra|para) entrada\b|\bentrada (no|na|com o|com a) (meu |minha )?(carro|moto|ve[ií]culo)\b/gi, " ");
  return /\b(sem|com|quanto de|qual a|valor da|precisa de|tem que dar|dar|da|tenho( uma)?) entrada\b|\bentrada (em|no|na) (dinheiro|esp[eé]cie|pix|cart[aã]o)\b|\bentrada (de|m[ií]nima)\b|\d\s*(mil|k)? (de|pra|para) entrada\b|\b(quanto|qual|como) (fica|ficaria|sai|sairia|seria|[eé]) (a |as )?parcela|\bvalor da(s)? parcela|\bparcelas? de (r\$ ?)?\d|\bpag(o|ar|aria) (at[eé] |uns )?(r\$ ?)?\d[\d.]*( reais)? (por|ao|no) m[eê]s|\bnome\b[^.?!\n]{0,12}\b(sujo|negativado|restrito|com restri)|\bnegativad[oa]\b|\brestri[cç][aã]o no (meu )?nome|\bscore (baixo|ruim)|\bno nome d[aoe] (minha|meu|outra|outro)|\bpromiss[oó]ria|\bcarn[eê]\b|\bcredi[aá]rio\b|\bfinanciar \d+ ?%/i.test(s);
};

export function notasDoAssunto(historico: Msg[], loja: { endereco?: string | null; site?: string | null }, passada = false): string[] {
  const notas: string[] = [];
  const turno = falaDoTurno(historico);
  if (!turno.trim()) return notas;
  if (loja.endereco && perguntaComoChegar(turno)) {
    notas.push(`A pessoa perguntou onde fica a loja ou como chegar. Responda isso primeiro, com o endereço completo, por escrito, mesmo que já tenha mandado antes: ${loja.endereco}. ` +
      "Se ela perguntou o caminho, diga que no Waze ou no Google Maps esse endereço mostra a melhor rota. Não fale de distância, tempo de viagem, ônibus nem ponto de referência; se ela quiser referência, o consultor ajuda.");
  }
  if (loja.site && pediuCatalogo(turno)) {
    notas.push(`A pessoa pediu catálogo, lista ou para ver todos os carros. Mande o site da loja, onde está o estoque completo com fotos e preços: ${loja.site} ` +
      "(escreva o endereço inteiro). Não chame enviar_fotos para vários carros. Se ela ainda não disse o que procura, termine perguntando o tipo de carro ou a faixa de valor, para você separar as opções.");
  }
  /* depois de passada ao consultor, a conversa já está com ele: as duas notas abaixo só pedem o encaminhamento */
  if (passada) return notas;
  const doLead = historico.filter((m) => m.autor === "lead").map((m) => m.texto);
  if (doLead.some(carroFinanciadoNaTroca)) {
    notas.push("A pessoa tem carro financiado (com parcelas a pagar) para dar na troca. Diga só o que as condições da loja autorizam sobre isso, sem prometer: " +
      "nada de \"a gente quita sim\" sem ressalva, nem que sobra valor para a entrada, nem que cobre a dívida. Se dá certo no caso dela depende da avaliação do carro e do " +
      "saldo que falta quitar, e quem vê isso com ela é o consultor. Se ela ainda não disse qual é o carro, pergunte o modelo, o ano e a quilometragem. Se já disse, " +
      "chame encaminhar_ao_vendedor nesta resposta com motivo negociacao e anote no campo troca que o carro é financiado e quanto falta, se ela disse.");
  }
  if (achouCaro(turno)) {
    notas.push("A pessoa achou o preço caro. Não defenda nem justifique o preço, não ofereça desconto e não diga que o consultor consegue baixar. " +
      "Se junto ela disse até quanto pode pagar ou pediu algo mais barato, ofereça os carros dessa faixa e não encaminhe só por isso. " +
      "Senão, reconheça numa frase curta, diga que valor e condição quem vê com ela é o consultor, e chame encaminhar_ao_vendedor nesta resposta com motivo negociacao, " +
      "com a objeção no campo pendencias (o carro e o preço que ela achou caro).");
  }
  if (falouDeCredito(turno)) {
    notas.push("A pessoa falou de entrada, de parcela ou da situação de crédito dela. Pela regra de financiamento: não ofereça carro nem pergunte da troca agora. " +
      "Diga, sem prometer aprovação nem valor, que a simulação e as opções o consultor vê com ela, e chame encaminhar_ao_vendedor nesta resposta com motivo negociacao, " +
      "com o que ela disse (entrada, parcela, situação) no campo pendencias.");
  }
  return notas;
}

/* "ok obrigado", "vou pensar", "fico no aguardo": a pessoa está saindo da conversa. Pergunta, pedido ou "sim" não é saída. */
export const seDespedindo = (t: string) => {
  const s = fala(t).trim();
  if (!s || /\?|\b(sim|quero|queria|gostaria|prefiro|procuro|pode|manda|mande|qual|quanto|tem|t[eê]m|aceita|faz|fazem)\b/i.test(s)) return false;
  // Desinteresse ou objeção não é despedida: a Bia oferece outra opção antes de passar (juiz de 22/12/2026: 96eb42f0, 9cf28eab).
  if (/n[aã]o (me )?(interess|gostei|curti|serve|agrad|era (bem )?(isso|esse))|\b(car[oa]|caro demais|muito alt[oa]|rodad[oa]|outr[oa]s? (op|carro|modelo)|nenhum|por ess[ea]s)/i.test(s)) return false;
  return /\b(obrigad[oa]|obg|valeu|vlw|vou pensar|vou ver|depois (eu )?(vejo|falo|chamo|retorno|volto)|qualquer coisa (eu )?(chamo|falo|retorno)|at[eé] mais|tchau|fico no aguardo|aguardo)\b/i.test(s);
};

/* A pessoa está saindo e a Bia já ofereceu carro: ela passa ao consultor agora, com o que sabe, e o convite vai na despedida.
   Sem isto, num "ok obrigado" ela fazia o convite e não encaminhava, e o lead esperava os 15 minutos do prazo (juiz de
   22/12/2026: Carlos, Nem). Só antes da passagem; quem chama isto também dispensa a exigência do convite antes. */
export function notaDeSaida(historico: Msg[], endereco?: string | null): string | null {
  if (!seDespedindo(falaDoTurno(historico))) return null;
  if (!historico.some((m) => m.autor === "robo" && /R\$\s?\d/.test(m.texto))) return null;
  const rua = (endereco ?? "").split(",")[0];
  const convidou = !!rua && historico.some((m) => m.autor === "robo" && m.texto.includes(rua));
  return "A pessoa está encerrando a conversa. Não faça nova pergunta da triagem. Chame encaminhar_ao_vendedor nesta resposta, com o que já sabe " +
    "(motivo qualificado, ou o que couber), mesmo que falte troca ou pagamento" +
    (convidou || !endereco ? "." : `, e na despedida, depois do encaminhamento, faça o convite para conhecer os carros na loja, com o endereço: ${endereco}.`);
}
