import { createAdminClient } from '@/lib/supabase/server'
import {
    DEFAULT_FACEBOOK_INSTRUCTION,
    DEFAULT_ROUND_STEP,
    DUPLICATE_THRESHOLD,
    PROHIBITED_PATTERNS,
    composeDescription,
    computeMarketplacePrice,
    findProhibited,
    nameSimilarity,
    stripHtml,
    type MarketplaceSettings
} from '@/lib/marketplace/common'
import { generateJson } from '@/lib/marketplace/ai'

const MAX_ATTEMPTS = 5
const BACKOFF_MINUTES = [2, 5, 10, 20, 30]
const BATCH_SIZE = 4
const COOLDOWN_MS = 4000
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const chunk = <T,>(arr: T[], n: number) => {
    const out: T[][] = []
    for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n))
    return out
}

export class MarketplaceError extends Error {
    status: number
    constructor(message: string, status = 400) {
        super(message)
        this.status = status
    }
}

// ── Settings ───────────────────────────────────────────────────────────────

export async function getSettings(platform: string): Promise<MarketplaceSettings> {
    const supabase = await createAdminClient()
    const { data } = await supabase.from('marketplace_settings').select('*').eq('platform', platform).maybeSingle()
    return {
        platform,
        categories: Array.isArray(data?.categories) ? data!.categories.map((c: any) => String(c)) : [],
        discount_percent: Number(data?.discount_percent ?? 0),
        round_step: Number(data?.round_step ?? DEFAULT_ROUND_STEP) || DEFAULT_ROUND_STEP,
        ai_instruction: (data?.ai_instruction && String(data.ai_instruction).trim()) || (platform === 'facebook' ? DEFAULT_FACEBOOK_INSTRUCTION : ''),
        description_end: data?.description_end || ''
    }
}

export async function saveSettings(platform: string, input: Partial<MarketplaceSettings>) {
    const supabase = await createAdminClient()
    const categories = Array.from(new Set((input.categories || []).map(c => String(c).trim()).filter(Boolean)))
    const row = {
        platform,
        categories,
        discount_percent: Math.min(Math.max(Number(input.discount_percent) || 0, 0), 95),
        round_step: Math.max(Number(input.round_step) || DEFAULT_ROUND_STEP, 1),
        ai_instruction: String(input.ai_instruction ?? ''),
        description_end: String(input.description_end ?? ''),
        updated_at: new Date().toISOString()
    }
    const { error } = await supabase.from('marketplace_settings').upsert(row, { onConflict: 'platform' })
    if (error) throw new MarketplaceError(error.message, 500)
    return getSettings(platform)
}

// ── Base product list (active Daraz listings, one row per inventory product) ──

interface BaseProduct {
    id: string               // representative products.id
    ids: string[]            // all merged inventory ids
    code: string             // products.product_id (our Product ID)
    name: string
    images: string[]
    highlights: string
    description: string
    daraz_price: number | null
    skus: string[]
    accounts: string[]
}

async function pageAll<T = any>(make: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>): Promise<T[]> {
    const out: T[] = []
    for (let from = 0; ; from += 1000) {
        const { data, error } = await make(from, from + 999)
        if (error) throw new MarketplaceError(error.message, 500)
        out.push(...(data || []))
        if (!data || data.length < 1000) break
    }
    return out
}

const normSku = (s: any) => String(s || '').trim().toLowerCase()

