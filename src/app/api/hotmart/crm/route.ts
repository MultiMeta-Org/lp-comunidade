import { after, NextRequest, NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"
import { copiarParaCrmNovo, ehEventoDeTeste, linhaDaTransacao, type HotmartCrmPayload } from "@/lib/hotmart-crm"

export const runtime = "nodejs"

/**
 * POST /api/hotmart/crm
 * O webhook da Hotmart que antes ia para o CRM antigo: grava public.hotmart_transactions e copia para o CRM novo.
 * Regras e motivo em src/lib/hotmart-crm.ts. Header x-hotmart-hottok = o mesmo hottok que o CRM antigo usava.
 *
 * Responde 401 sem hottok válido; 200 em todo o resto que foi tratado (gravado, repetido, teste, sem e-mail), para a
 * Hotmart não reenviar; 500 só se a gravação falhar (aí a Hotmart reenvia).
 */
export async function POST(req: NextRequest) {
  const hottok = req.headers.get("x-hotmart-hottok")
  if (!hottok) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  let body: HotmartCrmPayload
  try {
    body = (await req.json()) as HotmartCrmPayload
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }

  // public.hotmart_transactions e public.organizations são do CRM antigo e não estão nos tipos do portal.
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })

  const { data: org, error: orgErro } = await db
    .from("organizations")
    .select("id")
    .eq("hotmart_hottok", hottok)
    .eq("hotmart_enabled", true)
    .limit(1)
    .maybeSingle()
  if (orgErro) {
    console.error("[hotmart-crm] busca da organização:", orgErro.message)
    return NextResponse.json({ error: "Internal error" }, { status: 500 })
  }
  if (!org) {
    console.error("[hotmart-crm] hottok inválido")
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  if (ehEventoDeTeste(body)) {
    console.log(`[hotmart-crm] evento de teste recebido e ignorado: ${body.event}`)
    return NextResponse.json({ received: true, ignored: true, reason: "test event" })
  }

  // Copia para o CRM novo depois da resposta, como o CRM antigo fazia (inclusive repetidos: o CRM novo os ignora).
  after(() => copiarParaCrmNovo(org.id, body, hottok))

  const linha = linhaDaTransacao(org.id, body)
  if (!linha.hotmart_event_id || !linha.event_type) {
    return NextResponse.json({ error: "Missing event id or type" }, { status: 400 })
  }
  if (!linha.buyer_email) {
    // O CRM antigo guardava para auditoria com e-mail "unknown"; ninguém lê essas linhas.
    console.log(`[hotmart-crm] sem e-mail do comprador: ${linha.event_type} · ${linha.hotmart_event_id}`)
    return NextResponse.json({ received: true, ignored: true, reason: "No buyer email" })
  }

  const { error } = await db.from("hotmart_transactions").insert(linha)
  if (error?.code === "23505") {
    return NextResponse.json({ received: true, skipped: true, reason: "Event already recorded" })
  }
  if (error) {
    console.error("[hotmart-crm] gravação:", error.message)
    return NextResponse.json({ error: "Failed to save transaction" }, { status: 500 })
  }

  console.log(`[hotmart-crm] gravado: ${linha.event_type} · ${linha.hotmart_event_id}`)
  return NextResponse.json({ received: true })
}
