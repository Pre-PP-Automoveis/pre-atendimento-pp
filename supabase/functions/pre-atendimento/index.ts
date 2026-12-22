// Edge Function: pre-atendimento
// Webhook da WhatsApp Cloud API. O lead escreve primeiro (o robô nunca inicia conversa, item 2.3 do contrato),
// a Claude responde com a ficha da loja, faz a triagem e passa ao vendedor da vez pelo rodízio.
// O número é compartilhado com o time (coexistência): robô pela API, vendedores pelo WhatsApp Business.
// Quando alguém escreve ao lead pelo aplicativo, chega o eco da Meta e o robô sai da conversa.
// Estado em pa_conversas e pa_mensagens; os dois carimbos (robô x primeira ação humana) ficam separados.
import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "npm:@supabase/supabase-js@2";
import { lerOrigem, type Referral } from "./origem.ts";
import { agoraSP, citaVendido, conferirAnuncio, contextoTurno, notaDeCor, notaDoAnuncio, notaDoTeto, type Loja, promptSistema, situacaoHorario, type Veiculo } from "./prompt.ts";
import { fechadoNoDia } from "./feriados.ts";
import { foneLegivel, passouDoRobo, pessoaPedida, proximoVendedor, venceuPrazo } from "./rodizio.ts";
import { assinaturaValida, enviarAvisoVendedor, enviarImagem, enviarTexto, marcarLida, subirFoto } from "./whatsapp.ts";
import { type AnexoFotos, BALDE_FOTOS, fotosJaEnviadas, type Lote, pedirFotos, rotuloFotos } from "./fotos.ts";
import { ligarLoja } from "./ligacao.ts";
import { PRECOS } from "./conversa.ts";
import { abertura, aberturaCurta, horariosDeVisita, MARCA_VISITA, mensagemDeVisita, nomeDeGente, notaVisitaProposta, podeProporVisita, reescreverVendido, notaDepoisDaPassagem, resumirParaConsultor, semONome, soConfirmacao, ondeContinua, despedidaPadrao, exigirConvite, notaDepoisDoConvite, PERGUNTA_INICIAL, notasDaConversa, polir, semAvisoRepetido, semLinks, visitaReal, type Encaminhamento, montarMensagens, type Resultado, rodarTurno } from "./conversa.ts";
import { simular } from "./simulador.ts";
import { eAVez, instantaneo } from "./vez.ts";
import { notaDeSaida, notasDoAssunto } from "./assuntos.ts";
import { chavePublica, enviarAvisos } from "./push.ts";
import { descreverFoto, servicoDeAudio, textoDaMidia, transcreverAudio } from "./midia.ts";
import { rotuloAudio, rotuloFoto } from "./rotulos.ts";
import { equipeDoPainel, painelAdmin, painelConsultor, painelGerente } from "./painel.ts";
import { BLOQUEIO_MIN, confereSenha, hashSenha, MAX_FALHAS, normalizaUsuario, novoToken, resumoDoToken, SESSAO_DIAS, senhaPadrao } from "./acesso.ts";

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
/* criado na primeira conversa: sem a chave gravada, o cron e a verificação da Meta continuam de pé */
let _anthropic: Anthropic | null = null;
/* 40 s por tentativa e 2 novas tentativas (429, 529, 5xx e rede, com espera crescente) cabem nos 150 s da função;
   sem isso o padrão do SDK espera até 10 min e a função cai antes da contingência mandar a mensagem ao lead */
const anthropic = () => (_anthropic ??= new Anthropic({ apiKey: Deno.env.get("ANTHROPIC_API_KEY"), timeout: 40_000, maxRetries: 2 }));
/* dois apps podem mandar aviso para cá: o da Moza (Tech Provider, em análise na Meta) e o app próprio da loja, criado na
   conta empresarial dela, que não precisa de análise porque só mexe no número da própria empresa (14/10/2026) */
const APP_SECRETS = [Deno.env.get("WHATSAPP_APP_SECRET"), Deno.env.get("PP_WHATSAPP_APP_SECRET")].filter((s): s is string => !!s);
const VERIFY_TOKEN = Deno.env.get("WHATSAPP_VERIFY_TOKEN") ?? "";
/* a página do cadastro mora no site da Moza e chama esta função pelo navegador */
/* o site responde em www (Vercel), mas o endereço sem www redireciona para lá: aceita os dois */
const ORIGENS_CADASTRO = ["https://www.mozabr.com.br", "https://mozabr.com.br",
  /* a página de conexão do app próprio da loja mora no painel dela */
  ...(Deno.env.get("PAINEL_ORIGENS") ?? "").split(",").map((o) => o.trim().replace(/\/$/, "")).filter(Boolean)];
const corsCadastro = (origem: string | null) => ({
  "Access-Control-Allow-Origin": origem && ORIGENS_CADASTRO.includes(origem) ? origem : ORIGENS_CADASTRO[0],
  "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "content-type", "Vary": "Origin",
});

/* o painel de leads é um projeto próprio de cada loja na Vercel, fora do site da Moza: o endereço vem do segredo
   PAINEL_ORIGENS (um ou mais, separados por vírgula) */
const ORIGENS_PAINEL = (Deno.env.get("PAINEL_ORIGENS") ?? "").split(",").map((o) => o.trim().replace(/\/$/, "")).filter(Boolean);
const corsPainel = (origem: string | null) => ({
  "Access-Control-Allow-Origin": origem && ORIGENS_PAINEL.includes(origem) ? origem : ORIGENS_PAINEL[0] ?? "null",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "content-type, authorization", "Vary": "Origin",
});

/* o lead costuma mandar três mensagens em sequência; o robô espera ele terminar e responde uma vez só */
const ESPERA_MS = 5_000;
/* sem mensagem nova por esse tempo, a próxima abre outro atendimento (e outro aviso do 8.5). Com vendedor já
   na conversa o prazo é maior: negociação de carro pode ficar dias parada e não deve voltar para o robô. */
const REABRE_MS = 7 * 24 * 3600 * 1000;
const REABRE_COM_HUMANO_MS = 30 * 24 * 3600 * 1000;
/* janela de 24 horas da Meta: depois dela, mensagem livre ao cliente não sai (só modelo aprovado). Margem de meia hora. */
const JANELA_MS = 23.5 * 3600 * 1000;
/* intervalo mínimo entre dois lembretes de "já está com o vendedor" para o mesmo lead */
const LEMBRETE_MS = 30 * 60 * 1000;

/* erro vai para o log da função e para pa_erros, agrupado: o admin vê no painel o que falhou, onde e quantas vezes */
async function registrarErro(onde: string, e: unknown, lojaId: string | null = null, conversaId: string | null = null) {
  const mensagem = String((e as Error)?.message ?? e);
  console.error(onde, conversaId ?? "", mensagem);
  try {
    await admin.rpc("pa_registra_erro", { p_loja: lojaId, p_onde: onde, p_conversa: conversaId, p_mensagem: mensagem });
  } catch (falha) { console.error("pa_erros", falha); }
}
const bater = (chave: string, detalhe: unknown = null) =>
  admin.from("pa_saude").upsert({ chave, em: new Date().toISOString(), detalhe }).then(() => {}, () => {});

/* no Brasil, o WhatsApp às vezes manda o celular sem o 9 da frente (551148779809 x 5511948779809): compara os dois */
/* o mesmo celular brasileiro com e sem o 9 da frente: o WhatsApp entrega um ou outro conforme a idade da conta */
const comESem9 = (n: string) => {
  const d = n.replace(/\D/g, "");
  const sem = d.replace(/^(55\d{2})9(\d{8})$/, "$1$2");
  const com = sem.replace(/^(55\d{2})(\d{8})$/, "$19$2");
  return [...new Set([d, sem, com])];
};
const mesmoCelular = (a: string, b: string) => {
  const sem9 = (n: string) => n.replace(/\D/g, "").replace(/^(55\d{2})9(\d{8})$/, "$1$2");
  return sem9(a) === sem9(b);
};

const primeiroNome = (s: string | null | undefined) => (s || "").trim().split(/\s+/)[0] || "";
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

// deno-lint-ignore no-explicit-any
type Linha = Record<string, any>;