export async function buildBaseProducts(supabase: any, onlyIds?: string[]): Promise<BaseProduct[]> {
    const LISTING_COLS = 'product_id, store_id, seller_sku, seller_account, title, description, highlights, images, price, special_price'
    let listings: any[]
    if (onlyIds && onlyIds.length > 0) {
        listings = []
        for (const part of chunk(onlyIds, 100)) {
            const { data, error } = await supabase.from('daraz_listings').select(LISTING_COLS)
                .in('product_id', part).eq('removed_from_daraz', false).or('status.ilike.active,status.ilike.live')
            if (error) throw new MarketplaceError(error.message, 500)
            listings.push(...(data || []))
        }
    } else {
        listings = await pageAll(
            (from, to) => supabase.from('daraz_listings').select(LISTING_COLS)
                .eq('removed_from_daraz', false).or('status.ilike.active,status.ilike.live')
                .order('id', { ascending: true }).range(from, to)
        )
    }
    listings = listings.filter(l => l.product_id)

    const productIds = Array.from(new Set(listings.map(l => String(l.product_id))))
    const products: any[] = []
    for (const part of chunk(productIds, 150)) {
        const { data, error } = await supabase.from('products')
            .select('id, product_id, product_name, image_url, other_images, seller_sku1, seller_sku2, seller_sku3, seller_sku4, seller_account1, seller_account2, seller_account3, seller_account4, is_deleted')
            .in('id', part)
        if (error) throw new MarketplaceError(error.message, 500)
        products.push(...(data || []))
    }
    const prodMap = new Map<string, any>()
    for (const p of products) if (!p.is_deleted) prodMap.set(String(p.id), p)

    // Union products that share the same seller SKU (same inventory product entered twice)
    const parent = new Map<string, string>()
    const find = (x: string): string => {
        let r = x
        while (parent.get(r) !== r) r = parent.get(r)!
        while (parent.get(x) !== r) { const n = parent.get(x)!; parent.set(x, r); x = n }
        return r
    }
    const union = (a: string, b: string) => {
        const ra = find(a), rb = find(b)
        if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb)
    }
    prodMap.forEach((_p, id) => parent.set(id, id))
    const skuOwner = new Map<string, string>()
    prodMap.forEach((p, id) => {
        for (let i = 1; i <= 4; i++) {
            const k = normSku(p[`seller_sku${i}`])
            if (!k) continue
            const owner = skuOwner.get(k)
            if (owner) union(owner, id)
            else skuOwner.set(k, id)
        }
    })

    // Prices (Daraz Sales Price page data): highest market price per inventory product
    const codes = Array.from(new Set(Array.from(prodMap.values()).map(p => String(p.product_id || '')).filter(Boolean)))
    const priceKeys = Array.from(new Set([...codes, ...Array.from(prodMap.keys())]))
    const priceByKey = new Map<string, number>()
    for (const part of chunk(priceKeys, 150)) {
        const { data } = await supabase.from('daraz_sku_prices').select('product_id, market_price').in('product_id', part)
        for (const r of data || []) {
            const v = Number(r.market_price)
            if (v > 0) priceByKey.set(String(r.product_id), Math.max(priceByKey.get(String(r.product_id)) || 0, v))
        }
    }

    const groups = new Map<string, BaseProduct & { _len: number; _hlLen: number }>()
    const ensure = (rep: string) => {
        let g = groups.get(rep)
        if (!g) {
            const p = prodMap.get(rep)
            g = {
                id: rep, ids: [], code: String(p?.product_id ?? ''), name: String(p?.product_name || ''),
                images: [], highlights: '', description: '', daraz_price: null, skus: [], accounts: [], _len: -1, _hlLen: -1
            }
            groups.set(rep, g)
        }
        return g
    }

    prodMap.forEach((p, id) => {
        const g = ensure(find(id))
        g.ids.push(id)
        const own = ensure(find(id))
        for (let i = 1; i <= 4; i++) {
            if (p[`seller_sku${i}`]) own.skus.push(String(p[`seller_sku${i}`]).trim())
            if (p[`seller_account${i}`]) own.accounts.push(String(p[`seller_account${i}`]).trim())
        }
        const pk = priceByKey.get(String(p.product_id)) || priceByKey.get(String(id)) || 0
        if (pk > (own.daraz_price || 0)) own.daraz_price = pk
    })

    const listingPrice = new Map<string, number>()
    for (const l of listings) {
        const pid = String(l.product_id)
        if (!prodMap.has(pid)) continue
        const g = ensure(find(pid))
        const desc = stripHtml(l.description)
        const hl = stripHtml(l.highlights)
        if (desc.length > g._len) { g._len = desc.length; g.description = desc }
        if (hl.length > g._hlLen) { g._hlLen = hl.length; g.highlights = hl }
        if (Array.isArray(l.images)) for (const u of l.images) if (typeof u === 'string' && u && !g.images.includes(u)) g.images.push(u)
        const lp = Number(l.special_price) > 0 ? Number(l.special_price) : Number(l.price)
        if (lp > 0) listingPrice.set(g.id, Math.max(listingPrice.get(g.id) || 0, lp))
    }

    const out: BaseProduct[] = []
    groups.forEach(g => {
        if (g.ids.length === 0) return
        for (const id of g.ids) {
            const p = prodMap.get(id)
            if (p?.image_url && !g.images.includes(p.image_url)) g.images.push(p.image_url)
            if (Array.isArray(p?.other_images)) for (const u of p.other_images) if (typeof u === 'string' && u && !g.images.includes(u)) g.images.push(u)
        }
        if (!g.daraz_price) g.daraz_price = listingPrice.get(g.id) || null
        g.skus = Array.from(new Set(g.skus))
        g.accounts = Array.from(new Set(g.accounts))
        const { _len, _hlLen, ...clean } = g
        out.push(clean)
    })
    return out
}

