import { createHash } from 'crypto'
import {
    calculateDarazFeeBreakdown,
    calculateExactBreakevenPrice,
    calculateExactTargetProfitPrice,
    DEFAULT_OTHER_FEES,
    type OtherFeeItem,
} from '@/features/sales/utils/daraz-fee-calculator'
import { lookupExactDarazCommission } from '@/lib/daraz/category-commission-service'
import {
    filterStoresForScope,
    filterVisibleDrafts,
    isDraftVisible,
    type ListingScope,
} from '@/lib/daraz/listing-access'

export type ConnectorProductStatus =
    | 'image_only'
    | 'pending'
    | 'flagged'
    | 'ready'
    | 'qc_pass'
    | 'pushed'

export type ImageRole = 'original' | 'white_bg' | 'premium_cover' | 'other'

export interface ConnectorImageItem {
    id: string
    url: string
    is_main: boolean
    role: ImageRole
    width: number | null
    height: number | null
}

export interface StoredImageMeta {
    id: string
    url: string
    role: ImageRole
    width?: number | null
    height?: number | null
}

export interface ConnectorLookups {
    storesById: Map<string, { id: string; name: string }>
    allStores: Array<{ id: string; name: string }>
    suppliersById: Map<string, { id: string; name: string; aliases: string[]; default_store_id: string | null }>
    allSuppliers: Array<{ id: string; name: string; aliases: string[]; default_store_id: string | null }>
}

export interface PriceSettings {
    salesProfitPercent: number
    campaignDiscountPercent: number
    megaCampaignDiscountPercent: number
}

export const DEFAULT_PRICE_SETTINGS: PriceSettings = {
    salesProfitPercent: 20,
    campaignDiscountPercent: 5,
    megaCampaignDiscountPercent: 5,
}

export const CONNECTOR_INTERNAL_ATTR_KEYS = new Set([
    'product_link',
    'draft_type',
    'campaign_price',
    'mega_campaign_price',
    'mrp_price',
    'qc_passed',
    'qc_passed_at',
    'flagged',
    'flag_reason',
    'flag_reason_code',
    'flagged_at',
    'created_by',
    'descriptions_per_store',
    'highlights_per_store',
    'auto_ai_generated_at',
    'auto_ai_provider',
    'manual_pushed_mappings',
    'manual_pushed_at',
    'source_product_id',
    'skus',
    'sku_rows',
    'variant_images',
    'add_variant_images',
    'has_variants',
    'variant1_name',
    'variant2_name',
    'variant1_values',
    'variant2_values',
    'color_family',
    'size',
    'stock',
    '_images_meta',
    '_deleted_image_ids',
    '_connector_idempotency',
    '_activity_log',
])

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isValidUuid(id?: string | null): boolean {
    return Boolean(id && UUID_REGEX.test(id.trim()))
}

