// Um turno do robô com a Claude: monta as mensagens, chama o modelo, executa o encaminhamento se ele pedir e
// devolve o texto a enviar. É o mesmo código no atendimento real (index.ts) e no simulador (simulador.ts):
// o que o simulador mostra é o que o lead vai receber.
import Anthropic from "npm:@anthropic-ai/sdk";

/* USD por token: entrada, saída e leitura de cache (cache de 1 hora: escrita a 2x a entrada).
   No Sonnet 5.5 a leitura de cache sai pela metade da do Sonnet 5 (12/12/2026). */
const M = 1_000_000;
export const PRECOS: Record<string, { in: number; out: number; cache: number }> = {
  "claude-sonnet-5-5": { in: 2 / M, out: 10 / M, cache: 0.1 / M },
  "claude-sonnet-5": { in: 2 / M, out: 10 / M, cache: 0.2 / M },
  "claude-haiku-5-5": { in: 0.1 / M, out: 0.5 / M, cache: 0.01 / M },
  "claude-haiku-4-5": { in: 1 / M, out: 5 / M, cache: 0.1 / M },
};
/* esforço padrão por modelo: os níveis do Sonnet 5.5 foram recalibrados e não equivalem aos do Sonnet 5 */
export const ESFORCO: Record<string, "low" | "medium" | "high"> = { "claude-sonnet-5": "low", "claude-sonnet-5-5": "low" };

/* custo de uma resposta pelo modelo que de fato respondeu (resp.model) */
export function custoDaResposta(modelo: string, u: Anthropic.Usage) {
  const p = PRECOS[modelo] ?? PRECOS["claude-sonnet-5"];
  /* gravação de cache: 1 h custa 2x a entrada (as instruções e o estoque), 5 min custa 1,25x (o histórico, desde 13/12/2026).
     Sem o detalhe por prazo, conta tudo como 1 h, o caso mais caro. */
  const total = u.cache_creation_input_tokens ?? 0;
  const det = (u as { cache_creation?: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number } | null }).cache_creation;
  const umaHora = det ? det.ephemeral_1h_input_tokens ?? 0 : total;
  const cincoMin = det ? det.ephemeral_5m_input_tokens ?? Math.max(0, total - umaHora) : 0;
  return u.input_tokens * p.in + u.output_tokens * p.out + umaHora * p.in * 2 + cincoMin * p.in * 1.25 + (u.cache_read_input_tokens ?? 0) * p.cache;
}

/* a única ação que o robô toma no mundo */
export const ENCAMINHAR: Anthropic.Tool = {
  name: "encaminhar_ao_vendedor",
  description: "Passa o atendimento ao time de vendas: o consultor da vez recebe o resumo e continua a conversa com a pessoa. Depois disso você não responde mais este lead: escreva só a mensagem de despedida.",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["motivo", "consultor", "veiculo", "troca", "pagamento", "visita", "pendencias", "resumo", "primeira_mensagem"],
    properties: {
      motivo: { type: "string", enum: ["qualificado", "pediu_pessoa", "negociacao", "fora_do_escopo", "midia"] },
      consultor: { type: "string", description: "Primeiro nome da pessoa do time que o cliente chamou, pediu ou disse que o indicou, se for alguém da lista do time (apelido e nome completo contam). \"nenhum\" nos outros casos (o nome da loja não conta)." },
      veiculo: { type: "string", description: "Carro de interesse como a pessoa ou o anúncio disse. \"não identificado\" se não souber." },
      troca: { type: "string", description: "Carro da troca (modelo, ano, km) como a pessoa disse, ou \"não tem\" / \"não perguntado\" / \"não respondeu\"." },
      pagamento: { type: "string", description: "À vista, financiamento, cartão, entrada, ou \"não perguntado\" / \"não respondeu\"." },
      visita: { type: "string", description: "O que disse sobre ir à loja (quer ir, quando, não pode). \"convidado, sem resposta\" só se você mandou o endereço nesta conversa; senão \"não convidado\"." },
      pendencias: { type: "string", description: "Perguntas que ficaram para o consultor responder, ou \"nenhuma\"." },
      resumo: { type: "string", description: "Uma frase para o consultor sobre o que a pessoa quer." },
      primeira_mensagem: { type: "string", description: "Mensagem pronta para o consultor mandar à pessoa no WhatsApp, continuando de onde a conversa parou: cumprimente pelo primeiro nome (se souber e parecer nome de gente), apresente-se com 'Aqui é {consultor}, da' e o nome da loja (escreva {consultor} literalmente e sem artigo antes, nunca 'o {consultor}'; o painel troca pelo nome de quem manda), cite o carro e o que a pessoa já disse (troca, pagamento, quando vem) e proponha um próximo passo concreto (conhecer o carro na loja, trazer o carro da troca para avaliar, fazer a simulação). Duas ou três frases, tratando por você, sem travessão, sem emoji, sem repetir o que a Bia já respondeu e sem prometer preço, desconto, avaliação ou aprovação." },
    },
  },
};

/* fotos do carro como imagem na conversa (24/11/2026): a função manda as fotos antes do texto da Bia */
export const ENVIAR_FOTOS: Anthropic.Tool = {
  name: "enviar_fotos",
  description: "Manda à pessoa, como imagens no WhatsApp, as fotos de um carro da ficha que tem o campo \"fotos\". Use quando ela pedir foto do carro ou quiser ver um carro que você apresentou. Um carro por chamada; para dois carros, duas chamadas.",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["carro"],
    properties: { carro: { type: "string", description: "O código entre colchetes no começo da ficha do carro, por exemplo 1a2b3c4d." } },
  },
};

export type Encaminhamento = { motivo: string; consultor?: string; veiculo: string; troca: string; pagamento: string; visita: string; pendencias: string; resumo: string; primeira_mensagem?: string };
export type Resultado = { ok: boolean; vendedor: string | null; nomeado?: boolean; fila?: boolean; abre?: string | null; erro?: string;
  atualizado?: boolean /* a conversa já estava com o consultor: só o resumo dele foi atualizado */;
  onde?: string /* por onde o consultor continua: "por aqui mesmo" ou "pelo WhatsApp da loja, (11) ..." */ };

/* com o número da Bia separado do número do time, o consultor chama o cliente pelo WhatsApp da loja */
export const ondeContinua = (numeroAtendimento?: string | null) =>
  numeroAtendimento ? `pelo WhatsApp da loja, ${numeroAtendimento}` : "por aqui mesmo";

/* Resumo para o consultor quando a triagem não terminou (tempo esgotado): o painel mostrava "ver na conversa" mesmo com
   o cliente tendo dito carro, valor e troca (fim de semana de 24 e 25/10/2026). Uma chamada curta, com saída em JSON no
   formato do encaminhamento (12/12/2026: o Sonnet 5.5 recusa ferramenta forçada; a saída estruturada vale nos dois). */
export async function resumirParaConsultor(cliente: Anthropic, modelo: string, historico: Msg[]): Promise<Partial<Encaminhamento> | null> {
  const conversa = historico.filter((m) => m.autor === "lead" || m.autor === "robo")
    .map((m) => `${m.autor === "lead" ? "Cliente" : "Bia"}: ${m.texto}`).join("\n");
  if (!conversa.trim()) return null;
  const resp = await cliente.messages.create({
    model: modelo, max_tokens: 1024,
    system: "Você resume para o consultor de uma loja de carros o que o cliente disse numa conversa de pré-atendimento que não terminou. Use só o que o cliente disse ou confirmou; o que ele não disse fica como \"não perguntado\" ou \"não respondeu\". Sem travessão.",
    ...(modelo.startsWith("claude-haiku-4") ? {} : { output_config: { effort: "low" as const, format: { type: "json_schema" as const, schema: ENCAMINHAR.input_schema } } }),
    ...(modelo.startsWith("claude-haiku-4") ? { tools: [ENCAMINHAR], tool_choice: { type: "tool" as const, name: ENCAMINHAR.name } } : {}),
    messages: [{ role: "user", content: `<conversa>\n${conversa}\n</conversa>\nPreencha o resumo para o consultor.` }],
  } as Anthropic.MessageCreateParamsNonStreaming);
  const uso = resp.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
  if (uso) return uso.input as Encaminhamento;
  const texto = resp.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join("").trim();
  try { return texto ? JSON.parse(texto) as Encaminhamento : null; } catch { return null; }
}