/* ===== HTTP ===== */
Deno.serve(async (req) => {
  const url = new URL(req.url);
  /* verificação do webhook, feita uma vez no painel da Meta */
  /* painel de leads, com usuário e senha. ?painel=entrar | sair | senha; ?painel sozinho: GET lê, POST são ações do gerente.
     A sessão vai no cabeçalho Authorization, nunca na URL. */
  if (url.searchParams.get("painel") !== null) {
    const cabecalhos = { ...corsPainel(req.headers.get("origin")), "Content-Type": "application/json", "Cache-Control": "no-store" };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cabecalhos });
    const rota = url.searchParams.get("painel") ?? "";
    const sessao = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const corpo = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const r = await (
      rota === "entrar" ? entrarNoPainel(corpo)
      : rota === "sair" ? sairDoPainel(sessao, corpo)
      : rota === "push_chave" ? chavePublica().then((chave) => ({ status: 200, corpo: { chave } }))
      : rota === "push" ? guardarPush(sessao, corpo)
      : rota === "senha" ? trocarSenha(sessao, corpo)
      : rota === "conversa" ? lerConversa(sessao, url.searchParams.get("id") ?? "")
      : req.method === "POST" ? agirPainel(sessao, corpo)
      : lerPainel(sessao)
    ).catch((e) => ({ status: 500, corpo: { erro: String(e?.message ?? e) } }));
    return new Response(JSON.stringify(r.corpo), { status: r.status, headers: cabecalhos });
  }

  if (req.method === "GET") {
    const ok = !!VERIFY_TOKEN && url.searchParams.get("hub.mode") === "subscribe" && url.searchParams.get("hub.verify_token") === VERIFY_TOKEN;
    return ok ? new Response(url.searchParams.get("hub.challenge") ?? "") : new Response("forbidden", { status: 403 });
  }
  if (req.method === "OPTIONS" && url.searchParams.get("ligar") !== null) return new Response(null, { status: 204, headers: corsCadastro(req.headers.get("origin")) });
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });

  /* cadastro incorporado concluído na página www.mozabr.com.br/conectar-whatsapp: liga o número da loja */
  if (url.searchParams.get("ligar") !== null) {
    const pedido = await req.json().catch(() => ({}));
    const r = await ligarLoja(admin, pedido).catch((e) => ({ status: 500, corpo: { erro: String(e?.message ?? e) } }));
    return new Response(JSON.stringify(r.corpo), { status: r.status, headers: { ...corsCadastro(req.headers.get("origin")), "Content-Type": "application/json" } });
  }

  /* checagem de saúde para quem tem a chave de serviço do projeto: testa a chave da Anthropic numa chamada
     que não gasta token e diz quais segredos existem, sem mostrar valor nenhum */
  if (url.searchParams.get("saude") !== null) {
    /* a chave vale se consegue o que só a chave de serviço consegue: executar pa_confere_cron */
    const chave = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { error: negado } = chave
      ? await createClient(Deno.env.get("SUPABASE_URL")!, chave, { auth: { persistSession: false } }).rpc("pa_confere_cron", { segredo: "-" })
      : { error: true };
    if (negado) return new Response("forbidden", { status: 403 });
    let claude = "ok";
    try { await anthropic().models.retrieve("claude-sonnet-5-5"); } catch (e) { claude = e instanceof Anthropic.APIError ? `erro ${e.status}` : "chave ausente"; }
    const tem = (n: string) => !!Deno.env.get(n);
    return new Response(JSON.stringify({
      anthropic: claude,
      segredos: { ANTHROPIC_API_KEY: tem("ANTHROPIC_API_KEY"), META_APP_ID: tem("META_APP_ID"), WHATSAPP_APP_SECRET: tem("WHATSAPP_APP_SECRET"), WHATSAPP_VERIFY_TOKEN: tem("WHATSAPP_VERIFY_TOKEN"),
        PP_META_APP_ID: tem("PP_META_APP_ID"), PP_WHATSAPP_APP_SECRET: tem("PP_WHATSAPP_APP_SECRET") },
      audio: servicoDeAudio() ?? "sem chave de transcrição: áudio continua com o aviso para escrever",
    }), { headers: { "Content-Type": "application/json" } });
  }

  /* refaz o resumo do consultor das conversas passadas por tempo esgotado com o aviso genérico. Chave de serviço. */
  if (url.searchParams.get("resumir") !== null) {
    const chave = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { error: negado } = chave
      ? await createClient(Deno.env.get("SUPABASE_URL")!, chave, { auth: { persistSession: false } }).rpc("pa_confere_cron", { segredo: "-" })
      : { error: true };
    if (negado) return new Response("forbidden", { status: 403 });
    const { ids } = await req.json().catch(() => ({ ids: [] }));
    const feitos: Record<string, string> = {};
    for (const id of (ids ?? []) as string[]) {
      const { data: conversa } = await admin.from("pa_conversas").select("*").eq("id", id).single();
      if (!conversa || conversa.resumo?.motivo !== "tempo_esgotado") continue;
      const { data: loja } = await admin.from("pa_lojas").select("*").eq("id", conversa.loja_id).single();
      const resumo = await resumoDoTempoEsgotado(loja, conversa);
      await admin.from("pa_conversas").update({ resumo }).eq("id", id);
      feitos[id] = resumo.resumo;
    }
    return new Response(JSON.stringify(feitos), { headers: { "Content-Type": "application/json" } });
  }

  /* rotina das 9h do estoque (scripts/rotina-estoque-bndv.sh, no Mac do Kauan): grava o resultado na saúde e, se falhou,
     avisa no celular quem é administrador da Moza. Chave de serviço. */
  if (url.searchParams.get("rotina_estoque") !== null) {
    const chave = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { error: negado } = chave
      ? await createClient(Deno.env.get("SUPABASE_URL")!, chave, { auth: { persistSession: false } }).rpc("pa_confere_cron", { segredo: "-" })
      : { error: true };
    if (negado) return new Response("forbidden", { status: 403 });
    const r = await req.json().catch(() => ({}));
    const detalhe = { ok: !!r.ok, carros: typeof r.carros === "number" ? r.carros : null, erro: r.ok ? null : String(r.erro ?? "falhou").slice(0, 300), final: !!r.final };
    await admin.from("pa_saude").upsert({ chave: "estoque", em: new Date().toISOString(), detalhe });
    let avisados = 0;
    if (!detalhe.ok && r.avisar) {
      const { data: admins } = await admin.from("pa_vendedores").select("id").eq("admin", true).eq("ativo", true);
      const ids = (admins ?? []).map((v: Linha) => v.id);
      const { data: inscricoes } = ids.length ? await admin.from("pa_push").select("endpoint, inscricao").in("vendedor_id", ids) : { data: [] };
      if (inscricoes?.length) {
        const { enviados, mortos } = await enviarAvisos(inscricoes, { titulo: "Estoque da Bia não atualizou", corpo: detalhe.erro ?? "A rotina das 9h falhou.", url: "/", tag: "estoque" });
        avisados = enviados;
        if (mortos.length) await admin.from("pa_push").delete().in("endpoint", mortos);
      }
    }
    return new Response(JSON.stringify({ ok: true, avisados }), { headers: { "Content-Type": "application/json" } });
  }

  /* simulador: roda cenários com o prompt e o código reais, sem WhatsApp e sem gravar nada. Chave de serviço. */
  if (url.searchParams.get("simular") !== null) {
    const chave = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { error: negado } = chave
      ? await createClient(Deno.env.get("SUPABASE_URL")!, chave, { auth: { persistSession: false } }).rpc("pa_confere_cron", { segredo: "-" })
      : { error: true };
    if (negado) return new Response("forbidden", { status: 403 });
    const pedido = await req.json().catch(() => ({}));
    const { data: loja } = await admin.from("pa_lojas").select("*").eq("slug", pedido.loja ?? "pp-automoveis").single();
    if (!loja) return new Response(JSON.stringify({ erro: "loja não encontrada" }), { status: 404 });
    /* comparar modelos sem mexer na loja (12/12/2026): o pedido pode trazer outro modelo, só da lista conhecida */
    if (typeof pedido.modelo === "string" && PRECOS[pedido.modelo]) loja.modelo = pedido.modelo;
    if (["low", "medium", "high"].includes(pedido.esforco)) loja.esforco = pedido.esforco;
    loja.equipe = await nomesDaEquipe(loja.id);
    /* sem estoque no pedido, usa o estoque real da loja */
    const { data: frota } = pedido.estoque ? { data: null } : await admin.from("pa_veiculos").select("*").eq("loja_id", loja.id).order("titulo");
    /* foto no simulador: a mensagem "[foto:https://...]" passa pela mesma descrição da foto real (midia.ts);
       áudio: "[audio:audio/ogg;base64,...]" passa pela mesma transcrição do áudio real */
    for (const c of (pedido.cenarios ?? []) as { mensagens: string[] }[]) {
      c.mensagens = await Promise.all((c.mensagens ?? []).map(async (m) => {
        const a = m.match(/^\[audio:([\w/.-]+);base64,([A-Za-z0-9+/=]+)\]$/);
        if (a) {
          const t = await transcreverAudio(Uint8Array.from(atob(a[2]), (ch) => ch.charCodeAt(0)), a[1]);
          return t?.texto ? rotuloAudio(t.texto) : "[a pessoa mandou um áudio, que você não consegue ouvir]";
        }
        const u = m.match(/^\[foto:(https:\/\/\S+)\]$/)?.[1];
        if (!u) return m;
        const r = await fetch(u);
        const bytes = new Uint8Array(await r.arrayBuffer());
        const d = await descreverFoto(anthropic(), loja.modelo, bytes, (r.headers.get("content-type") ?? "image/jpeg").split(";")[0]);
        return rotuloFoto(d.texto);
      }));
    }
    const resultado = await simular(anthropic(), loja, { ...pedido, estoque: pedido.estoque ?? frota ?? [] });
    return new Response(JSON.stringify(resultado), { headers: { "Content-Type": "application/json" } });
  }

  /* cron do banco (pg_cron + pg_net), a cada minuto: despacha a fila da noite e repassa quem ficou sem resposta */
  const cron = req.headers.get("x-cron-secret");
  if (cron !== null) {
    const { data: ok } = await admin.rpc("pa_confere_cron", { segredo: cron });
    if (ok !== true) return new Response("forbidden", { status: 403 });
    const tiradosDoRobo = await tirarDoRobo();
    const despachados = await despacharFila();
    const repasse = await repassar();
    await bater("cron", { tiradosDoRobo, despachados, ...repasse });
    return new Response(JSON.stringify({ tiradosDoRobo, despachados, ...repasse }), { headers: { "Content-Type": "application/json" } });
  }

  const corpo = await req.text();
  const assinatura = req.headers.get("x-hub-signature-256");
  const valida = (await Promise.all(APP_SECRETS.map((s) => assinaturaValida(corpo, assinatura, s)))).some(Boolean);
  if (!valida) {
    return new Response("assinatura inválida", { status: 401 });
  }
  /* a Meta reenvia o que não recebe 200 rápido: responde já e trabalha em segundo plano */
  EdgeRuntime.waitUntil(Promise.all([bater("webhook"), processarPayload(JSON.parse(corpo)).catch((e) => registrarErro("payload", e))]));
  return new Response("ok");
});

async function processarPayload(payload: Linha) {
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const v = change?.value ?? {};
      const mensagens = change?.field === "messages" ? v.messages ?? [] : [];
      const ecos = change?.field === "smb_message_echoes" ? v.message_echoes ?? [] : [];
      const phoneNumberId = v.metadata?.phone_number_id;
      if (!phoneNumberId || !(mensagens.length || ecos.length)) continue; // status de entrega e leitura: ignorados
      /* loja ligada, ou em modo de teste (só os números da lista são atendidos; o filtro fica em tratarMensagem) */
      const { data: loja } = await admin.from("pa_lojas").select("*").eq("phone_number_id", phoneNumberId)
        .or("ativo.eq.true,numeros_teste.not.is.null").maybeSingle();
      if (!loja) { console.warn("número sem loja ativa", phoneNumberId); continue; }
      /* eco primeiro: se o vendedor escreveu no mesmo lote em que o lead, o robô já precisa saber que saiu */
      for (const eco of ecos) {
        await tratarEco(loja, eco).catch((e) => registrarErro("eco", e, loja.id));
      }
      const nomes = Object.fromEntries((v.contacts ?? []).map((c: Linha) => [c.wa_id, c.profile?.name]));
      for (const msg of mensagens) {
        await tratarMensagem(loja, msg, nomes[msg.from] ?? null).catch((e) => registrarErro("mensagem", e, loja.id));
      }
    }
  }
}

