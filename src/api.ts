import type { Ocorrencia } from './types'
import { savePending, getCachedOcorrencias } from './offline'
import { supabase, supabaseDisponivel } from './supabaseClient'
import { wsSend } from './wsClient'

// Redimensiona e recomprime um base64 para no máximo maxW pixels de largura
// e qualidade JPEG bem reduzida para manter as fotos leves no banco.
async function comprimirFoto(dataUrl: string, maxW = 800, qualidade = 0.45): Promise<string> {
  if (!dataUrl || !dataUrl.startsWith('data:')) return dataUrl
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      let { width, height } = img
      if (width > maxW) {
        height = Math.round((height * maxW) / width)
        width = maxW
      }
      try {
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')
        if (!ctx) { resolve(dataUrl); return }
        ctx.drawImage(img, 0, 0, width, height)
        resolve(canvas.toDataURL('image/jpeg', qualidade))
      } catch {
        resolve(dataUrl)
      }
    }
    img.onerror = () => resolve(dataUrl)
    img.src = dataUrl
  })
}

async function comprimirFotos(fotos: unknown[]): Promise<string[]> {
  if (!Array.isArray(fotos) || fotos.length === 0) return []
  const result: string[] = []
  for (const f of fotos) {
    result.push(typeof f === 'string' ? await comprimirFoto(f) : '')
  }
  return result
}

function localOffline(dados: Omit<Ocorrencia, 'id' | 'created_at'>, localId: number): Ocorrencia {
  return {
    ...(dados as object),
    id: -Number(localId),
    created_at: new Date().toISOString(),
    _offline: true,
    _localId: Number(localId),
  } as unknown as Ocorrencia
}

function buildPayload(dados: Omit<Ocorrencia, 'id' | 'created_at'>) {
  return {
    tipo: dados.tipo ?? null,
    natureza: dados.natureza ?? null,
    subnatureza: dados.subnatureza ?? null,
    nivel_risco: dados.nivel_risco ?? 'baixo',
    status_oc: dados.status_oc ?? 'ativo',
    fotos: Array.isArray(dados.fotos) ? dados.fotos : [],
    lat: dados.lat ?? null,
    lng: dados.lng ?? null,
    endereco: dados.endereco ?? null,
    proprietario: dados.proprietario ?? null,
    telefone: dados.telefone ?? null,
    situacao: dados.situacao ?? null,
    recomendacao: dados.recomendacao ?? null,
    conclusao: dados.conclusao ?? null,
    data_ocorrencia: dados.data_ocorrencia ?? null,
    hora_inicio: dados.hora_inicio ?? null,
    hora_fim: dados.hora_fim ?? null,
    horas_total: dados.horas_total ?? null,
    horas_sobreaviso: dados.horas_sobreaviso ?? null,
    agentes: Array.isArray(dados.agentes) ? dados.agentes : [],
    responsavel_registro: dados.responsavel_registro ?? null,
    vistorias: Array.isArray(dados.vistorias) ? dados.vistorias : [],
    focos_incendio: Array.isArray((dados as any).focos_incendio) ? (dados as any).focos_incendio : null,
    poligono_area_queimada: Array.isArray((dados as any).poligono_area_queimada) ? (dados as any).poligono_area_queimada : null,
  }
}

// Detecta se a resposta é do Express/API (JSON) e não uma página HTML de redirect
function respostaExpressValida(res: Response): boolean {
  const ct = res.headers.get('content-type') || ''
  return !ct.includes('text/html')
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message)
    this.name = 'ApiError'
  }
}

// Campos leves para listagem/mapa — exclui fotos e vistorias (base64 pesado)
const CAMPOS_LISTA_OCORRENCIA =
  'id,tipo,natureza,subnatureza,nivel_risco,status_oc,lat,lng,endereco,proprietario,telefone,situacao,recomendacao,conclusao,data_ocorrencia,hora_inicio,hora_fim,horas_total,horas_sobreaviso,agentes,responsavel_registro,focos_incendio,poligono_area_queimada,created_at'

// Fallback sem colunas que podem não existir em Supabase mais antigo
const CAMPOS_LISTA_OCORRENCIA_BASE =
  'id,tipo,natureza,subnatureza,nivel_risco,status_oc,lat,lng,endereco,proprietario,telefone,situacao,recomendacao,conclusao,data_ocorrencia,agentes,responsavel_registro,focos_incendio,poligono_area_queimada,created_at'