/* tudo o que o cliente escreveu desde a última resposta da Bia é só confirmação ou agradecimento */
const CONFIRMACAO = /^(o+\s+)?(ok+|okay|blz|beleza|certo|perfeito|obrigad[oa]|muito obrigad[oa]|obg|vlw|valeu|t[aá] bom|t[aá]|combinado|entendi|show|top|vou sim|pode ser|sim|ah t[aá]|ata|tranquilo|de nada|por nada|[\p{Extended_Pictographic}\uFE0F\s]+)[\s!.,]*$/iu;
export function soConfirmacao(historico: Msg[]) {
  /* "Sim" depois de uma pergunta ou de uma oferta da Bia é resposta, não confirmação: o Cloves aceitou as fotos do Voyage
     e do Up ("posso te enviar as fotos...") e ficou sem nada (06/12/2026) */
  const daBia = [...historico].reverse().find((m) => m.autor === "robo")?.texto ?? "";
  if (/\?/.test(daBia) || /\b(posso|quer que eu|se preferir)\b[^.!?]*\b(enviar|mandar|passar|anotar|reservar)\b/i.test(daBia)) return false;
  const desde = [];
  for (const m of [...historico].reverse()) { if (m.autor === "robo") break; if (m.autor === "lead") desde.push(m.texto); }
  return desde.length > 0 && desde.every((t) => t.split(/\n+/).every((l) => !l.trim() || CONFIRMACAO.test(l.trim())));
}

/* a conversa já foi passada ao consultor e ninguém do time respondeu: a Bia segue ajudando */
export const notaDepoisDaPassagem = (fila: boolean) =>
  `A conversa já foi passada a um consultor, que ainda não respondeu${fila ? " (a loja está fechada; ele continua na abertura)" : ""}. Continue ajudando a pessoa: responda o que ela perguntar com a ficha e complete a triagem que faltar (carro, troca, pagamento, convite com o endereço), sem repetir o que já disse e sem nova despedida. Se ela trouxer informação nova (carro de interesse, troca, pagamento, quando vem), chame encaminhar_ao_vendedor para atualizar o resumo do consultor. Não diga que o consultor "já vai responder" em toda mensagem.`;

/* lead vira user, robô vira assistant; mensagens seguidas do mesmo lado viram um turno só.
   O contexto do momento (hora, origem, carro) vai junto da última mensagem do lead. */
export function montarMensagens(historico: { autor: string; texto: string }[], contexto: string): Anthropic.MessageParam[] | null {
  const messages: Anthropic.MessageParam[] = [];
  for (const m of historico) {
    if (m.autor !== "lead" && m.autor !== "robo") continue;
    const role = m.autor === "lead" ? "user" : "assistant";
    const ult = messages[messages.length - 1];
    if (ult?.role === role) ult.content = `${ult.content}\n${m.texto}`;
    else if (messages.length || role === "user") messages.push({ role, content: m.texto });
  }
  const ultimo = messages[messages.length - 1];
  if (ultimo?.role !== "user") return null;
  /* cache do histórico (13/12/2026): o contexto do turno muda a cada mensagem e não fica gravado, então a marcação vai no
     texto do lead logo antes dele. Na mensagem seguinte, tudo até ali é lido do cache em vez de pago inteiro. */
  ultimo.content = [{ type: "text", text: ultimo.content as string, cache_control: { type: "ephemeral" } }, { type: "text", text: contexto }];
  return messages;
}

const resultadoParaModelo = (r: Resultado) =>
  r.atualizado
    ? `O resumo do consultor foi atualizado com o que a pessoa disse. Responda a pessoa normalmente, sem nova despedida e sem repetir que ${r.fila ? `o consultor continua quando a loja abrir, ${r.abre ?? "no próximo horário"}` : "o consultor continua em instantes"} se já disse isso.`
    : r.nomeado && r.vendedor
    ? `${r.vendedor} recebeu o resumo e continua a conversa ${r.onde ?? ondeContinua()}, ${r.fila ? `quando a loja abrir, ${r.abre ?? "no próximo horário de funcionamento"}` : "em instantes"}. Escreva só a despedida, dizendo que é ${r.vendedor} quem continua.`
    : r.fila
    ? `A loja está fechada. O atendimento ficou anotado e um consultor continua a conversa ${r.onde ?? ondeContinua()} quando a loja abrir, ${r.abre ?? "no próximo horário de funcionamento"}. Diga isso ao lead e despeça-se.`
    : r.ok
      ? `O consultor da vez recebeu o resumo e continua a conversa ${r.onde ?? ondeContinua()}. Escreva só a despedida, sem citar nome, dizendo por onde ele continua.`
      : `Não foi possível avisar o consultor da vez agora (${r.erro}). Diga que um consultor continua a conversa ${r.onde ?? ondeContinua()} em instantes e despeça-se.`;

export type Turno = {
  textos: string[]; custo: number;
  fotos: number; // pedidos de fotos atendidos neste turno (as fotos em si a função guarda)
  encaminhado: Resultado | null; encaminhamento: Encaminhamento | null;
  interrompido: boolean; // a conversa saiu do robô enquanto a Claude pensava
};

/* A Bia escreveu uma versão, percebeu o erro e corrigiu na mesma mensagem: "...Na verdade", "Só corrigindo", "deixa eu ajustar".
   O cliente via o erro e a correção (24/11/2026: G6 2017 que não existe, Gol automático que é manual). */
export const seCorrigiu = (texto: string) =>
  /\.\.\.\s*(na verdade|s[oó] corrigindo|corrigindo|deixa eu (ajustar|corrigir|rever)|ali[aá]s|quer dizer|mas aqui n[aã]o tenho)|\b(s[oó] corrigindo|deixa eu (ajustar|corrigir)|me enganei|corrijo:|corrigi (o|a|os|as)\b|corre[cç][aã]o\s*:)/i.test(texto);

/* a resposta ofereceu carro do anúncio que já saiu do estoque: não sai, e a Bia escreve de novo */
export const reescreverVendido = (rotulos: string[]) => "[aviso interno, não é mensagem da pessoa: a sua mensagem acima falou de " +
  `${rotulos.join(" e ")} como se estivesse à venda, mas já foi vendido e não está no estoque de hoje. Ela não foi enviada. ` +
  "Escreva de novo a resposta inteira: se citar esse carro, diga que já foi vendido, e ofereça só carros da ficha.]";

/* ===== proposta de visita para quem o time não atendeu (Kauan, 07/12/2026) =====
   Rodízio esgotado sem resposta: a Bia propõe ao cliente dois horários para conhecer o carro na loja e deixa o que ele
   disser anotado no resumo do consultor (campo visita), para o consultor só confirmar. A Bia não marca: anota. */
const DIAS_SEM = ["dom", "seg", "ter", "qua", "qui", "sex", "sab"];
const NOME_DIA_SEM: Record<string, string> = { dom: "domingo", seg: "segunda", ter: "terça", qua: "quarta", qui: "quinta", sex: "sexta", sab: "sábado" };
export const MARCA_VISITA = "deixo anotado para o consultor confirmar com você";
/* a pessoa já disse que não vem agora: está em outra cidade ou estado, viajando, só vem quando voltar, espera chegar um carro
   que a loja não tem ("me dá um retorno quando tiver"). Jailson, 21/12/2026: "tô em Alagoas, só quando eu volta" recebeu
   a proposta de "segunda às 10h ou às 16h"; o Nem pediu aviso de cabine simples e recebeu a mesma proposta. */
