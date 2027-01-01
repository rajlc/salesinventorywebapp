import { createClient as createJSClient } from '@supabase/supabase-js'
import { createAdminClient } from '@/lib/supabase/server'
import { invalidateMemoryCachePrefix, withMemoryCache } from '@/lib/cache/memory-cache'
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
    type MarketplaceSettings,
} from '@/lib/marketplace/common'
import { generateJson } from '@/lib/marketplace/ai'
import {
    buildMergedCostHistory,
    computeWebsiteSuggestedPrice,
    dispatchMasterWebhook,
    getManualPurchasePriceLogsMap,
    getWebsiteAutoRule,
    saveMasterChannelPrices,
    saveWebsiteAutoRule,
    type PurchasePriceLogEntry,
    type WebsiteAutoRule,
} from '@/lib/marketplace/master-meta'

const MAX_ATTEMPTS = 5
const BACKOFF_MINUTES = [2, 5, 10, 20, 30]
const BATCH_SIZE = 4
const COOLDOWN_MS = 4000
const COST_CHANGED_WINDOW_DAYS = 45
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const chunk = <T,>(arr: T[], n: number) => {
    const out: T[][] = []
    for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n))
    return out
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
    return new Promise((resolve) => {
        const t = setTimeout(() => resolve(fallback), ms)
        promise
            .then((v) => {
                clearTimeout(t)
                resolve(v)
            })
            .catch(() => {
                clearTimeout(t)
                resolve(fallback)
            })
    })
}

export class MarketplaceError extends Error {
    status: number
    constructor(message: string, status = 400) {
        super(message)
        this.status = status
    }
}

// ── Settings ───────────────────────────────────────────────────────────────

export async function getSettings(platform: string): Promise<MarketplaceSettings & { website_rule: WebsiteAutoRule }> {
    const supabase = await createAdminClient()
    const [{ data }, websiteRule] = await Promise.all([
        supabase.from('marketplace_settings').select('*').eq('platform', platform).maybeSingle(),
        getWebsiteAutoRule(supabase),
    ])
    return {
        platform,
        categories: Array.isArray(data?.categories) ? data!.categories.map((c: any) => String(c)) : [],
        discount_percent: Number(data?.discount_percent ?? 0),
        round_step: Number(data?.round_step ?? DEFAULT_ROUND_STEP) || DEFAULT_ROUND_STEP,
        ai_instruction:
            (data?.ai_instruction && String(data.ai_instruction).trim()) ||
            (platform === 'facebook' ? DEFAULT_FACEBOOK_INSTRUCTION : ''),
        description_end: data?.description_end || '',
        website_rule: websiteRule,
    }
}

export async function saveSettings(
    platform: string,
    input: Partial<MarketplaceSettings> & { website_rule?: Partial<WebsiteAutoRule> }
) {
    const supabase = await createAdminClient()
    const categories = Array.from(new Set((input.categories || []).map((c) => String(c).trim()).filter(Boolean)))
    const row = {
        platform,
        categories,
        discount_percent: Math.min(Math.max(Number(input.discount_percent) || 0, 0), 95),
        round_step: Math.max(Number(input.round_step) || DEFAULT_ROUND_STEP, 1),
        ai_instruction: String(input.ai_instruction ?? ''),
        description_end: String(input.description_end ?? ''),
        updated_at: new Date().toISOString(),
    }
    const { error } = await supabase.from('marketplace_settings').upsert(row, { onConflict: 'platform' })
    if (error) throw new MarketplaceError(error.message, 500)
    if (input.website_rule) {
        await saveWebsiteAutoRule(supabase, input.website_rule)
    }
    invalidateMemoryCachePrefix('mp_public:')
    return getSettings(platform)
}

// ── Stock Ledger & External Ecommerce Prices (cached safely) ───────────────

async function loadPositiveStockLedgerMapSafe(
    supabase: any,
    productIds: string[]
): Promise<{ ok: boolean; map: Map<string, { name: string; stock: number }> }> {
    const uniqueIds = Array.from(new Set(productIds.filter(Boolean)))
    if (uniqueIds.length === 0) return { ok: true, map: new Map() }
    const cacheKey = `mp_stock_rpc_v2:${uniqueIds.length}:${uniqueIds[0] || ''}:${uniqueIds[uniqueIds.length - 1] || ''}`
    return withMemoryCache(cacheKey, 90_000, async () => {
        const map = new Map<string, { name: string; stock: number }>()
        try {
            const parts = chunk(uniqueIds, 400)
            const results = await Promise.all(
                parts.map((part) =>
                    withTimeout(
                        Promise.resolve(supabase.rpc('get_product_stocks', { p_product_ids: part })),
                        8000,
                        { data: null, error: { message: 'timeout' } } as any
                    )
                )
            )
            for (const res of results) {
                if (res.error) {
                    console.warn('[MasterProducts] get_product_stocks warning:', res.error.message)
                    return { ok: false, map }
                }
                for (const r of res.data || []) {
                    const qty = Number(r.total_stock || 0)
                    if (qty > 0) {
                        map.set(String(r.id), { name: '', stock: qty })
                    }
                }
            }
            return { ok: true, map }
        } catch (err: any) {
            console.warn('[MasterProducts] get_product_stocks error:', err?.message)
            return { ok: false, map }
        }
    })
}

async function loadExternalWebsitePricesMapSafe(): Promise<Map<string, { special: number | null; regular: number | null }>> {
    return withMemoryCache('mp_ext_ecom_prices_v1', 60_000, async () => {
        const map = new Map<string, { special: number | null; regular: number | null }>()
        const url = process.env.NEXT_PUBLIC_ECOMMERCE_SUPABASE_URL
        const key = process.env.ECOMMERCE_SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_ECOMMERCE_SUPABASE_ANON_KEY
        if (!url || !key) return map
        try {
            const ecom = createJSClient(url, key)
            for (let from = 0; from < 10000; from += 1000) {
                const { data, error } = await ecom
                    .from('ecommerce_products')
                    .select('inventory_id, regular_price, special_price')
                    .range(from, from + 999)
                if (error || !data || data.length === 0) break
                for (const r of data) {
                    if (!r.inventory_id) continue
                    const sp = Number(r.special_price) > 0 ? Number(r.special_price) : null
                    const rp = Number(r.regular_price) > 0 ? Number(r.regular_price) : null
                    if (sp || rp) map.set(String(r.inventory_id), { special: sp, regular: rp })
                }
                if (data.length < 1000) break
            }
        } catch (err: any) {
            console.warn('[MasterProducts] external ecommerce prices load warning:', err?.message)
        }
        return map
    })
}

// ── Base product list (Active Daraz listings + QC Pass New Listings) ───────

export interface StockSummary {
    qty: number | null
    in_stock: boolean
    is_shared_pool: boolean
    source: 'ledger' | 'shared_combo' | 'draft' | 'unavailable'
    base_product_name: string | null
    daraz_live_stock: number | null
}

interface BaseProduct {
    id: string // representative products.id OR "draft:<uuid>"
    ids: string[] // all merged inventory ids
    source: 'daraz_active' | 'qc_pass'
    draftId: string | null
    code: string // products.product_id OR DRAFT-XXXXXX
    name: string
    daraz_title: string
    images: string[]
    highlights: string // plain text
    daraz_highlights_html: string
    description: string // plain text
    daraz_description_html: string
    daraz_price: number | null
    daraz_live_stock: number | null
    purchase_price: number | null
    purchase_price_source: string
    purchase_price_history: PurchasePriceLogEntry[]
    last_purchase_change: PurchasePriceLogEntry | null
    cost_changed_recent: boolean
    product_type: 'single' | 'combo'
    is_price_locked: boolean
    stock: StockSummary
    skus: string[]
    accounts: string[]
    source_updated_at: string | null
}