function isColumnMissingError(e: unknown): boolean {
  if (e instanceof Error) {
    return e.message.includes('does not exist') || e.message.includes('42703') || e.message.includes('schema cache')
  }
  // Supabase retorna plain objects {code, message} — não são instâncias de Error
  if (e && typeof e === 'object') {
    const err = e as Record<string, unknown>
    const code = String(err.code ?? '')
    const message = String(err.message ?? '')
    // PGRST204 = coluna não encontrada no schema cache do PostgREST
    return code === '42703' || code === 'PGRST204' || message.includes('does not exist') || message.includes('schema cache') || message.includes('column')
  }
  const s = String(e)
  return s.includes('does not exist') || s.includes('42703') || s.includes('schema cache')
}

function mensagemErroSupabase(error: { code?: string; message: string }): string {
  const detalhe = error.code ? `[${error.code}] ${error.message}` : error.message
  if (error.code === 'PGRST204' && /['"]telefone['"]/.test(error.message)) {
    return `${detalhe}. Aplique supabase/migrations/add_telefone_ocorrencias.sql no SQL Editor do projeto Supabase conectado ao app.`
  }
  return detalhe
}

export async function listarOcorrencias(): Promise<Ocorrencia[]> {
  // Supabase direto quando disponível (Netlify)
  if (supabaseDisponivel) {
    try {
      const { data, error } = await supabase
        .from('ocorrencias')
        .select(CAMPOS_LISTA_OCORRENCIA)
        .order('created_at', { ascending: false })
        .limit(500)
      if (error) {
        // Colunas ainda não adicionadas ao Supabase — tenta query base sem hora_*
        if (isColumnMissingError(error)) {
          console.warn('[api] Supabase sem colunas hora_* — usando query base. Execute o SQL de migração no Supabase.')
          const { data: data2, error: error2 } = await supabase
            .from('ocorrencias')
            .select(CAMPOS_LISTA_OCORRENCIA_BASE)
            .order('created_at', { ascending: false })
            .limit(500)
          if (error2 && isColumnMissingError(error2)) {
            // Mantém a listagem acessível antes da migração da coluna telefone.
            const camposLegados = CAMPOS_LISTA_OCORRENCIA_BASE.replace(',telefone', '')
            const { data: data3, error: error3 } = await supabase
              .from('ocorrencias')
              .select(camposLegados)
              .order('created_at', { ascending: false })
              .limit(500)
            if (error3) throw new Error(error3.message)
            return (data3 || []) as unknown as Ocorrencia[]
          }
          if (error2) throw new Error(error2.message)
          return (data2 || []) as Ocorrencia[]
        }
        throw new Error(error.message)
      }
      return (data || []) as Ocorrencia[]
    } catch (e) {
      if (isColumnMissingError(e)) {
        try {
          const { data: data2, error: error2 } = await supabase
            .from('ocorrencias')
            .select(CAMPOS_LISTA_OCORRENCIA_BASE)
            .order('created_at', { ascending: false })
            .limit(500)
          if (!error2) return (data2 || []) as Ocorrencia[]
        } catch { /* segue para Express */ }
      }
      console.warn('[api] listarOcorrencias Supabase falhou:', e)
    }
  }

  // Express (Replit)
  try {
    const res = await fetch('/api/ocorrencias')
    if (respostaExpressValida(res)) {
      const data = await res.json()
      return (data || []) as Ocorrencia[]
    }
  } catch { /* cai para cache offline */ }

  // Fallback offline
  console.warn('[api] listarOcorrencias — usando cache offline')
  return (await getCachedOcorrencias()) as Ocorrencia[]
}

// Busca dados completos de uma ocorrência (incluindo fotos e vistorias)
// Chamado pelo DetalheOcorrencia ao abrir, para não sobrecarregar o select da listagem
export async function buscarOcorrenciaCompleta(id: number): Promise<Ocorrencia | null> {
  if (supabaseDisponivel) {
    try {
      const { data, error } = await supabase
        .from('ocorrencias')
        .select('fotos,vistorias,focos_incendio,poligono_area_queimada')
        .eq('id', id)
        .single()
      if (error) return null
      return data as unknown as Ocorrencia
    } catch { return null }
  }
  try {
    const res = await fetch(`/api/ocorrencias/${id}`)
    if (respostaExpressValida(res)) return await res.json()
  } catch { /* ignore */ }
  return null
}

export async function enviarOcorrenciaServidor(
  dados: Omit<Ocorrencia, 'id' | 'created_at'>
): Promise<Ocorrencia> {
  // Supabase direto quando disponível (Netlify) — não tenta Express para evitar
  // que o redirect catch-all do Netlify sirva HTML antes de chegarmos aqui.
  if (supabaseDisponivel) {
    try {
      // Comprime fotos antes de enviar para manter o payload abaixo do limite de
      // 10 MB do PostgREST. Uma foto de celular (4000x3000 px) ocupa ~4-7 MB em
      // base64; com 3+ fotos o INSERT falha com timeout. Comprimimos para ≤1280 px
      // de largura e qualidade 0.72 (~150-300 KB/foto), mantendo boa qualidade visual.
      const fotosComprimidas = await comprimirFotos(Array.isArray(dados.fotos) ? dados.fotos : [])
      const dadosComprimidos = { ...dados, fotos: fotosComprimidas }
      const payload = buildPayload(dadosComprimidos)

      let { data, error } = await supabase
        .from('ocorrencias')
        .insert(payload)
        .select()
        .single()

      // Se falhar por coluna inexistente, remove colunas novas e tenta com schema base
      if (error && isColumnMissingError(error)) {
        console.warn('[api] Supabase insert: coluna ausente, tentando schema base.', error.message)
        const {
          hora_inicio: _hi, hora_fim: _hf, horas_total: _ht, horas_sobreaviso: _hs,
          focos_incendio: _fi, poligono_area_queimada: _paq, descricoes_fotos: _df,
          ...payloadBase
        } = payload as Record<string, unknown>
        void _hi; void _hf; void _ht; void _hs; void _fi; void _paq; void _df
        const r2 = await supabase.from('ocorrencias').insert(payloadBase).select().single()
        data = r2.data
        error = r2.error
      }

      if (error) {
        console.error('[api] Supabase insert error:', error)
        throw new ApiError(500, mensagemErroSupabase(error))
      }
      if (!data) throw new ApiError(500, 'Supabase retornou resposta inválida')
      wsSend({ tipo: 'ocorrencias_atualizadas' })
      return data as Ocorrencia
    } catch (e) {
      if (e instanceof ApiError) throw e
      // Erro de rede ou inesperado — propaga com mensagem clara
      const msg = e instanceof Error ? e.message : String(e)
      throw new ApiError(503, `Erro ao salvar no Supabase: ${msg}`)
    }
  }

  // Comprime fotos antes de enviar pelo Express (mesmo tratamento do caminho Supabase)
  const fotosExpressComprimidas = await comprimirFotos(Array.isArray(dados.fotos) ? dados.fotos : [])
  const dadosComprimidos = { ...dados, fotos: fotosExpressComprimidas }
  const payload = buildPayload(dadosComprimidos)

  // Express (Replit)
  try {
    const res = await fetch('/api/ocorrencias', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (respostaExpressValida(res)) {
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }))
        throw new ApiError(res.status, err.error || res.statusText)
      }
      const data = await res.json()
      if (!data) throw new ApiError(500, 'Servidor retornou resposta inválida')
      return data as Ocorrencia
    }
  } catch (e) {
    if (e instanceof ApiError) throw e
  }

  throw new ApiError(503, 'Servidor indisponível')
}