export const naoVemAgora = (t: string) =>
  /\b(s[oó]|somente|apenas) (quando|depois|semana que vem|m[eê]s que vem|ano que vem|em janeiro|no ano)|\bquando (eu )?(volt|retorn)|\b(t[oô]|to|estou|vou estar) (viajando|fora (da cidade|de (sp|s[aã]o paulo)))\b|\bmor(o|a) (longe|fora)\b|\boutr[oa] (cidade|estado)\b|\bn[aã]o (posso|consigo|vou conseguir|d[aá] (pra|para)|tenho como|consegue|pode) (ir|vir|passar)\b|\b(me )?(d[aá]|d[eê]|manda) (um )?retorno quando|\b(me )?avis(a|e) quando|\b(quando|assim que) (voc[eê]s? )?(tiver|tiverem|chegar|entrar)\b|\bme d[aá] (um )?retorno\b|\bantes de (vir|ir)\b|\bonline\b|\bsem previs/i.test(t);
export function podeProporVisita(e: Partial<Encaminhamento> | null | undefined, falasDoLead: string[] = []) {
  if (!e) return false;
  if (naoVemAgora(e.visita ?? "") || falasDoLead.some((t) => naoVemAgora(falaLimpa(t)))) return false;
  if (!["qualificado", "negociacao", "tempo_esgotado"].includes(e.motivo ?? "")) return false;
  if (/^O robô ficou indispon/i.test(e.resumo ?? "")) return false;
  /* já disse quando vem: o consultor só confirma */
  return !/hoje|amanh[aã]|segunda|ter[cç]a|quarta|quinta|sexta|s[aá]bado|domingo|\d+\s*h/i.test(e.visita ?? "");
}
const hm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
const hora = (min: number) => `${Math.floor(min / 60)}h${min % 60 ? String(min % 60).padStart(2, "0") : ""}`;
/* dois horários: hoje à tarde, se ainda dá, e o próximo dia aberto de manhã (ou de manhã e à tarde, se hoje não dá).
   fechado(iso) diz se o dia é feriado. */
export function horariosDeVisita(horario: Record<string, [string, string] | null>, agora: { dia: string; hhmm: string },
  proximos: { dia: string; iso: string }[], fechado: (iso: string) => boolean = () => false) {
  const manha = (h: [string, string]) => Math.max(hm(h[0]) + 60, 600);
  const tarde = (h: [string, string]) => Math.min(960, hm(h[1]) - 90);
  const hoje = horario[agora.dia];
  const opcoes: string[] = [];
  if (hoje && hm(agora.hhmm) + 90 <= tarde(hoje)) opcoes.push(`hoje às ${hora(tarde(hoje))}`);
  for (let i = 0; i < proximos.length && opcoes.length < 2; i++) {
    const d = proximos[i];
    const h = fechado(d.iso) ? null : horario[d.dia];
    if (!h) continue;
    const quando = i === 0 ? "amanhã" : NOME_DIA_SEM[d.dia] ?? d.dia;
    opcoes.push(`${quando} às ${hora(manha(h))}`);
    if (opcoes.length < 2) opcoes.push(`${quando} às ${hora(tarde(h))}`);
  }
  return opcoes.slice(0, 2);
}
export function mensagemDeVisita(p: { nome: string | null; carroDito: boolean; opcoes: string[]; endereco: string | null; enderecoJaFoi: boolean }) {
  if (p.opcoes.length < 2) return null;
  const quando = /^(\S+) às (.+)$/.exec(p.opcoes[1]);
  const segunda = quando && p.opcoes[0].startsWith(quando[1] + " ") ? `às ${quando[2]}` : p.opcoes[1];
  return `${p.nome ? `${p.nome}, para` : "Para"} adiantar o seu atendimento: fica melhor você vir conhecer ${p.carroDito ? "o carro" : "os carros"} aqui na loja ${p.opcoes[0]} ou ${segunda}? ` +
    `Se outro dia for melhor, me diga qual que eu ${MARCA_VISITA}.` +
    (p.endereco && !p.enderecoJaFoi ? ` Estamos na ${p.endereco}.` : "");
}
/* o cliente respondeu à proposta: o que a Bia faz com a resposta */
export const notaVisitaProposta = "Você propôs à pessoa dois horários para vir conhecer o carro na loja, porque o consultor ainda não respondeu. " +
  "Se ela disser quando vem (mesmo só \"sim\" ou \"pode ser\" para um dos horários), chame encaminhar_ao_vendedor com o campo visita assim: " +
  "\"quer vir <dia, data> às <hora>; consultor confirma\", e responda numa frase que ficou anotado e que o consultor confirma o horário com ela. " +
  "Se ela aceitou sem dizer qual dos dois, pergunte qual fica melhor. Não diga \"te espero\" nem \"combinado\". Se ela não puder ou não quiser vir, anote isso no campo visita.";
export const DIAS_DA_SEMANA = DIAS_SEM;

/* o que a Bia lê quando a resposta foi cortada no limite de tokens: não é da pessoa e não chega a ela */
/* o polimento apagou a primeira resposta inteira: sem isto nem a abertura saía, e a pessoa ficava sem nada */
export const PERGUNTA_INICIAL = "Qual carro chamou a sua atenção, ou que tipo de carro você procura?";
export const COBRAR_ENCAMINHAMENTO = "[aviso interno, não é mensagem da pessoa: a sua resposta acima não foi enviada. O convite com o endereço " +
  "já foi feito, então agora chame encaminhar_ao_vendedor com o resumo. A despedida que você escrever depois é a mensagem que a pessoa " +
  "recebe: se ela perguntou algo, responda nela, curta. Não fale deste aviso.]";
export const CORTADA = "[aviso interno, não é mensagem da pessoa: a sua resposta acima foi cortada por ficar longa demais e não foi enviada. Escreva de novo a resposta inteira, curta, de uma a três frases.]";
/* o que a Bia lê quando a mensagem se corrigiu no meio: não é da pessoa e não chega a ela */
export const REESCREVER = "[aviso interno, não é mensagem da pessoa: a sua mensagem acima se corrigiu no meio e não foi enviada. " +
  "Confira a ficha e escreva de novo a resposta inteira, já certa, sem corrigir a si mesma, sem reticências e sem citar carro que não está na ficha.]";

/* Toda chamada de ferramenta precisa de um tool_result na mensagem seguinte, senão a API devolve 400. No teste de 12/12/2026
   o Sonnet 5.5 fez duas chamadas na mesma resposta e só uma tinha resultado: a que sobrar recebe "já tratada". */
function completarResultados(chamadas: Anthropic.ToolUseBlock[], resultados: Anthropic.ToolResultBlockParam[]) {
  const feitos = new Set(resultados.map((r) => r.tool_use_id));
  return [...resultados, ...chamadas.filter((c) => !feitos.has(c.id)).map((c) => ({ type: "tool_result" as const, tool_use_id: c.id, content: "Chamada repetida nesta resposta: já foi tratada pela primeira." }))];
}