/* texto que o robô e o painel enxergam, para qualquer tipo de mensagem */
function textoDe(msg: Linha): string {
  switch (msg.type) {
    case "text": return msg.text?.body ?? "";
    case "button": return msg.button?.text ?? "";
    case "interactive": return msg.interactive?.button_reply?.title ?? msg.interactive?.list_reply?.title ?? "";
    case "audio": return "[a pessoa mandou um áudio, que você não consegue ouvir]";
    case "image": return `[a pessoa mandou uma foto, que você não consegue ver]${msg.image?.caption ? ` legenda: ${msg.image.caption}` : ""}`;
    case "video": return "[a pessoa mandou um vídeo, que você não consegue ver]";
    case "document": return "[a pessoa mandou um documento, que você não consegue abrir]";
    case "location": return "[a pessoa mandou uma localização]";
    case "sticker": return "[figurinha]";
    case "unsupported": return "[a pessoa mandou um tipo de mensagem que não aparece aqui (visualização única, enquete ou similar); peça para escrever]";
    default: return `[mensagem do tipo ${msg.type}]`;
  }
}

/* Alguém do time escreveu ao lead pelo WhatsApp Business. É a primeira ação humana, e o robô sai da conversa. */
async function tratarEco(loja: Linha, eco: Linha) {
  if (eco.type === "revoke" || eco.type === "edit") return; // apagar ou editar não é atender
  /* quem o time atende pelo aplicativo fica registrado: se voltar a escrever, a Bia não se apresenta (ver tratarMensagem) */
  await admin.from("pa_contatos_do_time").upsert({ loja_id: loja.id, wa: eco.to, ultima_em: new Date(Number(eco.timestamp) * 1000 || Date.now()).toISOString() });
  const { data: conversa } = await admin.from("pa_conversas").select("*").eq("loja_id", loja.id).eq("lead_wa", eco.to).neq("estado", "encerrada").maybeSingle();
  if (!conversa) return; // conversa que o time começou por conta própria: não é lead do pré-atendimento
  /* eco com horário anterior ao início do atendimento é mensagem antiga (sincronização do histórico da coexistência
     ou atraso da Meta): não é o time assumindo este lead. Visto no primeiro teste real, 21/10/2026. */
  const enviadoEm = Number(eco.timestamp) * 1000;
  if (enviadoEm && enviadoEm < new Date(conversa.iniciada_em).getTime() - 5_000) {
    await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "sistema",
      texto: `mensagem antiga do aplicativo ignorada (enviada ${new Date(enviadoEm).toISOString()})`, wa_id: eco.id }).then(() => {}, () => {});
    return;
  }
  const { error: dup } = await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "vendedor", tipo: eco.type, texto: textoDe(eco), wa_id: eco.id });
  if (dup) { if (dup.code === "23505") return; throw dup; }
  const agora = new Date().toISOString();
  const assumiu = conversa.estado === "robo" || conversa.estado === "fila";
  await admin.from("pa_conversas").update({
    ultima_msg_em: agora, ultima_acao_humana_em: agora,
    /* entrou antes do robô encaminhar (ou de madrugada, com o lead na fila): a conversa passa a ser do time */
    ...(assumiu ? { estado: "encaminhada", encaminhado_em: conversa.encaminhado_em ?? agora } : {}),
  }).eq("id", conversa.id);
  await admin.from("pa_conversas").update({ primeira_acao_humana_em: agora }).eq("id", conversa.id).is("primeira_acao_humana_em", null);
  if (assumiu) await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "sistema", texto: "o time assumiu pelo aplicativo antes do encaminhamento" });
}

async function tratarMensagem(loja: Linha, msg: Linha, nomePerfil: string | null) {
  /* vendedor escrevendo do celular pessoal para o número da loja: não é lead */
  /* reação com emoji, edição e mensagem apagada não são uma nova fala do cliente: a Bia não responde a elas */
  if (["reaction", "edit", "revoke"].includes(msg.type)) return;
  const formas = comESem9(msg.from);
  const { data: vendedor } = await admin.from("pa_vendedores").select("id").eq("loja_id", loja.id).in("whatsapp", formas).limit(1);
  if (vendedor?.length) return;
  /* modo de teste: com a loja desligada, só os números da lista falam com a Bia; o resto fica com o time */
  if (!loja.ativo && !(loja.numeros_teste ?? []).some((n: string) => mesmoCelular(n, msg.from))) return;
  /* contato que o gerente marcou como "não é lead" no painel: o robô não responde */
  const { data: ignorado } = await admin.from("pa_ignorados").select("wa").eq("loja_id", loja.id).in("wa", formas).limit(1);
  if (ignorado?.length) return;

  /* cliente que o time já atende pelo aplicativo (respondeu nos últimos 30 dias) e não tem atendimento aberto com a Bia:
     a conversa é de quem já fala com ele, e a Bia não se apresenta no meio de uma negociação */
  const { data: aberta } = await admin.from("pa_conversas").select("id").eq("loja_id", loja.id).eq("lead_wa", msg.from).neq("estado", "encerrada").maybeSingle();
  if (!aberta) {
    const { data: doTime } = await admin.from("pa_contatos_do_time").select("ultima_em").eq("loja_id", loja.id).eq("wa", msg.from).maybeSingle();
    if (doTime && Date.now() - new Date(doTime.ultima_em).getTime() < REABRE_COM_HUMANO_MS) return;
  }

  /* áudio vira texto e foto vira descrição (midia.ts); se não der, fica o aviso de sempre e a Bia pede para escrever */
  let texto = textoDe(msg);
  let custoMidia = 0;
  if (msg.type === "image" || msg.type === "audio") {
    const { data: ja } = await admin.from("pa_mensagens").select("id").eq("wa_id", msg.id).limit(1);
    if (ja?.length) return; // reentrega da Meta: já tratada, não baixa nem cobra de novo
    try {
      const m = await textoDaMidia({ cliente: anthropic(), modelo: loja.modelo, phoneNumberId: loja.phone_number_id, msg });
      if (m) { texto = m.texto; custoMidia = m.custo; }
    } catch (e) { await registrarErro("midia", e, loja.id); }
  }
  const conversa = await abrirConversa(loja, msg, texto, nomePerfil);

  const { error: dup } = await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "lead", tipo: msg.type, texto, wa_id: msg.id,
    ...(custoMidia ? { custo_usd: Number(custoMidia.toFixed(6)) } : {}) });
  if (dup) { if (dup.code === "23505") return; throw dup; } // reentrega da Meta: já tratada
  await admin.from("pa_conversas").update({ ultima_msg_em: new Date().toISOString(), ...(nomePerfil ? { lead_nome: nomePerfil } : {}) }).eq("id", conversa.id);

  /* com o time já escrevendo, o robô fica quieto: a conversa é deles. Com número separado, o time fala por outro número:
     se o cliente voltar a escrever aqui, o robô lembra por onde o atendimento continua (no máximo a cada 30 minutos) */
  /* só o processamento da mensagem mais nova segue: duas mensagens no mesmo segundo mandavam o mesmo lembrete duas vezes
     (o robô de outra empresa, 18/12/2026, três vezes em uma hora) */
  const ultimaWaId = async () => (await admin.from("pa_mensagens").select("wa_id").eq("conversa_id", conversa.id).eq("autor", "lead")
    .order("id", { ascending: false }).limit(1).single()).data?.wa_id;
  const aVez = () => eAVez(msg.id, ultimaWaId, () => dormir(ESPERA_MS));
  if (conversa.primeira_acao_humana_em) return loja.numero_atendimento && await aVez() ? lembrarLead(loja, conversa) : undefined;
  /* Passada ao consultor e ninguém do time respondeu ainda: a Bia segue ajudando o cliente (sem marcar como lida, para o
     aviso de não lida continuar no aplicativo) até alguém do time escrever. Primeiro dia no ar, 23/10/2026: clientes que
     voltaram a escrever depois da passagem ficaram horas sem resposta (Lucas: "um Onix ou um Polo, pra aplicativo"). */
  const depoisDaPassagem = conversa.estado === "encaminhada" || conversa.estado === "fila";
  /* quem pediu uma pessoa, ou veio por pós-venda, fornecedor, documento: a Bia não volta a conversar, só avisa */
  if (depoisDaPassagem && ["pediu_pessoa", "fora_do_escopo", "midia"].includes(conversa.resumo?.motivo)) return await aVez() ? lembrarLead(loja, conversa) : undefined;
  if (depoisDaPassagem) return await aVez() ? responder(loja, conversa.id, true) : undefined;
  /* só marca como lida a mensagem que a Bia vai responder: depois de passar ao consultor, a conversa fica com o aviso de
     não lida no aplicativo, que é por onde o time enxerga quem está esperando (primeiro dia no ar, 23/10/2026: três
     clientes escreveram depois da passagem e ninguém viu) */
  await marcarLida(loja.phone_number_id, msg.id);

  /* espera o lead terminar de digitar; se chegou mensagem mais nova, quem responde é o processamento dela */
  if (!await aVez()) return;
  await responder(loja, conversa.id);
}

async function abrirConversa(loja: Linha, msg: Linha, texto: string, nomePerfil: string | null): Promise<Linha> {
  const { data: aberta } = await admin.from("pa_conversas").select("*").eq("loja_id", loja.id).eq("lead_wa", msg.from).neq("estado", "encerrada").maybeSingle();
  if (aberta) {
    const parada = Date.now() - new Date(aberta.ultima_msg_em).getTime() > (aberta.primeira_acao_humana_em ? REABRE_COM_HUMANO_MS : REABRE_MS);
    if (!(aberta.estado === "encaminhada" && parada)) return aberta;
    await admin.from("pa_conversas").update({ estado: "encerrada" }).eq("id", aberta.id);
  }
  const origem = lerOrigem(texto, msg.referral as Referral | undefined);
  let veiculoId: string | null = null;
  if (origem.anuncio_id) {
    /* compara em código: o nome do canal tem espaço e acento, e o filtro JSON da API não aceita isso na chave */
    const { data: frota } = await admin.from("pa_veiculos").select("id, anuncios").eq("loja_id", loja.id);
    veiculoId = (frota ?? []).find((v: Linha) => v.anuncios?.[origem.canal] === origem.anuncio_id)?.id ?? null;
  }
  const { data: nova, error } = await admin.from("pa_conversas").insert({
    loja_id: loja.id, lead_wa: msg.from, lead_nome: nomePerfil, origem: origem.canal, veiculo_id: veiculoId,
    origem_detalhe: { anuncio_id: origem.anuncio_id, veiculo_texto: origem.veiculo_texto, url: origem.url, referral: origem.referral ?? null },
  }).select("*").single();
  if (error?.code === "23505") {
    /* duas mensagens do mesmo lead chegaram juntas e a outra criou o atendimento primeiro */
    const { data } = await admin.from("pa_conversas").select("*").eq("loja_id", loja.id).eq("lead_wa", msg.from).neq("estado", "encerrada").single();
    return data!;
  }
  if (error) throw error;
  EdgeRuntime.waitUntil(avisarLeadNovo(loja, nova!).catch((e) => registrarErro("aviso", e, loja.id, nova!.id)));
  return nova!;
}

