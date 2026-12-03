import "server-only"
import { cache } from "react"
import { createClient } from "@supabase/supabase-js"
import { createComunidadeServiceClient } from "@/lib/supabase/comunidade"
import {
  ORDEM_STATUS_RADAR,
  calcularLiberacao,
  prazoEncerrado,
  ehStatusRadar,
  type Dia,
  type Liberacao,
  type Respostas,
  type StatusRadar,
} from "@/lib/desafio"

/**
 * A jornada da aluna no Desafio Empreendedora Anônima (comunidade.desafio_*).
 *
 * Nada aqui é cacheado entre requests: é dado de uma aluna só, e uma missão
 * que aparece como pendente depois de concluída seria pior que não ter
 * contador nenhum.
 *
 * Service client e não a sessão + RLS, pelo mesmo motivo do progresso das
 * aulas: as tabelas não têm policy para `authenticated` de propósito. Quem
 * chama já passou pelo guard, e o e-mail vem SEMPRE da sessão — nunca do
 * cliente. É o que impede um POST de gravar missão no nome de outra.
 */

const norm = (email: string) => email.toLowerCase().trim()

// ─────────────────────────────────────────────────────────────
// Progresso
// ─────────────────────────────────────────────────────────────

export type ProgressoDoDia = {
  dia: number
  /** Em que passo ela parou. O modal reabre aqui. */
  passo: number
  respostas: Respostas
  concluido: boolean
  concluidoEm: string | null
}

export type Jornada = {
  /** Por número do dia. */
  dias: Map<number, ProgressoDoDia>
  concluidos: Set<number>
  /** Quantas empresas ela tem no Radar hoje (as não arquivadas). */
  empresasNoRadar: number
  /** Até que semana ela pode ir, contando da compra do Desafio. */
  liberacao: Liberacao
}

/**
 * Tudo que a página do Desafio precisa saber sobre esta aluna, em duas
 * consultas. Progresso e Radar vêm juntos porque a jornada mostra os dois na
 * mesma tela: o anel dos dias e o contador de empresas.
 */
export async function getJornada(email: string): Promise<Jornada> {
  const db = createComunidadeServiceClient()
  const e = norm(email)

  const [progresso, radar, inicio] = await Promise.all([
    db
      .from("desafio_progresso")
      .select("dia, passo, respostas, completed_at")
      .eq("email", e),
    db
      .from("desafio_radar")
      .select("id", { count: "exact", head: true })
      .eq("email", e)
      .is("arquivada_em", null),
    getInicioDoDesafio(e),
  ])

  if (progresso.error) {
    console.error("[desafio] getJornada progresso:", progresso.error.message)
  }
  if (radar.error) {
    console.error("[desafio] getJornada radar:", radar.error.message)
  }

  const dias = new Map<number, ProgressoDoDia>()
  const concluidos = new Set<number>()

  for (const row of progresso.data ?? []) {
    dias.set(row.dia, {
      dia: row.dia,
      passo: row.passo,
      respostas: (row.respostas ?? {}) as Respostas,
      concluido: row.completed_at !== null,
      concluidoEm: row.completed_at,
    })
    if (row.completed_at !== null) concluidos.add(row.dia)
  }

  return {
    dias,
    concluidos,
    empresasNoRadar: radar.count ?? 0,
    liberacao: calcularLiberacao(inicio),
  }
}

// ─────────────────────────────────────────────────────────────
// Vídeos no bucket privado
// ─────────────────────────────────────────────────────────────

/** Longa o bastante para um dia aberto numa aba e assistido horas depois. */
const VIDEO_TTL = 60 * 60 * 12

/**
 * Troca o `storage://bucket/caminho` dos vídeos (e áudios) do dia por uma
 * signed URL.
 *
 * O conteúdo do dia é estático (vive no código), mas o arquivo mora num
 * bucket privado: a URL que chega ao navegador é gerada aqui, por quem já
 * passou pelo guard do Desafio. Falhou a assinatura, o passo fica sem vídeo
 * e mostra a cartela "a gravação está sendo preparada" — melhor que um player
 * quebrado.
 */