/* aoEncaminhar devolve null quando a conversa já não é do robô (o time ou o cron levaram): o turno para ali */
export async function rodarTurno(p: {
  cliente: Anthropic; modelo: string; sistema: string; messages: Anthropic.MessageParam[];
  /* esforço do raciocínio; sem ele, o padrão do modelo em ESFORCO */
  esforco?: "low" | "medium" | "high";
  aoEncaminhar: (e: Encaminhamento) => Promise<Resultado | null>;
  /* com ele, a Bia pode mandar fotos; devolve o que o modelo lê (fotos separadas, ou por que não) */
  aoPedirFotos?: (carro: string) => Promise<string> | string;
  /* devolve uma instrução quando o encaminhamento ainda não pode acontecer (o modelo recebe e segue a conversa) */
  validar?: (e: Encaminhamento) => string | null;
  /* confere o texto final; devolve a instrução para reescrever (uma vez por turno), ou null se o texto pode sair */
  conferir?: (texto: string) => string | null;
  /* depois do convite com o endereço: se o turno terminar sem encaminhamento, a Bia é cobrada uma vez e encaminha */
  cobrarEncaminhamento?: boolean;
}): Promise<Turno> {
  let recusas = 0;
  /* depois de uma recusa (ainda falta o convite), a próxima resposta sai sem a ferramenta: a Bia tem de responder a pessoa.
     Sem isso ela chamava de novo, passava ao consultor e só se despedia, sem responder o carro (cliente que manda tudo
     no primeiro áudio, 23/11/2026). O encaminhamento fica para a próxima mensagem ou para o prazo de 15 minutos. */
  let soTexto = false;
  let reescreveu = false;
  let cobrou = false;
  const t: Turno = { textos: [], custo: 0, fotos: 0, encaminhado: null, encaminhamento: null, interrompido: false };
  const ferramentas = p.aoPedirFotos ? [ENCAMINHAR, ENVIAR_FOTOS] : [ENCAMINHAR];
  for (let volta = 0; volta < 4; volta++) {
    const resp = await p.cliente.messages.create({
      model: p.modelo,
      max_tokens: 2048,
      /* triagem de roteiro fechado: esforço baixo responde rápido e custa menos. Haiku 4.5 não aceita effort. */
      ...(p.modelo.startsWith("claude-haiku") ? {} : { output_config: { effort: p.esforco ?? ESFORCO[p.modelo] ?? "low" } }),
      system: [{ type: "text", text: p.sistema, cache_control: { type: "ephemeral", ttl: "1h" } }],
      tools: ferramentas,
      ...(soTexto ? { tool_choice: { type: "none" as const } } : {}),
      messages: p.messages,
    });
    t.custo += custoDaResposta(resp.model ?? p.modelo, resp.usage);
    if (resp.stop_reason === "refusal") throw new Error("resposta recusada pelo modelo");

    for (const b of resp.content) if (b.type === "text" && b.text.trim()) t.textos.push(b.text.trim());
    const chamadas = resp.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    if (resp.stop_reason !== "tool_use" || !chamadas.length) {
      /* a Bia se corrigiu no meio da mensagem ("o G6 2017 vermelho... Na verdade esse é o Gol 2022"): a mensagem não sai,
         e ela escreve de novo, já certa (quatro casos de 17 a 24/11/2026). Uma vez só por turno. */
      const final = t.textos.join("\n");
      /* resposta cortada no limite de tokens (raro: pensamento longo): não sai pela metade, ela escreve de novo, curta */
      const cortada = resp.stop_reason === "max_tokens";
      const instrucao = reescreveu || (!final && !cortada) ? null : cortada ? CORTADA : seCorrigiu(final) ? REESCREVER : p.conferir?.(final) ?? null;
      if (instrucao) {
        reescreveu = true;
        soTexto = true;
        const ditos = resp.content.filter((b) => b.type === "text" && b.text.trim());
        p.messages.push({ role: "assistant", content: ditos.length ? ditos : [{ type: "text", text: "(resposta cortada)" }] });
        p.messages.push({ role: "user", content: [{ type: "text", text: instrucao }] });
        t.textos.length = 0;
        continue;
      }
      /* o convite já saiu e a pessoa respondeu ("obrigado", "ok", "me avisa se entrar"), mas a Bia seguiu conversando:
         nas conversas reais o lead só chegava ao consultor pelo prazo de 15 minutos, ou nunca (13/12/2026) */
      if (p.cobrarEncaminhamento && !cobrou && !t.encaminhado && final) {
        cobrou = true;
        soTexto = false;
        p.messages.push({ role: "assistant", content: resp.content.filter((b) => b.type === "text" && b.text.trim()) });
        p.messages.push({ role: "user", content: [{ type: "text", text: COBRAR_ENCAMINHAMENTO }] });
        t.textos.length = 0;
        continue;
      }
      break;
    }
    /* fotos: separadas agora, enviadas pela função antes do texto. O que veio antes da chamada era preâmbulo ("vou te mandar") */
    const deFotos: Anthropic.ToolResultBlockParam[] = [];
    for (const c of chamadas.filter((c) => c.name === ENVIAR_FOTOS.name)) {
      const texto = p.aoPedirFotos ? await p.aoPedirFotos(String((c.input as { carro?: string }).carro ?? "")) : "Envio de fotos indisponível.";
      t.fotos++;
      deFotos.push({ type: "tool_result", tool_use_id: c.id, content: texto });
    }
    const chamada = chamadas.find((c) => c.name === ENCAMINHAR.name);
    if (!chamada) {
      p.messages.push({ role: "assistant", content: resp.content.filter((b) => b.type !== "text") });
      p.messages.push({ role: "user", content: completarResultados(chamadas, deFotos) });
      t.textos.length = 0;
      continue;
    }

    const e = chamada.input as Encaminhamento;
    const objecao = recusas === 0 ? p.validar?.(e) ?? null : null;
    if (objecao) {
      recusas++;
      soTexto = true;
      /* o texto da tentativa recusada não chega à pessoa: sai também do histórico, senão a Bia acha que já respondeu
         (o preço do carro) e manda só o convite */
      p.messages.push({ role: "assistant", content: resp.content.filter((b) => b.type !== "text") });
      p.messages.push({ role: "user", content: completarResultados(chamadas, [...deFotos, { type: "tool_result", tool_use_id: chamada.id, is_error: true, content: objecao }]) });
      t.textos.length = 0;
      continue;
    }
    const resultado = await p.aoEncaminhar(e);
    if (!resultado) { t.interrompido = true; return t; }
    t.encaminhado = resultado; t.encaminhamento = e;
    p.messages.push({ role: "assistant", content: resp.content });
    p.messages.push({ role: "user", content: completarResultados(chamadas, [...deFotos, { type: "tool_result", tool_use_id: chamada.id, is_error: !resultado.ok, content: resultadoParaModelo(resultado) }]) });
    t.textos.length = 0; // o que veio antes da chamada era preâmbulo; vale a despedida
  }
  return t;
}

/* Abertura da primeira resposta, em texto fixo (pa_lojas.aviso_inicial manda, se existir). Tom de consultoria, com o nome da
   assistente, sem falar em robô ou assistente virtual (Kauan, 07/10/2026), e diz que dá para pedir um consultor. Enxugada
   em 21/10/2026 depois do primeiro teste real: saiu a frase dos dados, que pesava no primeiro balão. Cumprimento pela hora de São Paulo e pelo primeiro nome do perfil, se parecer nome.
   Atenção: o item 8.5 do contrato pede dizer na primeira mensagem que a conversa é automatizada; o Kauan decidiu tirar. */
/* curta: o primeiro contato já foi para uma pessoa (pós-venda, documento, pediu alguém do time). "Encontrar o carro ideal"
   para quem já comprou soa errado (primeiro atendimento real, 23/10/2026: cliente perguntando de boleto e documento). */
/* primeiro nome do perfil, se parecer nome de gente; senão "" */
export function nomeDeGente(nomeDoLead?: string | null) {
  const primeiro = (nomeDoLead ?? "").trim().split(/\s+/)[0] ?? "";
  /* perfil com número ou com cara de empresa ("AUTO PEÇAS 123", "Loja do Zé") não vira nome de gente */
  const empresa = /\d|\b(deus|jesus|cristo|senhor|f[ée]|gratid[aã]o|amor|vida|minha|meu|fam[ií]lia|ltda|me|eireli|auto|autos|pe[cç]as|ve[ií]culos|loja|motors?|multimarcas|oficial|store|com[eé]rcio|servi[cç]os|distribuidora)\b/i.test(nomeDoLead ?? "");
  /* "JRS", "GL": iniciais em maiúscula não são nome de gente */
  return !empresa && /^[A-Za-zÀ-ÿ]{2,15}$/.test(primeiro) && !/^[A-ZÀ-Ý]{2,3}$/.test(primeiro) ? primeiro[0].toUpperCase() + primeiro.slice(1).toLowerCase() : "";
}