// ── Decisions (duplicates) ─────────────────────────────────────────────────

async function loadDecisions(supabase: any, platform: string) {
    const rows = await pageAll((from, to) => supabase.from('marketplace_duplicate_decisions').select('*').eq('platform', platform).range(from, to))
    const hidden = new Set<string>()
    const decided = new Set<string>()
    for (const r of rows) {
        decided.add([r.product_a, r.product_b].sort().join('|'))
        if (r.decision === 'duplicate') hidden.add(String(r.product_b))
    }
    return { hidden, decided }
}

async function loadMarketplaceRows(supabase: any, platform: string) {
    const rows = await pageAll((from, to) => supabase.from('marketplace_products').select('*').eq('platform', platform).order('product_id').range(from, to))
    const map = new Map<string, any>()
    for (const r of rows) map.set(String(r.product_id), r)
    return map
}

// ── Product list ───────────────────────────────────────────────────────────

export interface ListParams {
    platform: string
    search?: string
    status?: string // all | pending | queued | done | failed
    offset?: number
    limit?: number
}

function isComplete(r: any) {
    return !!(r && r.ai_status === 'done' && r.title?.trim() && r.description?.trim() && r.category?.trim() && Number(r.price) > 0)
}

export async function getVisibleProducts(platform: string) {
    const supabase = await createAdminClient()
    const [base, decisions, rows, settings] = await Promise.all([
        buildBaseProducts(supabase),
        loadDecisions(supabase, platform),
        loadMarketplaceRows(supabase, platform),
        getSettings(platform)
    ])
    const items = base
        .filter(b => !decisions.hidden.has(b.id))
        .map(b => {
            const r = rows.get(b.id)
            return {
                productId: b.id,
                code: b.code,
                name: b.name,
                images: b.images,
                highlights: b.highlights,
                description: b.description,
                daraz_price: b.daraz_price,
                suggested_price: computeMarketplacePrice(b.daraz_price, settings.discount_percent, settings.round_step),
                skus: b.skus,
                accounts: b.accounts,
                title: r?.title || '',
                mp_description: r?.description || '',
                category: r?.category || '',
                price: r?.price != null ? Number(r.price) : null,
                ai_status: r?.ai_status || null,
                ai_error: r?.ai_error || null,
                ai_done_at: r?.ai_done_at || null,
                complete: isComplete(r)
            }
        })
    return { items, settings, decisions }
}

