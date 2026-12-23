import axios from 'axios'
import { createAdminClient } from '@/lib/supabase/server'
import { getValidAccessToken, buildSignedParams, API_URL } from '@/lib/daraz/client'
import { buildProductUpdateXml } from '@/lib/daraz/xml-builder'
import { migrateImagesToDaraz } from '@/lib/daraz/image-migrate'
import { generateDarazListingContent } from '@/lib/daraz/ai-generate-service'
import type { ListingScope } from '@/lib/daraz/listing-access'
import {
    DARAZ_OUTDATED_DAYS,
    computeContentScore,
    formatDescriptionHtml,
    formatHighlightsHtml,
    hashListingText,
    isOutdated,
    lastUpdatedMs
} from '@/lib/daraz/listings'

export type ListingSource = 'ui' | 'ai' | 'connector'

export class ListingError extends Error {
    status: number
    constructor(message: string, status = 400) {
        super(message)
        this.status = status
    }
}

// ── Permission helpers ──────────────────────────────────────────────────────

export function assertCanRead(scope: ListingScope) {
    if (!scope.userId) throw new ListingError('Not authenticated', 401)
}

export function assertCanEdit(scope: ListingScope) {
    assertCanRead(scope)
    if (!scope.canEdit) throw new ListingError('You have view-only access to Daraz Listing', 403)
}

function assertStore(scope: ListingScope, storeId: string | null) {
    if (scope.restricted && (!storeId || !scope.allowedStoreIds.includes(storeId))) {
        throw new ListingError('You do not have permission for this seller account', 403)
    }
}

// ── Search parsing ──────────────────────────────────────────────────────────

/**
 * Splits the search box into terms. Comma / semicolon / new line separate terms.
 * A space-separated list is treated as multiple SKUs only when every token looks like a SKU
 * (contains a digit, '-' or '_'); otherwise the whole text is one product-name term.
 */
export function parseSearchTerms(search: string): string[] {
    const segments = (search || '').split(/[,;\n\r]+/).map(s => s.trim()).filter(Boolean)
    const terms: string[] = []
    for (const seg of segments) {
        const tokens = seg.split(/\s+/)
        if (tokens.length > 1 && tokens.every(t => /^[A-Za-z0-9_\-.]+$/.test(t) && /[-_0-9]/.test(t))) {
            terms.push(...tokens)
        } else {
            terms.push(seg)
        }
    }
    return Array.from(new Set(terms)).slice(0, 100)
}

const q = (s: string) => `"${s.replace(/"/g, '').replace(/[%*]/g, '')}"`

// ── Listing query ───────────────────────────────────────────────────────────

export interface ListingQueryParams {
    tab?: string              // all|active|inactive|daraz_draft|pending_qc|deleted|draft_saved|outdated|shared
    storeId?: string
    search?: string
    score?: string            // excellent|to_be_improved|incomplete
    sort?: string             // default|oldest_update|newest_update
    offset?: number
    limit?: number
    productIds?: string[]
    skus?: string[]           // exact seller sku match (connector)
    staleDays?: number        // only listings not updated within N days
    withCounts?: boolean
    matchMode?: 'match' | 'unmatch'   // cross-account comparison (needs >= 2 matchStoreIds)
    matchStoreIds?: string[]
}

const TAB_KEYS = ['all', 'active', 'inactive', 'daraz_draft', 'pending_qc', 'deleted', 'draft_saved', 'outdated', 'shared'] as const

async function resolveSearchProductIds(supabase: any, terms: string[]): Promise<string[]> {
    if (terms.length === 0) return []
    const ors = terms.map(t => `product_name.ilike.${q(`%${t}%`)}`).join(',')
    const { data } = await supabase.from('products').select('id').eq('is_deleted', false).or(ors).limit(500)
    return (data || []).map((p: any) => String(p.id))
}

function applyBase(query: any, scope: ListingScope, params: ListingQueryParams, terms: string[], searchProductIds: string[]) {
    if (scope.restricted) {
        query = query.in('store_id', scope.allowedStoreIds.length > 0 ? scope.allowedStoreIds : ['00000000-0000-0000-0000-000000000000'])
    }
    if (params.storeId) query = query.eq('store_id', params.storeId)
    if (params.score && params.score !== 'all') query = query.eq('content_score', params.score)
    if (params.productIds && params.productIds.length > 0) query = query.in('product_id', params.productIds)
    if (params.skus && params.skus.length > 0) {
        query = query.or(params.skus.map(s => `seller_sku.ilike.${q(s.trim())}`).join(','))
    }
    if (terms.length > 0) {
        const parts: string[] = []
        for (const t of terms) {
            parts.push(`title.ilike.${q(`%${t}%`)}`)
            parts.push(`draft_title.ilike.${q(`%${t}%`)}`)
            parts.push(`seller_sku.ilike.${q(`%${t}%`)}`)
        }
        if (searchProductIds.length > 0) parts.push(`product_id.in.(${searchProductIds.join(',')})`)
        query = query.or(parts.join(','))
    }
    if (params.staleDays && params.staleDays > 0) {
        query = applyOutdated(query, params.staleDays)
    }
    return query
}

function applyOutdated(query: any, days: number) {
    const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString()
    return query
        .or(`last_pushed_at.is.null,last_pushed_at.lt.${cutoff}`)
        .or(`daraz_updated_time.is.null,daraz_updated_time.lt.${cutoff}`)
}