export function abertura(p: { loja: string; assistente?: string | null; nomeDoLead?: string | null; quando?: Date; curta?: boolean }) {
  const hora = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", hour: "2-digit", hourCycle: "h23" }).format(p.quando ?? new Date()));
  const saudacao = hora < 12 ? "Bom dia" : hora < 18 ? "Boa tarde" : "Boa noite";
  const nome = nomeDeGente(p.nomeDoLead);
  const quem = p.assistente ? `Sou a ${p.assistente}, assistente da ${p.loja}` : `Sou a assistente da ${p.loja}`;
  if (p.curta) return `${saudacao}${nome ? `, ${nome}` : ""}! ${quem}.`;
  return `${saudacao}${nome ? `, ${nome}` : ""}! ${quem}, e vou iniciar o seu atendimento para encontrar o carro ideal para você. ` +
    "Se preferir falar direto com um consultor, é só me avisar.";
}

/* A abertura já cumprimenta e apresenta a assistente. Se o modelo cumprimentar ou se apresentar de novo, sai:
   o cliente leria "boa tarde" e a apresentação duas vezes. A apresentação fica quando o cliente perguntou se é robô. */
export function semAvisoRepetido(texto: string, mensagemDoLead: string) {
  /* cumprimento solto no começo ("Boa tarde, Gustavo!", "Oi!") sai sempre: a abertura já cumprimentou */
  const semOi = texto.replace(/^\s*(oi|ol[aá]|bom dia|boa tarde|boa noite)\b[^.!?\n]{0,30}[!.]\s*/i, "").trim();
  texto = semOi.length >= 12 ? semOi[0].toUpperCase() + semOi.slice(1) : texto;
  /* marcações do sistema ("[a pessoa mandou um áudio…]") não contam como pergunta do cliente */
  if (/rob[oô]|autom[aá]tic|virtual|pessoa|humano|atendente|quem (é|e) voc/i.test(mensagemDoLead.replace(/\[[^\]]*\]/g, ""))) return texto;
  /* "Sou a Bia, assistente da loja" de novo: a frase sai */
  texto = texto.split(/(?<=[.!?])\s+/).filter((f) => !/assistente (virtual )?d[ae]|assistente virtual|^(eu )?sou (a|o) [A-ZÀ-Ú]\p{L}+[,.!]|^aqui (é|e) (a|o) [A-ZÀ-Ú]\p{L}+[,.!]|^me chamo /u.test(f)).join(" ") || texto;
  /* tira só o trecho em que ele se anuncia; a frase some inteira apenas se não sobrar conteúdo */
  const trecho = /(,\s*)?((este|esse|aqui)\s+)?(é\s+)?(?<![\p{L}])(o\s+)?atendimento\s+(é\s+)?autom[aá]tico(\s+da\s+(?:(?!\s+e\s+)[^,.!?])*)?(\s+e\s+|\s*,\s*|\s*[.!]\s*)?/iu;
  const frases = texto.split(/(?<=[.!?])\s+/).map((f) => {
    /* o robô comentando o aviso ("Esse aviso aqui é automático, já te explico"): sai, ou fica só o que vem depois dos dois-pontos */
    if (/\baviso\b/i.test(f)) {
      const depois = f.includes(":") ? f.slice(f.indexOf(":") + 1).trim() : "";
      return depois.length < 12 ? "" : depois[0].toUpperCase() + depois.slice(1);
    }
    if (!trecho.test(f)) return f;
    /* "Oi! Esse é o atendimento automático, e infelizmente..." não pode virar "E infelizmente..." */
    const resto = f.replace(trecho, " ").replace(/^\W+/, "").replace(/^(e|por isso|ent[aã]o|mas)\s+/i, "").replace(/\s{2,}/g, " ").trim();
    return resto.length < 12 ? "" : resto[0].toUpperCase() + resto.slice(1);
  }).filter(Boolean);
  return (frases.length ? frases.join(" ") : texto).trim();
}

/* regra da casa: nunca travessão. Hífen ou travessão soltos entre espaços viram vírgula */
export const semTravessao = (t: string) => t.replace(/\s+[—–-]\s+/g, ", ");

/* ===== memória da conversa: o código lê o histórico e diz ao robô o que já foi feito, para ele não repetir ===== */
const TEMAS: Record<string, { pergunta: RegExp; resposta: RegExp; nome: string }> = {
  troca: { pergunta: /troca/i, resposta: /troca|tenho um|tenho uma|n[aã]o tenho|meu carro|minha moto|\b(19|20)\d{2}\b/i, nome: "carro na troca" },
  pagamento: { pergunta: /[àa] vista|financ|cart[aã]o|pagar|pagamento/i, resposta: /[àa] vista|financ|cart[aã]o|entrada|parcel/i, nome: "forma de pagamento" },
  visita: { pergunta: /passar na loja|de perto|visita|vir at[ée] a loja/i, resposta: /passo|passar|vou a[ií]|amanh[aã]|hoje|s[aá]bado|semana|n[aã]o (posso|consigo)/i, nome: "visita à loja" },
};
type Msg = { autor: string; texto: string };

/* A pessoa já respondeu a este tema? O ano solto ("Gol 2012") só conta como carro da troca se veio logo depois da pergunta
   da troca e não é pergunta sobre o carro da loja: "Vc tem 2014 ou 16", "Qual valor do gol 2012" e "Qual km do gol 2017?"
   contavam como troca respondida, a nota de não repetir sumia e a Bia perguntava da troca de novo (juiz de 22/12/2026). */
const falaLimpa = (t: string) => t.replace(/\[[aá]udio do cliente:\s*([^\]]*)\]/gi, " $1 ").replace(/\[[^\]]*\]/g, " ").replace(/\S*\/\S*/g, "");
export function respondeuTema(chave: string, historico: Msg[]) {
  const tema = TEMAS[chave];
  return historico.some((m, i) => {
    if (m.autor !== "lead") return false;
    const t = falaLimpa(m.texto);
    if (!tema.resposta.test(t)) return false;
    if (chave !== "troca" || /troca|tenho|n[aã]o tenho|meu carro|minha moto/i.test(t)) return true;
    const antes = historico.slice(0, i).reverse().find((x) => x.autor === "robo")?.texto ?? "";
    return (antes.match(/[^.!?]*\?/g) ?? []).some((q) => tema.pergunta.test(q)) && !/\?|\b(tem|t[eê]m|valor|pre[cç]o|quanto|km)\b/i.test(t);
  });
}

export function notasDaConversa(historico: Msg[], endereco: string | null, primeiroNome: string | null): string[] {
  const notas: string[] = [];
  const robo = historico.filter((m) => m.autor === "robo");
  const lead = historico.filter((m) => m.autor === "lead");
  /* sem marcações do sistema e sem link de anúncio, onde o "2017-2017" parecia o ano do carro da troca */
  const falasDoLead = lead.map((m) => m.texto.replace(/\[[^\]]*\]/g, "").replace(/\S*\/\S*/g, "")).join(" \n ");
  for (const [chave, tema] of Object.entries(TEMAS)) {
    const disse = lead.map((m) => m.texto).find((t) => tema.resposta.test(t) && (chave !== "troca" || /troca|tenho|n[aã]o tenho/i.test(t)));
    if (disse) { notas.push(`A pessoa já falou de ${tema.nome}: "${disse.slice(0, 80)}". Use isso e não pergunte de novo.`); continue; }
    const pergunta = (t: string) => (t.match(/[^.!?]*\?/g) ?? []).some((q) => tema.pergunta.test(q));
    /* "N", "não", "sim" logo depois da pergunta é resposta: a Bia lia "N" como mensagem cortada e perguntava de novo (22/12/2026) */
    const curta = historico.findIndex((m, i) => m.autor === "lead" && i > 0 && historico[i - 1].autor === "robo" && pergunta(historico[i - 1].texto) &&
      /^\s*(n|n[aã]o|nao tenho|n[aã]o tenho|nenhum[a]?|sim|s|tenho)\s*[.!]*\s*$/i.test(m.texto));
    if (curta >= 0) { notas.push(`A pessoa já respondeu sobre ${tema.nome}: "${historico[curta].texto.trim()}" (resposta à sua pergunta). Use isso e não pergunte de novo.`); continue; }
    if (respondeuTema(chave, historico)) continue;
    /* já perguntou duas vezes sem resposta: a triagem não insiste mais (troca perguntada 3 a 5 vezes, juiz de 22/12/2026) */
    if (robo.filter((m) => pergunta(m.texto)).length >= 2) { notas.push(`Você já perguntou sobre ${tema.nome} duas vezes e a pessoa não respondeu. Não pergunte mais nesta conversa; o consultor descobre.`); continue; }
    /* perguntou nas duas últimas mensagens e a resposta não veio: não insistir agora */
    if (robo.slice(-2).some((m) => pergunta(m.texto))) notas.push(`Você já perguntou sobre ${tema.nome} e a pessoa não respondeu. Não pergunte de novo agora; responda o que ela perguntou.`);
  }
  const rua = (endereco ?? "").split(",")[0];
  if (rua && robo.some((m) => m.texto.includes(rua))) notas.push("O endereço já foi enviado nesta conversa. Não mande de novo, a não ser que a pessoa peça.");
  const ultima = robo[robo.length - 1]?.texto ?? "";
  if (primeiroNome && new RegExp(`\\b${primeiroNome}\\b`, "i").test(ultima)) notas.push(`Você usou o nome ${primeiroNome} na mensagem anterior. Não use nesta.`);
  return notas;
}

