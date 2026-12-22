// Simulador: roda conversas inteiras com o prompt e o código reais (conversa.ts), sem WhatsApp e sem banco.
// O encaminhamento é de mentira, mas segue a regra real do horário: loja aberta avisa, loja fechada vai para a fila.
// Serve para calibrar o robô antes de ligar a loja e depois de cada ajuste de prompt.
import type Anthropic from "npm:@anthropic-ai/sdk";
import { abertura, aberturaCurta, notaDepoisDaPassagem, reescreverVendido, ondeContinua, despedidaPadrao, exigirConvite, notaDepoisDoConvite, PERGUNTA_INICIAL, notasDaConversa, polir, semAvisoRepetido, semLinks, visitaReal, type Encaminhamento, montarMensagens, rodarTurno } from "./conversa.ts";
import { pessoaPedida } from "./rodizio.ts";
import { notaDeSaida, notasDoAssunto } from "./assuntos.ts";
import { type Lote, pedirFotos, rotuloFotos } from "./fotos.ts";
import { agoraSP, citaVendido, conferirAnuncio, contextoTurno, notaDeCor, notaDoAnuncio, notaDoTeto, type Loja, promptSistema, situacaoHorario, type Veiculo } from "./prompt.ts";

export type Cenario = {
  nome: string;
  agora?: string;               // ISO; padrão: agora
  canal?: string;               // origem lida do link ou do anúncio
  veiculo_texto?: string | null; // o que o link do portal diz do carro
  /* conversa real copiada do banco: o mesmo origem_detalhe gravado no início (texto do anúncio pago em referral.body) */
  origem_detalhe?: { veiculo_texto?: string | null; referral?: { body?: string | null } | null } | null;
  ficha_id?: string | null;     // carro do estoque amarrado ao anúncio
  ficha_busca?: string | null;  // ou um trecho do título, para cenários escritos sem saber o id
  lead_nome?: string | null;    // nome do perfil do WhatsApp do lead
  mensagens: string[];          // uma entrada por turno do lead (várias linhas = várias mensagens seguidas)
  passada_antes_do_turno?: number; // a partir deste turno (0 = primeiro), a conversa já foi passada ao consultor e ninguém respondeu
};

type Linha = { autor: "lead" | "robo"; texto: string; bruto?: string /* o que o modelo escreveu antes do polimento, para achar filtro que corta demais */ };