export function toNumberOrNull(v: unknown): number | null {
    if (v === null || v === undefined || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
}

// Match NewListingTab.tsx rounding rules exactly
export function roundToFive(val: number): number {
    const q = Number((val / 5).toFixed(6))
    return Math.max(5, Math.ceil(q - 0.5) * 5)
}

export function ceilToFive(val: number): number {
    const q = Number((val / 5).toFixed(6))
    return Math.max(5, Math.ceil(q) * 5)
}

export function normalizeRole(input?: unknown, fallback: ImageRole = 'other'): ImageRole {
    const raw = String(input || '').trim().toLowerCase()
    if (raw === 'original' || raw === 'white_bg' || raw === 'premium_cover' || raw === 'other') {
        return raw
    }
    return fallback
}

export function deterministicImageId(url: string): string {
    return 'img_' + createHash('sha256').update(url).digest('hex').slice(0, 12)
}

/**
 * Computes the normalized ordered image list where index 0 is ALWAYS is_main: true
 * (matching Daraz & NewListingTab.tsx where images[0] is Primary Cover).
 */
export function normalizeDraftImages(draft: {
    images?: string[] | null
    attributes?: Record<string, any> | null
}): ConnectorImageItem[] {
    const urls: string[] = Array.isArray(draft.images)
        ? draft.images.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        : []

    const rawMeta: StoredImageMeta[] = Array.isArray(draft.attributes?._images_meta)
        ? draft.attributes._images_meta
        : []

    const metaByUrl = new Map<string, StoredImageMeta>()
    for (const m of rawMeta) {
        if (m && typeof m.url === 'string' && m.url.trim()) {
            metaByUrl.set(m.url, m)
        }
    }

    const hasMeta = rawMeta.length > 0
    const hasExplicitOriginal = rawMeta.some((m) => m?.role === 'original')

    return urls.map((url, idx) => {
        const meta = metaByUrl.get(url)
        // Only infer 'original' on legacy drafts that have never been tracked in _images_meta.
        // Once _images_meta exists (e.g. after deleting the raw mobile photo), do not re-tag another image as 'original'.
        let inferredRole: ImageRole = 'other'
        if (meta?.role) {
            inferredRole = normalizeRole(meta.role, 'other')
        } else if (!hasMeta && !hasExplicitOriginal && idx === 0) {
            inferredRole = 'original'
        } else if (!hasMeta && !hasExplicitOriginal && url.includes('mobile-captures')) {
            inferredRole = 'original'
        }

        return {
            id: meta?.id || deterministicImageId(url),
            url,
            is_main: idx === 0,
            role: inferredRole,
            width: meta?.width !== undefined && meta?.width !== null ? Number(meta.width) : null,
            height: meta?.height !== undefined && meta?.height !== null ? Number(meta.height) : null,
        }
    })
}

export function toStoredImagesMeta(items: ConnectorImageItem[]): StoredImageMeta[] {
    return items.map((item) => ({
        id: item.id,
        url: item.url,
        role: item.role,
        width: item.width,
        height: item.height,
    }))
}

export function computeDraftTypeForDb(item: {
    status?: string
    raw_name?: string | null
    images?: string[]
    product_link?: string | null
    title?: string | null
    description?: string | null
    highlights?: string[] | null
    category_id?: number | null
}): 'image_only' | 'link_only' | 'name_only' | 'pending' | 'ready' | 'pushed' {
    if (item.status === 'pushed') return 'pushed'

    const hasTitle = Boolean(item.title && item.title.trim().length > 0)
    const hasDesc = Boolean(item.description && item.description.trim().length > 0)
    const hasHighlights = Array.isArray(item.highlights) && item.highlights.some((h) => h && h.trim().length > 0)
    const hasCategory = Boolean(item.category_id)

    if (hasTitle && hasDesc && hasHighlights && hasCategory) {
        return 'ready'
    }

    const hasImages = Array.isArray(item.images) && item.images.length > 0
    const hasLink = Boolean(item.product_link && item.product_link.trim().length > 0)
    const raw = (item.raw_name || '').trim()
    const isGenericName =
        !raw ||
        raw.startsWith('[Image Only]') ||
        raw.startsWith('[Link') ||
        raw.startsWith('Untitled') ||
        raw.startsWith('Raw Product')
    const hasCustomName = Boolean(raw && !isGenericName)

    if (hasImages && !hasLink && !hasCustomName) return 'image_only'
    if (hasLink && !hasImages && !hasCustomName) return 'link_only'
    if (hasCustomName && !hasImages && !hasLink) return 'name_only'

    return 'pending'
}

export function getConnectorStatus(draft: any): ConnectorProductStatus {
    if (draft?.status === 'pushed') return 'pushed'
    if (Boolean(draft?.attributes?.flagged)) return 'flagged'
    if (Boolean(draft?.attributes?.qc_passed)) return 'qc_pass'

    const explicitType = draft?.attributes?.draft_type || draft?.draft_type
    const computed = explicitType || computeDraftTypeForDb({
        status: draft?.status,
        raw_name: draft?.raw_name,
        images: draft?.images,
        product_link: draft?.attributes?.product_link || draft?.product_link,
        title: draft?.title,
        description: draft?.description,
        highlights: draft?.highlights,
        category_id: draft?.category_id,
    })

    if (computed === 'pushed') return 'pushed'
    if (computed === 'image_only') return 'image_only'
    if (computed === 'ready' || draft?.status === 'generated') return 'ready'
    return 'pending'
}

export async function fetchAllVisibleDrafts(supabase: any, scope: ListingScope): Promise<any[]> {
    const allRows: any[] = []
    const pageSize = 1000
    let from = 0

    while (true) {
        const { data, error } = await supabase
            .from('daraz_draft_listings')
            .select('*')
            .order('created_at', { ascending: false })
            .range(from, from + pageSize - 1)

        if (error) throw error
        if (!data || data.length === 0) break
        allRows.push(...data)
        if (data.length < pageSize) break
        from += pageSize
    }

    return filterVisibleDrafts(scope, allRows)
}

export async function fetchVisibleDraftById(
    supabase: any,
    scope: ListingScope,
    id: string
): Promise<any | null> {
    if (!isValidUuid(id)) return null
    const { data, error } = await supabase
        .from('daraz_draft_listings')
        .select('*')
        .eq('id', id)
        .maybeSingle()
    if (error || !data) return null
    if (!isDraftVisible(scope, data)) return null
    return data
}

export async function loadLookups(supabase: any, scope: ListingScope): Promise<ConnectorLookups> {
    const [storesRes, suppliersRes, aliasSettingsRes] = await Promise.all([
        supabase
            .from('online_stores')
            .select('id, seller_account, is_active')
            .eq('is_active', true)
            .order('seller_account', { ascending: true }),
        supabase
            .from('suppliers')
            .select('id, supplier_name')
            .eq('is_deleted', false)
            .order('supplier_name', { ascending: true }),
        supabase
            .from('app_settings')
            .select('value')
            .eq('key', 'daraz_supplier_aliases')
            .maybeSingle(),
    ])

    const rawStores = filterStoresForScope(scope, (storesRes.data || []) as Array<{ id: string; seller_account: string }>)
    const allStores = rawStores.map((s) => ({ id: s.id, name: s.seller_account }))
    const storesById = new Map(allStores.map((s) => [s.id, s]))

    const aliasConfig: Record<string, { aliases?: string[]; default_store_id?: string | null }> =
        aliasSettingsRes.data?.value && typeof aliasSettingsRes.data.value === 'object'
            ? aliasSettingsRes.data.value
            : {}

    const allSuppliers = ((suppliersRes.data || []) as Array<{ id: string; supplier_name: string }>).map((sup) => {
        const meta = aliasConfig[sup.id] || {}
        const aliases = Array.isArray(meta.aliases)
            ? meta.aliases.map((a) => String(a).trim()).filter(Boolean)
            : []
        return {
            id: sup.id,
            name: sup.supplier_name,
            aliases,
            default_store_id: typeof meta.default_store_id === 'string' ? meta.default_store_id : null,
        }
    })
    const suppliersById = new Map(allSuppliers.map((s) => [s.id, s]))

    return { storesById, allStores, suppliersById, allSuppliers }
}

export async function loadPriceSettings(supabase: any): Promise<PriceSettings> {
    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', 'daraz_listing_price_settings')
            .maybeSingle()
        const raw = data?.value || {}
        const parseNum = (v: unknown, fb: number, min: number, max: number) => {
            const n = Number(v)
            if (!Number.isFinite(n)) return fb
            return Math.min(max, Math.max(min, Number(n.toFixed(2))))
        }
        return {
            salesProfitPercent: parseNum(raw.salesProfitPercent, DEFAULT_PRICE_SETTINGS.salesProfitPercent, 0, 500),
            campaignDiscountPercent: parseNum(raw.campaignDiscountPercent, DEFAULT_PRICE_SETTINGS.campaignDiscountPercent, 0, 95),
            megaCampaignDiscountPercent: parseNum(raw.megaCampaignDiscountPercent, DEFAULT_PRICE_SETTINGS.megaCampaignDiscountPercent, 0, 95),
        }
    } catch {
        return { ...DEFAULT_PRICE_SETTINGS }
    }
}