function applyTab(query: any, tab: string) {
    switch (tab) {
        case 'active':
            return query.eq('removed_from_daraz', false).or('status.ilike.active,status.ilike.live')
        case 'inactive':
            return query.eq('removed_from_daraz', false).or('status.ilike.inactive,status.ilike.offline')
        case 'daraz_draft':
            return query.eq('removed_from_daraz', false).ilike('status', 'draft')
        case 'pending_qc':
            return query.eq('removed_from_daraz', false).ilike('status', '%pending%')
        case 'deleted':
            return query.or('removed_from_daraz.eq.true,status.ilike.deleted')
        case 'draft_saved':
            return query.eq('has_draft', true)
        case 'outdated':
            return applyOutdated(query.eq('removed_from_daraz', false), DARAZ_OUTDATED_DAYS)
        case 'shared':
            return query.eq('shared_item', true).eq('removed_from_daraz', false)
        case 'all':
        default:
            return query.eq('removed_from_daraz', false).not('status', 'ilike', 'deleted')
    }
}

export async function queryListings(scope: ListingScope, params: ListingQueryParams) {
    assertCanRead(scope)
    const supabase = await createAdminClient()
    const tab = params.tab || 'all'
    const limit = Math.min(Math.max(params.limit || 50, 1), 200)
    const offset = Math.max(params.offset || 0, 0)
    const terms = parseSearchTerms(params.search || '')
    const searchProductIds = await resolveSearchProductIds(supabase, terms)

    const matchStoreIds = Array.from(new Set(params.matchStoreIds || []))
        .filter(id => !scope.restricted || scope.allowedStoreIds.includes(id))
    const useMatch = !!params.matchMode && matchStoreIds.length >= 2

    let query = supabase.from('daraz_listings').select('*', { count: 'exact' })
    query = applyBase(query, scope, useMatch ? { ...params, storeId: undefined } : params, terms, searchProductIds)
    query = applyTab(query, tab)
    if (useMatch) {
        // Only ACTIVE listings of the selected accounts take part in the comparison
        // Unmatch is directional: only the FIRST selected account is the source
        query = query.in('store_id', params.matchMode === 'unmatch' ? [matchStoreIds[0]] : matchStoreIds).or('status.ilike.active,status.ilike.live').eq('removed_from_daraz', false)
    }

    if (params.sort === 'oldest_update') {
        query = query.order('last_pushed_at', { ascending: true, nullsFirst: true })
    } else if (params.sort === 'newest_update') {
        query = query.order('last_pushed_at', { ascending: false, nullsFirst: false })
    } else {
        query = query.order('created_at', { ascending: false })
    }
    query = query.order('id', { ascending: true })

    let rows: any[] | null
    let count: number | null
    if (useMatch) {
        // Load every active listing of the selected accounts (paged), compare per inventory product in memory
        const all: any[] = []
        for (let from = 0; ; from += 1000) {
            const { data, error: e } = await query.range(from, from + 999)
            if (e) throw new ListingError(e.message, 500)
            all.push(...(data || []))
            if (!data || data.length < 1000) break
        }
        // Active coverage across ALL listings of those accounts (search/score/tab filters must not hide counterparts)
        const coverage = new Map<string, Set<string>>()
        for (let from = 0; ; from += 1000) {
            const { data, error: e } = await supabase.from('daraz_listings')
                .select('product_id, store_id')
                .in('store_id', matchStoreIds)
                .eq('removed_from_daraz', false)
                .or('status.ilike.active,status.ilike.live')
                .range(from, from + 999)
            if (e) throw new ListingError(e.message, 500)
            for (const r of data || []) {
                if (!r.product_id) continue
                const set = coverage.get(String(r.product_id)) || new Set<string>()
                set.add(String(r.store_id))
                coverage.set(String(r.product_id), set)
            }
            if (!data || data.length < 1000) break
        }
        const filtered = all.filter(r => {
            if (!r.product_id) return false
            const stores = coverage.get(String(r.product_id)) || new Set<string>()
            if (params.matchMode === 'match') return stores.size === matchStoreIds.length
            // unmatch: active in the source (first) account but in none of the other selected accounts
            return matchStoreIds.slice(1).every(id => !stores.has(id))
        })
        count = filtered.length
        rows = filtered.slice(offset, offset + limit)
    } else {
        const res = await query.range(offset, offset + limit - 1)
        if (res.error) throw new ListingError(res.error.message, 500)
        rows = res.data
        count = res.count
    }

    // Product names + current inventory slot values (inventory is the source of truth for SKU/account)
    const productIds = Array.from(new Set((rows || []).map((r: any) => r.product_id)))
    const productMap = new Map<string, any>()
    if (productIds.length > 0) {
        const { data: prods } = await supabase
            .from('products')
            .select('id, product_id, product_type, product_name, seller_sku1, seller_sku2, seller_sku3, seller_sku4, seller_account1, seller_account2, seller_account3, seller_account4')
            .in('id', productIds)
        for (const p of prods || []) productMap.set(String(p.id), p)
    }

    // Batch-load live Daraz stock & current sales price from daraz_live_prices for this page's SKUs
    const pageSkus = Array.from(
        new Set(
            (rows || [])
                .flatMap((r: any) => {
                    const prod = productMap.get(r.product_id)
                    const invSku = prod?.[`seller_sku${r.slot}`]?.trim()
                    return [r.seller_sku, invSku].filter(Boolean)
                })
                .map((s: any) => String(s).trim())
                .filter(Boolean)
        )
    )
    const livePriceByStoreSku = new Map<string, any>()
    const livePriceBySkuOnly = new Map<string, any>()
    if (pageSkus.length > 0) {
        const { data: liveRows } = await supabase
            .from('daraz_live_prices')
            .select('store_id, seller_sku, price, special_price, quantity, updated_at')
            .in('seller_sku', pageSkus)
        for (const lr of liveRows || []) {
            const skuLow = String(lr.seller_sku || '').trim().toLowerCase()
            if (!skuLow) continue
            if (lr.store_id) {
                livePriceByStoreSku.set(`${lr.store_id}|${skuLow}`, lr)
            }
            if (!livePriceBySkuOnly.has(skuLow)) {
                livePriceBySkuOnly.set(skuLow, lr)
            }
        }
    }

    // Sibling count per product (to hint when a product has multiple listings)
    const listings = (rows || []).map((r: any) => {
        const prod = productMap.get(r.product_id)
        const invSku = prod?.[`seller_sku${r.slot}`]?.trim() || null
        const invAccount = prod?.[`seller_account${r.slot}`]?.trim() || null
        const effectiveSku = invSku || r.seller_sku
        const skuLow = String(effectiveSku || '').trim().toLowerCase()
        const liveRow =
            (r.store_id ? livePriceByStoreSku.get(`${r.store_id}|${skuLow}`) : null) ||
            (r.store_id && r.seller_sku ? livePriceByStoreSku.get(`${r.store_id}|${String(r.seller_sku).trim().toLowerCase()}`) : null) ||
            livePriceBySkuOnly.get(skuLow) ||
            null
        const liveMrp = liveRow?.price != null ? Number(liveRow.price) : (r.price != null ? Number(r.price) : null)
        const liveSpecial =
            liveRow?.special_price != null && Number(liveRow.special_price) > 0
                ? Number(liveRow.special_price)
                : (r.special_price != null && Number(r.special_price) > 0 ? Number(r.special_price) : null)
        const currentSalesPrice = liveSpecial ?? liveMrp
        const liveStock = liveRow && liveRow.quantity !== undefined && liveRow.quantity !== null ? Number(liveRow.quantity) : null
        const inventoryChanged = !!prod && (
            (invSku || '').toLowerCase() !== (r.seller_sku || '').toLowerCase() ||
            (invAccount && (invAccount.toLowerCase() !== (r.seller_account || '').toLowerCase()))
        )
        const liveHash = hashListingText(r.title, r.description, r.highlights)
        const updatedMs = lastUpdatedMs(r)
        const score = computeContentScore({
            imagesCount: Array.isArray(r.images) ? r.images.length : 0,
            highlights: r.highlights,
            description: r.description
        })
        let slotsUsed = 0
        const existingAccounts: string[] = []
        if (prod) {
            for (let i = 1; i <= 4; i++) {
                if (prod[`seller_sku${i}`] && String(prod[`seller_sku${i}`]).trim()) slotsUsed++
                if (prod[`seller_account${i}`] && String(prod[`seller_account${i}`]).trim()) {
                    existingAccounts.push(String(prod[`seller_account${i}`]).trim())
                }
            }
        }
        return {
            ...r,
            product_name: prod?.product_name || r.title || '',
            seller_sku: effectiveSku,
            seller_account: invAccount || r.seller_account,
            live_stock: liveStock,
            current_sales_price: currentSalesPrice,
            live_mrp_price: liveMrp,
            live_special_price: liveSpecial,
            live_synced_at: liveRow?.updated_at || r.last_synced_at || null,
            inventory_changed: inventoryChanged,
            inventory_slots: { used: slotsUsed, free: Math.max(0, 4 - slotsUsed), full: slotsUsed >= 4 },
            inventory_product_code: prod?.product_id ?? null,
            inventory_product_type: prod?.product_type ?? 'single',
            existing_accounts: Array.from(new Set(existingAccounts)),
            conflict: !!(r.has_draft && r.draft_base_hash && r.draft_base_hash !== liveHash),
            last_updated_at: updatedMs ? new Date(updatedMs).toISOString() : null,
            outdated: isOutdated(r),
            content_score: score.status,
            content_missing: score.missing
        }
    })

    let counts: Record<string, number> | undefined
    if (params.withCounts) {
        const entries = await Promise.all(TAB_KEYS.map(async key => {
            let cq = supabase.from('daraz_listings').select('id', { count: 'exact', head: true })
            cq = applyBase(cq, scope, params, terms, searchProductIds)
            cq = applyTab(cq, key)
            const { count: c } = await cq
            return [key, c || 0] as const
        }))
        counts = Object.fromEntries(entries)

        let uq = supabase.from('daraz_unmatched_skus').select('seller_sku', { count: 'exact', head: true })
        if (scope.restricted) uq = uq.in('store_id', scope.allowedStoreIds.length > 0 ? scope.allowedStoreIds : ['00000000-0000-0000-0000-000000000000'])
        if (params.storeId) uq = uq.eq('store_id', params.storeId)
        const { count: uc } = await uq
        counts.unmatched = uc || 0

        // Background AI queue & Add-to-Store draft counts (best-effort in case migration isn't run yet)
        try {
            let aq = supabase.from('daraz_listings').select('id', { count: 'exact', head: true }).in('ai_job_status', ['queued', 'generating'])
            if (scope.restricted) aq = aq.in('store_id', scope.allowedStoreIds.length > 0 ? scope.allowedStoreIds : ['00000000-0000-0000-0000-000000000000'])
            const { count: ac } = await aq
            counts.ai_queued = ac || 0
        } catch {
            counts.ai_queued = 0
        }

        try {
            const { data: clRows } = await supabase
                .from('daraz_cross_list_drafts')
                .select('status, target_stores, created_by')
                .in('status', ['queued', 'generating', 'ready', 'failed'])
            const allowedSet = new Set(scope.allowedStoreIds)
            const visibleCl = (clRows || []).filter((r: any) => {
                if (!scope.restricted) return true
                if (r.created_by && r.created_by === scope.userId) return true
                const t: string[] = Array.isArray(r.target_stores) ? r.target_stores : []
                return t.some(id => allowedSet.has(id))
            })
            counts.cross_list_pending = visibleCl.length
            counts.cross_list_ready = visibleCl.filter((r: any) => r.status === 'ready').length
            counts.cross_list_running = visibleCl.filter((r: any) => r.status === 'queued' || r.status === 'generating').length
        } catch {
            counts.cross_list_pending = 0
            counts.cross_list_ready = 0
            counts.cross_list_running = 0
        }
    }

    return { listings, total: count || 0, counts }
}