async function pageAll<T = any>(
    make: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>
): Promise<T[]> {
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

function escHtmlText(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function highlightsArrayToHtml(arr: any): { html: string; text: string } {
    if (Array.isArray(arr) && arr.length > 0) {
        const items = arr.map((x) => String(x || '').trim()).filter(Boolean)
        return {
            html: items.length > 0 ? `<ul>${items.map((x) => `<li>${escHtmlText(x)}</li>`).join('')}</ul>` : '',
            text: items.join('\n'),
        }
    }
    const raw = String(arr || '').trim()
    return { html: raw, text: stripHtml(raw) }
}

export async function buildBaseProducts(supabase: any, onlyIds?: string[]): Promise<BaseProduct[]> {
    const LISTING_COLS =
        'product_id, store_id, seller_sku, seller_account, title, description, highlights, images, price, special_price, updated_at'

    const onlyDraftIds = onlyIds ? onlyIds.filter((id) => id.startsWith('draft:')).map((id) => id.slice(6)) : null
    const onlyRealIds = onlyIds ? onlyIds.filter((id) => !id.startsWith('draft:')) : null

    // 1. Load active Daraz listings
    let listings: any[] = []
    if (!onlyRealIds || onlyRealIds.length > 0) {
        if (onlyRealIds && onlyRealIds.length > 0) {
            for (const part of chunk(onlyRealIds, 100)) {
                const { data, error } = await supabase
                    .from('daraz_listings')
                    .select(LISTING_COLS)
                    .in('product_id', part)
                    .eq('removed_from_daraz', false)
                    .or('status.ilike.active,status.ilike.live')
                if (error) throw new MarketplaceError(error.message, 500)
                listings.push(...(data || []))
            }
        } else if (!onlyIds) {
            listings = await pageAll((from, to) =>
                supabase
                    .from('daraz_listings')
                    .select(LISTING_COLS)
                    .eq('removed_from_daraz', false)
                    .or('status.ilike.active,status.ilike.live')
                    .order('id', { ascending: true })
                    .range(from, to)
            )
        }
    }
    listings = listings.filter((l) => l.product_id)

    // 2. Load QC Pass New Listings (not yet pushed, not flagged)
    let qcDrafts: any[] = []
    if (!onlyIds || (onlyDraftIds && onlyDraftIds.length > 0)) {
        try {
            let dq = supabase
                .from('daraz_draft_listings')
                .select(
                    'id, raw_name, title, description, highlights, images, attributes, price, special_price, wholesale_price, status, updated_at, created_at'
                )
                .neq('status', 'pushed')
            if (onlyDraftIds && onlyDraftIds.length > 0) {
                dq = dq.in('id', onlyDraftIds)
            }
            const { data: draftRows } = await dq.order('updated_at', { ascending: false }).limit(500)
            qcDrafts = (draftRows || []).filter((d: any) => {
                if (onlyDraftIds && onlyDraftIds.length > 0) return true
                return Boolean(d?.attributes?.qc_passed) && !Boolean(d?.attributes?.flagged)
            })
        } catch (err: any) {
            console.warn('[MasterProducts] QC Pass drafts load warning:', err?.message)
        }
    }

    const productIds = Array.from(new Set(listings.map((l) => String(l.product_id))))
    const products: any[] = []
    for (const part of chunk(productIds, 150)) {
        const { data, error } = await supabase
            .from('products')
            .select(
                'id, product_id, product_name, image_url, other_images, product_type, est_price, is_price_locked, seller_sku1, seller_sku2, seller_sku3, seller_sku4, seller_account1, seller_account2, seller_account3, seller_account4, is_deleted'
            )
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
        while (parent.get(x) !== r) {
            const n = parent.get(x)!
            parent.set(x, r)
            x = n
        }
        return r
    }
    const union = (a: string, b: string) => {
        const ra = find(a),
            rb = find(b)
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

    const allValidProdIds = Array.from(prodMap.keys())
    const allSkus = Array.from(skuOwner.keys())

    // 3. Load supporting data in parallel: SKU prices, Daraz live prices/stock, Purchases, Wholesale prices, Combos, Manual Cost Logs
    const [
        priceByKey,
        liveBySku,
        purchasesByProd,
        wholesaleByProd,
        combosByParent,
        manualCostLogs,
    ] = await Promise.all([
        // 3a. daraz_sku_prices
        (async () => {
            const codes = Array.from(
                new Set(Array.from(prodMap.values()).map((p) => String(p.product_id || '')).filter(Boolean))
            )
            const priceKeys = Array.from(new Set([...codes, ...allValidProdIds]))
            const map = new Map<string, number>()
            for (const part of chunk(priceKeys, 150)) {
                const { data } = await supabase.from('daraz_sku_prices').select('product_id, market_price').in('product_id', part)
                for (const r of data || []) {
                    const v = Number(r.market_price)
                    if (v > 0) map.set(String(r.product_id), Math.max(map.get(String(r.product_id)) || 0, v))
                }
            }
            return map
        })(),
        // 3b. daraz_live_prices (live price & live stock per SKU)
        (async () => {
            const map = new Map<string, { price: number | null; qty: number | null }>()
            if (allSkus.length === 0) return map
            const rawSkuVals = Array.from(
                new Set(
                    Array.from(prodMap.values())
                        .flatMap((p) => [p.seller_sku1, p.seller_sku2, p.seller_sku3, p.seller_sku4])
                        .map((s) => String(s || '').trim())
                        .filter(Boolean)
                )
            )
            for (const part of chunk(rawSkuVals, 150)) {
                const { data } = await supabase
                    .from('daraz_live_prices')
                    .select('seller_sku, price, special_price, quantity')
                    .in('seller_sku', part)
                for (const r of data || []) {
                    const k = normSku(r.seller_sku)
                    const p = Number(r.special_price) > 0 ? Number(r.special_price) : Number(r.price) > 0 ? Number(r.price) : null
                    const q = r.quantity != null ? Number(r.quantity) : null
                    const prev = map.get(k)
                    map.set(k, {
                        price: p && (!prev?.price || p > prev.price) ? p : prev?.price || null,
                        qty: q !== null ? (prev?.qty || 0) + q : prev?.qty ?? null,
                    })
                }
            }
            return map
        })(),
        // 3c. purchases (latest purchase price + full chronological history!)
        (async () => {
            const map = new Map<string, Array<{ price: number; purchase_date: string | null; created_at: string | null }>>()
            if (allValidProdIds.length === 0) return map
            for (const part of chunk(allValidProdIds, 150)) {
                const { data } = await supabase
                    .from('purchases')
                    .select('product_id, unit_amount, purchase_date, created_at, purchase_type')
                    .in('product_id', part)
                    .order('purchase_date', { ascending: true })
                    .order('created_at', { ascending: true })
                for (const r of data || []) {
                    if (String(r.purchase_type || '').toLowerCase() === 'sell') continue
                    const amt = Number(r.unit_amount)
                    if (!Number.isFinite(amt) || amt <= 0) continue
                    const pid = String(r.product_id)
                    if (!map.has(pid)) map.set(pid, [])
                    map.get(pid)!.push({
                        price: amt,
                        purchase_date: r.purchase_date || null,
                        created_at: r.created_at || null,
                    })
                }
            }
            return map
        })(),
        // 3d. product_wholesale_prices
        (async () => {
            const map = new Map<string, number>()
            if (allValidProdIds.length === 0) return map
            for (const part of chunk(allValidProdIds, 150)) {
                const { data } = await supabase
                    .from('product_wholesale_prices')
                    .select('product_id, wholesale_price')
                    .in('product_id', part)
                for (const r of data || []) {
                    const w = Number(r.wholesale_price)
                    if (w > 0) {
                        const pid = String(r.product_id)
                        const prev = map.get(pid)
                        map.set(pid, prev ? Math.min(prev, w) : w)
                    }
                }
            }
            return map
        })(),
        // 3e. product_combos (links variation products like Crystal Ball designs -> base Stock Ledger item!)
        (async () => {
            const map = new Map<string, Array<{ child_product_id: string; quantity: number; child_name: string }>>()
            if (allValidProdIds.length === 0) return map
            for (const part of chunk(allValidProdIds, 150)) {
                const { data } = await supabase
                    .from('product_combos')
                    .select('parent_product_id, child_product_id, quantity, child:products!product_combos_child_product_id_fkey(product_name)')
                    .in('parent_product_id', part)
                for (const r of data || []) {
                    const pid = String(r.parent_product_id)
                    const childObj = Array.isArray(r.child) ? r.child[0] : r.child
                    if (!map.has(pid)) map.set(pid, [])
                    map.get(pid)!.push({
                        child_product_id: String(r.child_product_id),
                        quantity: Math.max(1, Number(r.quantity) || 1),
                        child_name: String(childObj?.product_name || ''),
                    })
                }
            }
            return map
        })(),
        // 3g. Manual purchase price change logs
        getManualPurchasePriceLogsMap(supabase),
    ])

    // 3f. Load targeted stock totals via fast get_product_stocks RPC (includes combo child IDs!)
    const stockTargetIds = new Set<string>(allValidProdIds)
    combosByParent.forEach((children) => {
        for (const c of children) if (c.child_product_id) stockTargetIds.add(c.child_product_id)
    })
    const stockLedgerRes = await loadPositiveStockLedgerMapSafe(supabase, Array.from(stockTargetIds))

    const groups = new Map<string, BaseProduct & { _len: number; _hlLen: number; _titleLen: number }>()
    const ensure = (rep: string) => {
        let g = groups.get(rep)
        if (!g) {
            const p = prodMap.get(rep)
            g = {
                id: rep,
                ids: [],
                source: 'daraz_active',
                draftId: null,
                code: String(p?.product_id ?? ''),
                name: String(p?.product_name || ''),
                daraz_title: String(p?.product_name || ''),
                images: [],
                highlights: '',
                daraz_highlights_html: '',
                description: '',
                daraz_description_html: '',
                daraz_price: null,
                daraz_live_stock: null,
                purchase_price: null,
                purchase_price_source: 'Not set',
                purchase_price_history: [],
                last_purchase_change: null,
                cost_changed_recent: false,
                product_type: p?.product_type === 'combo' ? 'combo' : 'single',
                is_price_locked: Boolean(p?.is_price_locked),
                stock: {
                    qty: null,
                    in_stock: true,
                    is_shared_pool: false,
                    source: 'unavailable',
                    base_product_name: null,
                    daraz_live_stock: null,
                },
                skus: [],
                accounts: [],
                source_updated_at: null,
                _len: -1,
                _hlLen: -1,
                _titleLen: -1,
            }
            groups.set(rep, g)
        }
        return g
    }

    prodMap.forEach((p, id) => {
        const g = ensure(find(id))
        g.ids.push(id)
        if (p.is_price_locked) g.is_price_locked = true
        if (p.product_type === 'combo') g.product_type = 'combo'
        for (let i = 1; i <= 4; i++) {
            if (p[`seller_sku${i}`]) g.skus.push(String(p[`seller_sku${i}`]).trim())
            if (p[`seller_account${i}`]) g.accounts.push(String(p[`seller_account${i}`]).trim())
        }
        const pk = priceByKey.get(String(p.product_id)) || priceByKey.get(String(id)) || 0
        if (pk > (g.daraz_price || 0)) g.daraz_price = pk
    })

    const listingPrice = new Map<string, number>()
    for (const l of listings) {
        const pid = String(l.product_id)
        if (!prodMap.has(pid)) continue
        const g = ensure(find(pid))
        const rawDesc = String(l.description || '')
        const rawHl = String(l.highlights || '')
        const desc = stripHtml(rawDesc)
        const hl = stripHtml(rawHl)
        const lTitle = String(l.title || '').trim()
        if (lTitle.length > g._titleLen) {
            g._titleLen = lTitle.length
            g.daraz_title = lTitle
        }
        if (desc.length > g._len) {
            g._len = desc.length
            g.description = desc
            g.daraz_description_html = rawDesc
        }
        if (hl.length > g._hlLen) {
            g._hlLen = hl.length
            g.highlights = hl
            g.daraz_highlights_html = rawHl
        }
        if (Array.isArray(l.images)) {
            for (const u of l.images) if (typeof u === 'string' && u && !g.images.includes(u)) g.images.push(u)
        }
        const lp = Number(l.special_price) > 0 ? Number(l.special_price) : Number(l.price)
        if (lp > 0) listingPrice.set(g.id, Math.max(listingPrice.get(g.id) || 0, lp))
        if (l.updated_at && (!g.source_updated_at || String(l.updated_at) > g.source_updated_at)) {
            g.source_updated_at = String(l.updated_at)
        }
    }

    const out: BaseProduct[] = []
    const recentCutoffMs = Date.now() - COST_CHANGED_WINDOW_DAYS * 86400 * 1000

    groups.forEach((g) => {
        if (g.ids.length === 0) return

        // Images + live Daraz prices/stock + purchase cost + cost history + stock ledger across merged IDs
        let bestPurchaseRows: Array<{ price: number; purchase_date: string | null; created_at: string | null }> = []
        let bestManualLogs: PurchasePriceLogEntry[] = []
        let bestEstPrice = 0
        let bestWholesale = 0
        let totalDarazLiveStock: number | null = null
        let bestLiveDarazPrice = 0

        const uniqueSkus = Array.from(new Set(g.skus))
        for (const sku of uniqueSkus) {
            const lv = liveBySku.get(normSku(sku))
            if (lv?.price && lv.price > bestLiveDarazPrice) bestLiveDarazPrice = lv.price
            if (lv?.qty != null) totalDarazLiveStock = (totalDarazLiveStock || 0) + lv.qty
        }

        // Prefer live synced Daraz price when available, then listing price, then saved daraz_sku_prices
        const syncedDaraz = bestLiveDarazPrice || listingPrice.get(g.id) || 0
        if (syncedDaraz > 0) g.daraz_price = syncedDaraz

        for (const id of g.ids) {
            const p = prodMap.get(id)
            if (p?.image_url && !g.images.includes(p.image_url)) g.images.push(p.image_url)
            if (Array.isArray(p?.other_images)) {
                for (const u of p.other_images) if (typeof u === 'string' && u && !g.images.includes(u)) g.images.push(u)
            }
            const pr = purchasesByProd.get(id)
            if (pr && pr.length > 0) bestPurchaseRows = [...bestPurchaseRows, ...pr]
            const ml = manualCostLogs[id]
            if (ml && ml.length > 0) bestManualLogs = [...bestManualLogs, ...ml]
            if (Number(p?.est_price) > 0 && bestEstPrice === 0) bestEstPrice = Number(p.est_price)
            const ws = wholesaleByProd.get(id) || 0
            if (ws > 0 && (bestWholesale === 0 || ws < bestWholesale)) bestWholesale = ws
        }

        // Sort purchase rows chronologically for accurate latest + diff history
        bestPurchaseRows.sort((a, b) =>
            String(a.purchase_date || a.created_at || '').localeCompare(String(b.purchase_date || b.created_at || ''))
        )
        const latestPurchase = bestPurchaseRows.length > 0 ? bestPurchaseRows[bestPurchaseRows.length - 1].price : 0

        if (latestPurchase > 0) {
            g.purchase_price = latestPurchase
            g.purchase_price_source = 'Latest Purchase'
        } else if (bestEstPrice > 0) {
            g.purchase_price = bestEstPrice
            g.purchase_price_source = 'Est. Price'
        } else if (bestWholesale > 0) {
            g.purchase_price = bestWholesale
            g.purchase_price_source = 'Wholesale Price'
        } else {
            // For variation/combo products whose purchase is recorded on the base child product!
            const combos = g.ids.flatMap((id) => combosByParent.get(id) || [])
            if (combos.length > 0) {
                const cId = combos[0].child_product_id
                const cPurch = purchasesByProd.get(cId)
                if (cPurch && cPurch.length > 0) {
                    g.purchase_price = cPurch[cPurch.length - 1].price * combos[0].quantity
                    g.purchase_price_source = `Base Product (${combos[0].child_name || 'Combo'})`
                    bestPurchaseRows = cPurch
                }
            }
        }

        g.purchase_price_history = buildMergedCostHistory(bestPurchaseRows, bestManualLogs)
        g.last_purchase_change = g.purchase_price_history[0] || null
        g.cost_changed_recent = Boolean(
            g.last_purchase_change &&
                g.last_purchase_change.diff_rs !== null &&
                g.last_purchase_change.diff_rs !== 0 &&
                Date.parse(g.last_purchase_change.changed_at) >= recentCutoffMs
        )

        // Stock calculation: Single vs Variation/Combo shared pool!
        g.daraz_live_stock = totalDarazLiveStock
        const combos = g.ids.flatMap((id) => combosByParent.get(id) || [])
        if (stockLedgerRes.ok) {
            if (combos.length > 0) {
                // Shared-pool variation/combo product (e.g. Crystal Ball Night Lamp designs)
                let minAvailable = Infinity
                let baseName: string | null = null
                for (const c of combos) {
                    const childEntry = stockLedgerRes.map.get(c.child_product_id)
                    const childQty = childEntry ? childEntry.stock : 0
                    const avail = Math.floor(childQty / Math.max(1, c.quantity))
                    if (avail < minAvailable) minAvailable = avail
                    if (!baseName) baseName = c.child_name || childEntry?.name || null
                }
                const sharedQty = Number.isFinite(minAvailable) ? Math.max(0, minAvailable) : 0
                // Smart in_stock rule: false if EITHER shared warehouse pool <= 0 OR this specific variation is stocked out (0) on Daraz!
                const inStock = sharedQty > 0 && (totalDarazLiveStock === null || totalDarazLiveStock > 0)
                g.stock = {
                    qty: sharedQty,
                    in_stock: inStock,
                    is_shared_pool: true,
                    source: 'shared_combo',
                    base_product_name: baseName,
                    daraz_live_stock: totalDarazLiveStock,
                }
            } else {
                // Single product: sum Stock Ledger across merged IDs
                let sumQty = 0
                for (const id of g.ids) {
                    sumQty += stockLedgerRes.map.get(id)?.stock || 0
                }
                g.stock = {
                    qty: sumQty,
                    in_stock: sumQty > 0,
                    is_shared_pool: false,
                    source: 'ledger',
                    base_product_name: null,
                    daraz_live_stock: totalDarazLiveStock,
                }
            }
        } else {
            // Stock ledger timed out: gracefully fall back to Daraz live stock without falsely claiming 0
            g.stock = {
                qty: null,
                in_stock: totalDarazLiveStock === null ? true : totalDarazLiveStock > 0,
                is_shared_pool: combos.length > 0,
                source: 'unavailable',
                base_product_name: combos[0]?.child_name || null,
                daraz_live_stock: totalDarazLiveStock,
            }
        }

        g.skus = uniqueSkus
        g.accounts = Array.from(new Set(g.accounts))
        const { _len, _hlLen, _titleLen, ...clean } = g
        out.push(clean)
    })

    // 4. Append QC Pass New Listing drafts (not yet pushed to Daraz)
    const existingNames = new Set(out.map((p) => p.name.trim().toLowerCase()))
    for (const d of qcDrafts) {
        const draftTitle = String(d.title || d.raw_name || 'Untitled Draft').trim()
        // If already pushed & matching an active inventory product, skip duplicate display
        if (!onlyDraftIds && existingNames.has(draftTitle.toLowerCase())) continue
        const hl = highlightsArrayToHtml(d.highlights)
        const rawDesc = String(d.description || '')
        const darazPrice =
            Number(d.special_price) > 0
                ? Number(d.special_price)
                : Number(d.price) > 0
                    ? Number(d.price)
                    : null
        const purchasePrice = Number(d.wholesale_price) > 0 ? Number(d.wholesale_price) : null
        const draftKey = `draft:${d.id}`
        const mLogs = manualCostLogs[draftKey] || []
        const hist = buildMergedCostHistory([], mLogs)
        out.push({
            id: draftKey,
            ids: [draftKey],
            source: 'qc_pass',
            draftId: String(d.id),
            code: `QC-${String(d.id).slice(0, 6).toUpperCase()}`,
            name: String(d.raw_name || draftTitle),
            daraz_title: draftTitle,
            images: Array.isArray(d.images) ? d.images.filter((u: any) => typeof u === 'string' && u) : [],
            highlights: hl.text,
            daraz_highlights_html: hl.html,
            description: stripHtml(rawDesc),
            daraz_description_html: rawDesc,
            daraz_price: darazPrice,
            daraz_live_stock: null,
            purchase_price: purchasePrice,
            purchase_price_source: purchasePrice ? 'Draft Wholesale' : 'Not set',
            purchase_price_history: hist,
            last_purchase_change: hist[0] || null,
            cost_changed_recent: false,
            product_type: 'single',
            is_price_locked: false,
            stock: {
                qty: null,
                in_stock: true,
                is_shared_pool: false,
                source: 'draft',
                base_product_name: null,
                daraz_live_stock: null,
            },
            skus: [],
            accounts: ['QC Pass Draft'],
            source_updated_at: String(d.updated_at || d.created_at || ''),
        })
    }

    return out
}

// ── Decisions (duplicates) & Marketplace Rows ──────────────────────────────

async function loadDecisions(supabase: any, platform: string) {
    const rows = await pageAll((from, to) =>
        supabase.from('marketplace_duplicate_decisions').select('*').eq('platform', platform).range(from, to)
    )
    const hidden = new Set<string>()
    const decided = new Set<string>()
    for (const r of rows) {
        decided.add([r.product_a, r.product_b].sort().join('|'))
        if (r.decision === 'duplicate') hidden.add(String(r.product_b))
    }
    return { hidden, decided }
}

async function loadMarketplaceRows(supabase: any, platform: string) {
    const rows = await pageAll((from, to) =>
        supabase.from('marketplace_products').select('*').eq('platform', platform).order('product_id').range(from, to)
    )
    const map = new Map<string, any>()
    for (const r of rows) map.set(String(r.product_id), r)
    return map
}

// ── Product list ───────────────────────────────────────────────────────────

export interface ListParams {
    platform: string
    search?: string
    status?: string // all | pending | queued | done | failed | qc_pass | cost_changed | out_of_stock
    offset?: number
    limit?: number
}

function isComplete(r: any) {
    return !!(
        r &&
        r.ai_status === 'done' &&
        r.title?.trim() &&
        r.description?.trim() &&
        r.category?.trim() &&
        Number(r.price) > 0
    )
}

function calcChannelMargin(sellingPrice: number | null, purchasePrice: number | null) {
    if (!sellingPrice || sellingPrice <= 0 || !purchasePrice || purchasePrice <= 0) {
        return { profit_rs: null as number | null, profit_pct: null as number | null }
    }
    const rs = Number((sellingPrice - purchasePrice).toFixed(2))
    const pct = Number(((rs / purchasePrice) * 100).toFixed(1))
    return { profit_rs: rs, profit_pct: pct }
}

export async function getVisibleProducts(platform: string) {
    const supabase = await createAdminClient()
    const [base, decisions, fbRows, webRows, extWebMap, settings] = await Promise.all([
        buildBaseProducts(supabase),
        loadDecisions(supabase, platform),
        loadMarketplaceRows(supabase, platform),
        loadMarketplaceRows(supabase, 'website'),
        loadExternalWebsitePricesMapSafe(),
        getSettings(platform),
    ])

    const items = base
        .filter((b) => !decisions.hidden.has(b.id))
        .map((b) => {
            const r = fbRows.get(b.id)
            const wRow = webRows.get(b.id)
            const extW = !b.id.startsWith('draft:') ? extWebMap.get(b.id) : undefined

            // Website Price: prefer ERP local marketplace_products(platform='website'), fallback to external ecommerce_products
            const website_price =
                wRow?.price != null && Number(wRow.price) > 0
                    ? Number(wRow.price)
                    : extW?.special || extW?.regular || null
            const website_suggested_price = computeWebsiteSuggestedPrice(
                settings.website_rule,
                b.daraz_price,
                b.purchase_price
            )

            // F.Market Price (Facebook Marketplace): marketplace_products(platform='facebook').price
            const fmarket_price = r?.price != null && Number(r.price) > 0 ? Number(r.price) : null
            const suggested_price = computeMarketplacePrice(
                b.daraz_price,
                settings.discount_percent,
                settings.round_step
            )

            const webMargin = calcChannelMargin(website_price, b.purchase_price)
            const fmMargin = calcChannelMargin(fmarket_price, b.purchase_price)

            const updatedCandidates = [
                r?.updated_at,
                r?.ai_done_at,
                wRow?.updated_at,
                b.source_updated_at,
                b.last_purchase_change?.changed_at,
            ].filter(Boolean) as string[]
            const latestUpdatedAt =
                updatedCandidates.sort((a, bStr) => bStr.localeCompare(a))[0] || null

            return {
                productId: b.id,
                source: b.source,
                draftId: b.draftId,
                code: b.code,
                name: b.name,
                daraz_title: b.daraz_title,
                images: b.images,
                highlights: b.highlights,
                daraz_highlights_html: b.daraz_highlights_html,
                description: b.description,
                daraz_description_html: b.daraz_description_html,
                daraz_price: b.daraz_price,
                purchase_price: b.purchase_price,
                purchase_price_source: b.purchase_price_source,
                purchase_price_history: b.purchase_price_history,
                last_purchase_change: b.last_purchase_change,
                cost_changed_recent: b.cost_changed_recent,
                product_type: b.product_type,
                is_price_locked: b.is_price_locked,
                stock: b.stock,
                website_price,
                website_suggested_price,
                website_profit_rs: webMargin.profit_rs,
                website_profit_pct: webMargin.profit_pct,
                suggested_price,
                skus: b.skus,
                accounts: b.accounts,
                title: r?.title || '',
                mp_description: r?.description || '',
                category: r?.category || '',
                price: fmarket_price,
                fmarket_price,
                fmarket_profit_rs: fmMargin.profit_rs,
                fmarket_profit_pct: fmMargin.profit_pct,
                ai_status: r?.ai_status || null,
                ai_error: r?.ai_error || null,
                ai_done_at: r?.ai_done_at || null,
                updated_at: latestUpdatedAt,
                complete: isComplete(r),
            }
        })
    return { items, settings, decisions }
}

export async function listProducts(params: ListParams) {
    const { items } = await getVisibleProducts(params.platform)
    const counts = {
        total: items.length,
        pending: items.filter((i) => !i.ai_status || i.ai_status === 'failed').length,
        queued: items.filter((i) => i.ai_status === 'queued' || i.ai_status === 'generating').length,
        done: items.filter((i) => i.ai_status === 'done').length,
        failed: items.filter((i) => i.ai_status === 'failed').length,
        qc_pass: items.filter((i) => i.source === 'qc_pass').length,
        cost_changed: items.filter((i) => i.cost_changed_recent).length,
        out_of_stock: items.filter((i) => i.stock.source !== 'unavailable' && i.stock.source !== 'draft' && !i.stock.in_stock).length,
    }
    const terms = (params.search || '')
        .split(/[,\n;]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    let filtered = items
    if (terms.length > 0) {
        filtered = filtered.filter((i) => {
            const hay = `${i.name} ${i.daraz_title} ${i.code} ${i.title} ${i.skus.join(' ')}`.toLowerCase()
            return terms.some((t) => hay.includes(t))
        })
    }
    const st = params.status || 'all'
    if (st === 'pending') filtered = filtered.filter((i) => !i.ai_status)
    else if (st === 'queued') filtered = filtered.filter((i) => i.ai_status === 'queued' || i.ai_status === 'generating')
    else if (st === 'done') filtered = filtered.filter((i) => i.ai_status === 'done')
    else if (st === 'failed') filtered = filtered.filter((i) => i.ai_status === 'failed')
    else if (st === 'qc_pass') filtered = filtered.filter((i) => i.source === 'qc_pass')
    else if (st === 'cost_changed') filtered = filtered.filter((i) => i.cost_changed_recent)
    else if (st === 'out_of_stock')
        filtered = filtered.filter((i) => i.stock.source !== 'unavailable' && i.stock.source !== 'draft' && !i.stock.in_stock)

    // QC Pass drafts & Non-AI products first, finished AI products at the bottom (except Cost Changed -> newest cost change first)
    if (st === 'cost_changed') {
        filtered = filtered
            .slice()
            .sort((a, b) =>
                String(b.last_purchase_change?.changed_at || '').localeCompare(
                    String(a.last_purchase_change?.changed_at || '')
                )
            )
    } else {
        const rank = (i: any) =>
            i.source === 'qc_pass'
                ? 0
                : i.ai_status === 'done'
                    ? 3
                    : i.ai_status === 'queued' || i.ai_status === 'generating'
                        ? 2
                        : 1
        filtered = filtered.slice().sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
    }

    const offset = Math.max(params.offset || 0, 0)
    const limit = Math.min(Math.max(params.limit || 50, 1), 200)
    return { products: filtered.slice(offset, offset + limit), total: filtered.length, counts }
}

// ── Manual edit (2-way Website Price & F.Market Price + Master fields) ─────

export async function updateProductFields(
    platform: string,
    productId: string,
    fields: {
        title?: string
        description?: string
        category?: string
        price?: number | null
        website_price?: number | null
    },
    userId: string | null
) {
    const supabase = await createAdminClient()
    const settings = await getSettings(platform)
    const now = new Date().toISOString()

    const hasFbMeta =
        fields.title !== undefined || fields.description !== undefined || fields.category !== undefined
    if (hasFbMeta) {
        const patch: any = { platform, product_id: productId, updated_at: now, requested_by: userId }
        if (fields.title !== undefined) patch.title = fields.title.trim()
        if (fields.description !== undefined) patch.description = fields.description.trim()
        if (fields.category !== undefined) {
            const c = fields.category.trim()
            if (c && settings.categories.length > 0 && !settings.categories.includes(c)) {
                throw new MarketplaceError('Category must be one of the categories in Settings')
            }
            patch.category = c
        }
        if (fields.price !== undefined) patch.price = fields.price === null ? null : Number(fields.price)
        const { error } = await supabase
            .from('marketplace_products')
            .upsert(patch, { onConflict: 'platform,product_id' })
        if (error) throw new MarketplaceError(error.message, 500)
    }

    if (fields.website_price !== undefined || (!hasFbMeta && fields.price !== undefined)) {
        await saveMasterChannelPrices(supabase, {
            productId,
            fmarketPrice: !hasFbMeta ? fields.price : undefined,
            websitePrice: fields.website_price,
            userId,
        })
    } else {
        invalidateMemoryCachePrefix('mp_public:')
        invalidateMemoryCachePrefix('daraz_avg_prices:')
        await dispatchMasterWebhook(supabase, fields.price !== undefined ? 'price.updated' : 'product.updated', {
            product_id: productId,
            ...(fields.price !== undefined ? { fmarket_price: fields.price } : {}),
            ...(fields.title !== undefined ? { title: fields.title } : {}),
        })
    }

    return { ok: true }
}

export async function applyWebsiteAutoRuleBulk(platform: string, userId: string | null) {
    const supabase = await createAdminClient()
    const { items, settings } = await getVisibleProducts(platform)
    const rule = settings.website_rule
    if (!rule.enabled) {
        throw new MarketplaceError('Website Price Auto-Rule is disabled in Settings.')
    }

    let updated = 0
    let skippedLocked = 0
    let skippedNoBase = 0
    const now = new Date().toISOString()
    const upsertRows: any[] = []
    const ecomUpdates: Array<{ productId: string; price: number }> = []

    for (const it of items) {
        if (it.is_price_locked) {
            skippedLocked++
            continue
        }
        const suggested = computeWebsiteSuggestedPrice(rule, it.daraz_price, it.purchase_price)
        if (!suggested || suggested <= 0) {
            skippedNoBase++
            continue
        }
        upsertRows.push({
            platform: 'website',
            product_id: it.productId,
            price: suggested,
            requested_by: userId,
            updated_at: now,
        })
        if (!it.productId.startsWith('draft:')) {
            ecomUpdates.push({ productId: it.productId, price: suggested })
        }
        updated++
    }

    for (const part of chunk(upsertRows, 200)) {
        const { error } = await supabase
            .from('marketplace_products')
            .upsert(part, { onConflict: 'platform,product_id' })
        if (error) throw new MarketplaceError(error.message, 500)
    }

    // Mirror to external ecommerce_products in background batches if configured
    const url = process.env.NEXT_PUBLIC_ECOMMERCE_SUPABASE_URL
    const key = process.env.ECOMMERCE_SUPABASE_SERVICE_ROLE_KEY
    if (url && key && ecomUpdates.length > 0) {
        try {
            const ecom = createJSClient(url, key)
            for (const part of chunk(ecomUpdates, 25)) {
                await Promise.all(
                    part.map((u) =>
                        ecom
                            .from('ecommerce_products')
                            .update({
                                special_price: u.price,
                                regular_price: Math.round(u.price * 1.15),
                            })
                            .eq('inventory_id', u.productId)
                    )
                )
            }
        } catch (err: any) {
            console.warn('[MasterProducts] Bulk ecommerce mirror warning:', err?.message)
        }
    }

    invalidateMemoryCachePrefix('mp_public:')
    invalidateMemoryCachePrefix('mp_ext_ecom_prices_v1')
    invalidateMemoryCachePrefix('daraz_avg_prices:')

    if (updated > 0) {
        await dispatchMasterWebhook(supabase, 'price.updated', {
            bulk: true,
            channel: 'website',
            updated_count: updated,
            rule,
        })
    }

    return { updated, skippedLocked, skippedNoBase }
}

// ── Hooks for Draft Push -> Inventory & Daraz Sync ─────────────────────────

/**
 * When a QC Pass New Listing draft is pushed to Daraz and gets a real `products.id`,
 * automatically migrate any saved Master Products rows (`facebook` & `website`) from `draft:<draftId>` -> `<realProductId>`!
 */
export async function migrateDraftMasterProduct(
    supabase: any,
    draftId: string | null | undefined,
    realProductId: string,
    productName?: string | null
) {
    if (!realProductId) return
    try {
        if (draftId) {
            const oldKey = `draft:${draftId}`
            const { data: oldRows } = await supabase
                .from('marketplace_products')
                .select('*')
                .eq('product_id', oldKey)

            for (const row of oldRows || []) {
                const { product_id: _omit, ...rest } = row
                await supabase
                    .from('marketplace_products')
                    .upsert(
                        { ...rest, product_id: realProductId, updated_at: new Date().toISOString() },
                        { onConflict: 'platform,product_id' }
                    )
            }
            if (oldRows && oldRows.length > 0) {
                await supabase.from('marketplace_products').delete().eq('product_id', oldKey)
            }
        }
        invalidateMemoryCachePrefix('mp_public:')
        invalidateMemoryCachePrefix('mp_stock_ledger_map_v1')
        await dispatchMasterWebhook(supabase, 'product.created', {
            product_id: realProductId,
            product_name: productName || null,
            migrated_from_draft_id: draftId || null,
        })
    } catch (err: any) {
        console.warn('[MasterProducts] migrateDraftMasterProduct warning:', err?.message)
    }
}

/**
 * Called after "Sync Products from Daraz" finishes so Master Products refreshes live Daraz content/prices,
 * bumps updated_at on synced products, clears API caches, and notifies connected websites via webhook.
 */
export async function onDarazListingsSynced(supabase: any, syncedProductIds: string[]) {
    try {
        const unique = Array.from(new Set((syncedProductIds || []).filter(Boolean)))
        if (unique.length > 0) {
            const now = new Date().toISOString()
            for (const part of chunk(unique, 200)) {
                await supabase
                    .from('marketplace_products')
                    .update({ updated_at: now })
                    .in('product_id', part)
            }
        }
        invalidateMemoryCachePrefix('mp_public:')
        invalidateMemoryCachePrefix('mp_stock_ledger_map_v1')
        await dispatchMasterWebhook(supabase, 'product.updated', {
            source: 'daraz_sync',
            synced_product_count: unique.length,
            product_ids: unique.slice(0, 100),
        })
    } catch (err: any) {
        console.warn('[MasterProducts] onDarazListingsSynced warning:', err?.message)
    }
}

// ── AI queue ───────────────────────────────────────────────────────────────

export async function queueGeneration(
    platform: string,
    ids: string[],
    userId: string | null,
    opts?: { allPending?: boolean }
) {
    const supabase = await createAdminClient()
    let targetIds = Array.from(new Set((ids || []).filter(Boolean)))
    if (opts?.allPending) {
        const { items } = await getVisibleProducts(platform)
        targetIds = items.filter((i) => !i.ai_status || i.ai_status === 'failed').map((i) => i.productId)
    }
    if (targetIds.length === 0) throw new MarketplaceError('No products to generate')
    const now = new Date().toISOString()
    const rows = targetIds.map((id) => ({
        platform,
        product_id: id,
        ai_status: 'queued',
        ai_error: null,
        ai_attempts: 0,
        ai_next_at: now,
        requested_by: userId,
        updated_at: now,
    }))
    for (const part of chunk(rows, 200)) {
        const { error } = await supabase
            .from('marketplace_products')
            .upsert(part, { onConflict: 'platform,product_id' })
        if (error) throw new MarketplaceError(error.message, 500)
    }
    return { queuedCount: targetIds.length, ids: targetIds }
}

export async function processQueue(opts?: { platform?: string; maxBatches?: number; timeBudgetMs?: number }) {
    const start = Date.now()
    const budget = opts?.timeBudgetMs ?? 38_000
    const maxBatches = opts?.maxBatches ?? 3
    const supabase = await createAdminClient()
    let processed = 0,
        failed = 0,
        rescheduled = 0,
        rateLimited = false

    await supabase
        .from('marketplace_products')
        .update({ ai_status: 'queued', ai_next_at: new Date().toISOString() })
        .eq('ai_status', 'generating')
        .lt('updated_at', new Date(Date.now() - 10 * 60 * 1000).toISOString())

    for (let b = 0; b < maxBatches; b++) {
        if (Date.now() - start > budget) break
        let q = supabase
            .from('marketplace_products')
            .select('*')
            .eq('ai_status', 'queued')
            .or(`ai_next_at.is.null,ai_next_at.lte.${new Date().toISOString()}`)
            .order('ai_next_at', { ascending: true })
            .limit(BATCH_SIZE)
        if (opts?.platform) q = q.eq('platform', opts.platform)
        const { data: due } = await q
        if (!due || due.length === 0) break

        const platform = due[0].platform
        const batchRows = due.filter((r: any) => r.platform === platform)
        const { data: claimed } = await supabase
            .from('marketplace_products')
            .update({ ai_status: 'generating', updated_at: new Date().toISOString() })
            .eq('platform', platform)
            .in(
                'product_id',
                batchRows.map((r: any) => r.product_id)
            )
            .eq('ai_status', 'queued')
            .select('*')
        if (!claimed || claimed.length === 0) continue

        try {
            const settings = await getSettings(platform)
            const base = await buildBaseProducts(
                supabase,
                claimed.map((c: any) => String(c.product_id))
            )
            const baseMap = new Map(base.map((x) => [x.id, x]))
            const items = claimed.map((c: any) => baseMap.get(String(c.product_id))).filter(Boolean) as BaseProduct[]
            const missing = claimed.filter((c: any) => !baseMap.has(String(c.product_id)))
            for (const m of missing) {
                await supabase
                    .from('marketplace_products')
                    .update({ ai_status: 'failed', ai_error: 'Product has no active Daraz listing or QC Pass draft' })
                    .eq('platform', platform)
                    .eq('product_id', m.product_id)
                failed++
            }
            if (items.length === 0) continue

            const result = await generateJson(buildPrompt(settings, items))
            const outItems: any[] = Array.isArray(result?.items) ? result.items : Array.isArray(result) ? result : []
            const byId = new Map(outItems.map((o) => [String(o.id), o]))

            const completedIds: string[] = []
            for (const it of items) {
                const o = byId.get(it.id)
                const title = String(o?.title || '').replace(/\s+/g, ' ').trim()
                const body = String(o?.description || '').trim()
                if (!title || !body) {
                    await supabase
                        .from('marketplace_products')
                        .update({ ai_status: 'failed', ai_error: 'AI returned incomplete text' })
                        .eq('platform', platform)
                        .eq('product_id', it.id)
                    failed++
                    continue
                }
                const category = matchCategory(String(o?.category || ''), settings.categories)
                await supabase
                    .from('marketplace_products')
                    .update({
                        title,
                        description: composeDescription(body, settings.description_end),
                        category,
                        price: computeMarketplacePrice(it.daraz_price, settings.discount_percent, settings.round_step),
                        ai_status: 'done',
                        ai_error: category ? null : 'Category could not be matched to Settings list',
                        ai_attempts: 0,
                        ai_next_at: null,
                        ai_done_at: new Date().toISOString(),
                        updated_at: new Date().toISOString(),
                    })
                    .eq('platform', platform)
                    .eq('product_id', it.id)
                completedIds.push(it.id)
                processed++
            }
            invalidateMemoryCachePrefix('mp_public:')
            if (completedIds.length > 0) {
                await dispatchMasterWebhook(supabase, 'product.created', {
                    source: 'ai_generation',
                    product_id: completedIds.length === 1 ? completedIds[0] : undefined,
                    product_ids: completedIds,
                    count: completedIds.length,
                })
            }
        } catch (err: any) {
            const attempts = Number(claimed[0].ai_attempts || 0) + 1
            const msg = err?.message || 'AI generation failed'
            const isRate = !!err?.isRateLimited || /429|quota|rate|limit/i.test(msg)
            const ids = claimed.map((c: any) => c.product_id)
            if (attempts < MAX_ATTEMPTS) {
                const mins = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)]
                await supabase
                    .from('marketplace_products')
                    .update({
                        ai_status: 'queued',
                        ai_attempts: attempts,
                        ai_next_at: new Date(Date.now() + mins * 60 * 1000).toISOString(),
                        ai_error: `Retry ${attempts}/${MAX_ATTEMPTS} in ${mins}m: ${msg}`,
                    })
                    .eq('platform', platform)
                    .in('product_id', ids)
                rescheduled += ids.length
            } else {
                await supabase
                    .from('marketplace_products')
                    .update({ ai_status: 'failed', ai_attempts: attempts, ai_error: msg })
                    .eq('platform', platform)
                    .in('product_id', ids)
                failed += ids.length
            }
            if (isRate) {
                rateLimited = true
                break
            }
        }
        if (Date.now() - start < budget - COOLDOWN_MS) await sleep(COOLDOWN_MS)
    }
    return { processed, failed, rescheduled, rateLimited }
}

function buildPrompt(settings: MarketplaceSettings, items: BaseProduct[]) {
    const cats = settings.categories
    return `${settings.ai_instruction}

TASK: For each product below write a Master Product / Marketplace listing.
- "title": the clean marketplace title.
- "description": a single plain-text description that blends the Daraz highlights and description into clear natural text (no HTML). Do NOT include contact details, location or prices - the seller adds those automatically.
- "category": choose EXACTLY ONE value from this allowed list, copied exactly: ${cats.length > 0 ? JSON.stringify(cats) : '[] (list empty - return an empty string)'}

Return ONLY valid JSON: {"items":[{"id":"<id as given>","title":"...","description":"...","category":"..."}]} with one entry per product.

PRODUCTS:
${JSON.stringify(
    items.map((i) => ({
        id: i.id,
        name: i.name,
        highlights: i.highlights.slice(0, 1200),
        description: i.description.slice(0, 2200),
    }))
)}`
}

export function matchCategory(raw: string, categories: string[]): string {
    const r = (raw || '').trim()
    if (!r || categories.length === 0) return ''
    const exact = categories.find((c) => c === r) || categories.find((c) => c.toLowerCase() === r.toLowerCase())
    if (exact) return exact
    const rt = new Set(
        r
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter((t) => t.length > 2)
    )
    let best = '',
        bestScore = 0
    for (const c of categories) {
        const ct = new Set(
            c
                .toLowerCase()
                .split(/[^a-z0-9]+/)
                .filter((t) => t.length > 2)
        )
        let inter = 0
        ct.forEach((t) => {
            if (rt.has(t)) inter++
        })
        const score = inter / Math.max(ct.size, 1)
        if (score > bestScore) {
            bestScore = score
            best = c
        }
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
                const pick = (x: any) => ({
                    productId: x.productId,
                    code: x.code,
                    name: x.name,
                    image: x.images[0] || null,
                    skus: x.skus,
                    accounts: x.accounts,
                })
                pairs.push({ a: pick(items[i]), b: pick(items[j]), similarity: Math.round(sim * 100) })
            }
        }
    }
    pairs.sort((x, y) => y.similarity - x.similarity)
    return { pairs: pairs.slice(0, 300), scanned: items.length, truncated: pairs.length > 300 }
}