export async function listProducts(params: ListParams) {
    const { items } = await getVisibleProducts(params.platform)
    const counts = {
        total: items.length,
        pending: items.filter(i => !i.ai_status || i.ai_status === 'failed').length,
        queued: items.filter(i => i.ai_status === 'queued' || i.ai_status === 'generating').length,
        done: items.filter(i => i.ai_status === 'done').length,
        failed: items.filter(i => i.ai_status === 'failed').length
    }
    const terms = (params.search || '').split(/[,\n;]+/).map(s => s.trim().toLowerCase()).filter(Boolean)
    let filtered = items
    if (terms.length > 0) {
        filtered = filtered.filter(i => {
            const hay = `${i.name} ${i.code} ${i.title} ${i.skus.join(' ')}`.toLowerCase()
            return terms.some(t => hay.includes(t))
        })
    }
    const st = params.status || 'all'
    if (st === 'pending') filtered = filtered.filter(i => !i.ai_status)
    else if (st === 'queued') filtered = filtered.filter(i => i.ai_status === 'queued' || i.ai_status === 'generating')
    else if (st === 'done') filtered = filtered.filter(i => i.ai_status === 'done')
    else if (st === 'failed') filtered = filtered.filter(i => i.ai_status === 'failed')

    // Non-AI products first, finished AI products at the bottom
    const rank = (i: any) => (i.ai_status === 'done' ? 2 : i.ai_status === 'queued' || i.ai_status === 'generating' ? 1 : 0)
    filtered = filtered.slice().sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))

    const offset = Math.max(params.offset || 0, 0)
    const limit = Math.min(Math.max(params.limit || 50, 1), 200)
    return { products: filtered.slice(offset, offset + limit), total: filtered.length, counts }
}

// ── Manual edit ────────────────────────────────────────────────────────────

export async function updateProductFields(platform: string, productId: string, fields: { title?: string; description?: string; category?: string; price?: number | null }, userId: string | null) {
    const supabase = await createAdminClient()
    const settings = await getSettings(platform)
    const patch: any = { platform, product_id: productId, updated_at: new Date().toISOString(), requested_by: userId }
    if (fields.title !== undefined) patch.title = fields.title.trim()
    if (fields.description !== undefined) patch.description = fields.description.trim()
    if (fields.category !== undefined) {
        const c = fields.category.trim()
        if (c && settings.categories.length > 0 && !settings.categories.includes(c)) throw new MarketplaceError('Category must be one of the categories in Settings')
        patch.category = c
    }
    if (fields.price !== undefined) patch.price = fields.price === null ? null : Number(fields.price)
    const { error } = await supabase.from('marketplace_products').upsert(patch, { onConflict: 'platform,product_id' })
    if (error) throw new MarketplaceError(error.message, 500)
    return { ok: true }
}

// ── AI queue ───────────────────────────────────────────────────────────────

export async function queueGeneration(platform: string, ids: string[], userId: string | null, opts?: { allPending?: boolean }) {
    const supabase = await createAdminClient()
    let targetIds = Array.from(new Set((ids || []).filter(Boolean)))
    if (opts?.allPending) {
        const { items } = await getVisibleProducts(platform)
        targetIds = items.filter(i => !i.ai_status || i.ai_status === 'failed').map(i => i.productId)
    }
    if (targetIds.length === 0) throw new MarketplaceError('No products to generate')
    const now = new Date().toISOString()
    const rows = targetIds.map(id => ({
        platform, product_id: id, ai_status: 'queued', ai_error: null, ai_attempts: 0, ai_next_at: now, requested_by: userId, updated_at: now
    }))
    for (const part of chunk(rows, 200)) {
        const { error } = await supabase.from('marketplace_products').upsert(part, { onConflict: 'platform,product_id' })
        if (error) throw new MarketplaceError(error.message, 500)
    }
    return { queuedCount: targetIds.length, ids: targetIds }
}