export async function assinarVideosDoDia(dia: Dia): Promise<Dia> {
  const db = createComunidadeServiceClient()
  const passos = await Promise.all(
    dia.passos.map(async (passo) => {
      const ref =
        passo.tipo === "video"
          ? passo.videoUrl
          : passo.tipo === "audio"
            ? passo.audioUrl
            : passo.tipo === "radar"
              ? passo.audioAbaixoDaMeta
              : undefined
      if (!ref?.startsWith("storage://")) return passo
      const caminho = ref.slice("storage://".length)
      const barra = caminho.indexOf("/")
      const { data, error } = await db.storage
        .from(caminho.slice(0, barra))
        .createSignedUrl(caminho.slice(barra + 1), VIDEO_TTL)
      if (error) console.error(`[desafio] assinar ${passo.tipo}:`, error.message)
      return passo.tipo === "video"
        ? { ...passo, videoUrl: data?.signedUrl }
        : passo.tipo === "audio"
          ? { ...passo, audioUrl: data?.signedUrl }
          : { ...passo, audioAbaixoDaMeta: data?.signedUrl }
    })
  )
  return { ...dia, passos }
}

// ─────────────────────────────────────────────────────────────
// Início do Desafio (para a liberação por semana)
// ─────────────────────────────────────────────────────────────

const POSITIVOS = new Set(["PURCHASE_APPROVED", "PURCHASE_COMPLETE"])
// O pedido de reembolso (PURCHASE_PROTEST) tira o produto, mas NÃO zera o
// início: se ela cancelar o pedido, o prazo segue contando da compra.
const NEGATIVOS = new Set(["PURCHASE_REFUNDED", "PURCHASE_CHARGEBACK"])