export async function decideDuplicate(
    platform: string,
    a: string,
    b: string,
    decision: 'duplicate' | 'not_duplicate',
    userId: string | null
) {
    if (!a || !b || a === b) throw new MarketplaceError('Invalid product pair')
    if (decision !== 'duplicate' && decision !== 'not_duplicate') throw new MarketplaceError('Invalid decision')
    const supabase = await createAdminClient()
    const { error } = await supabase.from('marketplace_duplicate_decisions').upsert(
        {
            platform,
            product_a: a,
            product_b: b,
            decision,
            decided_by: userId,
            decided_at: new Date().toISOString(),
        },
        { onConflict: 'platform,product_a,product_b' }
    )
    if (error) throw new MarketplaceError(error.message, 500)
    invalidateMemoryCachePrefix('mp_public:')
    return { ok: true }
}

// ── Full analysis + fixes ──────────────────────────────────────────────────

export type FixType =
    | 'regenerate'
    | 'set_price'
    | 'append_end'
    | 'strip_prohibited'
    | 'title_case'
    | 'truncate_title'
    | 'set_category'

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
    return out
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/ +([,.;:!?])/g, '$1')
        .trim()
}

function toTitleCase(s: string) {
    return s.toLowerCase().replace(/(^|\s)([a-z])/g, (_m, p1, p2) => p1 + p2.toUpperCase())
}