export interface ProductProfitAndSuggested {
    wholesale_price: number | null
    suggested_sales_price: number | null
    suggested_campaign_price: number | null
    suggested_m_campaign_price: number | null
    commission_percent: number
    total_deduction_percent: number
    payout: number | null
    profit: number | null
    breakeven_price: number | null
    current_sales_price: number | null
    current_payout: number | null
    current_profit: number | null
    commission_matched: boolean
}

export async function computeProductPricingAndProfit(
    supabase: any,
    draft: any
): Promise<ProductProfitAndSuggested> {
    const [commissionInfo, priceSettings] = await Promise.all([
        lookupExactDarazCommission(supabase, draft.category_path),
        loadPriceSettings(supabase),
    ])

    const rawCommRate = commissionInfo.commissionRate
    const otherFees: OtherFeeItem[] =
        commissionInfo.otherFees && commissionInfo.otherFees.length > 0
            ? commissionInfo.otherFees
            : DEFAULT_OTHER_FEES

    const wholesale = toNumberOrNull(draft.wholesale_price)
    const currentSalesPrice = toNumberOrNull(draft.special_price) ?? toNumberOrNull(draft.price)

    let suggestedSales: number | null = null
    let suggestedCampaign: number | null = null
    let suggestedMegaCampaign: number | null = null
    let breakevenPrice: number | null = null
    let suggestedPayout: number | null = null
    let suggestedProfit: number | null = null
    let totalDeductionPct = commissionInfo.totalCommissionPercent

    if (wholesale !== null && wholesale > 0) {
        const target = calculateExactTargetProfitPrice({
            purchasingPrice: wholesale,
            targetProfitPercent: priceSettings.salesProfitPercent,
            categoryCommissionRate: rawCommRate,
            otherFees,
        })
        if (target) {
            suggestedSales = ceilToFive(target.exactPrice)
            suggestedCampaign = roundToFive(suggestedSales * (1 - priceSettings.campaignDiscountPercent / 100))
            suggestedMegaCampaign = roundToFive(suggestedCampaign * (1 - priceSettings.megaCampaignDiscountPercent / 100))

            const suggestedBreakdown = calculateDarazFeeBreakdown({
                salesPrice: suggestedSales,
                categoryCommissionRate: rawCommRate,
                otherFees,
            })
            suggestedPayout = Number(suggestedBreakdown.netPayout.toFixed(2))
            suggestedProfit = Number((suggestedBreakdown.netPayout - wholesale).toFixed(2))
            totalDeductionPct = Number(suggestedBreakdown.totalEffectiveFeePercent.toFixed(2))
        }

        const be = calculateExactBreakevenPrice({
            purchasingPrice: wholesale,
            categoryCommissionRate: rawCommRate,
            otherFees,
        })
        breakevenPrice = Number(be.toFixed(2))
    }

    let currentPayout: number | null = null
    let currentProfit: number | null = null
    if (currentSalesPrice !== null && currentSalesPrice > 0) {
        const currentBreakdown = calculateDarazFeeBreakdown({
            salesPrice: currentSalesPrice,
            categoryCommissionRate: rawCommRate,
            otherFees,
        })
        currentPayout = Number(currentBreakdown.netPayout.toFixed(2))
        totalDeductionPct = Number(currentBreakdown.totalEffectiveFeePercent.toFixed(2))
        if (wholesale !== null && wholesale > 0) {
            currentProfit = Number((currentBreakdown.netPayout - wholesale).toFixed(2))
        }
    }

    return {
        wholesale_price: wholesale,
        suggested_sales_price: suggestedSales,
        suggested_campaign_price: suggestedCampaign,
        suggested_m_campaign_price: suggestedMegaCampaign,
        commission_percent: Number(rawCommRate.toFixed(2)),
        total_deduction_percent: Number(totalDeductionPct.toFixed(2)),
        payout: currentPayout ?? suggestedPayout,
        profit: currentProfit ?? suggestedProfit,
        breakeven_price: breakevenPrice,
        current_sales_price: currentSalesPrice,
        current_payout: currentPayout,
        current_profit: currentProfit,
        commission_matched: commissionInfo.isMatched,
    }
}