export async function processQueue(opts?: { platform?: string; maxBatches?: number; timeBudgetMs?: number }) {
    const start = Date.now()
    const budget = opts?.timeBudgetMs ?? 38_000
    const maxBatches = opts?.maxBatches ?? 3
    const supabase = await createAdminClient()
    let processed = 0, failed = 0, rescheduled = 0, rateLimited = false

    await supabase.from('marketplace_products')
        .update({ ai_status: 'queued', ai_next_at: new Date().toISOString() })
        .eq('ai_status', 'generating')
        .lt('updated_at', new Date(Date.now() - 10 * 60 * 1000).toISOString())

    for (let b = 0; b < maxBatches; b++) {
        if (Date.now() - start > budget) break
        let q = supabase.from('marketplace_products').select('*').eq('ai_status', 'queued')
            .or(`ai_next_at.is.null,ai_next_at.lte.${new Date().toISOString()}`)
            .order('ai_next_at', { ascending: true }).limit(BATCH_SIZE)
        if (opts?.platform) q = q.eq('platform', opts.platform)
        const { data: due } = await q
        if (!due || due.length === 0) break

        const platform = due[0].platform
        const batchRows = due.filter((r: any) => r.platform === platform)
        const { data: claimed } = await supabase.from('marketplace_products')
            .update({ ai_status: 'generating', updated_at: new Date().toISOString() })
            .eq('platform', platform).in('product_id', batchRows.map((r: any) => r.product_id)).eq('ai_status', 'queued').select('*')
        if (!claimed || claimed.length === 0) continue

        try {
            const settings = await getSettings(platform)
            const base = await buildBaseProducts(supabase, claimed.map((c: any) => String(c.product_id)))
            const baseMap = new Map(base.map(x => [x.id, x]))
            const items = claimed.map((c: any) => baseMap.get(String(c.product_id))).filter(Boolean) as BaseProduct[]
            const missing = claimed.filter((c: any) => !baseMap.has(String(c.product_id)))
            for (const m of missing) {
                await supabase.from('marketplace_products').update({ ai_status: 'failed', ai_error: 'Product has no active Daraz listing' }).eq('platform', platform).eq('product_id', m.product_id)
                failed++
            }
            if (items.length === 0) continue

            const result = await generateJson(buildPrompt(settings, items))
            const outItems: any[] = Array.isArray(result?.items) ? result.items : Array.isArray(result) ? result : []
            const byId = new Map(outItems.map(o => [String(o.id), o]))

            for (const it of items) {
                const o = byId.get(it.id)
                const title = String(o?.title || '').replace(/\s+/g, ' ').trim()
                const body = String(o?.description || '').trim()
                if (!title || !body) {
                    await supabase.from('marketplace_products').update({ ai_status: 'failed', ai_error: 'AI returned incomplete text' }).eq('platform', platform).eq('product_id', it.id)
                    failed++
                    continue
                }
                const category = matchCategory(String(o?.category || ''), settings.categories)
                await supabase.from('marketplace_products').update({
                    title,
                    description: composeDescription(body, settings.description_end),
                    category,
                    price: computeMarketplacePrice(it.daraz_price, settings.discount_percent, settings.round_step),
                    ai_status: 'done', ai_error: category ? null : 'Category could not be matched to Settings list',
                    ai_attempts: 0, ai_next_at: null, ai_done_at: new Date().toISOString(), updated_at: new Date().toISOString()
                }).eq('platform', platform).eq('product_id', it.id)
                processed++
            }
        } catch (err: any) {
            const attempts = Number(claimed[0].ai_attempts || 0) + 1
            const msg = err?.message || 'AI generation failed'
            const isRate = !!err?.isRateLimited || /429|quota|rate|limit/i.test(msg)
            const ids = claimed.map((c: any) => c.product_id)
            if (attempts < MAX_ATTEMPTS) {
                const mins = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)]
                await supabase.from('marketplace_products').update({
                    ai_status: 'queued', ai_attempts: attempts,
                    ai_next_at: new Date(Date.now() + mins * 60 * 1000).toISOString(),
                    ai_error: `Retry ${attempts}/${MAX_ATTEMPTS} in ${mins}m: ${msg}`
                }).eq('platform', platform).in('product_id', ids)
                rescheduled += ids.length
            } else {
                await supabase.from('marketplace_products').update({ ai_status: 'failed', ai_attempts: attempts, ai_error: msg }).eq('platform', platform).in('product_id', ids)
                failed += ids.length
            }
            if (isRate) { rateLimited = true; break }
        }
        if (Date.now() - start < budget - COOLDOWN_MS) await sleep(COOLDOWN_MS)
    }
    return { processed, failed, rescheduled, rateLimited }
}