export async function analyzeAll(platform: string) {
    const { items, settings } = await getVisibleProducts(platform)
    const issues: Issue[] = []
    for (const it of items) {
        const mk = (
            field: string,
            code: string,
            problem: string,
            solution: string,
            fix: FixType,
            severity: Issue['severity'] = 'error'
        ) => issues.push({ id: `${it.productId}:${code}`, productId: it.productId, name: it.name, code: it.code, field, problem, solution, fix, severity })

        if (!it.ai_status || it.ai_status === 'failed') {
            mk(
                'All fields',
                'not_generated',
                it.ai_status === 'failed'
                    ? `AI generation failed: ${it.ai_error || 'unknown error'}`
                    : 'Master Title, Description, Category and F.Market Price are not generated yet.',
                'Generate with AI using the Master Products instruction.',
                'regenerate'
            )
            continue
        }
        if (it.ai_status !== 'done') continue

        if (!it.title) mk('Master Title', 'title_missing', 'Master Title is empty.', 'Regenerate with AI.', 'regenerate')
        if (!it.mp_description)
            mk('Description', 'desc_missing', 'Description is empty.', 'Regenerate with AI.', 'regenerate')
        if (!it.category) {
            mk(
                'Category',
                'cat_missing',
                'Category is empty or not in the Settings list.',
                'Regenerate with AI so a category is picked from your list.',
                'regenerate'
            )
        } else if (settings.categories.length > 0 && !settings.categories.includes(it.category)) {
            const m = matchCategory(it.category, settings.categories)
            if (m)
                mk(
                    'Category',
                    'cat_invalid',
                    `Category "${it.category}" is not in your Settings list.`,
                    `Change to closest allowed category "${m}".`,
                    'set_category'
                )
            else
                mk('Category', 'cat_invalid', `Category "${it.category}" is not in your Settings list.`, 'Regenerate with AI.', 'regenerate')
        }
        if (it.price == null || it.price <= 0) {
            if (it.suggested_price)
                mk(
                    'F.Market Price',
                    'price_missing',
                    'F.Market Price is empty.',
                    `Set to ${it.suggested_price} (Daraz price with ${settings.discount_percent}% discount, rounded to ${settings.round_step}).`,
                    'set_price'
                )
            else
                mk(
                    'F.Market Price',
                    'price_missing',
                    'F.Market Price is empty and no Daraz selling price was found.',
                    'Set a price in Daraz Sales Price first, then fix.',
                    'set_price',
                    'warning'
                )
        } else if (it.suggested_price && it.price !== it.suggested_price) {
            mk(
                'F.Market Price',
                'price_stale',
                `Price ${it.price} differs from the current rule (${it.suggested_price}).`,
                `Update to ${it.suggested_price}.`,
                'set_price',
                'warning'
            )
        }

        if (it.title) {
            const bad = findProhibited(it.title)
            if (bad.length)
                mk(
                    'Master Title',
                    'title_prohibited',
                    `Title contains prohibited wording: ${bad.join(', ')}.`,
                    'Remove the prohibited words.',
                    'strip_prohibited'
                )
            if (it.title.length > 100)
                mk(
                    'Master Title',
                    'title_long',
                    `Title is ${it.title.length} characters (max 100 recommended).`,
                    'Trim at a word boundary.',
                    'truncate_title',
                    'warning'
                )
            const letters = it.title.replace(/[^A-Za-z]/g, '')
            if (letters.length > 6 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.6)
                mk('Master Title', 'title_caps', 'Title is mostly CAPITAL letters.', 'Convert to Title Case.', 'title_case', 'warning')
            if (/\b(rs\.?|npr)\s*\d|\d{7,}/i.test(it.title))
                mk('Master Title', 'title_price', 'Title contains a price or phone number.', 'Remove it.', 'strip_prohibited', 'warning')
        }
        if (it.mp_description) {
            const bad = findProhibited(it.mp_description.replace(settings.description_end || '\u0000', ''))
            if (bad.length)
                mk(
                    'Description',
                    'desc_prohibited',
                    `Description contains prohibited wording: ${bad.join(', ')}.`,
                    'Remove the prohibited words.',
                    'strip_prohibited'
                )
            if (it.mp_description.length < 40)
                mk('Description', 'desc_short', 'Description is very short.', 'Regenerate with AI.', 'regenerate', 'warning')
            if (settings.description_end.trim() && !it.mp_description.includes(settings.description_end.trim()))
                mk(
                    'Description',
                    'desc_end_missing',
                    'Description End (location / phone) is missing.',
                    'Append the Description End from Settings.',
                    'append_end'
                )
        }
        if (it.images.length === 0)
            mk('Image', 'no_image', 'Product has no image.', 'Add an image to the Daraz listing / inventory product.', 'regenerate', 'warning')
    }
    return { issues, scanned: items.length }
}