/* o convite com o endereço já saiu e a pessoa escreveu de novo: é a hora de passar ao consultor. Sem esta nota a Bia
   respondia "obrigado" e "ok" com mais conversa (ou insistia na triagem) e o lead só chegava ao consultor pelo prazo de
   15 minutos, ou nunca: 9 dos 100 casos reais avaliados em 13/12/2026 (Juiz Opus, nao_encaminhou alta) */
export function notaDepoisDoConvite(historico: Msg[], endereco: string | null) {
  const rua = (endereco ?? "").split(",")[0];
  if (!rua) return null;
  const i = historico.findIndex((m) => m.autor === "robo" && m.texto.includes(rua));
  if (i < 0 || !historico.slice(i + 1).some((m) => m.autor === "lead")) return null;
  return "Você já fez o convite com o endereço e a pessoa respondeu. Nesta resposta, chame encaminhar_ao_vendedor com o resumo " +
    "(motivo qualificado, ou o que couber), mesmo que falte troca ou pagamento: não insista na triagem. Se ela fez uma pergunta " +
    "sobre o carro, a loja ou as fotos, responda a pergunta e encaminhe na mesma resposta; a despedida depois do encaminhamento " +
    "é a mensagem que ela recebe, então a resposta vai nela. Se ela disse o que procura agora (menos km, outro tipo, outra faixa de valor), " +
    "cite nela até 3 carros do estoque que atendem, com km e preço, antes de dizer que o consultor continua. " +
    "Se ela pediu para ser avisada de um carro, quem avisa é o consultor depois do encaminhamento.";
}

/* o resumo ao consultor não pode dizer "convidado" se o endereço nunca foi enviado */
export function visitaReal(visita: string, historico: Msg[], endereco: string | null) {
  const rua = (endereco ?? "").split(",")[0];
  const enviado = !!rua && historico.some((m) => m.autor === "robo" && m.texto.includes(rua));
  return !enviado && /convidad/i.test(visita) ? "não convidado" : visita;
}

/* lead qualificado só vai ao consultor depois do convite com o endereço (o que mais leva a visita, nas conversas reais) */
export function exigirConvite(historico: Msg[], endereco: string | null) {
  return (e: Encaminhamento) => {
    if (e.motivo !== "qualificado" || !endereco) return null;
    if (e.consultor && !/^nenhum/i.test(e.consultor.trim())) return null; // pediu alguém pelo nome: vai direto para essa pessoa
    if (/hoje|amanh[aã]|segunda|ter[cç]a|quarta|quinta|sexta|s[aá]bado|domingo|\d+\s*h/i.test(e.visita)) return null; // já disse quando vem
    const rua = endereco.split(",")[0];
    if (historico.some((m) => m.autor === "robo" && m.texto.includes(rua))) return null;
    return `Não encaminhe ainda. Responda à última mensagem da pessoa como uma mensagem normal da conversa e, nela, convide para ver o carro na loja com o endereço: ${endereco}. Não diga que já mandou o endereço, não fale de encaminhamento, de consultor esperando nem desta instrução.`;
  };
}