function buildPrompt(settings: MarketplaceSettings, items: BaseProduct[]) {
    const cats = settings.categories
    return `${settings.ai_instruction}

TASK: For each product below write a ${'Marketplace'} listing.
- "title": the marketplace title.
- "description": a single plain-text description that blends the Daraz highlights and description into clear natural text (no HTML). Do NOT include contact details, location or prices - the seller adds those automatically.
- "category": choose EXACTLY ONE value from this allowed list, copied exactly: ${cats.length > 0 ? JSON.stringify(cats) : '[] (list empty - return an empty string)'}

Return ONLY valid JSON: {"items":[{"id":"<id as given>","title":"...","description":"...","category":"..."}]} with one entry per product.

PRODUCTS:
${JSON.stringify(items.map(i => ({
        id: i.id,
        name: i.name,
        highlights: i.highlights.slice(0, 1200),
        description: i.description.slice(0, 2200)
    })))}`
}

export function matchCategory(raw: string, categories: string[]): string {
    const r = (raw || '').trim()
    if (!r || categories.length === 0) return ''
    const exact = categories.find(c => c === r) || categories.find(c => c.toLowerCase() === r.toLowerCase())
    if (exact) return exact
    const rt = new Set(r.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 2))
    let best = '', bestScore = 0
    for (const c of categories) {
        const ct = new Set(c.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 2))
        let inter = 0
        ct.forEach(t => { if (rt.has(t)) inter++ })
        const score = inter / Math.max(ct.size, 1)
        if (score > bestScore) { bestScore = score; best = c }
    }
    return bestScore >= 0.5 ? best : ''
}

// ── Duplicate analysis ─────────────────────────────────────────────────────

export async function analyzeDuplicates(platform: string) {
    const { items, decisions } = await getVisibleProducts(platform)
    const pairs: Array<{ a: any; b: any; similarity: number }> = []
    for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
            if (decisions.decided.has([items[i].productId, items[j].productId].sort().join('|'))) continue
            const sim = nameSimilarity(items[i].name, items[j].name)
            if (sim >= DUPLICATE_THRESHOLD) {
                const pick = (x: any) => ({ productId: x.productId, code: x.code, name: x.name, image: x.images[0] || null, skus: x.skus, accounts: x.accounts })
                pairs.push({ a: pick(items[i]), b: pick(items[j]), similarity: Math.round(sim * 100) })
            }
        }
    }
    pairs.sort((x, y) => y.similarity - x.similarity)
    return { pairs: pairs.slice(0, 300), scanned: items.length, truncated: pairs.length > 300 }
}

export async function decideDuplicate(platform: string, a: string, b: string, decision: 'duplicate' | 'not_duplicate', userId: string | null) {
    if (!a || !b || a === b) throw new MarketplaceError('Invalid product pair')
    if (decision !== 'duplicate' && decision !== 'not_duplicate') throw new MarketplaceError('Invalid decision')
    const supabase = await createAdminClient()
    const { error } = await supabase.from('marketplace_duplicate_decisions')
        .upsert({ platform, product_a: a, product_b: b, decision, decided_by: userId, decided_at: new Date().toISOString() }, { onConflict: 'platform,product_a,product_b' })
    if (error) throw new MarketplaceError(error.message, 500)
    return { ok: true }
}

// ── Full analysis + fixes ──────────────────────────────────────────────────

