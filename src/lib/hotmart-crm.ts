/**
 * O postback da Hotmart que antes chegava no CRM antigo (crmmultimeta.com.br/api/hotmart/webhook) e agora chega aqui,
 * em /api/hotmart/crm. Faz as duas coisas daquele webhook que ainda têm quem use:
 *
 * 1. Grava o evento em public.hotmart_transactions, como o CRM antigo gravava. Quem lê: o portal (início do Desafio,
 *    em desafio-server.ts), as derivações do banco (comunidade.refresh_desafio_entitlement / refresh_vip_entitlement,
 *    bia.emails_por_telefone) e as automações de WhatsApp (recuperação de venda). Ninguém lê processing_status nem
 *    lead/venda do CRM antigo, então aqui não se cria lead nem venda: a linha entra como "processed".
 * 2. Copia o evento para o CRM novo (crm.multimetatools.com.br), como o CRM antigo copiava (forward-v2 lá), para a
 *    empresa continuar recebendo as vendas sem ninguém mexer no CRM novo.
 *
 * A senha é a mesma: o header x-hotmart-hottok precisa ser o hottok da organização no CRM antigo
 * (public.organizations.hotmart_hottok, com hotmart_enabled). Trocar a URL na Hotmart basta.
 *
 * Config (Vercel, só servidor):
 *   CRM_V2_FORWARD  JSON {"<id da org no CRM antigo>": "<chave do webhook da empresa no CRM novo>"}; org fora da lista
 *                   não é copiada. Mesmo valor da variável no projeto do CRM antigo.
 *   CRM_V2_URL      padrão https://crm.multimetatools.com.br
 */

export interface HotmartCrmPayload {
  id?: string
  event?: string
  /** Quando o evento aconteceu (ms desde epoch). */
  creation_date?: number
  data?: {
    buyer?: {
      email?: string
      name?: string
      first_name?: string
      last_name?: string
      phone_number?: string
      checkout_phone?: string
      phone?: string
    }
    product?: { id?: number | string; name?: string; ucode?: string }
    purchase?: { transaction?: string; price?: { value?: number; currency_value?: string } }
    affiliates?: { affiliate_code?: string; name?: string }[]
  }
}

/** A linha de public.hotmart_transactions, com os mesmos campos que o CRM antigo gravava. */
export function linhaDaTransacao(orgId: string, body: HotmartCrmPayload, agora = new Date()) {
  const buyer = body.data?.buyer ?? {}
  const email = buyer.email?.trim() || null
  const nome = buyer.name || `${buyer.first_name || ""} ${buyer.last_name || ""}`.trim() || email?.split("@")[0] || null
  const afiliado = body.data?.affiliates?.[0]
  const quando = typeof body.creation_date === "number" && body.creation_date > 0 ? new Date(body.creation_date) : agora
  return {
    organization_id: orgId,
    hotmart_event_id: body.id ?? null,
    event_type: body.event ?? null,
    creation_date: quando.toISOString(),
    buyer_email: email,
    buyer_name: nome,
    buyer_phone: buyer.phone_number || buyer.checkout_phone || buyer.phone || null,
    hotmart_product_id: body.data?.product?.id?.toString() || null,
    product_name: body.data?.product?.name || null,
    product_ucode: body.data?.product?.ucode || null,
    transaction_code: body.data?.purchase?.transaction || null,
    purchase_amount: body.data?.purchase?.price?.value ?? null,
    currency: body.data?.purchase?.price?.currency_value || "BRL",
    affiliate_code: afiliado?.affiliate_code || null,
    affiliate_name: afiliado?.name || null,
    raw_payload: body,
    processing_status: "processed" as const,
    processed_at: agora.toISOString(),
  }
}

/**
 * Evento do botão "enviar teste" do painel da Hotmart: comprador e produto fictícios. Responde 200 sem gravar (não pode
 * virar mensagem de recuperação para um telefone de mentira) e sem copiar — serve só para conferir a URL e o hottok.
 */
export function ehEventoDeTeste(body: HotmartCrmPayload): boolean {
  const email = body.data?.buyer?.email?.trim() ?? ""
  if (/@example\.com$/i.test(email)) return true
  if (/^teste?@hotmart\.com(\.br)?$/i.test(email)) return true
  const produto = body.data?.product?.id?.toString() ?? null
  return produto !== null && ["0", "123456", "99999"].includes(produto)
}

/** A chave do webhook da empresa no CRM novo, ou null se a org não é copiada. */
export function chaveDoCrmNovo(orgId: string, env: Record<string, string | undefined> = process.env): string | null {
  const raw = env.CRM_V2_FORWARD
  if (!raw) return null
  try {
    const chave = (JSON.parse(raw) as Record<string, unknown>)[orgId]
    return typeof chave === "string" && /^[A-Za-z0-9_-]{32,64}$/.test(chave) ? chave : null
  } catch {
    console.error("[hotmart-crm] CRM_V2_FORWARD não é JSON válido")
    return null
  }
}

/** A cópia para o CRM novo: mesmo corpo, mesmo hottok (o CRM novo confere o x-hotmart-hottok da empresa). */
export function pedidoDoCrmNovo(chave: string, body: unknown, hottok: string, base = "https://crm.multimetatools.com.br") {
  return {
    url: `${base.replace(/\/+$/, "")}/api/webhooks/hotmart/${chave}`,
    init: {
      method: "POST",
      headers: { "content-type": "application/json", "x-hotmart-hottok": hottok },
      body: JSON.stringify(body),
    } satisfies RequestInit,
  }
}

/** Copia para o CRM novo; nunca lança (roda depois da resposta). O CRM novo ignora evento que já tem. */
export async function copiarParaCrmNovo(orgId: string, body: unknown, hottok: string): Promise<void> {
  const chave = chaveDoCrmNovo(orgId)
  if (!chave) return
  const { url, init } = pedidoDoCrmNovo(chave, body, hottok, process.env.CRM_V2_URL || undefined)
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) })
    if (!res.ok) console.error(`[hotmart-crm] CRM novo respondeu ${res.status}`)
  } catch (e) {
    console.error("[hotmart-crm] cópia para o CRM novo falhou:", e instanceof Error ? e.message : e)
  }
}