export async function queryUnmatched(scope: ListingScope, params: { storeId?: string; search?: string; offset?: number; limit?: number }) {
    assertCanRead(scope)
    const supabase = await createAdminClient()
    let query = supabase.from('daraz_unmatched_skus').select('*', { count: 'exact' })
    if (scope.restricted) query = query.in('store_id', scope.allowedStoreIds.length > 0 ? scope.allowedStoreIds : ['00000000-0000-0000-0000-000000000000'])
    if (params.storeId) query = query.eq('store_id', params.storeId)
    const terms = parseSearchTerms(params.search || '')
    if (terms.length > 0) {
        query = query.or(terms.flatMap(t => [`seller_sku.ilike.${q(`%${t}%`)}`, `title.ilike.${q(`%${t}%`)}`]).join(','))
    }
    const limit = Math.min(Math.max(params.limit || 50, 1), 200)
    const offset = Math.max(params.offset || 0, 0)
    const { data, count, error } = await query.order('last_seen_at', { ascending: false }).range(offset, offset + limit - 1)
    if (error) throw new ListingError(error.message, 500)
    return { unmatched: data || [], total: count || 0 }
}

async function loadListing(supabase: any, scope: ListingScope, id: string) {
    const { data, error } = await supabase.from('daraz_listings').select('*').eq('id', id).maybeSingle()
    if (error) throw new ListingError(error.message, 500)
    if (!data) throw new ListingError('Listing not found', 404)
    assertStore(scope, data.store_id)
    return data
}