/** Escapa curingas do ILIKE: o e-mail é comparado sem caixa, não como padrão. */
const semCuringas = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`)

/**
 * Quando o Desafio dela começou a contar: a compra válida mais recente.
 *
 * Lê as MESMAS duas origens de `comunidade.refresh_desafio_entitlement` — o
 * postback que chega no CRM (public.hotmart_transactions, filtrado pelos
 * produtos de `desafio_products`) e o que o portal recebe por conta própria
 * (desafio_purchases). "Válida mais recente" = a primeira aprovação depois do
 * último reembolso/chargeback: quem pediu reembolso e comprou de novo recomeça
 * a contar; o PURCHASE_COMPLETE que chega semanas depois da aprovação não
 * empurra a data para frente.
 *
 * Sem compra mas com cortesia, vale a data da cortesia. Sem nada (admin
 * conferindo, ou dado faltando), null — e aí nada trava por semana: errar
 * para o lado de não bloquear uma aluna que pagou.
 */
const getInicioDoDesafio = cache(async (e: string): Promise<Date | null> => {
  const db = createComunidadeServiceClient()
  // public.hotmart_transactions é do CRM e não está nos tipos do portal.
  const publico = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })

  const [produtos, doPortal, cortesia] = await Promise.all([
    db.from("desafio_products").select("hotmart_product_id"),
    db.from("desafio_purchases").select("event_type, occurred_at").ilike("email", semCuringas(e)),
    db.from("desafio_grants").select("created_at").ilike("email", semCuringas(e)).maybeSingle(),
  ])

  const ids = (produtos.data ?? []).map((p) => p.hotmart_product_id)
  const doCrm = ids.length
    ? await publico
        .from("hotmart_transactions")
        .select("event_type, creation_date")
        .in("hotmart_product_id", ids)
        .ilike("buyer_email", semCuringas(e))
    : { data: [], error: null }

  for (const r of [produtos, doPortal, cortesia, doCrm]) {
    if (r.error) console.error("[desafio] getInicioDoDesafio:", r.error.message)
  }

  const eventos = [
    ...(doPortal.data ?? []).map((r) => ({ tipo: r.event_type, quando: r.occurred_at })),
    ...((doCrm.data ?? []) as { event_type: string; creation_date: string }[]).map((r) => ({
      tipo: r.event_type,
      quando: r.creation_date,
    })),
  ]
    .filter((ev) => ev.quando && (POSITIVOS.has(ev.tipo) || NEGATIVOS.has(ev.tipo)))
    .sort((a, b) => new Date(a.quando).getTime() - new Date(b.quando).getTime())

  let inicio: string | null = null
  for (const ev of eventos) {
    if (NEGATIVOS.has(ev.tipo)) inicio = null
    else if (inicio === null) inicio = ev.quando
  }

  const data = inicio ?? cortesia.data?.created_at ?? null
  return data ? new Date(data) : null
})

/**
 * O prazo do Desafio desta aluna acabou. Sai do mesmo início da liberação por
 * semana — memoizado por request, então o guard e a jornada leem uma vez só.
 * Quem decide se admin escapa é o chamador.
 */
export async function desafioEncerrado(email: string): Promise<boolean> {
  return prazoEncerrado(await getInicioDoDesafio(norm(email)))
}

/**
 * Libera o Marketplace (conexaomultimeta.com.br) de bônus para quem chegou no
 * Dia 8. O marketplace barra closer que não está ativa em
 * `marketplace.authorized_emails`; é essa linha que entra aqui.
 *
 * - `authorized_at` é o início do Desafio (a compra), não hoje: no Dia 8 ela já
 *   passou dos 7 dias de garantia, e a espera de 7 dias que o marketplace
 *   conta a partir dessa data não a trava de novo.
 * - Quem já está `active` fica intocada: reescrever `authorized_at` por abrir
 *   um dia poderia empurrar a espera de 7 dias para frente e trancar quem já
 *   estava dentro.
 * - Linha `revoked` é REATIVADA. O bônus do Desafio é um direito próprio: quem
 *   chegou aqui tem `has_desafio` e o prazo em aberto (ver `requireDesafio`),
 *   ou seja, pagou o Desafio e cumpriu oito dias dele. Um reembolso do Método
 *   não cancela isso — e como a tabela tem UMA linha por e-mail, com um único
 *   `status`, deixá-la revogada era negar o bônus em silêncio por causa de
 *   outro produto. Era o caso que o suporte via como "não liberou e não sei
 *   por quê".
 * - Idempotente e seguro sob corrida: a inserção ignora conflito e a
 *   reativação casa só com linha revogada, então dois renders simultâneos não
 *   se atropelam.
 * - O sync marketplace → comunidade (pg_cron) vai ver a linha nova; para ela,
 *   que já está ativa no portal, só confirma o que existe.
 */
export async function liberarMarketplace(email: string): Promise<void> {
  const e = norm(email)
  const inicio = await getInicioDoDesafio(e)
  const marketplace = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  ).schema("marketplace")

  const { error: erroAoInserir } = await marketplace.from("authorized_emails").upsert(
    {
      email: e,
      status: "active",
      source: "desafio",
      authorized_at: (inicio ?? new Date()).toISOString(),
    },
    { onConflict: "email", ignoreDuplicates: true }
  )
  if (erroAoInserir) {
    console.error("[desafio] liberarMarketplace (insert):", erroAoInserir.message)
    return
  }

  // `source` passa a 'desafio' porque é o que sustenta o acesso agora — sem
  // isso a linha fica como um reembolso que voltou sozinho. `authorized_at` só
  // é reescrito quando sabemos a data da compra; sem ela, a data antiga da
  // linha é melhor que hoje, que recomeçaria a espera de 7 dias.
  const { error: erroAoReativar } = await marketplace
    .from("authorized_emails")
    .update({
      status: "active",
      source: "desafio",
      revoked_at: null,
      ...(inicio && { authorized_at: inicio.toISOString() }),
    })
    .eq("email", e)
    .eq("status", "revoked")
  if (erroAoReativar) {
    console.error("[desafio] liberarMarketplace (reativar):", erroAoReativar.message)
  }
}

/**
 * Guarda o avanço da missão: as respostas até aqui e o passo em que ela está.
 *
 * As respostas são MESCLADAS com o que já existe, não substituídas. Um passo
 * grava só as chaves dele, e a aluna atravessa o dia em pedaços — sobrescrever
 * o objeto inteiro apagaria o formulário anterior a cada clique. A mesclagem
 * acontece no banco (`respostas || excluded.respostas`) para não depender de
 * uma leitura antes da escrita, que perderia a corrida com dois cliques
 * rápidos.
 *
 * `passo` nunca retrocede: ela pode voltar para reler um passo sem que isso
 * desfaça o progresso dela.
 */
export async function salvarPasso(
  email: string,
  dia: number,
  passo: number,
  respostas: Respostas
): Promise<string | null> {
  const db = createComunidadeServiceClient()
  const { error } = await db.rpc("desafio_salvar_passo", {
    p_email: norm(email),
    p_dia: dia,
    p_passo: passo,
    p_respostas: respostas,
  })
  if (error) {
    console.error("[desafio] salvarPasso:", error.message)
    return error.message
  }
  return null
}

/**
 * Conclui o dia. Grava as últimas respostas e estampa `completed_at`.
 *
 * Idempotente e sem reescrever a data: concluir de novo (ela editou uma
 * resposta de um dia passado) atualiza as respostas e mantém o
 * `completed_at` original — a data em que ela concluiu é fato, e uma revisão
 * três dias depois não a desfaz.
 */
export async function concluirDia(
  email: string,
  dia: number,
  respostas: Respostas
): Promise<string | null> {
  const db = createComunidadeServiceClient()
  const { error } = await db.rpc("desafio_concluir_dia", {
    p_email: norm(email),
    p_dia: dia,
    p_respostas: respostas,
  })
  if (error) {
    console.error("[desafio] concluirDia:", error.message)
    return error.message
  }
  return null
}

// ─────────────────────────────────────────────────────────────
// Radar
// ─────────────────────────────────────────────────────────────

export type Empresa = {
  id: string
  nome: string
  segmento: string | null
  contato: string | null
  /** Telefone/WhatsApp de quem ela vai abordar. */
  telefone: string | null
  /** AAAA-MM-DD. Ela pode informar; senão, é gravado na primeira abordagem. */
  primeiroContatoEm: string | null
  origem: string | null
  diaOrigem: number | null
  /** Estágio comercial. "no-radar" até ela mandar a primeira abordagem. */
  status: string
  proximaAcao: string | null
  proximaAcaoEm: string | null
  notas: Record<string, unknown>
}

/** As empresas do Radar desta aluna, as primeiras primeiro. */
export async function getRadar(email: string): Promise<Empresa[]> {
  const db = createComunidadeServiceClient()
  const { data, error } = await db
    .from("desafio_radar")
    .select(
      "id, nome, segmento, contato, telefone, primeiro_contato_em, origem, dia_origem, status, proxima_acao, proxima_acao_em, notas"
    )
    .eq("email", norm(email))
    .is("arquivada_em", null)
    .order("created_at", { ascending: true })

  if (error) {
    console.error("[desafio] getRadar:", error.message)
    return []
  }
  return (data ?? []).map(paraEmpresa)
}

/** Linha do banco → o que a tela usa. */
function paraEmpresa(r: {
  id: string
  nome: string
  segmento: string | null
  contato: string | null
  telefone: string | null
  primeiro_contato_em: string | null
  origem: string | null
  dia_origem: number | null
  status: string
  proxima_acao: string | null
  proxima_acao_em: string | null
  notas: unknown
}): Empresa {
  return {
    id: r.id,
    nome: r.nome,
    segmento: r.segmento,
    contato: r.contato,
    telefone: r.telefone,
    primeiroContatoEm: r.primeiro_contato_em,
    origem: r.origem,
    diaOrigem: r.dia_origem,
    status: r.status,
    proximaAcao: r.proxima_acao,
    proximaAcaoEm: r.proxima_acao_em,
    notas: (r.notas ?? {}) as Record<string, unknown>,
  }
}

export type AddEmpresa = {
  nome: string
  segmento?: string | null
  contato?: string | null
  telefone?: string | null
  /** AAAA-MM-DD. */
  primeiroContatoEm?: string | null
  origem?: string | null
  diaOrigem?: number | null
}

export type RadarResult =
  | { ok: true; empresa: Empresa }
  | { ok: false; error: string; duplicada?: boolean }

/**
 * Cadastra uma empresa no Radar.
 *
 * A mesma empresa não entra duas vezes (índice único por aluna + nome
 * normalizado no banco). Isso é tratado como aviso, não como erro: a aluna vai
 * somar até 100 empresas ao longo de 21 dias e repetir sem lembrar é o caso
 * comum, não o excepcional — "essa já está no seu Radar" é a resposta certa.
 */
export async function addEmpresa(
  email: string,
  empresa: AddEmpresa
): Promise<RadarResult> {
  const nome = empresa.nome.trim()
  if (!nome) return { ok: false, error: "Escreva o nome da empresa." }

  const db = createComunidadeServiceClient()
  const { data, error } = await db
    .from("desafio_radar")
    .insert({
      email: norm(email),
      nome,
      segmento: empresa.segmento?.trim() || null,
      contato: empresa.contato?.trim() || null,
      telefone: empresa.telefone?.trim().slice(0, 40) || null,
      // `date` no banco: qualquer coisa fora de AAAA-MM-DD derrubaria o insert.
      primeiro_contato_em:
        empresa.primeiroContatoEm &&
        /^\d{4}-\d{2}-\d{2}$/.test(empresa.primeiroContatoEm) &&
        // Data futura não é primeiro contato: descarta em vez de gravar errado.
        empresa.primeiroContatoEm <= hojeEmSaoPaulo()
          ? empresa.primeiroContatoEm
          : null,
      origem: empresa.origem ?? null,
      dia_origem: empresa.diaOrigem ?? null,
    })
    .select(
      "id, nome, segmento, contato, telefone, primeiro_contato_em, origem, dia_origem, status, proxima_acao, proxima_acao_em, notas"
    )
    .single()

  if (error) {
    // 23505 = unique_violation.
    if (error.code === "23505") {
      return { ok: false, duplicada: true, error: "Essa empresa já está no seu Radar." }
    }
    console.error("[desafio] addEmpresa:", error.message)
    return { ok: false, error: "Não consegui salvar agora. Tenta de novo?" }
  }

  return { ok: true, empresa: paraEmpresa(data) }
}

/**
 * Corrige os dados de uma empresa do Radar: nome, o que faz, contato,
 * telefone, o primeiro contato e o estágio. Notas não passam por aqui — elas
 * são das missões.
 *
 * O estágio entra porque a negociação não espera o calendário do Desafio: a
 * aluna no Dia 7 que já mandou proposta para uma empresa quer vê-la como
 * "Proposta" no placar, não esperar o Dia 12. É o Radar DELA — o que ela marca
 * é o que ela sabe da conversa. Só aceita estágio que existe.
 *
 * Mesmas regras do cadastro (nome obrigatório, data que não é futura, nome
 * repetido vira aviso), e o e-mail no WHERE junto do id.
 */
export async function atualizarEmpresa(
  email: string,
  id: string,
  empresa: Omit<AddEmpresa, "origem" | "diaOrigem"> & { status?: string }
): Promise<RadarResult> {
  const nome = empresa.nome.trim()
  if (!nome) return { ok: false, error: "Escreva o nome da empresa." }
  if (empresa.status !== undefined && !ehStatusRadar(empresa.status)) {
    return { ok: false, error: "Esse estágio não existe." }
  }

  const primeiroContato =
    empresa.primeiroContatoEm &&
    /^\d{4}-\d{2}-\d{2}$/.test(empresa.primeiroContatoEm) &&
    empresa.primeiroContatoEm <= hojeEmSaoPaulo()
      ? empresa.primeiroContatoEm
      : null

  const db = createComunidadeServiceClient()
  const { data, error } = await db
    .from("desafio_radar")
    .update({
      nome,
      segmento: empresa.segmento?.trim() || null,
      contato: empresa.contato?.trim() || null,
      telefone: empresa.telefone?.trim().slice(0, 40) || null,
      // Saiu de "no-radar" sem data = ela já falou com a empresa, e o primeiro
      // contato é hoje — a mesma regra de quando a missão move o estágio.
      primeiro_contato_em:
        primeiroContato ??
        (empresa.status && empresa.status !== "no-radar" ? hojeEmSaoPaulo() : null),
      ...(empresa.status
        ? { status: empresa.status, ultima_acao: "Atualizou no Radar", ultima_acao_em: new Date().toISOString() }
        : {}),
    })
    .eq("email", norm(email))
    .eq("id", id)
    .is("arquivada_em", null)
    .select(
      "id, nome, segmento, contato, telefone, primeiro_contato_em, origem, dia_origem, status, proxima_acao, proxima_acao_em, notas"
    )
    .single()

  if (error) {
    if (error.code === "23505") {
      return { ok: false, duplicada: true, error: "Já existe outra empresa com esse nome no seu Radar." }
    }
    console.error("[desafio] atualizarEmpresa:", error.message)
    return { ok: false, error: "Não consegui salvar agora. Tenta de novo?" }
  }

  return { ok: true, empresa: paraEmpresa(data) }
}

/**
 * Move o estágio comercial da empresa e registra a última ação.
 *
 * `proximaAcao` é o que sustenta o follow-up do Dia 9: "chamar sexta", "falar
 * com o sócio". Fica em texto livre de propósito — o que ela combinou não cabe
 * numa lista de opções.
 *
 * O estágio só anda para frente: se ela já marcou essa empresa como
 * "Proposta" no Radar, a rodada de abordagens de um dia seguinte registra a
 * ação mas não a devolve para "Abordagem enviada".
 *
 * O e-mail entra no WHERE junto do id, como em toda escrita no Radar.
 */
export async function moverStatus(
  email: string,
  id: string,
  /** Ausente = só registra a ação, sem mexer no estágio. */
  status: StatusRadar | undefined,
  acao?: { ultima?: string; proxima?: string | null; proximaEm?: string | null }
): Promise<string | null> {
  const db = createComunidadeServiceClient()

  if (status) {
    const { data: atual } = await db
      .from("desafio_radar")
      .select("status")
      .eq("email", norm(email))
      .eq("id", id)
      .maybeSingle()
    if (
      atual &&
      ehStatusRadar(atual.status) &&
      ORDEM_STATUS_RADAR[atual.status] > ORDEM_STATUS_RADAR[status]
    ) {
      status = undefined
    }
  }

  const { error } = await db
    .from("desafio_radar")
    .update({
      ...(status ? { status } : {}),
      ...(acao?.ultima
        ? { ultima_acao: acao.ultima, ultima_acao_em: new Date().toISOString() }
        : {}),
      ...(acao?.proxima !== undefined ? { proxima_acao: acao.proxima } : {}),
      ...(acao?.proximaEm !== undefined ? { proxima_acao_em: acao.proximaEm } : {}),
    })
    .eq("email", norm(email))
    .eq("id", id)

  if (error) {
    console.error("[desafio] moverStatus:", error.message)
    return error.message
  }

  // Saiu de "no-radar" = ela fez a abordagem: é o primeiro contato, se ainda
  // não havia data. O filtro `is null` não deixa sobrescrever a que ela
  // informou (ou a de uma abordagem anterior).
  if (status && status !== "no-radar") {
    await db
      .from("desafio_radar")
      .update({ primeiro_contato_em: hojeEmSaoPaulo() })
      .eq("email", norm(email))
      .eq("id", id)
      .is("primeiro_contato_em", null)
  }
  return null
}

/** AAAA-MM-DD no fuso das alunas — "hoje" às 22h de Brasília ainda é hoje. */
function hojeEmSaoPaulo(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date())
}

/**
 * Tira a empresa do Radar. Soft delete: ela sai da conta e da lista, mas as
 * missões que a citam não ficam órfãs.
 */
export async function arquivarEmpresa(
  email: string,
  id: string
): Promise<string | null> {
  const db = createComunidadeServiceClient()
  const { error } = await db
    .from("desafio_radar")
    .update({ arquivada_em: new Date().toISOString() })
    // O e-mail entra no WHERE junto do id: sem isso, um id adivinhado
    // arquivaria empresa de outra aluna.
    .eq("email", norm(email))
    .eq("id", id)

  if (error) {
    console.error("[desafio] arquivarEmpresa:", error.message)
    return error.message
  }
  return null
}

/**
 * Guarda as respostas de uma missão ligadas a uma empresa, em
 * `desafio_radar.notas`.
 *
 * Por que não em colunas do Radar: "acho que essa empresa poderia fazer
 * follow-up" é exercício da aluna, não fato sobre a empresa. O Radar principal
 * fica simples e operacional; quando ela tiver informação real, aí sim ele
 * recebe campo próprio.
 *
 * As notas são agrupadas por dia (`notas->'dia-2'`), porque a mesma empresa
 * volta em dias diferentes e as respostas de um dia não devem sobrescrever as
 * de outro.
 */
export async function salvarNotasDaEmpresa(
  email: string,
  id: string,
  dia: number,
  notas: Respostas
): Promise<string | null> {
  const db = createComunidadeServiceClient()
  const { error } = await db.rpc("desafio_salvar_notas", {
    p_email: norm(email),
    p_id: id,
    p_dia: dia,
    p_notas: notas,
  })
  if (error) {
    console.error("[desafio] salvarNotasDaEmpresa:", error.message)
    return error.message
  }
  return null
}

// ─────────────────────────────────────────────────────────────
// Interesses
// ─────────────────────────────────────────────────────────────

/**
 * Registra que a aluna levantou a mão para algo (hoje: o Closer Presencial).
 *
 * Cidade e UF NÃO entram aqui: já vieram da matrícula, e o documento é
 * explícito em não perguntar de novo. O cruzamento é feito no banco, pela view
 * desafio_closer_presencial.
 */
export async function registrarInteresse(
  email: string,
  interesse: string,
  resposta: string | null
): Promise<string | null> {
  const db = createComunidadeServiceClient()
  const { error } = await db
    .from("desafio_interesses")
    .upsert(
      { email: norm(email), interesse, resposta },
      { onConflict: "email,interesse" }
    )

  if (error) {
    console.error("[desafio] registrarInteresse:", error.message)
    return error.message
  }
  return null
}

/** Interesses que esta aluna já declarou → resposta dada (ou null). */
export async function getInteresses(
  email: string
): Promise<Map<string, string | null>> {
  const db = createComunidadeServiceClient()
  const { data, error } = await db
    .from("desafio_interesses")
    .select("interesse, resposta")
    .eq("email", norm(email))

  if (error) {
    console.error("[desafio] getInteresses:", error.message)
    return new Map()
  }
  return new Map((data ?? []).map((r) => [r.interesse, r.resposta]))
}

// ─────────────────────────────────────────────────────────────
// A operação da aluna
// ─────────────────────────────────────────────────────────────

export type Placar = {
  /** Empresas encontradas. */
  noRadar: number
  /** Empresas com quem ela efetivamente iniciou contato. NÃO é o mesmo. */
  abordadas: number
  emConversa: number
  reunioes: number
  propostas: number
  fechados: number
}

export type Operacao = {
  placar: Placar
  /** Empresas cuja próxima ação vence hoje ou já venceu. */
  followUpsDeHoje: Empresa[]
  /** Conversas abertas (respondeu ou conversando). */
  conversasAbertas: Empresa[]
  reunioesMarcadas: Empresa[]
  /** Já aconteceram e esperam proposta ou retomada. */
  reunioesRealizadas: Empresa[]
}

/**
 * O painel "Sua operação hoje", que o Dia 9 pede.
 *
 * A razão de existir, nas palavras do documento: a aluna NÃO deve entrar no
 * Radar procurando à mão quem precisa de follow-up. O portal passa a se
 * comportar como central de trabalho em vez de curso.
 *
 * A sugestão automática de follow-up por "2 dias sem atualização" ficou de
 * fora de propósito — o próprio documento diz para não atrasar o produto por
 * causa dela. Aqui o vencimento vem da data que a ALUNA marcou, que é
 * informação melhor que um palpite do sistema.
 *
 * Sai de UMA leitura do Radar, não de cinco consultas: a página já precisa da
 * lista inteira, e contar em memória é mais barato que voltar ao banco.
 */
export async function getOperacao(email: string): Promise<Operacao> {
  const radar = await getRadar(email)

  // Comparação por string ISO (AAAA-MM-DD) para não escorregar em fuso: a
  // coluna é `date`, não timestamp, e converter para Date trocaria o dia da
  // aluna pelo dia de UTC.
  const hoje = new Date().toLocaleDateString("en-CA", {
    timeZone: "America/Sao_Paulo",
  })

  const placar: Placar = {
    noRadar: radar.length,
    abordadas: radar.filter((e) => e.status !== "no-radar").length,
    emConversa: radar.filter(
      (e) => e.status === "respondeu" || e.status === "conversando"
    ).length,
    reunioes: radar.filter(
      (e) => e.status === "reuniao" || e.status === "reuniao-realizada"
    ).length,
    propostas: radar.filter((e) => e.status === "proposta").length,
    fechados: radar.filter((e) => e.status === "fechado").length,
  }

  return {
    placar,
    followUpsDeHoje: radar.filter(
      (e) =>
        e.proximaAcaoEm !== null &&
        e.proximaAcaoEm <= hoje &&
        e.status !== "fechado" &&
        e.status !== "sem-interesse"
    ),
    conversasAbertas: radar.filter(
      (e) => e.status === "respondeu" || e.status === "conversando"
    ),
    reunioesMarcadas: radar.filter((e) => e.status === "reuniao"),
    reunioesRealizadas: radar.filter((e) => e.status === "reuniao-realizada"),
  }
}