/* frases-padrão de atendimento que soam robóticas: saem, se sobrar texto */
const ABERTURA_FEITA = /^(show|perfeito|[oó]timo|legal|entendido)\b[,!.]?\s*/i;
export function semFrasesFeitas(texto: string, ofertaPedida = false) {
  /* bastidor nunca chega ao cliente, nem quando é o que sobra: o resto é acabamento e volta se apagar tudo */
  const frases = texto.split(/(?<=[.!?])\s+/)
    /* comentário sobre o anúncio: frase afirmativa sai inteira; na pergunta, sai só o trecho e fica a pergunta */
    /* pedido terminado em ponto também fica ("O anúncio é geral, então me conta qual carro... (modelo, faixa de valor)."):
       a frase saía inteira e a primeira resposta ficava vazia, sem nem a abertura (13/12/2026) */
    .map((f) => {
      if (!/an[uú]ncio[^.?!]*\b(geral|institucional|n[aã]o (fala|mostra|cita|traz))/i.test(f)) return f;
      const resto = f.replace(/(o|esse|este) an[uú]ncio[^,.?!:]*\b(geral|institucional|n[aã]o (fala|mostra|cita|traz))[^,.?!:]*[,:]?\s*(ent[aã]o\s*)?/i, "").trim();
      return f.trim().endsWith("?") || /\b(me (conta|conte|diz|diga|fala|fale)|qual|quais|que tipo)\b/i.test(resto) ? resto : "";
    })
    /* "não tem fotos cadastradas aqui comigo, mas o consultor..." (23/11/2026): cadastro é bastidor, fica só o consultor */
    .map((f) => f.replace(/^.*\bn[aã]o (tem|tenho|temos) (as )?(fotos?|imagens?)( dele| dela| desse| dessa)?( cadastrad[ao]s?)?( aqui( comigo)?)?[^,.!?]*,?\s*(mas\s+)?/i, "")
      .replace(/\b(mandar|enviar) (as |mais )?imagens\b/i, "$1 as fotos"))
    .map((f) => f ? f[0].toUpperCase() + f.slice(1) : f)
    .filter((f) => !/^\W*$/.test(f) && !/antes de encaminhar|aguardar a resposta d|vou aguardar|instru[cç][aã]o|encaminhamento|^j[aá] (te )?aviso antes/i.test(f));
  const limpas = frases.filter((f) => !/posso (te )?ajudar (com|em) (mais|outr)|qualquer coisa,? (estou|t[ôo]) por aqui|em que (mais )?posso ajudar/i.test(f))
    /* fechamento de formulário ("Quer saber mais algum detalhe dele?"): a conversa anda sozinha, sem oferta genérica */
    .filter((f) => !/^(voc[eê] )?(quer|gostaria de|deseja) (saber mais|mais detalhes)\b[^?]*\?$|^quer que eu (te )?(fale|conte|passe) mais\b[^?]*\?$|^ficou (com )?alguma d[uú]vida\?$|^(tem|teria) mais alguma (d[uú]vida|pergunta)\b[^?]*\?$/i.test(f.trim()))
    /* pedir licença para passar ao consultor: o roteiro manda passar, não perguntar */
    /* exceção: perguntada se é robô, a Bia oferece o consultor, e a oferta não pode sumir */
    .filter((f) => ofertaPedida || !/quer que eu (j[aá] )?(te )?(encaminhe|passe|coloque)|prefere que eu (te )?(encaminhe|passe|coloque)|posso (j[aá] )?te (colocar em contato|passar para|passar pr[oa])/i.test(f))
    .filter((f) => !/^at[ée] j[aá]!?$/i.test(f.trim()))
    /* convite de loja com cara de balcão de bairro */
    .map((f) => f.replace(/,?\s*[ée] s[óo] (aparecer|passar) (por l[aá]|aqui|na loja)/i, ""))
    .map((f) => f.replace(/,\s*show([.!])$/i, "$1"))
    /* opinião sobre o modelo que não está na ficha */
    .map((f) => f.replace(/,?\s*mas [^.?!]*\b(costuma|geralmente|normalmente)\b[^.?!]*/i, ""))
    /* opinião ("costuma vir com ar", "à vista costuma facilitar a negociação"): a segunda soa promessa de desconto */
    .filter((f) => !/\b(costumam?|geralmente|normalmente)\b|^pagando [àa] vista\b|[àa] vista (fica|facilita|ajuda)/i.test(f))
    .map((f) => f.replace(/\b(que tal|pode|s[óo]) aparecer\b/gi, "$1 vir"))
    /* oferta genérica no fim da frase ("..., se quiser saber mais alguma coisa sobre ele é só falar") */
    .map((f) => f.replace(/,?\s*se (quiser|precisar)[^.?!]*\b(saber mais|mais detalhes|mais alguma coisa)\b[^.?!]*/i, "").replace(/^\s*[.!?]$/, ""))
    /* promessa que a Bia não cumpre ("seu número já está salvo aqui comigo", 25/10/2026) */
    .filter((f) => !/(seu n[uú]mero|seu contato|te) (j[aá] )?(est[aá] |fica |foi )?(salv|anotad[oa] (aqui )?comigo)|salvei (seu|o seu|teu)/i.test(f))
    /* "ficha" é a palavra de bastidor; para o cliente a informação simplesmente está ou não está com a Bia */
    .map((f) => f.replace(/n[aã]o (est[aá]|consta|aparece) na (minha |nossa )?ficha/gi, "eu não tenho aqui")
      /* "Na nossa ficha não temos informação sobre procedência ou leilão" (28/10): procedência e leilão são só do consultor */
      .replace(/^na (minha |nossa )?ficha,?\s*n[aã]o (temos|tenho) informa[cç][aã]o sobre [^.?!]*(proced[eê]ncia|leil[aã]o|laudo|sinistro)[^.?!]*[.!]?$/i, "")
      .replace(/est[aá] certo na (minha )?ficha/gi, "posso confirmar").replace(/\s+(aqui )?(na (minha |nossa )?|n(ess|est)a )ficha\b/gi, ""))
    /* "Ele tem carro na troca?" falando com a própria pessoa (visto em lead real, 23/10/2026) */
    .map((f) => /\?$/.test(f.trim()) && /troca|pagar|financ|vista/i.test(f) ? f.replace(/^Ele (tem|pensa|prefere|quer|vai)\b/, "Você $1") : f)
    /* "Perfeito, Carla." sozinho cai; "Show, Marcos, já anotei" vira "Marcos, já anotei" */
    .map((f, i) => {
      if (i > 0 || !ABERTURA_FEITA.test(f)) return f;
      const resto = f.replace(ABERTURA_FEITA, "").trim();
      if (!resto || /^[\p{L}]+(\s[\p{L}]+){0,2}[.!]?$/u.test(resto)) return ""; // sobrou só o nome da pessoa
      return resto[0].toUpperCase() + resto.slice(1);
    })
    .filter(Boolean);
  const final = (limpas.length ? limpas : frases).join(" ").trim();
  /* sobrou só pontuação (o "?" que chegou sozinho a um cliente em 24/10/2026): volta o texto original */
  return /\p{L}/u.test(final) ? final : frases.join(" ").trim();
}

/* "um consultor pode continuar por aqui" num turno em que ninguém foi chamado é promessa que não acontece */
export function semPromessaAntesDaHora(texto: string, encaminhado: boolean) {
  if (encaminhado) return texto;
  const frases = texto.split(/(?<=[.!?])\s+/);
  const limpas = frases.filter((f) => !/\bconsultor\b.{0,25}\b(pode continuar|continua (com voc[eê]|por aqui|a conversa|aqui))/i.test(f));
  return (limpas.length ? limpas : frases).join(" ").trim();
}

/* pergunta da triagem feita na mensagem anterior e ainda sem resposta não volta na mensagem seguinte */
export function semPerguntaRepetida(texto: string, historico: Msg[]) {
  const anterior = [...historico].reverse().find((m) => m.autor === "robo")?.texto ?? "";
  const pendentes = Object.entries(TEMAS).filter(([chave, t]) =>
    (anterior.match(/[^.!?]*\?/g) ?? []).some((q) => t.pergunta.test(q)) && !respondeuTema(chave, historico)).map(([, t]) => t);
  if (!pendentes.length) return texto;
  const frases = texto.split(/(?<=[.!?])\s+/);
  const limpas = frases.filter((f) => !(f.trim().endsWith("?") && pendentes.some((t) => t.pergunta.test(f))));
  return (limpas.length ? limpas : frases).join(" ").trim();
}

/* Uma pergunta por mensagem (regra do prompt, quebrada em 6 de 56 mensagens no simulador de 22/12/2026, como "Algum deles
   chamou sua atenção? Você tem carro na troca?"). Com duas ou mais perguntas, sai a da triagem (troca, pagamento), que fica
   para a mensagem seguinte; se todas forem da triagem, fica só a primeira. */
export function umaPerguntaSo(texto: string) {
  const frases = texto.split(/(?<=[.!?])\s+/);
  const ePergunta = (f: string) => f.trim().endsWith("?");
  if (frases.filter(ePergunta).length < 2) return texto;
  const daTriagem = (f: string) => [TEMAS.troca, TEMAS.pagamento].some((t) => t.pergunta.test(f));
  const outras = frases.filter((f) => ePergunta(f) && !daTriagem(f));
  let primeira = true;
  const limpas = frases.filter((f) => {
    if (!ePergunta(f) || !daTriagem(f)) return true;
    if (outras.length) return false;
    const fica = primeira; primeira = false; return fica;
  });
  return limpas.join(" ").trim();
}

/* Robô, inteligência artificial, assistente virtual ou atendimento automático só aparecem se o cliente perguntou
   (Kauan, 07/10/2026). Perguntado de verdade, a assistente não nega: confirma que a triagem é automática e oferece o consultor. */
const PERGUNTOU_SE_E_ROBO = /rob[oô]|\bbot\b|autom[aá]tic|virtual|intelig[eê]ncia artificial|\bia\b|chatgpt|pessoa de verdade|humano|gente de verdade|quem (é|e|ta|tá) (voc|falando)/i;
export function semMencaoDeRobo(texto: string, historico: Msg[]) {
  const ultimaDoLead = [...historico].reverse().find((m) => m.autor === "lead")?.texto ?? "";
  if (PERGUNTOU_SE_E_ROBO.test(ultimaDoLead.replace(/\[[^\]]*\]/g, ""))) return texto;
  const frases = texto.split(/(?<=[.!?])\s+/);
  /* fronteira com \p{L}: o \b do JavaScript não enxerga "ô" como letra e deixava "robô" passar.
     "Automático" só conta falando do atendimento: "Spin automática" é o câmbio (cortava a frase do carro, 23/10/2026).
     O "é/e" solto saiu em 13/12/2026: "e câmbio automático" casava e a frase do carro automático sumia (Strada do anúncio
     das picapes, 4 de 100 conversas); "isso é automático" e "aqui é automático" continuam saindo. */
  const limpas = frases.filter((f) => !/(?<!\p{L})rob[oô](?!\p{L})|intelig[eê]ncia artificial|(?<!\p{L})IA(?!\p{L})|assistente virtual|([Aa]tendimento|[Tt]riagem|[Rr]esposta|[Mm]ensagem|forma|[Ss]ou|[Ii]sso [ée]|[Aa]qui [ée]|feit[oa])\s+(?!c[aâ]mbio\s)(\p{L}+\s+)?autom[aá]tic[oa]|(?<!\p{L})sistema(?!\p{L})/u.test(f));
  return (limpas.length ? limpas : frases).join(" ").trim();
}