async function addHistory(supabase: any, listingId: string, action: string, source: string, before: any, after: any, userId: string | null) {
    try {
        await supabase.from('daraz_listing_history').insert({ listing_id: listingId, action, source, before, after, user_id: userId })
    } catch (e: any) {
        console.warn('[DarazListings] history insert failed:', e.message)
    }
}

// ── Draft ───────────────────────────────────────────────────────────────────

export interface ListingText {
    title?: string
    description?: string
    highlights?: string
    attributes?: Record<string, string>
}

export interface MissingRequiredSpec {
    name: string
    label: string
    input_type: string
    options: string[]
    current_value: string
}

const EXCLUDED_MANDATORY_SPEC_KEYS = new Set([
    'name', 'name_en', 'title',
    'short_description', 'short_description_en',
    'description', 'description_en',
    'price', 'special_price', 'special_from_date', 'special_to_date',
    'quantity', 'sellersku', 'seller_sku', 'sku_id',
    'package_weight', 'package_length', 'package_width', 'package_height',
    'package_content', 'images', 'video', 'primary_category',
    'warranty_type', 'hazmat', 'delivery_option_sof', 'delivery_option_express',
    'delivery_option_economy', 'delivery_option_standard', 'delivery_option_instant'
])

const CATEGORY_MANDATORY_CACHE = new Map<string, { expiresAt: number; specs: MissingRequiredSpec[] }>()
const CATEGORY_MANDATORY_TTL_MS = 6 * 60 * 60 * 1000 // 6 hours

/**
 * Parses Daraz push errors like:
 *   CHK_CATPROP_CPV_REQUIRED:"Tent Capacity" can't be empty
 */
export function extractMissingSpecLabelsFromPushError(errMsg?: string | null): string[] {
    if (!errMsg) return []
    const found: string[] = []
    const seen = new Set<string>()
    const re = /"([^"]{2,80})"\s*can'?t\s+be\s+empty/gi
    let m: RegExpExecArray | null
    while ((m = re.exec(errMsg)) !== null) {
        const label = m[1].trim()
        if (label && !seen.has(label.toLowerCase())) {
            seen.add(label.toLowerCase())
            found.push(label)
        }
    }
    return found
}