/* Alguém do time já escreveu nesta conversa? Conferido colado em cada envio da Bia, e direto nas mensagens, que o eco
   grava antes de marcar a conversa. Natalice, 17/12/2026: o Rayan escreveu "Olá boa noite" e o "Combinado." da Bia saiu
   0,1 s depois; a conferência de antes ficava antes do polimento e das fotos, segundos atrás do envio. */
async function timeEscreveu(conversaId: string) {
  const [{ data: doTime }, { data: c }] = await Promise.all([
    admin.from("pa_mensagens").select("id").eq("conversa_id", conversaId).eq("autor", "vendedor").limit(1),
    admin.from("pa_conversas").select("primeira_acao_humana_em").eq("id", conversaId).single(),
  ]);
  return !!doTime?.length || !!c?.primeira_acao_humana_em;
}

/* o lead voltou a escrever antes de alguém do time responder: um lembrete curto, no máximo a cada 30 minutos */
async function lembrarLead(loja: Linha, conversa: Linha) {
  const { data: ultimoRobo } = await admin.from("pa_mensagens").select("criado_em").eq("conversa_id", conversa.id).eq("autor", "robo")
    .order("id", { ascending: false }).limit(1).maybeSingle();
  if (ultimoRobo && Date.now() - new Date(ultimoRobo.criado_em).getTime() < LEMBRETE_MS) return;
  const abre = situacaoHorario(loja.horario ?? {}, new Date(), loja).abre;
  const onde = ondeContinua(loja.numero_atendimento);
  const texto = conversa.primeira_acao_humana_em
    ? `Seu atendimento continua ${onde}. É por lá que o consultor fala com você.`
    : conversa.estado === "fila"
    ? `Sua mensagem ficou anotada. Um consultor continua a conversa ${onde} assim que a loja abrir${abre ? `, ${abre}` : ""}.`
    : `Sua mensagem ficou anotada. Um consultor continua a conversa ${onde} em instantes.`;
  await enviarTexto(loja.phone_number_id, conversa.lead_wa, texto);
  await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "robo", texto });
}

/* ===== a conversa com a Claude ===== */
async function responder(loja: Linha, conversaId: string, depoisDaPassagem = false) {
  const { data: conversa } = await admin.from("pa_conversas").select("*").eq("id", conversaId).single();
  if (!conversa || conversa.primeira_acao_humana_em) return;
  if (depoisDaPassagem ? !["encaminhada", "fila"].includes(conversa.estado) : conversa.estado !== "robo") return;
  /* a mensagem do cliente que este turno responde: se chegar outra enquanto a resposta é escrita, quem responde é o
     processamento da mais nova, que já enxerga as duas (fim de semana de 24 e 25/10: duas respostas fora de ordem).
     Anotada antes de ler o histórico (vez.ts). */
  const ultimaDoLeadId = async () => (await admin.from("pa_mensagens").select("id").eq("conversa_id", conversaId).eq("autor", "lead")
    .order("id", { ascending: false }).limit(1).single()).data?.id;
  const { respondendo, historico: lidos } = await instantaneo(ultimaDoLeadId, () => Promise.all([
    admin.from("pa_veiculos").select("*").eq("loja_id", loja.id).order("titulo"),
    admin.from("pa_mensagens").select("autor, texto").eq("conversa_id", conversaId).in("autor", ["lead", "robo"]).order("id"),
    nomesDaEquipe(loja.id),
    admin.from("pa_mensagens").select("anexo").eq("conversa_id", conversaId).not("anexo", "is", null),
  ]));
  const [{ data: estoque }, { data: historico }, equipe, { data: anexos }] = lidos;
  const veiculos = (estoque ?? []) as Veiculo[];
  const ficha = veiculos.find((v) => v.id === conversa.veiculo_id) ?? null;
  /* depois da passagem, "ok", "obrigada" e "👍" não pedem resposta: a Bia não fecha a conversa de novo a cada agradecimento */
  if (depoisDaPassagem && soConfirmacao(historico ?? [])) return;
  /* a abertura já saiu se a Bia já escreveu nesta conversa: o turno que a mandou pode ter parado antes da resposta, porque
     o cliente escreveu de novo, e o seguinte cumprimentava outra vez (Elisete, Maria Goret, Ricardo, Claudinei, 27/11 a 06/12) */
  const primeiroTurno = !conversa.respondido_robo_em && !(historico ?? []).some((m) => m.autor === "robo");
  /* anúncio pago sem ficha: o código confere no estoque de hoje os carros que o texto do anúncio cita */
  const textoAnuncio = conversa.origem === "Tráfego Pago" && !ficha ? conversa.origem_detalhe?.referral?.body ?? conversa.origem_detalhe?.veiculo_texto ?? null : null;
  const vendidos = textoAnuncio ? conferirAnuncio(textoAnuncio, veiculos).vendidos : [];
  const ultimaDaBia = [...(historico ?? [])].reverse().find((m) => m.autor === "robo")?.texto ?? "";
  /* a pessoa está saindo ("ok obrigado"): encaminha já, com o convite na despedida (assuntos.ts) */
  const saida = depoisDaPassagem ? null : notaDeSaida(historico ?? [], loja.endereco);
  const messages = montarMensagens(historico ?? [], contextoTurno({
    agora: agoraSP(), horario: situacaoHorario(loja.horario ?? {}, new Date(), loja).texto, canal: conversa.origem,
    veiculoAnuncio: conversa.origem_detalhe?.veiculo_texto ?? null, ficha, primeiroTurno, nome: conversa.lead_nome,
    notas: [...notasDaConversa(historico ?? [], loja.endereco, primeiroNome(conversa.lead_nome) || null), ...[notaDeCor(historico ?? [], veiculos)].filter((n): n is string => !!n),
      ...[notaDoAnuncio(textoAnuncio, veiculos)].filter((n): n is string => !!n),
      ...(depoisDaPassagem ? [] : [notaDoTeto(historico ?? [], veiculos)].filter((n): n is string => !!n)),
      ...notasDoAssunto(historico ?? [], loja, depoisDaPassagem), ...(saida ? [saida] : []),
      ...(depoisDaPassagem ? [notaDepoisDaPassagem(conversa.estado === "fila")] : [notaDepoisDoConvite(historico ?? [], loja.endereco)].filter((n): n is string => !!n)),
      ...(depoisDaPassagem && ultimaDaBia.includes(MARCA_VISITA) ? [notaVisitaProposta] : [])],
  }));
  if (!messages) return;

  let textos: string[] = [];
  let custo = 0;
  let encaminhado: Resultado | null = null;
  let motivo: string | null = null;
  /* fotos que a Bia pediu neste turno: saem antes do texto dela, depois das mesmas checagens do texto */
  const lotes: Lote[] = [];
  const jaEnviadas = fotosJaEnviadas((anexos ?? []).map((a: Linha) => a.anexo as AnexoFotos));
  try {
    const turno = await rodarTurno({
      cliente: anthropic(), modelo: loja.modelo, sistema: promptSistema({ ...loja, equipe } as Loja, veiculos), messages,
      validar: depoisDaPassagem || saida ? undefined : exigirConvite(historico ?? [], loja.endereco),
      cobrarEncaminhamento: !depoisDaPassagem && !!notaDepoisDoConvite(historico ?? [], loja.endereco),
      conferir: vendidos.length ? (t) => citaVendido(t, vendidos) ? reescreverVendido(vendidos.map((v) => v.rotulo)) : null : undefined,
      aoPedirFotos: (carro) => {
        const r = pedirFotos(veiculos, carro, jaEnviadas);
        if (r.lote) lotes.push(r.lote);
        return r.paraModelo;
      },
      aoEncaminhar: async (e) => {
        if (depoisDaPassagem) {
          /* já está com o consultor: o encaminhamento só atualiza o resumo que ele vê no painel, sem mexer no rodízio */
          const { data: agora } = await admin.from("pa_conversas").select("primeira_acao_humana_em").eq("id", conversaId).single();
          if (agora?.primeira_acao_humana_em) return null;
          await admin.from("pa_conversas").update({ resumo: { ...e, visita: visitaReal(e.visita, historico ?? [], loja.endereco) } }).eq("id", conversaId);
          await admin.from("pa_mensagens").insert({ conversa_id: conversaId, autor: "sistema", texto: `resumo atualizado pela Bia (${e.motivo})` });
          const h = situacaoHorario(loja.horario ?? {}, new Date(), loja);
          return { ok: true, vendedor: null, atualizado: true, fila: conversa.estado === "fila", abre: h.abre, onde: ondeContinua(loja.numero_atendimento) };
        }
        /* o cron dos 15 minutos ou o time podem ter levado a conversa enquanto a Claude pensava */
        const { data: estadoAgora } = await admin.from("pa_conversas").select("estado").eq("id", conversaId).single();
        if (estadoAgora?.estado !== "robo") return null;
        const r = await encaminhar(loja, conversa, { ...e, visita: visitaReal(e.visita, historico ?? [], loja.endereco) });
        return { ...r, onde: ondeContinua(loja.numero_atendimento) };
      },
    });
    if (turno.interrompido) return;
    textos = turno.textos; custo = turno.custo; encaminhado = turno.encaminhado; motivo = turno.encaminhamento?.motivo ?? null;
  } catch (e) {
    /* contingência do item 4.6: o lead não fica sem resposta e a conversa vai para uma pessoa */
    await registrarErro("claude", e, loja.id, conversaId);
    encaminhado ??= await encaminhar(loja, conversa, { motivo: "fora_do_escopo", consultor: "nenhum", veiculo: conversa.origem_detalhe?.veiculo_texto || "não identificado",
      troca: "não perguntado", pagamento: "não perguntado", visita: "não perguntado", pendencias: "nenhuma",
      resumo: "O robô ficou indisponível no meio do atendimento; retome a conversa do começo." });
    textos = [encaminhado.fila
      ? `Recebemos sua mensagem. Um consultor continua a conversa ${ondeContinua(loja.numero_atendimento)} assim que a loja abrir${encaminhado.abre ? `, ${encaminhado.abre}` : ""}.`
      : `Recebemos sua mensagem. Um consultor continua a conversa ${ondeContinua(loja.numero_atendimento)} em instantes.`];
  }

  if (!textos.length && encaminhado) textos.push(despedidaPadrao(encaminhado));
  if (!textos.length) return;
  /* o time pode ter entrado pelo aplicativo enquanto a Claude pensava: aí a vez é deles, e o robô não fala por cima */
  const { data: agoraConversa } = await admin.from("pa_conversas").select("estado, primeira_acao_humana_em").eq("id", conversaId).single();
  if (agoraConversa?.primeira_acao_humana_em) return;
  if (!encaminhado && !depoisDaPassagem && agoraConversa?.estado !== "robo") return; // o cron dos 15 minutos encaminhou no meio
  /* aviso do item 8.5 abrindo a primeira mensagem, em texto fixo */
  let texto = polir(textos.join("\n\n"), historico ?? [], !!encaminhado, primeiroNome(conversa.lead_nome));
  /* nenhum link sai para o cliente: as fotos vão como imagem */
  texto = semLinks(texto, loja.site);
  if (!texto && encaminhado) texto = despedidaPadrao(encaminhado);
  if (!texto && primeiroTurno) texto = PERGUNTA_INICIAL;
  if (!texto) { await registrarErro("texto vazio", "o polimento apagou a resposta inteira", loja.id, conversaId); return; }
  if (!encaminhado && (await ultimaDoLeadId()) !== respondendo) return;
  if (primeiroTurno) {
    const ultimaDoLead = [...(historico ?? [])].reverse().find((m) => m.autor === "lead")?.texto ?? "";
    /* a abertura já chama a pessoa pelo nome: o nome sai da resposta desta primeira mensagem */
    const nome = primeiroNome(conversa.lead_nome);
    const semNome = semONome(texto, nome);
    texto = semAvisoRepetido(semNome, ultimaDoLead);
    /* a apresentação vai num balão e a resposta em outro, como uma pessoa escreveria no WhatsApp */
    const oi = loja.aviso_inicial || abertura({ loja: loja.nome, assistente: loja.nome_assistente, nomeDoLead: conversa.lead_nome, curta: aberturaCurta(motivo) });
    if (await timeEscreveu(conversaId)) return;
    /* a primeira resposta é a abertura: reivindica antes de mandar, para um turno em paralelo não cumprimentar de novo
       (Raphael, 22/12/2026: duas apresentações com 3 s de diferença). Quem não conseguiu reivindicar segue sem a abertura. */
    const { data: minha } = await admin.from("pa_conversas").update({ respondido_robo_em: new Date().toISOString() }).eq("id", conversaId)
      .is("respondido_robo_em", null).select("id");
    if (minha?.length) {
      await enviarTexto(loja.phone_number_id, conversa.lead_wa, oi);
      await admin.from("pa_mensagens").insert({ conversa_id: conversaId, autor: "robo", texto: oi });
    }
  }

  if (!encaminhado && (await ultimaDoLeadId()) !== respondendo) return;
  if (await timeEscreveu(conversaId)) return;
  if (lotes.length && !(await enviarFotos(loja, conversa, lotes))) texto = `${texto}\n\nAs fotos dele o consultor te manda.`;
  /* subir e mandar as fotos leva segundos: confere de novo antes do texto */
  if (lotes.length && await timeEscreveu(conversaId)) return;
  await enviarTexto(loja.phone_number_id, conversa.lead_wa, texto);
  await admin.from("pa_mensagens").insert({ conversa_id: conversaId, autor: "robo", texto, custo_usd: Number(custo.toFixed(6)) });
  if (primeiroTurno) await admin.from("pa_conversas").update({ respondido_robo_em: new Date().toISOString() }).eq("id", conversaId).is("respondido_robo_em", null);
}