export async function simular(
  cliente: Anthropic,
  // deno-lint-ignore no-explicit-any
  loja: Record<string, any>,
  pedido: { cenarios?: Cenario[]; estoque?: Veiculo[] },
) {
  const estoque = pedido.estoque ?? [];
  const sistema = promptSistema(loja as Loja, estoque);
  const rodar = async (c: Cenario) => {
    const quando = c.agora ? new Date(c.agora) : new Date();
    const historico: Linha[] = [];
    const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const ficha = estoque.find((v) => v.id === c.ficha_id)
      ?? (c.ficha_busca ? estoque.find((v) => norm(v.titulo).includes(norm(c.ficha_busca!))) : undefined) ?? null;
    let custo = 0, encaminhamento: Encaminhamento | null = null, erro: string | null = null;
    const jaEnviadas = new Map<string, number>();
    /* mesma conferência do real: carros do anúncio pago que já saíram do estoque */
    /* lê como o real (index.ts): o anúncio pago vem em origem_detalhe.referral.body. Cenários antigos traziam o
       origem_detalhe inteiro em veiculo_texto; aceita os dois e nunca passa objeto adiante como texto */
    const det = c.origem_detalhe ?? (c.veiculo_texto && typeof c.veiculo_texto === "object" ? c.veiculo_texto as Cenario["origem_detalhe"] : null);
    const veiculoTexto = det ? det.veiculo_texto ?? null : (typeof c.veiculo_texto === "string" ? c.veiculo_texto : null);
    const textoAnuncio = c.canal === "Tráfego Pago" && !ficha ? det?.referral?.body ?? veiculoTexto : null;
    const vendidos = textoAnuncio ? conferirAnuncio(textoAnuncio, estoque).vendidos : [];
    for (const [i, msg] of c.mensagens.entries()) {
      historico.push({ autor: "lead", texto: msg });
      const depois = c.passada_antes_do_turno != null && i >= c.passada_antes_do_turno;
      const horario = situacaoHorario(loja.horario ?? {}, quando, loja);
      const saida = depois ? null : notaDeSaida(historico, loja.endereco);
      const messages = montarMensagens(historico, contextoTurno({
        agora: agoraSP(quando), horario: horario.texto, canal: c.canal ?? "Não identificado",
        veiculoAnuncio: veiculoTexto, ficha, primeiroTurno: i === 0, nome: c.lead_nome ?? null,
        notas: [...notasDaConversa(historico, loja.endereco, (c.lead_nome ?? "").trim().split(/\s+/)[0] || null), ...[notaDeCor(historico, estoque)].filter((n): n is string => !!n),
          ...[notaDoAnuncio(textoAnuncio, estoque)].filter((n): n is string => !!n),
          ...(depois ? [] : [notaDoTeto(historico, estoque)].filter((n): n is string => !!n)),
          ...notasDoAssunto(historico, loja, depois), ...(saida ? [saida] : []),
          ...(depois ? [notaDepoisDaPassagem(false)] : [notaDepoisDoConvite(historico, loja.endereco)].filter((n): n is string => !!n))],
      }));
      if (!messages) break;
      const lotes: Lote[] = [];
      try {
        const t = await rodarTurno({
          cliente, modelo: loja.modelo, esforco: loja.esforco, sistema, messages,
          aoPedirFotos: (carro) => { const r = pedirFotos(estoque, carro, jaEnviadas); if (r.lote) lotes.push(r.lote); return r.paraModelo; },
          validar: depois || saida ? undefined : exigirConvite(historico, loja.endereco),
          cobrarEncaminhamento: !depois && !!notaDepoisDoConvite(historico, loja.endereco),
          conferir: vendidos.length ? (t) => citaVendido(t, vendidos) ? reescreverVendido(vendidos.map((v) => v.rotulo)) : null : undefined,
          aoEncaminhar: async (e) => {
            if (depois) return { ok: true, vendedor: null, atualizado: true, onde: ondeContinua(loja.numero_atendimento) };
            /* mesma regra do real: cliente que pede alguém do time pelo nome vai para essa pessoa */
            const equipe = ((loja.equipe ?? []) as string[]).map((nome, ordem) => ({ id: nome, nome, ativo: true, ordem, ultimo_lead_em: null }));
            const pedida = pessoaPedida(equipe, e.consultor)?.nome ?? null;
            const onde = ondeContinua(loja.numero_atendimento);
            return horario.aberta
              ? { ok: true, vendedor: pedida ?? "consultor da vez", nomeado: !!pedida, onde }
              : { ok: true, vendedor: pedida, nomeado: !!pedida, fila: true, abre: horario.abre, onde };
          },
        });
        custo += t.custo;
        /* o histórico aqui já tem a mensagem do lead deste turno, igual ao atendimento real */
        let texto = polir((t.textos.length ? t.textos : t.encaminhado ? [despedidaPadrao(t.encaminhado)] : []).join("\n\n"), historico, !!t.encaminhado, (c.lead_nome ?? "").trim().split(/\s+/)[0] || null);
        texto = semLinks(texto, loja.site);
        if (!texto && t.encaminhado) texto = despedidaPadrao(t.encaminhado);
        if (!texto && i === 0) texto = PERGUNTA_INICIAL;
        if (i === 0 && texto) texto = `${loja.aviso_inicial || abertura({ loja: loja.nome, assistente: loja.nome_assistente, nomeDoLead: c.lead_nome, quando, curta: aberturaCurta(t.encaminhamento?.motivo) })}\n\n${semAvisoRepetido(texto, msg)}`;
        /* no real, as fotos saem depois da abertura e antes do texto; aqui ficam numa linha própria, com o rótulo do painel */
        if (i === 0 && texto && lotes.length) {
          const [oi, ...resto] = texto.split("\n\n");
          texto = [oi, ...lotes.map((l) => rotuloFotos(l.titulo, l.caminhos.length, l.de + l.caminhos.length, l.total)), ...resto].join("\n\n");
        } else if (lotes.length) texto = [...lotes.map((l) => rotuloFotos(l.titulo, l.caminhos.length, l.de + l.caminhos.length, l.total)), texto].join("\n\n");
        historico.push({ autor: "robo", texto: texto || "[o robô não respondeu]", bruto: t.textos.join("\n\n") });
        if (t.encaminhamento && depois) { encaminhamento = t.encaminhamento; continue; }
        if (t.encaminhamento) { encaminhamento = { ...t.encaminhamento, visita: visitaReal(t.encaminhamento.visita, historico, loja.endereco) }; break; }
      } catch (e) {
        erro = String((e as Error)?.message ?? e);
        break;
      }
    }
    return { nome: c.nome, agora: agoraSP(quando), canal: c.canal ?? "Não identificado", ficha: ficha?.titulo ?? null, historico, encaminhamento, custo_usd: Number(custo.toFixed(5)), erro };
  };
  /* em paralelo: a função tem limite de tempo por chamada */
  const resultados = await Promise.all((pedido.cenarios ?? []).map(rodar));
  return { modelo: loja.modelo, custo_total_usd: Number(resultados.reduce((s, r) => s + r.custo_usd, 0).toFixed(4)), resultados };
}