export type FixType = 'regenerate' | 'set_price' | 'append_end' | 'strip_prohibited' | 'title_case' | 'truncate_title' | 'set_category'

export interface Issue {
    id: string
    productId: string
    name: string
    code: string
    field: string
    problem: string
    solution: string
    fix: FixType
    severity: 'error' | 'warning'
}

function stripProhibitedText(text: string) {
    let out = text
    for (const { re } of PROHIBITED_PATTERNS) {
        out = out.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'), ' ')
    }
    return out.replace(/[ \t]{2,}/g, ' ').replace(/ +([,.;:!?])/g, '$1').trim()
}

function toTitleCase(s: string) {
    return s.toLowerCase().replace(/(^|\s)([a-z])/g, (_m, p1, p2) => p1 + p2.toUpperCase())
}

export async function analyzeAll(platform: string) {
    const { items, settings } = await getVisibleProducts(platform)
    const issues: Issue[] = []
    for (const it of items) {
        const mk = (field: string, code: string, problem: string, solution: string, fix: FixType, severity: Issue['severity'] = 'error') =>
            issues.push({ id: `${it.productId}:${code}`, productId: it.productId, name: it.name, code: it.code, field, problem, solution, fix, severity })

        if (!it.ai_status || it.ai_status === 'failed') {
            mk('All fields', 'not_generated', it.ai_status === 'failed' ? `AI generation failed: ${it.ai_error || 'unknown error'}` : 'Facebook Title, Description, Category and Price are not generated yet.', 'Generate with AI using the marketplace instruction.', 'regenerate')
            continue
        }
        if (it.ai_status !== 'done') continue

        if (!it.title) mk('Facebook Title', 'title_missing', 'Facebook Title is empty.', 'Regenerate with AI.', 'regenerate')
        if (!it.mp_description) mk('Description', 'desc_missing', 'Description is empty.', 'Regenerate with AI.', 'regenerate')
        if (!it.category) {
            mk('Marketplace Category', 'cat_missing', 'Marketplace Category is empty or not in the Settings list.', 'Regenerate with AI so a category is picked from your list.', 'regenerate')
        } else if (settings.categories.length > 0 && !settings.categories.includes(it.category)) {
            const m = matchCategory(it.category, settings.categories)
            if (m) mk('Marketplace Category', 'cat_invalid', `Category "${it.category}" is not in your Settings list.`, `Change to closest allowed category "${m}".`, 'set_category')
            else mk('Marketplace Category', 'cat_invalid', `Category "${it.category}" is not in your Settings list.`, 'Regenerate with AI.', 'regenerate')
        }
        if (it.price == null || it.price <= 0) {
            if (it.suggested_price) mk('Marketplace Price', 'price_missing', 'Marketplace Price is empty.', `Set to ${it.suggested_price} (Daraz price with ${settings.discount_percent}% discount, rounded to ${settings.round_step}).`, 'set_price')
            else mk('Marketplace Price', 'price_missing', 'Marketplace Price is empty and no Daraz selling price was found.', 'Set a price in Daraz Sales Price first, then fix.', 'set_price', 'warning')
        } else if (it.suggested_price && it.price !== it.suggested_price) {
            mk('Marketplace Price', 'price_stale', `Price ${it.price} differs from the current rule (${it.suggested_price}).`, `Update to ${it.suggested_price}.`, 'set_price', 'warning')
        }

        if (it.title) {
            const bad = findProhibited(it.title)
            if (bad.length) mk('Facebook Title', 'title_prohibited', `Title contains prohibited wording: ${bad.join(', ')}.`, 'Remove the prohibited words.', 'strip_prohibited')
            if (it.title.length > 100) mk('Facebook Title', 'title_long', `Title is ${it.title.length} characters (max 100 recommended).`, 'Trim at a word boundary.', 'truncate_title', 'warning')
            const letters = it.title.replace(/[^A-Za-z]/g, '')
            if (letters.length > 6 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.6) mk('Facebook Title', 'title_caps', 'Title is mostly CAPITAL letters.', 'Convert to Title Case.', 'title_case', 'warning')
            if (/\b(rs\.?|npr)\s*\d|\d{7,}/i.test(it.title)) mk('Facebook Title', 'title_price', 'Title contains a price or phone number.', 'Remove it.', 'strip_prohibited', 'warning')
        }
        if (it.mp_description) {
            const bad = findProhibited(it.mp_description.replace(settings.description_end || '\u0000', ''))
            if (bad.length) mk('Description', 'desc_prohibited', `Description contains prohibited wording: ${bad.join(', ')}.`, 'Remove the prohibited words.', 'strip_prohibited')
            if (it.mp_description.length < 40) mk('Description', 'desc_short', 'Description is very short.', 'Regenerate with AI.', 'regenerate', 'warning')
            if (settings.description_end.trim() && !it.mp_description.includes(settings.description_end.trim())) mk('Description', 'desc_end_missing', 'Description End (location / phone) is missing.', 'Append the Description End from Settings.', 'append_end')
        }
        if (it.images.length === 0) mk('Image', 'no_image', 'Product has no Daraz image.', 'Add an image to the Daraz listing / inventory product.', 'regenerate', 'warning')
    }
    return { issues, scanned: items.length }
}