/* Manda as fotos separadas pela Bia, como imagens, antes do texto dela. Sobe todas para o WhatsApp primeiro (em paralelo)
   e só então manda uma a uma, na ordem do BNDV. Grava na conversa quantas foram, para o painel e para o "manda mais".
   Devolve false se nenhuma foto saiu (o texto ganha "o consultor te manda"). */
async function enviarFotos(loja: Linha, conversa: Linha, lotes: Lote[]) {
  let alguma = false;
  for (const l of lotes) {
    /* duas respostas em paralelo (o cliente pediu a foto e mandou mais mensagens enquanto a Bia escrevia) separaram o
       mesmo lote: o Wemerson recebeu as 8 primeiras do Gol duas vezes (25/11/2026). Confere na hora de mandar. */
    const { data: ja } = await admin.from("pa_mensagens").select("anexo").eq("conversa_id", conversa.id).not("anexo", "is", null);
    if ((fotosJaEnviadas((ja ?? []).map((a: Linha) => a.anexo as AnexoFotos)).get(l.codigo) ?? 0) > l.de) { alguma = true; continue; }
    const ids = await Promise.all(l.caminhos.map(async (c) => {
      try {
        const { data, error } = await admin.storage.from(BALDE_FOTOS).download(c);
        if (error || !data) throw error ?? new Error("foto vazia");
        return await subirFoto(loja.phone_number_id, data);
      } catch (e) {
        await registrarErro("fotos", e, loja.id, conversa.id);
        return null;
      }
    }));
    /* subir as fotos leva segundos: se o time entrou nesse meio-tempo, a vez é dele */
    if (await timeEscreveu(conversa.id)) return alguma;
    let foram = 0;
    for (const id of ids) {
      if (!id) continue;
      try { await enviarImagem(loja.phone_number_id, conversa.lead_wa, id); foram++; } catch (e) { await registrarErro("fotos", e, loja.id, conversa.id); }
    }
    if (!foram) continue;
    alguma = true;
    const anexo: AnexoFotos = { codigo: l.codigo, de: l.de, ate: l.de + foram, total: l.total };
    await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "robo", tipo: "image", texto: rotuloFotos(l.titulo, foram, l.de + foram, l.total), anexo });
  }
  /* a última imagem chega à Meta antes do texto sair */
  if (alguma) await new Promise((r) => setTimeout(r, 1500));
  return alguma;
}

/* primeiros nomes de quem está ativo no time, para o robô reconhecer quando o cliente pede alguém */
async function nomesDaEquipe(lojaId: string) {
  const { data } = await admin.from("pa_vendedores").select("nome").eq("loja_id", lojaId).eq("ativo", true).eq("admin", false).order("ordem");
  return (data ?? []).map((v: Linha) => primeiroNome(v.nome)).filter(Boolean);
}

/* Fecha a triagem. Loja aberta: avisa já o vendedor da vez. Loja fechada: entra na fila e o cron avisa na abertura,
   para o lead não cair de madrugada no celular de quem estiver na vez e o SLA contar a partir do horário comercial.
   Cliente que pediu alguém do time pelo nome vai para essa pessoa, dentro ou fora do rodízio. */
async function encaminhar(loja: Linha, conversa: Linha, e: Encaminhamento): Promise<Resultado> {
  const { data: equipe } = await admin.from("pa_vendedores").select("*").eq("loja_id", loja.id).eq("admin", false);
  const pedida = pessoaPedida(equipe ?? [], e.consultor);
  const dono = pedida ? { vendedor_id: pedida.id, fixado_por: "lead" } : {};
  const horario = situacaoHorario(loja.horario ?? {}, new Date(), loja);
  if (!horario.aberta) {
    await admin.from("pa_conversas").update({ estado: "fila", fila_em: new Date().toISOString(), resumo: e, ...dono }).eq("id", conversa.id);
    await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "sistema", texto: `na fila até a abertura (${e.motivo})${pedida ? `, pediu ${pedida.nome}` : ""}` });
    return { ok: true, vendedor: pedida ? primeiroNome(pedida.nome) : null, nomeado: !!pedida, fila: true, abre: horario.abre };
  }
  return avisarVendedor(loja, { ...conversa, resumo: e, ...dono });
}

/* cron: o lead fica no máximo prazo_robo_min com o robô. Passou disso sem a triagem acabar (o lead parou de
   responder, ou a conversa se alongou), vai para o consultor da vez com o que tiver; de noite, para a fila. */
async function tirarDoRobo() {
  const { data: lojas } = await admin.from("pa_lojas").select("*").or("ativo.eq.true,numeros_teste.not.is.null");
  let total = 0;
  for (const loja of lojas ?? []) {
    const { data: abertas } = await admin.from("pa_conversas").select("*").eq("loja_id", loja.id).eq("estado", "robo").is("primeira_acao_humana_em", null);
    for (const conversa of abertas ?? []) {
      if (!passouDoRobo(conversa, loja.prazo_robo_min ?? 15)) continue;
      const resumo = await resumoDoTempoEsgotado(loja, conversa);
      const r = await encaminhar(loja, conversa, resumo).catch((err) => ({ ok: false, erro: String(err) }) as Resultado);
      if (r.ok) total++; else await registrarErro("tirar do robô", r.erro, loja.id, conversa.id);
    }
  }
  return total;
}

/* resumo do consultor quando a triagem não terminou: o que o cliente disse, ou o aviso genérico se a chamada falhar */
async function resumoDoTempoEsgotado(loja: Linha, conversa: Linha): Promise<Encaminhamento> {
  const padrao: Encaminhamento = {
    motivo: "tempo_esgotado", consultor: "nenhum", veiculo: conversa.origem === "Tráfego Pago" ? "anúncio pago (ver na conversa)" : conversa.origem_detalhe?.veiculo_texto || "ver na conversa",
    troca: "ver na conversa", pagamento: "ver na conversa", visita: "ver na conversa", pendencias: "ver na conversa",
    resumo: `Triagem não terminou em ${loja.prazo_robo_min ?? 15} min; a conversa inteira está no WhatsApp da loja.`,
  };
  try {
    const { data: historico } = await admin.from("pa_mensagens").select("autor, texto").eq("conversa_id", conversa.id).in("autor", ["lead", "robo"]).order("id");
    const feito = await resumirParaConsultor(anthropic(), loja.modelo, historico ?? []);
    return feito ? { ...padrao, ...feito, motivo: "tempo_esgotado", consultor: "nenhum" } : padrao;
  } catch (e) {
    await registrarErro("resumo", e, loja.id, conversa.id);
    return padrao;
  }
}

/* cron: despacha a fila de cada loja ativa que já abriu, na ordem em que os leads chegaram.
   Quem falhou antes (modelo da Meta fora, nenhum vendedor ativo) também está na fila e é tentado de novo. */
async function despacharFila() {
  const { data: lojas } = await admin.from("pa_lojas").select("*").or("ativo.eq.true,numeros_teste.not.is.null");
  let total = 0;
  for (const loja of lojas ?? []) {
    if (!situacaoHorario(loja.horario ?? {}, new Date(), loja).aberta) continue;
    const { data: fila } = await admin.from("pa_conversas").select("*").eq("loja_id", loja.id).eq("estado", "fila").order("fila_em");
    for (const conversa of fila ?? []) {
      const r = await avisarVendedor(loja, conversa).catch((err) => ({ ok: false, erro: String(err) }));
      if (r.ok) total++;
      else await registrarErro("fila", r.erro, loja.id, conversa.id);
    }
  }
  return total;
}