export async function applyFix(platform: string, productId: string, fix: FixType, userId: string | null) {
    const supabase = await createAdminClient()
    if (fix === 'regenerate') return queueGeneration(platform, [productId], userId)

    const settings = await getSettings(platform)
    const { items } = await getVisibleProducts(platform)
    const it = items.find((i) => i.productId === productId)
    if (!it) throw new MarketplaceError('Product not found', 404)

    const patch: any = { updated_at: new Date().toISOString() }
    switch (fix) {
        case 'set_price': {
            if (!it.suggested_price) throw new MarketplaceError('No Daraz selling price available for this product')
            patch.price = it.suggested_price
            break
        }
        case 'append_end':
            patch.description = composeDescription(it.mp_description, settings.description_end)
            break
        case 'strip_prohibited':
            patch.title = stripProhibitedText(it.title)
            patch.description = stripProhibitedText(it.mp_description.replace(settings.description_end || '\u0000', '')).trim()
            patch.description = composeDescription(patch.description, settings.description_end)
            break
        case 'title_case':
            patch.title = toTitleCase(it.title)
            break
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
        default:
            throw new MarketplaceError('Unknown fix')
    }
    const { error } = await supabase
        .from('marketplace_products')
        .update(patch)
        .eq('platform', platform)
        .eq('product_id', productId)
    if (error) throw new MarketplaceError(error.message, 500)
    invalidateMemoryCachePrefix('mp_public:')
    await dispatchMasterWebhook(supabase, fix === 'set_price' ? 'price.updated' : 'product.updated', {
        product_id: productId,
        source: 'quick_fix',
        fix,
        ...(patch.price !== undefined ? { fmarket_price: patch.price } : {}),
    })
    return { ok: true }
}

// ── Export ─────────────────────────────────────────────────────────────────

export async function exportRows(platform: string) {
    const { items } = await getVisibleProducts(platform)
    const seen = new Set<string>()
    const rows: Array<{
        sn: number
        images: string[]
        title: string
        code: string
        category: string
        description: string
        price: number
        website_price: number | null
        daraz_price: number | null
        purchase_price: number | null
        stock_qty: number | null
    }> = []
    let skipped = 0
    for (const it of items) {
        if (it.ai_status !== 'done' || !it.title || !it.mp_description || !it.category || !(Number(it.price) > 0)) {
            skipped++
            continue
        }
        const key = `${it.code}|${it.title.toLowerCase()}`
        if (seen.has(it.productId) || seen.has(key)) {
            skipped++
            continue
        }
        seen.add(it.productId)
        seen.add(key)
        rows.push({
            sn: rows.length + 1,
            images: it.images.slice(0, 3),
            title: it.title,
            code: it.code,
            category: it.category,
            description: it.mp_description,
            price: Number(it.price),
            website_price: it.website_price,
            daraz_price: it.daraz_price,
            purchase_price: it.purchase_price,
            stock_qty: it.stock.qty,
        })
    }
    return { rows, skipped }
}