/**
 * Fetches & caches mandatory product-level attributes for a Daraz category.
 */
export async function getCategoryMandatorySpecs(
    categoryId: string | number,
    accessToken: string
): Promise<MissingRequiredSpec[]> {
    const key = String(categoryId || '').trim()
    if (!key) return []
    const now = Date.now()
    const cached = CATEGORY_MANDATORY_CACHE.get(key)
    if (cached && cached.expiresAt > now) {
        return cached.specs
    }

    try {
        const params = buildSignedParams('/category/attributes/get', accessToken, {
            primary_category_id: key,
            language_code: 'en_US'
        })
        const res = await axios.get(`${API_URL}/category/attributes/get`, { params, timeout: 15_000 })
        if (res.data?.code === '0' || res.data?.code === 0) {
            const raw: any[] = Array.isArray(res.data?.data) ? res.data.data : []
            const specs: MissingRequiredSpec[] = []
            for (const a of raw) {
                const isMandatory = a?.is_mandatory === 1 || a?.is_mandatory === '1' || a?.is_mandatory === true
                if (!isMandatory) continue
                const attrType = String(a?.attribute_type || '').toLowerCase()
                if (attrType === 'sku') continue
                const name = String(a?.name || '').trim()
                if (!name || EXCLUDED_MANDATORY_SPEC_KEYS.has(name.toLowerCase())) continue
                if (name.toLowerCase().startsWith('delivery_option')) continue
                const label = String(a?.label || name).trim()
                const inputType = String(a?.input_type || 'text').trim()
                const options: string[] = Array.isArray(a?.options)
                    ? a.options
                          .map((o: any) => String(o?.name || o?.en_name || '').trim())
                          .filter(Boolean)
                          .slice(0, 80)
                    : []
                specs.push({
                    name,
                    label,
                    input_type: inputType,
                    options,
                    current_value: ''
                })
            }
            CATEGORY_MANDATORY_CACHE.set(key, { expiresAt: now + CATEGORY_MANDATORY_TTL_MS, specs })
            return specs
        }
    } catch (err: any) {
        console.warn(`[DarazListings] Failed to load mandatory specs for category ${key}:`, err?.message)
    }
    return cached?.specs || []
}

/**
 * Compares mandatory category attributes against a Daraz item's live attributes object
 * and returns only those that are currently empty/missing.
 */
export function findMissingSpecsFromAttrs(
    mandatorySpecs: MissingRequiredSpec[],
    attrs: Record<string, any> | null | undefined
): MissingRequiredSpec[] {
    if (!mandatorySpecs || mandatorySpecs.length === 0) return []
    const src = attrs || {}
    const lowerMap = new Map<string, any>()
    for (const [k, v] of Object.entries(src)) {
        lowerMap.set(k.toLowerCase(), v)
    }

    const missing: MissingRequiredSpec[] = []
    for (const spec of mandatorySpecs) {
        const val = src[spec.name] !== undefined ? src[spec.name] : lowerMap.get(spec.name.toLowerCase())
        const isEmpty =
            val === undefined ||
            val === null ||
            (typeof val === 'string' && val.trim() === '') ||
            (Array.isArray(val) && val.length === 0)
        if (isEmpty) {
            missing.push({ ...spec, current_value: '' })
        }
    }
    return missing
}

/**
 * Fetches live Daraz item attributes + category mandatory specs for ONE listing,
 * returning all empty required specifications (with dropdown options) and keeping
 * daraz_listings.content_missing updated.
 */
export async function getListingMissingSpecsLive(
    supabase: any,
    scope: ListingScope,
    listingId: string
): Promise<{
    category_id: string | null
    missing_specs: MissingRequiredSpec[]
    live_attributes: Record<string, any>
}> {
    const listing = await loadListing(supabase, scope, listingId)
    if (!listing.store_id || !listing.daraz_item_id) {
        return { category_id: listing.primary_category_id || null, missing_specs: [], live_attributes: {} }
    }

    try {
        const accessToken = await getValidAccessToken(listing.store_id, 'order')
        const itemParams = buildSignedParams('/product/item/get', accessToken, {
            item_id: String(listing.daraz_item_id)
        })
        const itemRes = await axios.get(`${API_URL}/product/item/get`, { params: itemParams, timeout: 15_000 })
        let categoryId = listing.primary_category_id ? String(listing.primary_category_id) : null
        let liveAttrs: Record<string, any> = {}

        if (itemRes.data?.code === '0' || itemRes.data?.code === 0) {
            const d = itemRes.data?.data || {}
            if (d.primary_category) categoryId = String(d.primary_category)
            if (d.attributes && typeof d.attributes === 'object') liveAttrs = d.attributes
        }

        if (!categoryId) {
            return { category_id: null, missing_specs: [], live_attributes: liveAttrs }
        }

        const mandatory = await getCategoryMandatorySpecs(categoryId, accessToken)
        const missingSpecs = findMissingSpecsFromAttrs(mandatory, liveAttrs)

        // Keep daraz_listings.content_missing synced with live missing spec markers
        const existingMissing: string[] = Array.isArray(listing.content_missing)
            ? listing.content_missing.filter((m: string) => !String(m).startsWith('Missing spec:'))
            : []
        const nextMissing = [
            ...existingMissing,
            ...missingSpecs.map((s) => `Missing spec: ${s.label}`)
        ]
        try {
            await supabase
                .from('daraz_listings')
                .update({
                    primary_category_id: categoryId,
                    content_missing: nextMissing,
                })
                .eq('id', listing.id)
        } catch {
            // non-fatal cache update
        }

        return { category_id: categoryId, missing_specs: missingSpecs, live_attributes: liveAttrs }
    } catch (err: any) {
        console.warn('[DarazListings] Live missing specs check failed:', err?.message)
        // Fallback: surface specs parsed from last_push_error if any
        const parsedLabels = extractMissingSpecLabelsFromPushError(listing.last_push_error)
        return {
            category_id: listing.primary_category_id || null,
            missing_specs: parsedLabels.map((label) => ({
                name: label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''),
                label,
                input_type: 'text',
                options: [],
                current_value: ''
            })),
            live_attributes: {}
        }
    }
}