/* cron: vendedor da vez não respondeu no prazo, o lead passa para o próximo; acabado o rodízio, avisa o gerente.
   Só com a loja aberta: aviso das 17h50 sem resposta repassa na abertura seguinte. */
async function repassar() {
  const { data: lojas } = await admin.from("pa_lojas").select("*").or("ativo.eq.true,numeros_teste.not.is.null");
  let repassados = 0, escalados = 0;
  for (const loja of lojas ?? []) {
    if (!situacaoHorario(loja.horario ?? {}, new Date(), loja).aberta) continue;
    const { data: pendentes } = await admin.from("pa_conversas").select("*").eq("loja_id", loja.id)
      .eq("estado", "encaminhada").is("primeira_acao_humana_em", null).is("escalado_em", null).is("fixado_por", null).not("avisado_em", "is", null);
    const { data: equipe } = await admin.from("pa_vendedores").select("*").eq("loja_id", loja.id);
    for (const conversa of pendentes ?? []) {
      if (!venceuPrazo(conversa, loja.prazo_repasse_min ?? 60)) continue;
      if (proximoVendedor(equipe ?? [], conversa.tentativas ?? [])) {
        const r = await avisarVendedor(loja, conversa).catch((err) => ({ ok: false, erro: String(err) }));
        if (r.ok) repassados++; else await registrarErro("repasse", r.erro, loja.id, conversa.id);
      } else if (await escalarGerente(loja, conversa)) escalados++;
    }
  }
  return { repassados, escalados };
}

/* ===== rodízio sequencial: recebe quem está há mais tempo sem lead, como a distribuição do BNDV ===== */
async function avisarVendedor(loja: Linha, conversa: Linha): Promise<Resultado> {
  const e = conversa.resumo as Encaminhamento;
  const tentativas: string[] = conversa.tentativas ?? [];
  const repasse = tentativas.length > 0;
  const agora = new Date().toISOString();
  /* sem aviso, o lead volta para a fila e o cron tenta de novo no minuto seguinte, com a loja aberta */
  const falhar = async (erro: string): Promise<Resultado> => {
    if (!repasse) await admin.from("pa_conversas").update({ estado: "fila", fila_em: conversa.fila_em ?? agora, resumo: { ...e, erro } }).eq("id", conversa.id);
    return { ok: false, vendedor: null, erro };
  };
  const { data: equipe } = await admin.from("pa_vendedores").select("*").eq("loja_id", loja.id);
  /* dono fixo (o cliente pediu a pessoa): vai para ela, sem gastar a vez de ninguém no rodízio */
  const fixo = conversa.fixado_por ? (equipe ?? []).find((v: Linha) => v.id === conversa.vendedor_id && v.ativo) ?? null : null;
  const vend = fixo ?? proximoVendedor(equipe ?? [], tentativas);
  if (!vend) return falhar("nenhum vendedor ativo");

  /* modo painel (número compartilhado): o lead aparece no painel do consultor da vez, sem mensagem.
     modo whatsapp: além do painel, o consultor recebe o modelo aprovado no WhatsApp pessoal dele. */
  if (loja.aviso_modo === "whatsapp" && vend.whatsapp) {
    if (!loja.template_aviso_vendedor) return falhar("modelo de aviso não configurado");
    try {
      await enviarAvisoVendedor(loja.phone_number_id, vend.whatsapp, loja.template_aviso_vendedor, paramsAviso(conversa, e,
        repasse ? `Repassado: ninguém respondeu em ${loja.prazo_repasse_min ?? 60} min.` : ""));
    } catch (err) {
      return falhar(String(err));
    }
  }
  if (!fixo) await admin.from("pa_vendedores").update({ ultimo_lead_em: agora }).eq("id", vend.id);
  await admin.from("pa_conversas").update({
    estado: "encaminhada", vendedor_id: vend.id, avisado_em: agora, encaminhado_em: conversa.encaminhado_em ?? agora,
    tentativas: tentativas.includes(vend.id) ? tentativas : [...tentativas, vend.id], resumo: e, fixado_por: fixo ? conversa.fixado_por : null,
  }).eq("id", conversa.id);
  await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "sistema",
    texto: repasse && !fixo ? `repassado para ${vend.nome}: sem resposta em ${loja.prazo_repasse_min ?? 60} min`
      : `encaminhado para ${vend.nome} (${e.motivo})${fixo ? ", a pedido do cliente" : ""}${conversa.estado === "fila" ? ", vindo da fila" : ""}` });
  return { ok: true, vendedor: primeiroNome(vend.nome), nomeado: !!fixo };
}

async function escalarGerente(loja: Linha, conversa: Linha) {
  const avisado = await avisarGerente(loja, conversa);
  /* ninguém do time respondeu: a Bia propõe a visita ao cliente e anota a resposta no resumo do consultor */
  await proporVisita(loja, conversa).catch((e) => registrarErro("proposta de visita", e, loja.id, conversa.id));
  return avisado;
}

/* Rodízio esgotado sem resposta (Kauan, 07/12/2026): a Bia propõe ao cliente dois horários para conhecer o carro na loja.
   O que ele responder vira o campo visita do resumo (responder, com notaVisitaProposta); o consultor só confirma.
   Uma vez por conversa, só dentro da janela de 24 horas da Meta e só se ninguém do time respondeu nesse meio-tempo. */
async function proporVisita(loja: Linha, conversa: Linha) {
  if (!podeProporVisita(conversa.resumo as Encaminhamento | null)) return;
  const [{ data: agora }, { data: msgs }] = await Promise.all([
    admin.from("pa_conversas").select("primeira_acao_humana_em").eq("id", conversa.id).single(),
    admin.from("pa_mensagens").select("autor, texto, criado_em").eq("conversa_id", conversa.id).in("autor", ["lead", "robo"]).order("id"),
  ]);
  if (agora?.primeira_acao_humana_em) return;
  const historico = (msgs ?? []) as Linha[];
  if (historico.some((m) => m.autor === "robo" && (m.texto ?? "").includes(MARCA_VISITA))) return;
  /* a pessoa já disse que não vem agora (em outro estado, viajando, espera chegar um carro): não propõe horário */
  if (!podeProporVisita(conversa.resumo as Encaminhamento | null, historico.filter((m) => m.autor === "lead").map((m) => String(m.texto ?? "")))) {
    await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "sistema", texto: "proposta de visita não enviada: o cliente disse que não vem agora" });
    return;
  }
  const ultimaDoLead = [...historico].reverse().find((m) => m.autor === "lead");
  if (!ultimaDoLead || Date.now() - new Date(ultimaDoLead.criado_em).getTime() > JANELA_MS) {
    await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "sistema", texto: "proposta de visita não enviada: o cliente escreveu há mais de 24 horas" });
    return;
  }
  const hoje = agoraSP();
  const proximos = Array.from({ length: 8 }, (_, i) => agoraSP(new Date(Date.now() + (i + 1) * 864e5)));
  const opcoes = horariosDeVisita(loja.horario ?? {}, hoje, proximos, (iso) => !!fechadoNoDia(iso, loja));
  const e = conversa.resumo as Encaminhamento;
  const rua = (loja.endereco ?? "").split(",")[0];
  const texto = mensagemDeVisita({
    nome: nomeDeGente(conversa.lead_nome) || null, opcoes, endereco: loja.endereco ?? null,
    carroDito: !!e?.veiculo && !/n[aã]o identificado|ver na conversa|an[uú]ncio pago|^pp garage/i.test(e.veiculo),
    enderecoJaFoi: !!rua && historico.some((m) => m.autor === "robo" && (m.texto ?? "").includes(rua)),
  });
  if (!texto || await timeEscreveu(conversa.id)) return;
  await enviarTexto(loja.phone_number_id, conversa.lead_wa, texto);
  await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "robo", texto });
  await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "sistema", texto: `Bia propôs a visita ao cliente: ${opcoes.join(" ou ")}` });
}

async function avisarGerente(loja: Linha, conversa: Linha) {
  const agora = new Date().toISOString();
  await admin.from("pa_conversas").update({ escalado_em: agora }).eq("id", conversa.id);
  if (loja.aviso_modo !== "whatsapp") {
    /* modo painel: o lead fica em vermelho no painel do gerente */
    await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "sistema", texto: "rodízio esgotado sem resposta: destacado no painel do gerente" });
    return true;
  }
  if (!loja.gerente_whatsapp || !loja.template_aviso_vendedor) {
    await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "sistema", texto: "rodízio esgotado sem resposta, e não há gerente cadastrado para avisar" });
    return false;
  }
  try {
    await enviarAvisoVendedor(loja.phone_number_id, loja.gerente_whatsapp, loja.template_aviso_vendedor,
      paramsAviso(conversa, conversa.resumo as Encaminhamento, "Ninguém do rodízio respondeu este lead."));
  } catch (err) {
    await registrarErro("aviso ao gerente", err, loja.id, conversa.id);
    return false;
  }
  await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "sistema", texto: `rodízio esgotado: gerente ${loja.gerente_nome ?? ""} avisado`.trim() });
  return true;
}

/* modelo na Meta: "Lead para você: {{1}}, {{2}}. Carro: {{3}}. Origem: {{4}}. {{5}} Responda pelo WhatsApp da loja." */
function paramsAviso(conversa: Linha, e: Encaminhamento, prefixo: string) {
  const detalhe = [prefixo, `Troca: ${e.troca}`, `Pagamento: ${e.pagamento}`, `Visita: ${e.visita}`, `Pendências: ${e.pendencias}`, e.resumo]
    .filter(Boolean).join(" · ");
  return [conversa.lead_nome || "cliente", foneLegivel(conversa.lead_wa), e.veiculo, conversa.origem, detalhe];
}

/* ===== painel de leads ===== */
/* cada pessoa do time entra com usuário e senha. Quem é gerente vê a loja inteira, com os leads dele no topo. */
type Resposta = { status: number; corpo: unknown };
const SAIU: Resposta = { status: 401, corpo: { erro: "Sua sessão terminou. Entre de novo." } };
/* entrou com a senha padrão: só consegue trocar a senha, nada mais */
const TROCAR: Resposta = { status: 403, corpo: { trocar_senha: true, erro: "Troque a senha padrão antes de usar o painel." } };