export function extractUserAttributes(rawAttributes?: Record<string, any> | null): {
    attributes: Record<string, string>
    attribute_items: Array<{ id: string; key: string; value: string }>
} {
    const attributes: Record<string, string> = {}
    const attribute_items: Array<{ id: string; key: string; value: string }> = []

    if (!rawAttributes || typeof rawAttributes !== 'object') {
        return { attributes, attribute_items }
    }

    for (const [key, val] of Object.entries(rawAttributes)) {
        if (key.startsWith('_') || CONNECTOR_INTERNAL_ATTR_KEYS.has(key)) continue
        if (val === null || val === undefined || typeof val === 'object') continue
        const strVal = String(val).trim()
        if (!strVal) continue
        attributes[key] = strVal
        attribute_items.push({ id: key, key, value: strVal })
    }

    return { attributes, attribute_items }
}

export function serializeProductListItem(draft: any, lookups: ConnectorLookups) {
    const attrs = draft.attributes && typeof draft.attributes === 'object' ? draft.attributes : {}
    const sup = draft.supplier_id ? lookups.suppliersById.get(draft.supplier_id) : null
    const storeIds: string[] = Array.isArray(draft.target_stores) ? draft.target_stores : []
    const stores = storeIds.map((sid) => {
        const found = lookups.storesById.get(sid)
        return { id: sid, name: found ? found.name : sid }
    })

    const salesPrice = toNumberOrNull(draft.special_price) ?? toNumberOrNull(draft.price)
    const listedPrice = toNumberOrNull(draft.price)
    const campaignPrice =
        toNumberOrNull(draft.campaign_price) ?? toNumberOrNull(attrs.campaign_price)
    const mCampaignPrice =
        toNumberOrNull(draft.mega_campaign_price) ?? toNumberOrNull(attrs.mega_campaign_price)

    const skuFromRows =
        Array.isArray(attrs.sku_rows) && attrs.sku_rows.length > 0 && attrs.sku_rows[0]?.sellerSku
            ? String(attrs.sku_rows[0].sellerSku)
            : null

    return {
        id: draft.id,
        status: getConnectorStatus(draft),
        title: draft.title || null,
        raw_name: draft.raw_name || null,
        sku: skuFromRows,
        wholesale_price: toNumberOrNull(draft.wholesale_price),
        supplier: sup ? { id: sup.id, name: sup.name } : null,
        stores,
        sales_price: salesPrice,
        listed_price: listedPrice,
        campaign_price: campaignPrice,
        m_campaign_price: mCampaignPrice,
        category_id: toNumberOrNull(draft.category_id),
        category_path: draft.category_path || null,
        brand: typeof attrs.brand === 'string' && attrs.brand.trim() ? attrs.brand.trim() : null,
        images: normalizeDraftImages(draft),
        flag_reason: attrs.flagged ? (String(attrs.flag_reason || '').trim() || null) : null,
        flag_reason_code: attrs.flagged ? (String(attrs.flag_reason_code || '').trim() || null) : null,
        created_at: draft.created_at || null,
        updated_at: draft.updated_at || null,
    }
}