export async function criarOcorrencia(
  dados: Omit<Ocorrencia, 'id' | 'created_at'>
): Promise<Ocorrencia> {
  try {
    return await enviarOcorrenciaServidor(dados)
  } catch (e) {
    const erroMsg = e instanceof Error ? e.message : String(e)
    console.warn('[api] criarOcorrencia falhou — salvando offline:', erroMsg)
    const localId = await savePending(dados)
    const resultado = localOffline(dados, Number(localId))
    // Anexa o erro para que a UI mostre a causa quando o dispositivo está online
    if (navigator.onLine) {
      (resultado as any)._saveError = erroMsg
    }
    return resultado
  }
}

export async function atualizarOcorrencia(
  id: number,
  dados: Partial<Ocorrencia>
): Promise<Ocorrencia> {
  const { id: _i, _offline: _o, _localId: _l, ...payloadRaw } = dados as Record<string, unknown>
  void _i; void _o; void _l

  // payload começa como payloadRaw; pode ser substituído com fotos comprimidas no bloco Supabase
  let payload: Record<string, unknown> = payloadRaw

  // Supabase direto quando disponível (Netlify)
  if (supabaseDisponivel) {
    // Comprime fotos antes de enviar para evitar payload > 10 MB no Supabase
    const fotosComprimidas = await comprimirFotos(Array.isArray(payloadRaw.fotos) ? payloadRaw.fotos as unknown[] : [])
    payload = { ...payloadRaw, fotos: fotosComprimidas }

    let { data, error } = await supabase
      .from('ocorrencias')
      .update(payload)
      .eq('id', id)
      .select()
      .single()
    if (error && isColumnMissingError(error)) {
      // Colunas ausentes no Supabase — tenta sem elas
      const { hora_inicio: _hi, hora_fim: _hf, horas_total: _ht, horas_sobreaviso: _hs, poligono_area_queimada: _paq, descricoes_fotos: _df, ...payloadBase } = payload as Record<string, unknown>
      void _hi; void _hf; void _ht; void _hs; void _paq; void _df
      const r2 = await supabase.from('ocorrencias').update(payloadBase).eq('id', id).select().single()
      data = r2.data
      error = r2.error
    }
    if (error) throw new Error(mensagemErroSupabase(error))
    if (!data) throw new Error('Ocorrência não encontrada')
    wsSend({ tipo: 'ocorrencias_atualizadas' })
    return data as Ocorrencia
  }

  // Express (Replit) — comprime fotos antes de enviar
  const fotosExpressAtualizadas = await comprimirFotos(Array.isArray(payloadRaw.fotos) ? payloadRaw.fotos as unknown[] : [])
  payload = { ...payloadRaw, fotos: fotosExpressAtualizadas }

  try {
    const res = await fetch(`/api/ocorrencias/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (respostaExpressValida(res)) {
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }))
        throw new Error(err.error || res.statusText)
      }
      const data = await res.json()
      if (!data) throw new Error('Ocorrência não encontrada')
      return data as Ocorrencia
    }
  } catch (e) {
    if (e instanceof Error && e.message) throw e
  }

  throw new Error('Servidor indisponível')
}

export async function resolverOcorrencia(id: number, agente: string): Promise<void> {
  if (agente !== 'Arthur' && agente !== 'Sócrates') {
    throw new Error('Somente Arthur e Sócrates podem resolver ocorrências.')
  }

  if (supabaseDisponivel) {
    const { data, error } = await supabase
      .from('ocorrencias')
      .update({ status_oc: 'resolvido' })
      .eq('id', id)
      .eq('status_oc', 'ativo')
      .select('id')
      .maybeSingle()

    if (error) throw new Error(mensagemErroSupabase(error))
    if (!data) throw new Error('Esta ocorrência não está mais ativa ou não foi encontrada.')
    wsSend({ tipo: 'ocorrencias_atualizadas' })
    return
  }

  const res = await fetch(`/api/ocorrencias/${id}/resolver`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agente }),
  })
  if (!respostaExpressValida(res)) {
    throw new Error('O servidor não está disponível para atualizar a ocorrência.')
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }))
    throw new Error(err.error || res.statusText)
  }
}

// Busca fotos e vistorias em lote para exportação (evita N chamadas individuais)
// Usa sempre o endpoint servidor como primeira opção (sem CORS, suporta Supabase Storage)
export async function buscarFotosOcorrencias(
  ids: number[]
): Promise<Record<number, { fotos: string[]; vistorias: unknown[] }>> {
  if (ids.length === 0) return {}

  // Evita URLs/respostas grandes demais quando o filtro "Todas as datas"
  // reúne muitas ocorrências.
  const lotes: number[][] = []
  for (let i = 0; i < ids.length; i += 50) lotes.push(ids.slice(i, i + 50))

  // Endpoint servidor busca do Supabase server-side (sem CORS) — primeira opção sempre
  try {
    const result: Record<number, { fotos: string[]; vistorias: unknown[] }> = {}
    for (const lote of lotes) {
      const res = await fetch(`/api/ocorrencias/fotos-supabase-lote?ids=${lote.join(',')}`)
      if (!res.ok) {
        // O Supabase pode cancelar consultas grandes por timeout. Nesse caso,
        // não bloqueia o Excel: exporta os dados e mantém as fotos já obtidas.
        if (res.status >= 500) return result
        throw new Error(`Falha ao buscar fotos (${res.status})`)
      }
      const rows: { id: number; fotos: string[] | null; vistorias: unknown[] | null }[] = await res.json()
      for (const row of rows) {
        result[row.id] = {
          fotos: Array.isArray(row.fotos) ? row.fotos : [],
          vistorias: Array.isArray(row.vistorias) ? row.vistorias : [],
        }
      }
    }
    return result
  } catch { /* cai para fallbacks abaixo */ }

  // Fallback: Supabase direto pelo browser (pode ter CORS para Storage URLs)
  if (supabaseDisponivel) {
    try {
      const result: Record<number, { fotos: string[]; vistorias: unknown[] }> = {}
      for (const lote of lotes) {
        const { data } = await supabase
          .from('ocorrencias')
          .select('id,fotos,vistorias')
          .in('id', lote)
        for (const row of data ?? []) {
          result[row.id] = {
            fotos: Array.isArray(row.fotos) ? row.fotos : [],
            vistorias: Array.isArray(row.vistorias) ? row.vistorias : [],
          }
        }
      }
      return result
    } catch {
      return {}
    }
  }

  // Fallback: PostgreSQL local via Express, também em lotes
  try {
    const result: Record<number, { fotos: string[]; vistorias: unknown[] }> = {}
    for (const lote of lotes) {
      const res = await fetch(`/api/ocorrencias/fotos-lote?ids=${lote.join(',')}`)
      if (!res.ok) continue
      const rows: { id: number; fotos: string[] | null; vistorias: unknown[] | null }[] = await res.json()
      for (const row of rows) {
        result[row.id] = {
          fotos: Array.isArray(row.fotos) ? row.fotos : [],
          vistorias: Array.isArray(row.vistorias) ? row.vistorias : [],
        }
      }
    }
    return result
  } catch { /* segue com vazio */ }
  return {}
}

// Busca fotos de múltiplos checklists em lote (para exportação Excel)
export async function buscarFotosChecklists(
  ids: number[]
): Promise<Record<number, { foto_frontal: string | null; foto_traseira: string | null; foto_direita: string | null; foto_esquerda: string | null; fotos_avarias: string[] }>> {
  if (ids.length === 0) return {}

  // Supabase
  if (supabaseDisponivel) {
    try {
      const { data } = await supabase
        .from('checklists_viatura')
        .select('id,foto_frontal,foto_traseira,foto_direita,foto_esquerda,fotos_avarias')
        .in('id', ids)
      const result: Record<number, { foto_frontal: string | null; foto_traseira: string | null; foto_direita: string | null; foto_esquerda: string | null; fotos_avarias: string[] }> = {}
      for (const row of data ?? []) {
        result[row.id] = {
          foto_frontal: row.foto_frontal ?? null,
          foto_traseira: row.foto_traseira ?? null,
          foto_direita: row.foto_direita ?? null,
          foto_esquerda: row.foto_esquerda ?? null,
          fotos_avarias: Array.isArray(row.fotos_avarias) ? row.fotos_avarias : [],
        }
      }
      return result
    } catch {
      return {}
    }
  }

  // Express (Replit)
  try {
    const res = await fetch(`/api/checklists/fotos-lote?ids=${ids.join(',')}`)
    if (res.ok) {
      const rows: { id: number; foto_frontal: string | null; foto_traseira: string | null; foto_direita: string | null; foto_esquerda: string | null; fotos_avarias: string[] | null }[] = await res.json()
      const result: Record<number, { foto_frontal: string | null; foto_traseira: string | null; foto_direita: string | null; foto_esquerda: string | null; fotos_avarias: string[] }> = {}
      for (const row of rows) {
        result[row.id] = {
          foto_frontal: row.foto_frontal ?? null,
          foto_traseira: row.foto_traseira ?? null,
          foto_direita: row.foto_direita ?? null,
          foto_esquerda: row.foto_esquerda ?? null,
          fotos_avarias: Array.isArray(row.fotos_avarias) ? row.fotos_avarias : [],
        }
      }
      return result
    }
  } catch { /* segue com vazio */ }
  return {}
}

export async function deletarOcorrencia(id: number): Promise<void> {
  // Supabase direto quando disponível (Netlify)
  if (supabaseDisponivel) {
    const { error } = await supabase.from('ocorrencias').delete().eq('id', id)
    if (error) throw new Error(error.message)
    wsSend({ tipo: 'ocorrencias_atualizadas' })
    return
  }

  // Express (Replit)
  try {
    const res = await fetch(`/api/ocorrencias/${id}`, { method: 'DELETE' })
    if (respostaExpressValida(res)) {
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }))
        throw new Error(err.error || res.statusText)
      }
      return
    }
  } catch (e) {
    if (e instanceof Error && e.message) throw e
  }

  throw new Error('Servidor indisponível')
}