async function donoDaSessao(sessao: string) {
  if (sessao.length < 32) return null;
  const { data } = await admin.from("pa_sessoes").select("expira_em, pa_vendedores(*)").eq("token_hash", await resumoDoToken(sessao)).maybeSingle();
  // deno-lint-ignore no-explicit-any
  const pessoa = (data as any)?.pa_vendedores;
  return data && new Date(data.expira_em).getTime() > Date.now() && pessoa?.ativo ? pessoa as Linha : null;
}

async function entrarNoPainel(pedido: Linha): Promise<Resposta> {
  const recusa: Resposta = { status: 401, corpo: { erro: "Usuário ou senha incorretos." } };
  const usuario = normalizaUsuario(String(pedido.usuario ?? ""));
  const senha = String(pedido.senha ?? "");
  if (!usuario || !senha || senha.length > 200) return recusa;
  const { data: pessoa } = await admin.from("pa_vendedores").select("*").eq("usuario", usuario).maybeSingle();
  if (!pessoa?.ativo || !pessoa.senha_hash) { await confereSenha(senha, "pbkdf2$100000$00$00"); return recusa; } // mesmo tempo de resposta
  if (pessoa.bloqueado_ate && new Date(pessoa.bloqueado_ate).getTime() > Date.now()) {
    return { status: 429, corpo: { erro: `Muitas tentativas erradas. Tente de novo em ${BLOQUEIO_MIN} minutos ou peça uma senha nova ao gerente.` } };
  }
  if (!(await confereSenha(senha, pessoa.senha_hash))) {
    const falhas = (pessoa.falhas_login ?? 0) + 1;
    await admin.from("pa_vendedores").update(falhas >= MAX_FALHAS
      ? { falhas_login: 0, bloqueado_ate: new Date(Date.now() + BLOQUEIO_MIN * 60_000).toISOString() }
      : { falhas_login: falhas }).eq("id", pessoa.id);
    return recusa;
  }
  await admin.from("pa_vendedores").update({ falhas_login: 0, bloqueado_ate: null }).eq("id", pessoa.id);
  await admin.from("pa_sessoes").delete().eq("vendedor_id", pessoa.id).lt("expira_em", new Date().toISOString());
  const sessao = novoToken();
  await admin.from("pa_sessoes").insert({ token_hash: await resumoDoToken(sessao), vendedor_id: pessoa.id,
    expira_em: new Date(Date.now() + SESSAO_DIAS * 24 * 3600 * 1000).toISOString() });
  return { status: 200, corpo: { sessao, nome: pessoa.nome, trocar_senha: !!pessoa.trocar_senha } };
}

async function sairDoPainel(sessao: string, pedido: Linha = {}): Promise<Resposta> {
  /* quem sai do painel para de receber aviso de lead neste aparelho */
  const pessoa = sessao ? await donoDaSessao(sessao) : null;
  if (pessoa && typeof pedido.endpoint === "string") await admin.from("pa_push").delete().eq("endpoint", pedido.endpoint).eq("vendedor_id", pessoa.id);
  if (sessao) await admin.from("pa_sessoes").delete().eq("token_hash", await resumoDoToken(sessao));
  return { status: 200, corpo: { ok: true } };
}

/* o aparelho aceitou receber aviso de lead novo: guarda a inscrição dele (a mesma inscrição troca de dono se outra pessoa entrar ali) */
async function guardarPush(sessao: string, pedido: Linha): Promise<Resposta> {
  const pessoa = await donoDaSessao(sessao);
  if (!pessoa) return SAIU;
  const i = pedido.inscricao;
  const valida = i && typeof i.endpoint === "string" && /^https:\/\//.test(i.endpoint) && i.endpoint.length < 1000 &&
    typeof i.keys?.p256dh === "string" && typeof i.keys?.auth === "string" && i.keys.p256dh.length < 200 && i.keys.auth.length < 100;
  if (!valida) return { status: 400, corpo: { erro: "Inscrição de aviso inválida." } };
  /* ao abrir o painel, o celular só confere se continua cadastrado; não se cadastra sozinho. Assim, apagar o
     registro de alguém (reset) faz o painel voltar a pedir "Ativar avisos de lead", com a boas-vindas de novo. */
  if (pedido.conferir) {
    const { data: atual } = await admin.from("pa_push").select("vendedor_id").eq("endpoint", i.endpoint).maybeSingle();
    return { status: 200, corpo: { ok: atual?.vendedor_id === pessoa.id, registrado: atual?.vendedor_id === pessoa.id } };
  }
  const inscricao = { endpoint: i.endpoint, keys: { p256dh: i.keys.p256dh, auth: i.keys.auth } };
  await admin.from("pa_push").upsert({ endpoint: i.endpoint, vendedor_id: pessoa.id, inscricao });
  /* só quem tocou em "Ativar" recebe a boas-vindas (o painel antigo, ainda aberto em algum celular, também
     manda o cadastro ao abrir, sem "ativar", e esse não deve receber notificação) */
  if (!pedido.ativar && !pedido.teste) return { status: 200, corpo: { ok: true } };
  /* boas-vindas na hora, pelo mesmo caminho do aviso de lead: se ela aparecer, o celular está recebendo */
  const r = await enviarAvisos([{ endpoint: i.endpoint, inscricao }], {
    titulo: `Boas-vindas, ${primeiroNome(pessoa.nome)}!`,
    corpo: `Avisos ligados. A partir de agora, cada lead novo da ${(await nomeDaLoja(pessoa.loja_id))} aparece aqui, mesmo com o painel fechado.`,
    url: "/", tag: "boas-vindas",
  });
  return { status: 200, corpo: { ok: true, boas_vindas: r.enviados === 1 } };
}

async function nomeDaLoja(lojaId: string) {
  const { data } = await admin.from("pa_lojas").select("nome").eq("id", lojaId).maybeSingle();
  return data?.nome ?? "loja";
}

/* quantos celulares de cada pessoa ligaram o aviso de lead novo */
async function avisosPorPessoa(ids: string[]) {
  const conta = new Map<string, number>();
  if (!ids.length) return conta;
  const { data } = await admin.from("pa_push").select("vendedor_id").in("vendedor_id", ids);
  for (const r of data ?? []) conta.set(r.vendedor_id, (conta.get(r.vendedor_id) ?? 0) + 1);
  return conta;
}

/* lead novo chegou: avisa no celular todo mundo ativo da loja que ligou o aviso no painel */
async function avisarLeadNovo(loja: Linha, conversa: Linha) {
  const { data: equipe } = await admin.from("pa_vendedores").select("id").eq("loja_id", loja.id).eq("ativo", true);
  const ids = (equipe ?? []).map((v: Linha) => v.id);
  if (!ids.length) return;
  const { data: inscricoes } = await admin.from("pa_push").select("endpoint, inscricao").in("vendedor_id", ids);
  if (!inscricoes?.length) return;
  const nome = (conversa.lead_nome ?? "").trim().split(/\s+/)[0] || "Cliente novo";
  const { mortos } = await enviarAvisos(inscricoes, {
    titulo: `Lead novo: ${nome}`,
    corpo: conversa.origem === "Tráfego Pago" ? "Veio do anúncio. A Bia já está atendendo." : "A Bia já está atendendo.",
    url: "/", tag: conversa.id,
  });
  if (mortos.length) await admin.from("pa_push").delete().in("endpoint", mortos);
}

async function trocarSenha(sessao: string, pedido: Linha): Promise<Resposta> {
  const pessoa = await donoDaSessao(sessao);
  if (!pessoa) return SAIU;
  const nova = String(pedido.nova ?? "");
  if (!(await confereSenha(String(pedido.atual ?? ""), pessoa.senha_hash))) return { status: 400, corpo: { erro: "A senha atual está errada." } };
  if (nova.length < 6 || nova.length > 100) return { status: 400, corpo: { erro: "A senha nova precisa ter pelo menos 6 caracteres." } };
  if (nova === String(pedido.atual)) return { status: 400, corpo: { erro: "A senha nova precisa ser diferente da atual." } };
  await admin.from("pa_vendedores").update({ senha_hash: await hashSenha(nova), trocar_senha: false }).eq("id", pessoa.id);
  /* derruba as outras sessões: quem sabia a senha antiga sai dos outros aparelhos */
  await admin.from("pa_sessoes").delete().eq("vendedor_id", pessoa.id).neq("token_hash", await resumoDoToken(sessao));
  return { status: 200, corpo: { ok: true } };
}

async function lerPainel(sessao: string): Promise<Resposta> {
  const pessoa = await donoDaSessao(sessao);
  if (!pessoa) return SAIU;
  if (pessoa.trocar_senha) return TROCAR;
  const { data: loja } = await admin.from("pa_lojas").select("*").eq("id", pessoa.loja_id).single();

  const desde = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const [{ data: conversas }, { data: equipe }] = await Promise.all([
    admin.from("pa_conversas").select("*").eq("loja_id", loja.id).neq("estado", "encerrada").gte("ultima_msg_em", desde),
    admin.from("pa_vendedores").select("id, nome, usuario, ativo, ordem, no_rodizio, gerente, admin, ultimo_lead_em").eq("loja_id", loja.id),
  ]);
  const nomes = new Map<string, string>((equipe ?? []).map((v: Linha) => [v.id, v.nome]));
  const prazo = loja.prazo_repasse_min ?? 15;
  const hojeSP = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
  const inicioDoDia = new Date(`${hojeSP}T00:00:00-03:00`).toISOString();
  const cabecalho = { loja: loja.nome, numero_atendimento: loja.numero_atendimento ?? null, prazo_repasse_min: prazo, horario: situacaoHorario(loja.horario ?? {}, new Date(), loja).texto, atualizado_em: new Date().toISOString(), nome: pessoa.nome, eu: pessoa.id };
  const meus = painelConsultor(conversas ?? [], pessoa.id, nomes, prazo);
  if (!pessoa.gerente) return { status: 200, corpo: { ...cabecalho, quem: "consultor", ...meus } };
  return { status: 200, corpo: {
    ...cabecalho, quem: "gerente", voce: meus,
    ...painelGerente(conversas ?? [], nomes, prazo, Date.now(), inicioDoDia),
    equipe: equipeDoPainel((equipe ?? []).filter((v: Linha) => !v.admin), conversas ?? [], await avisosPorPessoa((equipe ?? []).map((v: Linha) => v.id))),
    ...(pessoa.admin ? { admin: { ...await dadosDoAdmin(loja, nomes, inicioDoDia), estoque: await estoqueDaLoja(loja.id) } } : {}),
  } };
}