export async function saveListingDraft(scope: ListingScope, id: string, text: ListingText, source: ListingSource = 'ui') {
    assertCanEdit(scope)
    const supabase = await createAdminClient()
    const listing = await loadListing(supabase, scope, id)

    const title = (text.title ?? listing.draft_title ?? listing.title ?? '').trim()
    const description = text.description ?? listing.draft_description ?? listing.description ?? ''
    const highlights = text.highlights ?? listing.draft_highlights ?? listing.highlights ?? ''
    if (!title) throw new ListingError('Title is required')

    const now = new Date().toISOString()
    const { error } = await supabase.from('daraz_listings').update({
        draft_title: title,
        draft_description: description,
        draft_highlights: highlights,
        draft_saved_at: now,
        draft_source: source,
        draft_base_hash: hashListingText(listing.title, listing.description, listing.highlights),
        has_draft: true,
        updated_at: now
    }).eq('id', id)
    if (error) throw new ListingError(error.message, 500)

    await addHistory(supabase, id, 'draft', source, null, { title, description, highlights }, scope.userId)
    return { id, draft_saved_at: now }
}

export async function discardListingDraft(scope: ListingScope, id: string) {
    assertCanEdit(scope)
    const supabase = await createAdminClient()
    await loadListing(supabase, scope, id)
    const { error } = await supabase.from('daraz_listings').update({
        draft_title: null, draft_description: null, draft_highlights: null,
        draft_saved_at: null, draft_source: null, draft_base_hash: null, has_draft: false,
        updated_at: new Date().toISOString()
    }).eq('id', id)
    if (error) throw new ListingError(error.message, 500)
    return { id }
}

export async function getListingHistory(scope: ListingScope, id: string) {
    assertCanRead(scope)
    const supabase = await createAdminClient()
    await loadListing(supabase, scope, id)
    const { data } = await supabase
        .from('daraz_listing_history')
        .select('*')
        .eq('listing_id', id)
        .order('created_at', { ascending: false })
        .limit(30)
    return data || []
}

// ── AI generation ───────────────────────────────────────────────────────────

const labelOf = (l: any) => `${l.seller_account || 'Store'} | ${l.seller_sku}`

function highlightsToText(list: string[] | undefined): string {
    return (list || []).map(h => String(h).replace(/^[•\-\*\s]+/, '').trim()).filter(Boolean).map(h => `• ${h}`).join('\n')
}

/**
 * Generates unique title/description/highlights for the given listings using the SAME AI service,
 * model settings and AI Instruction (daraz_listing_prompt) as New Listing.
 * All ids must belong to the same inventory product so the output is kept distinct per SKU/account.
 * `save` stores each result as a draft (source "ai").
 */
export async function generateListingContent(scope: ListingScope, ids: string[], opts?: { save?: boolean; source?: ListingSource }) {
    assertCanEdit(scope)
    if (!ids || ids.length === 0) throw new ListingError('No listings selected')
    const supabase = await createAdminClient()
    const listings: any[] = []
    for (const id of ids) listings.push(await loadListing(supabase, scope, id))

    const productId = listings[0].product_id
    if (listings.some(l => l.product_id !== productId)) {
        throw new ListingError('Generate for listings of one product at a time')
    }

    // Other listings of the same product (not being regenerated): ask AI to differ from them
    const { data: siblings } = await supabase
        .from('daraz_listings')
        .select('id, title, draft_title')
        .eq('product_id', productId)
        .not('id', 'in', `(${ids.join(',')})`)
    const siblingTitles = (siblings || []).map((s: any) => s.draft_title || s.title).filter(Boolean)

    const primary = listings[0]
    const baseTitle = (primary.draft_title || primary.title || '').trim()
    let productName = baseTitle || primary.seller_sku
    if (siblingTitles.length > 0) {
        productName += `\n(Other listings of this product already use these titles - do NOT reuse their wording: ${siblingTitles.join(' || ')})`
    }

    const labels = listings.map(labelOf)
    const result = await generateDarazListingContent({
        productName,
        price: primary.special_price || primary.price || null,
        imageUrl: Array.isArray(primary.images) ? primary.images[0] : null,
        storeNames: labels,
        skipCategoryResolution: true
    })

    const out: Array<{ id: string; title: string; description: string; highlights: string }> = []
    for (let i = 0; i < listings.length; i++) {
        const l = listings[i]
        const label = labels[i]
        const title = (result.titles?.[label] || Object.values(result.titles || {})[i] || Object.values(result.titles || {})[0] || baseTitle || '').trim()
        const description = result.descriptions?.[label] || result.description || ''
        const hl = result.highlights_per_store?.[label] || result.highlights
        const highlights = highlightsToText(hl)
        out.push({ id: l.id, title, description, highlights })
        if (opts?.save !== false) {
            await saveListingDraft(scope, l.id, { title, description, highlights }, opts?.source || 'ai')
        }
    }
    return out
}