export function serializeProductDetail(
    draft: any,
    lookups: ConnectorLookups,
    pricing: ProductProfitAndSuggested
) {
    const base = serializeProductListItem(draft, lookups)
    const attrs = draft.attributes && typeof draft.attributes === 'object' ? draft.attributes : {}
    const { attributes, attribute_items } = extractUserAttributes(attrs)

    const highlights: string[] = Array.isArray(draft.highlights)
        ? draft.highlights.map((h: any) => String(h || '').trim()).filter(Boolean)
        : []

    const length = toNumberOrNull(draft.pkg_length) ?? 10
    const width = toNumberOrNull(draft.pkg_width) ?? 10
    const height = toNumberOrNull(draft.pkg_height) ?? 10

    return {
        ...base,
        description: draft.description || null,
        highlights,
        attributes,
        attribute_items,
        stock: toNumberOrNull(attrs.stock) ?? 100,
        weight_kg: toNumberOrNull(draft.weight) ?? 0.2,
        dimensions_cm: { length, width, height },
        profit: {
            wholesale_price: pricing.wholesale_price,
            suggested_sales_price: pricing.suggested_sales_price,
            suggested_campaign_price: pricing.suggested_campaign_price,
            suggested_m_campaign_price: pricing.suggested_m_campaign_price,
            commission_percent: pricing.commission_percent,
            total_deduction_percent: pricing.total_deduction_percent,
            payout: pricing.payout,
            profit: pricing.profit,
            breakeven_price: pricing.breakeven_price,
        },
    }
}

export function evaluateQcChecklist(draft: any, pricing: ProductProfitAndSuggested) {
    const images = normalizeDraftImages(draft)
    const attrs = draft.attributes && typeof draft.attributes === 'object' ? draft.attributes : {}
    const brandVal = typeof attrs.brand === 'string' ? attrs.brand.trim() : ''

    const checks = {
        main_image: images.length > 0 && images.some((i) => i.is_main),
        min_images: images.length >= 2,
        category: Boolean(toNumberOrNull(draft.category_id) && draft.category_path && String(draft.category_path).trim()),
        wholesale: pricing.wholesale_price !== null && pricing.wholesale_price > 0,
        store: Array.isArray(draft.target_stores) && draft.target_stores.length > 0,
        brand: brandVal.length > 0,
        profit_positive: pricing.current_profit !== null ? pricing.current_profit > 0 : false,
    }

    const failedChecks = Object.entries(checks)
        .filter(([, ok]) => !ok)
        .map(([name]) => name)

    return {
        passed: failedChecks.length === 0,
        checks,
        failedChecks,
    }
}

export function matchSupplierByNameOrAlias(
    suppliers: ConnectorLookups['allSuppliers'],
    query: string
): ConnectorLookups['allSuppliers'][number] | null {
    const q = query.trim().toLowerCase().replace(/\s+/g, ' ')
    if (!q) return null

    // 1. Exact name match
    const exactName = suppliers.find((s) => s.name.trim().toLowerCase().replace(/\s+/g, ' ') === q)
    if (exactName) return exactName

    // 2. Exact alias match
    const exactAlias = suppliers.find((s) =>
        s.aliases.some((a) => a.trim().toLowerCase().replace(/\s+/g, ' ') === q)
    )
    if (exactAlias) return exactAlias

    return null
}