/* quando o estoque da Bia foi atualizado pela última vez e quantos carros tem: estoque velho faz a Bia oferecer carro vendido */
async function estoqueDaLoja(lojaId: string) {
  const [{ data }, { data: rotina }] = await Promise.all([
    admin.from("pa_veiculos").select("atualizado_em").eq("loja_id", lojaId).eq("disponivel", true).order("atualizado_em", { ascending: false }),
    admin.from("pa_saude").select("em, detalhe").eq("chave", "estoque").maybeSingle(),
  ]);
  return { carros: data?.length ?? 0, atualizado_em: data?.[0]?.atualizado_em ?? null, rotina: rotina ?? null };
}

/* administrador da Moza: saúde, erros, números e conversas da semana */
async function dadosDoAdmin(loja: Linha, nomes: Map<string, string>, inicioDoDia: string) {
  const desde = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const [{ data: conversas }, { data: erros }, { data: saude }] = await Promise.all([
    admin.from("pa_conversas").select("*").eq("loja_id", loja.id).gte("iniciada_em", desde).order("iniciada_em", { ascending: false }).limit(300),
    admin.from("pa_erros").select("onde, conversa_id, mensagem, vezes, primeiro_em, ultimo_em").or(`loja_id.eq.${loja.id},loja_id.is.null`)
      .gte("ultimo_em", desde).order("ultimo_em", { ascending: false }).limit(50),
    admin.from("pa_saude").select("chave, em, detalhe"),
  ]);
  const ids = (conversas ?? []).map((c: Linha) => c.id);
  const { data: mensagens } = ids.length
    ? await admin.from("pa_mensagens").select("conversa_id, autor, custo_usd").in("conversa_id", ids)
    : { data: [] };
  return painelAdmin({ conversas: conversas ?? [], mensagens: mensagens ?? [], erros: erros ?? [], saude: saude ?? [], vendedores: nomes, lojaAtiva: !!loja.ativo, inicioDoDia });
}

/* a conversa inteira de um lead, com as mensagens do sistema (encaminhamento, repasse, erros), só para o admin */
async function lerConversa(sessao: string, id: string): Promise<Resposta> {
  const pessoa = await donoDaSessao(sessao);
  if (!pessoa) return SAIU;
  if (pessoa.trocar_senha) return TROCAR;
  if (!pessoa.admin) return { status: 403, corpo: { erro: "Só o administrador abre a conversa inteira." } };
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { status: 404, corpo: { erro: "Conversa não encontrada." } };
  const { data: conversa } = await admin.from("pa_conversas").select("*").eq("id", id).eq("loja_id", pessoa.loja_id).maybeSingle();
  if (!conversa) return { status: 404, corpo: { erro: "Conversa não encontrada." } };
  const { data: mensagens } = await admin.from("pa_mensagens").select("autor, tipo, texto, custo_usd, criado_em").eq("conversa_id", id).order("id");
  return { status: 200, corpo: { conversa, mensagens: mensagens ?? [] } };
}

/* alguém ativo do time desta loja, que não seja o admin da Moza */
async function pessoaDaLoja(id: unknown, lojaId: string) {
  const paraId = typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
  const { data } = paraId ? await admin.from("pa_vendedores").select("*").eq("id", paraId).eq("loja_id", lojaId).eq("ativo", true).eq("admin", false).maybeSingle() : { data: null };
  return data as Linha | null;
}

/* passar um lead para alguém: com o robô ou na fila da noite, o robô sai da conversa na hora e quem recebe continua pelo aplicativo */
async function passarConversa(conversa: Linha, para: Linha, gerente: Linha, agora: string) {
  const tentativas: string[] = conversa.tentativas ?? [];
  await admin.from("pa_conversas").update({
    estado: "encaminhada", vendedor_id: para.id, fixado_por: "gerente", transferido_em: agora, avisado_em: agora, escalado_em: null,
    encaminhado_em: conversa.encaminhado_em ?? agora, tentativas: tentativas.includes(para.id) ? tentativas : [...tentativas, para.id],
    resumo: conversa.resumo ?? { motivo: "passado_pelo_gerente", consultor: "nenhum", veiculo: conversa.origem === "Tráfego Pago" ? "anúncio pago (ver na conversa)" : conversa.origem_detalhe?.veiculo_texto || "ver na conversa",
      troca: "ver na conversa", pagamento: "ver na conversa", visita: "ver na conversa", pendencias: "ver na conversa", resumo: "Passado pelo gerente; a conversa está no WhatsApp da loja." },
  }).eq("id", conversa.id);
  const quem = primeiroNome(gerente.nome);
  await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "sistema",
    texto: para.id === gerente.id ? `${quem} puxou o lead para si` : `${quem} passou o lead para ${para.nome}` });
}

/* ações do gerente: passar um lead (inclusive para ele mesmo), ligar e desligar alguém do rodízio, marcar "não é lead" */
async function agirPainel(sessao: string, pedido: Linha): Promise<Resposta> {
  const gerente = await donoDaSessao(sessao);
  if (!gerente) return SAIU;
  if (gerente.trocar_senha) return TROCAR;
  /* "Já chamei": com o número da Bia separado, o sistema não vê a resposta do consultor (sai do número da loja).
     Quem está com o lead, ou o gerente, marca no painel; isso conta como primeira resposta e para o repasse. */
  if (pedido.acao === "atendi") {
    const cid = typeof pedido.conversa_id === "string" && /^[0-9a-f-]{36}$/i.test(pedido.conversa_id) ? pedido.conversa_id : null;
    const { data: c } = cid ? await admin.from("pa_conversas").select("*").eq("id", cid).eq("loja_id", gerente.loja_id).neq("estado", "encerrada").maybeSingle() : { data: null };
    if (!c) return { status: 404, corpo: { erro: "Esse lead não está mais aberto. Atualize o painel." } };
    if (c.vendedor_id !== gerente.id && !gerente.gerente) return { status: 403, corpo: { erro: "Esse lead está com outra pessoa." } };
    const agoraAtendi = new Date().toISOString();
    await admin.from("pa_conversas").update({
      estado: "encaminhada", vendedor_id: c.vendedor_id ?? gerente.id, encaminhado_em: c.encaminhado_em ?? agoraAtendi,
      primeira_acao_humana_em: c.primeira_acao_humana_em ?? agoraAtendi, ultima_acao_humana_em: agoraAtendi,
    }).eq("id", c.id);
    await admin.from("pa_mensagens").insert({ conversa_id: c.id, autor: "sistema", texto: `${primeiroNome(gerente.nome)} marcou que já chamou o cliente pelo WhatsApp da loja` });
    return { status: 200, corpo: { ok: true } };
  }
  if (!gerente.gerente) return { status: 403, corpo: { erro: "Só o gerente faz mudanças no painel." } };
  const uuid = (v: unknown) => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : null;
  const agora = new Date().toISOString();
  const quem = primeiroNome(gerente.nome);

  if (pedido.acao === "rodizio") {
    const id = uuid(pedido.vendedor_id);
    const { data: pessoa } = id ? await admin.from("pa_vendedores").update({ no_rodizio: !!pedido.no_rodizio })
      .eq("id", id).eq("loja_id", gerente.loja_id).eq("admin", false).select("nome").maybeSingle() : { data: null };
    return pessoa ? { status: 200, corpo: { ok: true } } : { status: 404, corpo: { erro: "Pessoa não encontrada." } };
  }

  /* quem esqueceu a senha: o gerente gera uma nova, vê uma vez e passa para a pessoa. Ela sai de todos os aparelhos
     e troca a senha no próximo acesso. */
  if (pedido.acao === "nova_senha") {
    const id = uuid(pedido.vendedor_id);
    const senha = senhaPadrao();
    const { data: pessoa } = id ? await admin.from("pa_vendedores").update({ senha_hash: await hashSenha(senha), trocar_senha: true, falhas_login: 0, bloqueado_ate: null })
      .eq("id", id).eq("loja_id", gerente.loja_id).eq("admin", false).select("id, nome, usuario").maybeSingle() : { data: null };
    if (!pessoa) return { status: 404, corpo: { erro: "Pessoa não encontrada." } };
    await admin.from("pa_sessoes").delete().eq("vendedor_id", pessoa.id);
    return { status: 200, corpo: { ok: true, nome: pessoa.nome, usuario: pessoa.usuario, senha } };
  }

  /* vários leads de uma vez para a mesma pessoa (Kauan, 07/11/2026): o gerente marca os leads no painel e escolhe quem recebe */
  if (pedido.acao === "passar_varios") {
    const para = await pessoaDaLoja(pedido.para, gerente.loja_id);
    if (!para) return { status: 404, corpo: { erro: "Pessoa não encontrada." } };
    const ids = Array.isArray(pedido.conversa_ids) ? [...new Set(pedido.conversa_ids.map(uuid).filter(Boolean))].slice(0, 100) as string[] : [];
    if (!ids.length) return { status: 400, corpo: { erro: "Marque pelo menos um lead." } };
    const { data: conversas } = await admin.from("pa_conversas").select("*").in("id", ids).eq("loja_id", gerente.loja_id).neq("estado", "encerrada");
    for (const c of conversas ?? []) await passarConversa(c, para, gerente, agora);
    const passados = conversas?.length ?? 0;
    return { status: 200, corpo: { ok: true, passados, fora: ids.length - passados, para: para.nome } };
  }

  const id = uuid(pedido.conversa_id);
  const { data: conversa } = id ? await admin.from("pa_conversas").select("*").eq("id", id).eq("loja_id", gerente.loja_id).neq("estado", "encerrada").maybeSingle() : { data: null };
  if (!conversa) return { status: 404, corpo: { erro: "Esse lead não está mais aberto. Atualize o painel." } };

  if (pedido.acao === "passar") {
    const para = await pessoaDaLoja(pedido.para, gerente.loja_id);
    if (!para) return { status: 404, corpo: { erro: "Pessoa não encontrada." } };
    await passarConversa(conversa, para, gerente, agora);
    return { status: 200, corpo: { ok: true } };
  }

  if (pedido.acao === "nao_e_lead") {
    await admin.from("pa_conversas").update({ estado: "encerrada" }).eq("id", conversa.id);
    await admin.from("pa_ignorados").upsert({ loja_id: gerente.loja_id, wa: conversa.lead_wa, motivo: `marcado por ${quem}` });
    await admin.from("pa_mensagens").insert({ conversa_id: conversa.id, autor: "sistema", texto: `${quem} marcou como "não é lead": o robô não responde mais este contato` });
    return { status: 200, corpo: { ok: true } };
  }
  return { status: 400, corpo: { erro: "Ação desconhecida." } };
}