// ── Push to Daraz ───────────────────────────────────────────────────────────

function formatPushError(resData: any): string {
    let msg = resData?.message || resData?.msg || 'Update failed'
    if (Array.isArray(resData?.detail) && resData.detail.length > 0) {
        const d = resData.detail.map((x: any) => x.message).filter(Boolean).join(' | ')
        if (d) msg = `${msg}: ${d}`
    }
    return msg
}

/**
 * Pushes title/description/highlights of ONE listing to Daraz. Only these three fields are sent
 * (no images, category, price or stock). Uses the saved draft unless explicit text is given.
 */
export async function pushListing(scope: ListingScope, id: string, text?: ListingText, source: ListingSource = 'ui') {
    assertCanEdit(scope)
    const supabase = await createAdminClient()
    const listing = await loadListing(supabase, scope, id)

    const title = (text?.title ?? listing.draft_title ?? listing.title ?? '').trim()
    const descRaw = (text?.description ?? listing.draft_description ?? listing.description ?? '').trim()
    const hlRaw = (text?.highlights ?? listing.draft_highlights ?? listing.highlights ?? '').trim()
    if (!title) throw new ListingError('Nothing to push: save a draft (or provide a title) first')
    if (title.length > 255) throw new ListingError('Title is too long (max 255 characters)')
    if (!descRaw) throw new ListingError('Description is required to push to Daraz')
    if (!listing.daraz_item_id) throw new ListingError('This listing has no Daraz Item ID. Run Sync Products from Daraz first.')
    if (listing.removed_from_daraz) throw new ListingError('This listing no longer exists on Daraz')
    if (!listing.store_id) throw new ListingError('No Daraz store linked to this listing')

    const accessToken = await getValidAccessToken(listing.store_id, 'order')

    // Auto-migrate any non-Daraz external <img src="..."> URLs in description HTML to Daraz CDN
    let descForDaraz = descRaw
    const imgSrcRegex = /<img[^>]+src=["']([^"']+)["']/gi
    const externalImgUrls: string[] = []
    let imgMatch: RegExpExecArray | null
    while ((imgMatch = imgSrcRegex.exec(descRaw)) !== null) {
        const u = imgMatch[1]
        if (u && /^https?:\/\//i.test(u) && !/(slatic\.net|alicdn\.com|daraz\.com)/i.test(u)) {
            if (!externalImgUrls.includes(u)) externalImgUrls.push(u)
        }
    }
    if (externalImgUrls.length > 0) {
        try {
            const migrated = await migrateImagesToDaraz(externalImgUrls, accessToken)
            externalImgUrls.forEach((orig, idx) => {
                if (migrated[idx] && migrated[idx] !== orig) {
                    descForDaraz = descForDaraz.split(orig).join(migrated[idx])
                }
            })
        } catch (migErr: any) {
            console.warn('[DarazListingsPush] Description image migration warning:', migErr?.message)
        }
    }

    const description = formatDescriptionHtml(descForDaraz)
    const highlights = formatHighlightsHtml(hlRaw)

    // Resolve safe live SKU price/id for fallback attempts that require a <Skus> block
    let resolvedSkuId = listing.daraz_sku_id || undefined
    let resolvedPrice = listing.price != null ? Number(listing.price) : 0
    let resolvedSpecial = listing.special_price != null ? Number(listing.special_price) : 0

    const ensureLiveSkuInfo = async () => {
        if (resolvedSkuId && resolvedPrice > 0) return
        try {
            const itemParams = buildSignedParams('/product/item/get', accessToken, {
                item_id: String(listing.daraz_item_id)
            })
            const itemRes = await axios.get(`${API_URL}/product/item/get`, { params: itemParams, timeout: 15_000 })
            if (itemRes.data?.code === '0' || itemRes.data?.code === 0) {
                const liveSkus: any[] = itemRes.data?.data?.skus || []
                const target =
                    liveSkus.find((s: any) => String(s.SellerSku || '').trim().toLowerCase() === String(listing.seller_sku || '').trim().toLowerCase()) ||
                    liveSkus[0]
                if (target) {
                    if (target.SkuId) resolvedSkuId = String(target.SkuId)
                    if (target.price) resolvedPrice = parseFloat(String(target.price)) || resolvedPrice
                    if (target.special_price) resolvedSpecial = parseFloat(String(target.special_price)) || resolvedSpecial
                }
            }
        } catch {
            // best-effort fallback
        }
    }

    // Clean extra required specification attributes provided by the user (e.g., tent_capacity, brand, etc.)
    const extraAttrs: Record<string, string> = {}
    let extraBrand: string | undefined
    if (text?.attributes && typeof text.attributes === 'object') {
        for (const [k, v] of Object.entries(text.attributes)) {
            const key = String(k || '').trim()
            const val = String(v ?? '').trim()
            if (!key || !val) continue
            if (key.toLowerCase() === 'brand') {
                extraBrand = val
            } else {
                extraAttrs[key] = val
            }
        }
    }

    const post = async (withSku: boolean, withEnglish: boolean) => {
        const skuEntry =
            withSku && resolvedPrice > 0
                ? [{
                    skuId: resolvedSkuId,
                    sellerSku: listing.seller_sku,
                    price: resolvedPrice,
                    // Daraz strictly rejects special_price >= price
                    specialPrice: resolvedSpecial > 0 && resolvedSpecial < resolvedPrice ? resolvedSpecial : undefined
                } as any]
                : []

        const xml = buildProductUpdateXml({
            itemId: listing.daraz_item_id,
            name: title,
            shortDescription: highlights,
            description,
            brand: extraBrand,
            attributes: withEnglish
                ? {
                    ...extraAttrs,
                    name_en: title,
                    short_description_en: highlights,
                    description_en: description
                }
                : { ...extraAttrs },
            skus: skuEntry
        })
        const params = buildSignedParams('/product/update', accessToken, { payload: xml })
        const body = new URLSearchParams()
        for (const [k, v] of Object.entries(params)) {
            if (v !== undefined && v !== null) body.append(k, String(v))
        }
        const res = await axios.post(`${API_URL}/product/update`, body.toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 25_000
        })
        return res.data
    }

    // 4-step resilient Daraz /product/update fallback chain
    let resData = await post(false, true)
    let ok = resData?.code === '0' || resData?.code === 0
    if (!ok) {
        // Retry without *_en attributes (categories that don't support multi-language keys)
        const r2 = await post(false, false)
        if (r2?.code === '0' || r2?.code === 0) { resData = r2; ok = true } else { resData = r2 }
    }
    if (!ok) {
        // Some Daraz accounts require a <Skus> block on /product/update
        await ensureLiveSkuInfo()
        const r3 = await post(true, true)
        if (r3?.code === '0' || r3?.code === 0) { resData = r3; ok = true } else { resData = r3 }
    }
    if (!ok) {
        const r4 = await post(true, false)
        if (r4?.code === '0' || r4?.code === 0) { resData = r4; ok = true } else { resData = r4 }
    }

    const now = new Date().toISOString()
    if (!ok) {
        const errMsg = formatPushError(resData)
        // If Daraz rejected due to empty mandatory spec(s), persist markers in content_missing so list views highlight it immediately
        const missingSpecLabels = extractMissingSpecLabelsFromPushError(errMsg)
        const updatePayload: Record<string, any> = { last_push_error: errMsg, updated_at: now }
        if (missingSpecLabels.length > 0) {
            const baseMissing: string[] = Array.isArray(listing.content_missing)
                ? listing.content_missing.filter((m: string) => !String(m).startsWith('Missing spec:'))
                : []
            updatePayload.content_missing = [
                ...baseMissing,
                ...missingSpecLabels.map((lbl) => `Missing spec: ${lbl}`)
            ]
        }
        await supabase.from('daraz_listings').update(updatePayload).eq('id', id)
        throw new ListingError(errMsg, 400)
    }

    // Best-effort verification: re-read the item from Daraz
    let live = { title, description, highlights }
    try {
        const p = buildSignedParams('/product/item/get', accessToken, { item_id: String(listing.daraz_item_id) })
        const r = await axios.get(`${API_URL}/product/item/get`, { params: p })
        if (r.data?.code === '0' || r.data?.code === 0) {
            const a = r.data?.data?.attributes
            const liveTitle = a?.name_en || a?.name
            if (liveTitle) {
                live = {
                    title: liveTitle,
                    description: a?.description_en || a?.description || description,
                    highlights: a?.short_description_en || a?.short_description || highlights
                }
            }
        }
    } catch { /* keep pushed values */ }

    const score = computeContentScore({
        imagesCount: Array.isArray(listing.images) ? listing.images.length : 0,
        highlights: live.highlights,
        description: live.description
    })

    await supabase.from('daraz_listings').update({
        title: live.title,
        description: live.description,
        highlights: live.highlights,
        content_score: score.status,
        content_missing: score.missing,
        last_pushed_at: now,
        last_pushed_by: scope.userId,
        last_push_error: null,
        has_draft: false,
        draft_title: null, draft_description: null, draft_highlights: null,
        draft_saved_at: null, draft_source: null, draft_base_hash: null,
        updated_at: now
    }).eq('id', id)

    await addHistory(
        supabase, id, 'push', source,
        { title: listing.title, description: listing.description, highlights: listing.highlights },
        { title: live.title, description: live.description, highlights: live.highlights },
        scope.userId
    )

    return { id, last_pushed_at: now, shared_item: !!listing.shared_item, shared_with: listing.shared_with || [] }
}

/** Loads the original text of the last history entry to restore as a draft. */
export async function revertListingToHistory(scope: ListingScope, id: string, historyId: string) {
    assertCanEdit(scope)
    const supabase = await createAdminClient()
    await loadListing(supabase, scope, id)
    const { data: h } = await supabase.from('daraz_listing_history').select('*').eq('id', historyId).eq('listing_id', id).maybeSingle()
    if (!h?.before?.title) throw new ListingError('No previous version to restore')
    return saveListingDraft(scope, id, {
        title: h.before.title,
        description: h.before.description || '',
        highlights: h.before.highlights || ''
    }, 'ui')
}