/* Cor só quando o cliente falou de cor (regra do prompt que o modelo furou no primeiro teste real, 21/10/2026:
   "BMW 320i 2015, preta, com 143 mil km" sem ninguém perguntar). */
const COR_SOLTA = "pret[oa]|branc[oa]|prata|cinza|vermelh[oa]|azul|verde|amarel[oa]|marrom|bege|dourad[oa]|vinho|grafite|laranja";
export function semCorNaoPedida(texto: string, historico: Msg[]) {
  const doLead = historico.filter((m) => m.autor === "lead").map((m) => m.texto).join(" ");
  if (/\bcor(es)?\b/i.test(doLead) || new RegExp(`(?<!\\p{L})(${COR_SOLTA})s?(?!\\p{L})`, "iu").test(doLead)) return texto;
  const cor = `(?:na |de )?(?:cor )?(?:${COR_SOLTA})s?`;
  const limpo = texto
    .replace(new RegExp(`,\\s*${cor}\\s*,\\s*e\\s+`, "giu"), " e ")                        // "rodados, preto, e sai por" -> "rodados e sai por"
    .replace(new RegExp(`(?:,|\\s+e)\\s+(?:(?:é|está)\\s+)?${cor}(?=\\s*[,.;!?])`, "giu"), "")  // ", preta," / "e é na cor preta."
    .replace(new RegExp(`\\s+(?:na|de) cor (?:${COR_SOLTA})s?(?!\\p{L})`, "giu"), "")
    .split(/(?<=[.!?])\s+/).filter((f) => !new RegExp(`^(?:ele|ela) (?:é|está) ${cor}[.!]$`, "iu").test(f)).join(" ").trim();
  return limpo || texto;
}

/* nome da pessoa no máximo uma vez a cada três mensagens: "Dá sim, Kauan" em toda resposta soa script */
/* abertura curta quando o primeiro turno já passou a conversa para uma pessoa sem triagem */
export const aberturaCurta = (motivo?: string | null) => motivo === "fora_do_escopo" || motivo === "pediu_pessoa";

/* "VITOR" ou "vitor" no perfil vira "Vitor", que é como a Bia escreve */
const nomeProprio = (nome?: string | null) => {
  const n = (nome ?? "").trim().split(/\s+/)[0].replace(/[^\p{L}]/gu, "");
  if (/^\p{Lu}{2,3}$/u.test(n)) return ""; // iniciais
  if (/^(deus|jesus|cristo|senhor|amor|vida|minha|meu)$/i.test(n)) return "";
  return n ? n[0].toUpperCase() + n.slice(1).toLowerCase() : "";
};

export function semNomeRepetido(texto: string, historico: Msg[], nome?: string | null) {
  const n = nomeProprio(nome);
  if (n.length < 2) return texto;
  const recentes = historico.filter((m) => m.autor === "robo").slice(-2).map((m) => m.texto).join(" ");
  if (!new RegExp(`(?<!\\p{L})${n}(?!\\p{L})`, "iu").test(recentes)) return texto;
  return semONome(texto, n);
}

/* tira o nome da pessoa usado como vocativo (", Pedro." / "Pedro, ..."); a primeira resposta usa direto, porque a
   abertura logo acima já chamou pelo nome. Antes ficava no index.ts com uma barra a mais e nunca casava (23/10/2026). */
export function semONome(texto: string, nome?: string | null) {
  const n = nomeProprio(nome);
  if (n.length < 2) return texto;
  const t = texto.replace(new RegExp(`,\\s*${n}(?:\\s+\\p{Lu}\\p{L}+)?(?=[,.!?:])`, "gu"), "").replace(new RegExp(`^${n}(?:\\s+\\p{Lu}\\p{L}+)?,\\s*`, "u"), "").trim();
  return t ? t[0].toUpperCase() + t.slice(1) : texto;
}

/* tudo o que passa pelo texto do robô antes de sair, igual no atendimento real e no simulador */
export const polir = (texto: string, historico: Msg[], encaminhado: boolean, nome?: string | null) => {
  /* link de fotos passa pelo polimento sem ser tocado (o hífen e o "?" do endereço não são pontuação da frase) */
  const links: string[] = [];
  texto = texto.replace(/https?:\/\/[^\s<>"]+/g, (u) => `⟦L${links.push(u.replace(/[.,;:!?)]+$/, "")) - 1}⟧`);
  const pronto = polirSemLinks(texto, historico, encaminhado, nome);
  /* o link vai numa linha só dele, e o texto que vinha depois começa na linha seguinte */
  return links.length ? pronto.replace(/\s*⟦L(\d+)⟧[ \t]*/g, (_, i) => `\n${links[Number(i)]}\n`).replace(/\n{3,}/g, "\n\n").trim() : pronto;
};

const polirSemLinks = (texto: string, historico: Msg[], encaminhado: boolean, nome?: string | null) => {
  const ultimaDoLead = [...historico].reverse().find((m) => m.autor === "lead")?.texto ?? "";
  const perguntouSeERobo = PERGUNTOU_SE_E_ROBO.test(ultimaDoLead.replace(/\[[^\]]*\]/g, ""));
  /* já houve resposta da Bia: "Boa tarde, Vitor!" de novo no começo sai (lead real, 23/10/2026) */
  if (historico.some((m) => m.autor === "robo")) {
    const semOi = texto.replace(/^\s*(oi|ol[aá]|bom dia|boa tarde|boa noite)\b[^.!?\n]{0,30}[!.]\s*/i, "").trim();
    if (semOi.length >= 12) texto = semOi[0].toUpperCase() + semOi.slice(1);
  }
  return semNomeRepetido(semCorNaoPedida(semMencaoDeRobo(umaPerguntaSo(semPerguntaRepetida(semPromessaAntesDaHora(
    semFrasesFeitas(semTravessao(texto), perguntouSeERobo), encaminhado), historico)), historico), historico), historico, nome);
};

/* Nenhum link sai para o cliente (Kauan, 24/11/2026): as fotos vão como imagem. Link que o modelo escrever sai do texto, e
   a frase que o apresentava vira "o consultor te manda". O rótulo "[8 fotos do ... enviadas]" do histórico também não sai.
   Exceção (13/12/2026): o site da loja cadastrado em pa_lojas.site, que a Bia manda quando pedem catálogo. */
const dominio = (u: string) => u.replace(/^(https?:\/\/)?(www\.)?/i, "").split(/[/?#]/)[0].toLowerCase();
export function semLinks(texto: string, site?: string | null) {
  let tirou = false;
  texto = texto.split("\n").filter((l) => !/^\s*\[[^\]]*\bfotos? do\b[^\]]*\]\s*$/i.test(l)).join("\n").trim();
  const t = texto.replace(/(https?:\/\/|www\.)[^\s<>"]+/gi, (u) => {
    if (site && dominio(u) === dominio(site)) return u;
    tirou = true; return "";
  });
  if (!tirou) return texto;
  const sem = t.split("\n").map((l) => l.trim()).filter(Boolean)
    .map((l) => /:\s*$/.test(l) && /foto/i.test(l) ? "As fotos dele o consultor te manda." : l).join("\n").trim();
  return sem || "As fotos dele o consultor te manda.";
}

/* despedida de reserva, quando o modelo encaminhou e não escreveu nada */
export const despedidaPadrao = (r: Resultado) => {
  const quem = r.nomeado && r.vendedor ? r.vendedor : "Um consultor";
  return r.fila
    ? `Anotei tudo. ${quem} continua a conversa com você ${r.onde ?? ondeContinua()}, assim que a loja abrir${r.abre ? `, ${r.abre}` : ""}.`
    : `Anotei tudo. ${quem} continua a conversa com você ${r.onde ?? ondeContinua()}, em instantes.`;
};