export async function applyFix(platform: string, productId: string, fix: FixType, userId: string | null) {
    const supabase = await createAdminClient()
    if (fix === 'regenerate') return queueGeneration(platform, [productId], userId)

    const settings = await getSettings(platform)
    const { items } = await getVisibleProducts(platform)
    const it = items.find(i => i.productId === productId)
    if (!it) throw new MarketplaceError('Product not found', 404)

    const patch: any = { updated_at: new Date().toISOString() }
    switch (fix) {
        case 'set_price': {
            if (!it.suggested_price) throw new MarketplaceError('No Daraz selling price available for this product')
            patch.price = it.suggested_price
            break
        }
        case 'append_end': patch.description = composeDescription(it.mp_description, settings.description_end); break
        case 'strip_prohibited':
            patch.title = stripProhibitedText(it.title)
            patch.description = stripProhibitedText(it.mp_description.replace(settings.description_end || '\u0000', '')).trim()
            patch.description = composeDescription(patch.description, settings.description_end)
            break
        case 'title_case': patch.title = toTitleCase(it.title); break
        case 'truncate_title': {
            const cut = it.title.slice(0, 100)
            patch.title = cut.includes(' ') ? cut.slice(0, cut.lastIndexOf(' ')).trim() : cut
            break
        }
        case 'set_category': {
            const m = matchCategory(it.category, settings.categories)
            if (!m) throw new MarketplaceError('No close category found; regenerate instead')
            patch.category = m
            break
        }
        default: throw new MarketplaceError('Unknown fix')
    }
    const { error } = await supabase.from('marketplace_products').update(patch).eq('platform', platform).eq('product_id', productId)
    if (error) throw new MarketplaceError(error.message, 500)
    return { ok: true }
}

// ── Export ─────────────────────────────────────────────────────────────────

export async function exportRows(platform: string) {
    const { items } = await getVisibleProducts(platform)
    const seen = new Set<string>()
    const rows: Array<{ sn: number; images: string[]; title: string; code: string; category: string; description: string; price: number }> = []
    let skipped = 0
    for (const it of items) {
        if (it.ai_status !== 'done' || !it.title || !it.mp_description || !it.category || !(Number(it.price) > 0)) { skipped++; continue }
        const key = `${it.code}|${it.title.toLowerCase()}`
        if (seen.has(it.productId) || seen.has(key)) { skipped++; continue }
        seen.add(it.productId); seen.add(key)
        rows.push({
            sn: rows.length + 1,
            images: it.images.slice(0, 3),
            title: it.title,
            code: it.code,
            category: it.category,
            description: it.mp_description,
            price: Number(it.price)
        })
    }
    return { rows, skipped }
}
