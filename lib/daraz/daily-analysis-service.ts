import {
    calculateDarazFeeBreakdown,
    calculateExactBreakevenPrice,
    calculateExactTargetProfitPrice,
    DEFAULT_OTHER_FEES,
    type OtherFeeItem,
} from '@/features/sales/utils/daraz-fee-calculator'
import {
    getDarazAvgPrices,
    getDarazStoreSyncStatus,
    revalidateDarazAvgPricesCache,
    type DarazAvgPriceItem,
} from '@/features/sales/actions/avg-price-actions'
import { getDarazOtherFees } from '@/features/sales/actions/daraz-commission-actions'
import {
    loadAllCategoryCommissions,
    matchExactCategoryCommission,
} from '@/lib/daraz/category-commission-service'
import {
    appendDailyAuditEntry,
    getDailyAuditLog,
    resolveStoreRecord,
    updateAndVerifyDarazPrice,
    updateAndVerifyDarazStock,
    type DailyAuditEntry,
} from '@/lib/daraz/daraz-live-updater'
import {
    extractMissingSpecLabelsFromPushError,
    pushListing,
    saveListingDraft,
} from '@/lib/daraz/listings-service'
import {
    computeContentScore,
    DARAZ_OUTDATED_DAYS,
    isOutdated,
    lastUpdatedMs,
} from '@/lib/daraz/listings'
import type { ListingScope } from '@/lib/daraz/listing-access'
import { ceilToFive, roundToFive } from '@/lib/connector-v1/serializer'
import { REGULAR_PRICE_MARKUP } from '@/lib/daraz/pricing-constants'

const ROTATION_SETTINGS_KEY = 'daraz_daily_rotation_config'
const SEO_QUEUE_SETTINGS_KEY = 'daraz_seo_fix_queue'
const IGNORED_ROWS_SETTINGS_KEY = 'daraz_daily_ignored_rows'

export interface DailyRotationConfig {
    run_on_saturday: boolean
    schedule_time_npt: string // e.g. '10:00'
    /** Day of week 0 (Sun) .. 6 (Sat) -> store_id (or empty string to skip) */
    day_store_map: Record<string, string>
}

export type SeoQueueStatus = 'queued_for_muse' | 'preview_ready' | 'pushed'

export interface SeoQueueItem {
    listing_id: string
    product_id: string
    seller_sku: string
    store_id: string
    store_name: string
    daraz_item_id: string | null
    current_title: string | null
    current_description: string | null
    current_highlights: string | null
    issues: string[]
    status: SeoQueueStatus
    requested_at: string
    requested_by: string
    preview_title?: string | null
    preview_description?: string | null
    preview_highlights?: string[] | null
    preview_images?: string[] | null
    preview_notes?: string | null
    preview_submitted_at?: string | null
    preview_submitted_by?: string | null
    pushed_at?: string | null
    pushed_by?: string | null
}

// ── Nepal Time Helpers (UTC+05:45) ──────────────────────────────────────────

export function getNepalNow(): Date {
    const now = new Date()
    const utcMs = now.getTime() + now.getTimezoneOffset() * 60_000
    return new Date(utcMs + (5 * 60 + 45) * 60_000)
}

export function getNepalDateStr(dateInput?: string | null): string {
    if (dateInput && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
        return dateInput.trim()
    }
    const npt = getNepalNow()
    const y = npt.getFullYear()
    const m = String(npt.getMonth() + 1).padStart(2, '0')
    const d = String(npt.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
}

export function getDayOfWeekFromDateStr(dateStr: string): number {
    const [y, m, d] = dateStr.split('-').map(Number)
    return new Date(Date.UTC(y, (m || 1) - 1, d || 1)).getUTCDay()
}

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

// ── Rotation Config Persistence ─────────────────────────────────────────────

export async function getDailyRotationConfig(
    supabase: any
): Promise<{ config: DailyRotationConfig; stores: Array<{ id: string; name: string }> }> {
    const { data: rawStores } = await supabase
        .from('online_stores')
        .select('id, seller_account')
        .eq('is_active', true)
        .order('seller_account', { ascending: true })

    const stores = ((rawStores || []) as Array<{ id: string; seller_account: string }>).map((s) => ({
        id: s.id,
        name: s.seller_account,
    }))

    // Default rotation order: Bagmati -> Balaju -> BTAS -> Cosmetic -> Sajha -> Bagmati (Saturday off by default)
    const preferredOrder = ['bagmati', 'balaju', 'btas', 'cosmetic', 'sajha']
    const sortedForRotation = [...stores].sort((a, b) => {
        const ia = preferredOrder.findIndex((k) => a.name.toLowerCase().includes(k))
        const ib = preferredOrder.findIndex((k) => b.name.toLowerCase().includes(k))
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
    })

    const defaultDayMap: Record<string, string> = {}
    for (let dow = 0; dow <= 6; dow++) {
        if (dow === 6) {
            defaultDayMap[String(dow)] = ''
        } else if (sortedForRotation.length > 0) {
            defaultDayMap[String(dow)] = sortedForRotation[dow % sortedForRotation.length].id
        } else {
            defaultDayMap[String(dow)] = ''
        }
    }

    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', ROTATION_SETTINGS_KEY)
            .maybeSingle()
        if (data?.value && typeof data.value === 'object') {
            const stored = data.value as Partial<DailyRotationConfig>
            return {
                config: {
                    run_on_saturday: Boolean(stored.run_on_saturday),
                    schedule_time_npt: stored.schedule_time_npt || '10:00',
                    day_store_map: {
                        ...defaultDayMap,
                        ...(stored.day_store_map || {}),
                    },
                },
                stores,
            }
        }
    } catch {
        // fallback to default
    }

    return {
        config: {
            run_on_saturday: false,
            schedule_time_npt: '10:00',
            day_store_map: defaultDayMap,
        },
        stores,
    }
}

export async function saveDailyRotationConfig(
    supabase: any,
    nextConfig: DailyRotationConfig
): Promise<DailyRotationConfig> {
    const clean: DailyRotationConfig = {
        run_on_saturday: Boolean(nextConfig.run_on_saturday),
        schedule_time_npt: nextConfig.schedule_time_npt || '10:00',
        day_store_map: nextConfig.day_store_map || {},
    }
    await supabase.from('app_settings').upsert(
        {
            key: ROTATION_SETTINGS_KEY,
            value: clean,
            updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
    )
    return clean
}

export async function resolveScheduledStoreForDate(supabase: any, dateStr: string) {
    const { config, stores } = await getDailyRotationConfig(supabase)
    const dow = getDayOfWeekFromDateStr(dateStr)
    const isSaturday = dow === 6
    const storeId = config.day_store_map[String(dow)] || ''
    const matchedStore = stores.find((s) => s.id === storeId) || stores[0] || null

    return {
        date: dateStr,
        day_of_week: dow,
        day_name: DAY_NAMES[dow],
        is_saturday: isSaturday,
        should_run_today: !isSaturday || config.run_on_saturday,
        scheduled_store: matchedStore,
        config,
        stores,
    }
}

// ── SEO Queue Persistence ───────────────────────────────────────────────────

export async function getSeoQueueMap(supabase: any): Promise<Record<string, SeoQueueItem>> {
    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', SEO_QUEUE_SETTINGS_KEY)
            .maybeSingle()
        if (data?.value && typeof data.value === 'object') {
            return data.value as Record<string, SeoQueueItem>
        }
    } catch {
        // ignore
    }
    return {}
}

export async function saveSeoQueueMap(supabase: any, map: Record<string, SeoQueueItem>): Promise<void> {
    await supabase.from('app_settings').upsert(
        {
            key: SEO_QUEUE_SETTINGS_KEY,
            value: map,
            updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
    )
}

async function getIgnoredKeysSet(supabase: any, dateStr: string): Promise<Set<string>> {
    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', IGNORED_ROWS_SETTINGS_KEY)
            .maybeSingle()
        const arr: string[] = Array.isArray(data?.value?.[dateStr]) ? data.value[dateStr] : []
        return new Set(arr)
    } catch {
        return new Set()
    }
}

async function addIgnoredKey(supabase: any, dateStr: string, key: string): Promise<void> {
    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', IGNORED_ROWS_SETTINGS_KEY)
            .maybeSingle()
        const prev = data?.value && typeof data.value === 'object' ? { ...data.value } : {}
        const list: string[] = Array.isArray(prev[dateStr]) ? prev[dateStr] : []
        if (!list.includes(key)) list.push(key)
        prev[dateStr] = list
        // Keep last 14 dates
        const keys = Object.keys(prev).sort().slice(-14)
        const trimmed: Record<string, string[]> = {}
        for (const k of keys) trimmed[k] = prev[k]
        await supabase.from('app_settings').upsert(
            {
                key: IGNORED_ROWS_SETTINGS_KEY,
                value: trimmed,
                updated_at: new Date().toISOString(),
            },
            { onConflict: 'key' }
        )
    } catch {
        // ignore
    }
}

// ── Suggested Price Calculation (Section D Exact Rules) ─────────────────────

/**
 * Exact Section D calculation:
 *   Daraz price      = price giving 20% NET profit after commission, 13% VAT, payment, handling bracket, active fees
 *   Campaign price   = Daraz price - 5% (rounded to 5)
 *   M Campaign price = Campaign price - 3% (rounded to 5)
 */
export function computeEmptyPriceSuggestion(params: {
    purchasingPrice: number
    rawCommissionRate: number
    otherFees: OtherFeeItem[]
    targetProfitPercent?: number
}) {
    const {
        purchasingPrice,
        rawCommissionRate,
        otherFees,
        targetProfitPercent = 20,
    } = params

    const activeFees = otherFees && otherFees.length > 0 ? otherFees : DEFAULT_OTHER_FEES
    if (!Number.isFinite(purchasingPrice) || purchasingPrice <= 0) {
        return null
    }

    const breakeven = calculateExactBreakevenPrice({
        purchasingPrice,
        categoryCommissionRate: rawCommissionRate,
        otherFees: activeFees,
    })

    const target = calculateExactTargetProfitPrice({
        purchasingPrice,
        targetProfitPercent,
        categoryCommissionRate: rawCommissionRate,
        otherFees: activeFees,
    })

    if (!target) return null

    const suggestedDaraz = ceilToFive(target.exactPrice)
    const suggestedCampaign = roundToFive(suggestedDaraz * 0.95) // Daraz - 5%
    const suggestedMCampaign = roundToFive(suggestedCampaign * 0.97) // Campaign - 3%

    const darazBreakdown = calculateDarazFeeBreakdown({
        salesPrice: suggestedDaraz,
        categoryCommissionRate: rawCommissionRate,
        otherFees: activeFees,
    })
    const campBreakdown = calculateDarazFeeBreakdown({
        salesPrice: suggestedCampaign,
        categoryCommissionRate: rawCommissionRate,
        otherFees: activeFees,
    })
    const mCampBreakdown = calculateDarazFeeBreakdown({
        salesPrice: suggestedMCampaign,
        categoryCommissionRate: rawCommissionRate,
        otherFees: activeFees,
    })

    const darazProfit = Number((darazBreakdown.netPayout - purchasingPrice).toFixed(2))
    const darazProfitPct = Number(((darazProfit / purchasingPrice) * 100).toFixed(2))

    return {
        suggested_daraz_price: suggestedDaraz,
        suggested_campaign_price: suggestedCampaign,
        suggested_m_campaign_price: suggestedMCampaign,
        breakeven_price: Number(breakeven.toFixed(2)),
        calculation: {
            purchasing_price: purchasingPrice,
            target_net_profit_percent: targetProfitPercent,
            raw_commission_percent: Number(rawCommissionRate.toFixed(2)),
            commission_with_vat_percent: Number(darazBreakdown.effectiveCommissionRate.toFixed(2)),
            total_deduction_percent: Number(darazBreakdown.totalEffectiveFeePercent.toFixed(2)),
            handling_fee_rs: darazBreakdown.handlingFeeDetail?.totalFee ?? 0,
            handling_fee_bracket: darazBreakdown.handlingFeeDetail?.bracketLabel ?? '',
            other_fees_total_rs: Number(darazBreakdown.otherFeesTotal.toFixed(2)),
            total_deduction_rs: Number(darazBreakdown.totalDeduction.toFixed(2)),
            net_payout_rs: Number(darazBreakdown.netPayout.toFixed(2)),
            net_profit_rs: darazProfit,
            net_profit_percent: darazProfitPct,
            campaign_profit_rs: Number((campBreakdown.netPayout - purchasingPrice).toFixed(2)),
            m_campaign_profit_rs: Number((mCampBreakdown.netPayout - purchasingPrice).toFixed(2)),
            exact_target_price: target.exactPrice,
            formula_summary: `20% net profit on Rs.${purchasingPrice} after ${darazBreakdown.totalEffectiveFeePercent.toFixed(2)}% total fees (comm ${rawCommissionRate.toFixed(2)}%+VAT + Rs.${darazBreakdown.handlingFeeDetail?.totalFee ?? 0} handling) => Daraz Rs.${suggestedDaraz}, Camp(-5%) Rs.${suggestedCampaign}, M.Camp(-3%) Rs.${suggestedMCampaign}`,
        },
    }
}

// ── Helper: Paginated Table Loader ──────────────────────────────────────────

async function loadAllFilteredRows(
    supabase: any,
    table: string,
    filterFn: (q: any) => any
): Promise<any[]> {
    const out: any[] = []
    const pageSize = 1000
    for (let from = 0; from < 25_000; from += pageSize) {
        let q = supabase.from(table).select('*')
        q = filterFn(q)
        const { data, error } = await q.range(from, from + pageSize - 1)
        if (error) {
            console.warn(`[DailyAnalysis] loadAllFilteredRows ${table} error:`, error.message)
            break
        }
        if (!data || data.length === 0) break
        out.push(...data)
        if (data.length < pageSize) break
    }
    return out
}

function storeNamesMatch(a?: string | null, b?: string | null): boolean {
    const na = (a || '').trim().toLowerCase()
    const nb = (b || '').trim().toLowerCase()
    if (!na || !nb) return false
    if (na === nb) return true
    const shortA = na.split(/\s+/)[0]
    const shortB = nb.split(/\s+/)[0]
    if (shortA.length >= 4 && (nb.includes(shortA) || na.includes(shortB))) return true
    return false
}

// ── Main Daily Analysis Builder ─────────────────────────────────────────────

export interface BuildDailyAnalysisOptions {
    date?: string | null
    store?: string | null // store UUID or store name or 'all'
    varianceThreshold?: number // default 5 (%)
    lowStockThreshold?: number // default 15
    scope?: ListingScope
    forceFresh?: boolean
    preloadedAvgPrices?: DarazAvgPriceItem[]
}

export async function buildDailyAnalysisReport(
    supabase: any,
    opts: BuildDailyAnalysisOptions = {}
) {
    const dateStr = getNepalDateStr(opts.date)
    const varianceThreshold = opts.varianceThreshold ?? 5
    const lowStockThreshold = opts.lowStockThreshold ?? 15

    const rotationInfo = await resolveScheduledStoreForDate(supabase, dateStr)
    const allActiveStores = rotationInfo.stores

    // Determine target store(s)
    let targetStore: { id: string; name: string } | null = null
    const rawStoreArg = (opts.store || '').trim()
    const isAllStores = rawStoreArg.toLowerCase() === 'all'

    if (!isAllStores) {
        if (rawStoreArg) {
            const found =
                allActiveStores.find((s) => s.id === rawStoreArg) ||
                allActiveStores.find((s) => storeNamesMatch(s.name, rawStoreArg))
            if (found) targetStore = found
        }
        if (!targetStore) {
            targetStore = rotationInfo.scheduled_store || allActiveStores[0] || null
        }
    }

    // Enforce restricted staff scope if applicable
    const allowedStoreIdSet =
        opts.scope?.restricted ? new Set(opts.scope.allowedStoreIds) : null
    if (targetStore && allowedStoreIdSet && !allowedStoreIdSet.has(targetStore.id)) {
        targetStore = allActiveStores.find((s) => allowedStoreIdSet.has(s.id)) || null
    }

    const targetStoreIds = targetStore
        ? [targetStore.id]
        : allActiveStores
              .filter((s) => !allowedStoreIdSet || allowedStoreIdSet.has(s.id))
              .map((s) => s.id)

    const targetStoreIdSet = new Set(targetStoreIds)
    const storeNameById = new Map(allActiveStores.map((s) => [s.id, s.name]))

    // Load all required datasets concurrently (reusing preloadedAvgPrices when provided to avoid duplicate heavy view scans)
    const [
        avgPrices,
        otherFeesRaw,
        commCache,
        storeSyncStatus,
        listingsRows,
        unmatchedRows,
        seoQueueMap,
        ignoredKeys,
        auditEntries,
    ] = await Promise.all([
        opts.preloadedAvgPrices
            ? Promise.resolve(opts.preloadedAvgPrices)
            : getDarazAvgPrices(60, Boolean(opts.forceFresh)),
        getDarazOtherFees(),
        loadAllCategoryCommissions(supabase),
        getDarazStoreSyncStatus(),
        loadAllFilteredRows(supabase, 'daraz_listings', (q) => {
            let next = q.eq('removed_from_daraz', false)
            if (targetStore) next = next.eq('store_id', targetStore.id)
            return next
        }),
        loadAllFilteredRows(supabase, 'daraz_unmatched_skus', (q) => {
            if (targetStore) return q.eq('store_id', targetStore.id)
            return q
        }),
        getSeoQueueMap(supabase),
        getIgnoredKeysSet(supabase, dateStr),
        getDailyAuditLog(supabase, {
            storeId: targetStore?.id,
            limit: 100,
        }),
    ])

    const otherFees: OtherFeeItem[] =
        otherFeesRaw && otherFeesRaw.length > 0 ? otherFeesRaw : DEFAULT_OTHER_FEES

    // Build quick lookup of daraz_listings by (store_id|lower_sku)
    const listingByStoreSku = new Map<string, any>()
    for (const row of listingsRows) {
        if (row.store_id && row.seller_sku) {
            listingByStoreSku.set(`${row.store_id}|${String(row.seller_sku).trim().toLowerCase()}`, row)
        }
    }

    // Section arrays
    const price_variance: any[] = []
    const stock_out: any[] = []
    const low_stock: any[] = []
    const seo_issues: any[] = []
    const empty_prices: any[] = []
    const below_breakeven: any[] = []
    const unmatched: any[] = []
    const missing_data: any[] = []

    // Track exact last_synced_at for the selected store
    let latestSyncedAt: string | null = targetStore
        ? storeSyncStatus[targetStore.id]?.last_synced_at || null
        : null
    let storeSyncError: string | null = targetStore
        ? storeSyncStatus[targetStore.id]?.sync_error || null
        : null

    let activeSkuCount = 0

    // Helper: pick best raw category commission for an item
    const resolveRawCommission = (item: DarazAvgPriceItem): number => {
        if (item.exact_category_commission != null && Number.isFinite(item.exact_category_commission)) {
            return Number(item.exact_category_commission)
        }
        const matched = matchExactCategoryCommission(commCache, item.category_path || item.daraz_category)
        if (matched !== null) return matched
        if (item.commission_percent != null && Number.isFinite(item.commission_percent)) {
            return Number(item.commission_percent)
        }
        return 12.0
    }

    // ── Iterate over ALL Average Sales inventory products (no 1000 cap!) ────
    for (const item of avgPrices) {
        const rawSkus = [item.seller_sku1, item.seller_sku2, item.seller_sku3, item.seller_sku4]
        const rawAccounts = [item.seller_account1, item.seller_account2, item.seller_account3, item.seller_account4]
        const rawComm = resolveRawCommission(item)
        const purchasing = Number(item.purchasing_price || 0)

        // Check duplicate SKU/slot mappings on this product (Section E)
        const seenSlotKeys = new Set<string>()
        const duplicateSlotDetails: string[] = []
        for (let idx = 0; idx < 4; idx++) {
            const sku = (rawSkus[idx] || '').trim()
            if (!sku) continue
            const acc = (rawAccounts[idx] || '').trim().toLowerCase()
            const comboKey = `${acc}|${sku.toLowerCase()}`
            if (seenSlotKeys.has(comboKey)) {
                duplicateSlotDetails.push(`Slot ${idx + 1}: ${sku} (${rawAccounts[idx] || 'Unassigned'})`)
            } else {
                seenSlotKeys.add(comboKey)
            }
        }

        // Track cross-store prices for shared-item inconsistency check
        const activePricesAcrossStores: Array<{ store_name: string; store_id: string; seller_sku: string; live_price: number }> = []

        for (let idx = 0; idx < 4; idx++) {
            const sku = (rawSkus[idx] || '').trim()
            if (!sku) continue

            const lp = item.live_prices?.[`${sku}_slot_${idx}`] || item.live_prices?.[sku]
            const slotAccountName = (rawAccounts[idx] || '').trim()

            // Determine if this slot belongs to target store
            const lpStoreId = lp?.store_id ? String(lp.store_id) : ''
            const slotMatchesTarget = targetStore
                ? lpStoreId === targetStore.id ||
                  (!lpStoreId && storeNamesMatch(slotAccountName, targetStore.name))
                : !allowedStoreIdSet || (lpStoreId ? allowedStoreIdSet.has(lpStoreId) : true)

            if (lp && lpStoreId && Number(lp.special_price || lp.price || 0) > 0) {
                activePricesAcrossStores.push({
                    store_id: lpStoreId,
                    store_name: storeNameById.get(lpStoreId) || lp.store_name || slotAccountName,
                    seller_sku: sku,
                    live_price: Number(lp.special_price || lp.price || 0),
                })
            }

            if (!slotMatchesTarget) continue

            const resolvedStoreId = lpStoreId || targetStore?.id || ''
            const resolvedStoreName =
                storeNameById.get(resolvedStoreId) || lp?.store_name || slotAccountName || targetStore?.name || 'Unknown'
            const slotNum = idx + 1
            const rowIgnoreKey = `${resolvedStoreId}|${sku.toLowerCase()}`

            // Not synced check (SKU mapped to this store in inventory, but missing from daraz_live_prices)
            if (!lp) {
                const listing = listingByStoreSku.get(`${resolvedStoreId}|${sku.toLowerCase()}`)
                const listingStatus = String(listing?.status || '').toLowerCase()
                if (!listing || listingStatus === 'active' || listingStatus === 'live') {
                    missing_data.push({
                        issue_type: 'not_synced',
                        label: 'Not synced in Live Prices',
                        product_id: item.product_id,
                        product_name: item.product_name,
                        image_url: item.image_url,
                        seller_sku: sku,
                        slot: slotNum,
                        store_id: resolvedStoreId,
                        store_name: resolvedStoreName,
                        details: 'Mapped in ERP inventory but missing from Daraz live price/stock sync',
                    })
                }
                continue
            }

            const statusStr = String(lp.status || 'active').toLowerCase()
            if (statusStr === 'inactive' || statusStr === 'deleted' || statusStr === 'suspended') {
                continue
            }

            activeSkuCount++

            if (lp.updated_at && (!latestSyncedAt || lp.updated_at > latestSyncedAt)) {
                latestSyncedAt = lp.updated_at
            }

            const liveMrp = Number(lp.price || 0)
            const liveSpecial = lp.special_price && Number(lp.special_price) > 0 ? Number(lp.special_price) : null
            const livePrice = liveSpecial ?? liveMrp
            const liveStock = Number(lp.quantity ?? 0)
            const sold60d = Number(item.sold_qty || 0)
            const skuPriceEntry = item.sku_prices?.[slotNum]
            const savedDarazPrice =
                skuPriceEntry?.market_price != null && Number(skuPriceEntry.market_price) > 0
                    ? Number(skuPriceEntry.market_price)
                    : item.market_price != null && Number(item.market_price) > 0
                        ? Number(item.market_price)
                        : null
            const savedCampaignPrice =
                skuPriceEntry?.campaign_price != null && Number(skuPriceEntry.campaign_price) > 0
                    ? Number(skuPriceEntry.campaign_price)
                    : item.campaign_price != null && Number(item.campaign_price) > 0
                        ? Number(item.campaign_price)
                        : null
            const savedMCampaignPrice =
                skuPriceEntry?.mega_campaign_price != null && Number(skuPriceEntry.mega_campaign_price) > 0
                    ? Number(skuPriceEntry.mega_campaign_price)
                    : item.mega_campaign_price != null && Number(item.mega_campaign_price) > 0
                        ? Number(item.mega_campaign_price)
                        : null

            const breakeven =
                purchasing > 0
                    ? Number(
                          calculateExactBreakevenPrice({
                              purchasingPrice: purchasing,
                              categoryCommissionRate: rawComm,
                              otherFees,
                          }).toFixed(2)
                      )
                    : 0

            const regular15Price = breakeven > 0 ? Math.ceil((breakeven * REGULAR_PRICE_MARKUP) / 5) * 5 : 0
            const erpRegularPrice = savedDarazPrice ?? (regular15Price > 0 ? regular15Price : null)

            const liveBreakdown =
                livePrice > 0
                    ? calculateDarazFeeBreakdown({
                          salesPrice: livePrice,
                          categoryCommissionRate: rawComm,
                          otherFees,
                      })
                    : null
            const livePayout = liveBreakdown ? Number(liveBreakdown.netPayout.toFixed(2)) : 0
            const liveTotalCommPct = liveBreakdown
                ? Number(liveBreakdown.totalEffectiveFeePercent.toFixed(2))
                : Number((rawComm * 1.13).toFixed(2))
            const profitRs = purchasing > 0 && livePrice > 0 ? Number((livePayout - purchasing).toFixed(2)) : null
            const profitPct =
                profitRs !== null && purchasing > 0
                    ? Number(((profitRs / purchasing) * 100).toFixed(2))
                    : null

            const emptySuggestion =
                purchasing > 0
                    ? computeEmptyPriceSuggestion({
                          purchasingPrice: purchasing,
                          rawCommissionRate: rawComm,
                          otherFees,
                          targetProfitPercent: 20,
                      })
                    : null

            // Section E: Missing purchasing price (Rs. 0)
            if (purchasing <= 0) {
                missing_data.push({
                    issue_type: 'missing_purchasing',
                    label: 'Missing purchasing price (Rs. 0)',
                    product_id: item.product_id,
                    product_name: item.product_name,
                    image_url: item.image_url,
                    seller_sku: sku,
                    slot: slotNum,
                    store_id: resolvedStoreId,
                    store_name: resolvedStoreName,
                    live_price: livePrice,
                    details: 'Cannot compute accurate breakeven or 20% net profit suggestion until purchasing cost is entered',
                })
            }

            // Section E: Duplicate slots
            if (duplicateSlotDetails.length > 0 && idx === 0) {
                missing_data.push({
                    issue_type: 'duplicate_slots',
                    label: 'Duplicate LIVE slot / SKU mapping',
                    product_id: item.product_id,
                    product_name: item.product_name,
                    image_url: item.image_url,
                    seller_sku: sku,
                    slot: slotNum,
                    store_id: resolvedStoreId,
                    store_name: resolvedStoreName,
                    details: duplicateSlotDetails.join('; '),
                })
            }

            // Section E: Competitor price lower + sold velocity
            if (item.competitors && item.competitors.length > 0 && sold60d > 0 && livePrice > 0) {
                const cheapestComp = item.competitors
                    .filter((c: any) => Number(c.price || 0) > 0)
                    .sort((a: any, b: any) => Number(a.price) - Number(b.price))[0]
                if (cheapestComp && Number(cheapestComp.price) < livePrice) {
                    const gapPct = Number((((livePrice - Number(cheapestComp.price)) / livePrice) * 100).toFixed(1))
                    missing_data.push({
                        issue_type: 'competitor_undercut',
                        label: `Competitor Rs.${cheapestComp.price} (${gapPct}% lower)`,
                        product_id: item.product_id,
                        product_name: item.product_name,
                        image_url: item.image_url,
                        seller_sku: sku,
                        slot: slotNum,
                        store_id: resolvedStoreId,
                        store_name: resolvedStoreName,
                        live_price: livePrice,
                        competitor_price: Number(cheapestComp.price),
                        sold_60d: sold60d,
                        details: `Live Rs.${livePrice} vs Competitor Rs.${cheapestComp.price} (${sold60d} sold in 60d)`,
                    })
                }
            }

            // Section E: Below breakeven / negative profit (ALWAYS reported!)
            if (purchasing > 0 && livePrice > 0 && (livePrice < breakeven || (profitRs !== null && profitRs < 0))) {
                below_breakeven.push({
                    product_id: item.product_id,
                    product_name: item.product_name,
                    image_url: item.image_url,
                    seller_sku: sku,
                    slot: slotNum,
                    store_id: resolvedStoreId,
                    store_name: resolvedStoreName,
                    live_price: livePrice,
                    regular_price: erpRegularPrice,
                    purchasing_price: purchasing,
                    commission_percent: Number(rawComm.toFixed(2)),
                    total_commission_percent: liveTotalCommPct,
                    breakeven_price: breakeven,
                    payout: livePayout,
                    profit_rs: profitRs,
                    profit_percent: profitPct,
                    suggested_price: emptySuggestion?.suggested_daraz_price ?? regular15Price,
                    suggested_campaign_price: emptySuggestion?.suggested_campaign_price ?? null,
                    suggested_m_campaign_price: emptySuggestion?.suggested_m_campaign_price ?? null,
                    last_synced_at: lp.updated_at || latestSyncedAt,
                    ignored: ignoredKeys.has(`below_breakeven|${rowIgnoreKey}`),
                })
            }

            // Section A: PRICE VARIANCE (>5% up OR down vs ERP Regular price)
            if (livePrice > 0 && erpRegularPrice && erpRegularPrice > 0) {
                const variancePct = Number((((livePrice - erpRegularPrice) / erpRegularPrice) * 100).toFixed(2))
                if (Math.abs(variancePct) > varianceThreshold) {
                    price_variance.push({
                        product_id: item.product_id,
                        product_name: item.product_name,
                        image_url: item.image_url,
                        seller_sku: sku,
                        slot: slotNum,
                        store_id: resolvedStoreId,
                        store_name: resolvedStoreName,
                        live_price: livePrice,
                        live_mrp: liveMrp,
                        regular_price: erpRegularPrice,
                        comparison_base: savedDarazPrice ? 'saved_daraz_price' : 'regular_15_price',
                        saved_daraz_price: savedDarazPrice,
                        regular_15_price: regular15Price,
                        variance_percent: variancePct,
                        direction: variancePct > 0 ? 'above' : 'below',
                        purchasing_price: purchasing,
                        commission_percent: Number(rawComm.toFixed(2)),
                        total_commission_percent: liveTotalCommPct,
                        breakeven_price: breakeven,
                        profit_rs: profitRs,
                        profit_percent: profitPct,
                        suggested_price: savedDarazPrice ?? emptySuggestion?.suggested_daraz_price ?? erpRegularPrice,
                        last_synced_at: lp.updated_at || latestSyncedAt,
                        ignored: ignoredKeys.has(`price_variance|${rowIgnoreKey}`),
                    })
                }
            }

            // Section B: STOCK OUT (stock === 0) & LOW STOCK (0 < stock < 15)
            const dailyVelocity = Number((sold60d / 60).toFixed(2))
            if (liveStock === 0) {
                stock_out.push({
                    product_id: item.product_id,
                    product_name: item.product_name,
                    image_url: item.image_url,
                    seller_sku: sku,
                    slot: slotNum,
                    store_id: resolvedStoreId,
                    store_name: resolvedStoreName,
                    stock: 0,
                    live_price: livePrice,
                    sold_60d: sold60d,
                    daily_velocity: dailyVelocity,
                    days_left: 0,
                    suggested_restock_qty: Math.max(25, Math.min(100, Math.ceil(sold60d > 0 ? sold60d : 50))),
                    is_final_stock_locked: Boolean(item.is_final_stock_locked),
                    last_synced_at: lp.updated_at || latestSyncedAt,
                    ignored: ignoredKeys.has(`stock_out|${rowIgnoreKey}`),
                })
            } else if (liveStock > 0 && liveStock < lowStockThreshold) {
                const daysLeft = dailyVelocity > 0 ? Math.round(liveStock / dailyVelocity) : null
                low_stock.push({
                    product_id: item.product_id,
                    product_name: item.product_name,
                    image_url: item.image_url,
                    seller_sku: sku,
                    slot: slotNum,
                    store_id: resolvedStoreId,
                    store_name: resolvedStoreName,
                    stock: liveStock,
                    live_price: livePrice,
                    sold_60d: sold60d,
                    daily_velocity: dailyVelocity,
                    days_left: daysLeft,
                    suggested_restock_qty: Math.max(30, Math.min(100, Math.ceil(sold60d > 0 ? sold60d * 1.2 : 50))),
                    is_final_stock_locked: Boolean(item.is_final_stock_locked),
                    last_synced_at: lp.updated_at || latestSyncedAt,
                    ignored: ignoredKeys.has(`low_stock|${rowIgnoreKey}`),
                })
            }

            // Section D: EMPTY PRICE FIELDS (Daraz / Campaign / M Campaign empty)
            const missingFields: string[] = []
            if (savedDarazPrice === null) missingFields.push('daraz_price')
            if (savedCampaignPrice === null) missingFields.push('campaign_price')
            if (savedMCampaignPrice === null) missingFields.push('m_campaign_price')

            if (missingFields.length > 0) {
                empty_prices.push({
                    product_id: item.product_id,
                    product_name: item.product_name,
                    image_url: item.image_url,
                    seller_sku: sku,
                    slot: slotNum,
                    store_id: resolvedStoreId,
                    store_name: resolvedStoreName,
                    live_price: livePrice,
                    current_daraz_price: savedDarazPrice,
                    current_campaign_price: savedCampaignPrice,
                    current_m_campaign_price: savedMCampaignPrice,
                    missing_fields: missingFields,
                    purchasing_price: purchasing,
                    commission_percent: Number(rawComm.toFixed(2)),
                    total_commission_percent: emptySuggestion?.calculation.total_deduction_percent ?? liveTotalCommPct,
                    breakeven_price: emptySuggestion?.breakeven_price ?? breakeven,
                    suggested_daraz_price: emptySuggestion?.suggested_daraz_price ?? null,
                    suggested_campaign_price: emptySuggestion?.suggested_campaign_price ?? null,
                    suggested_m_campaign_price: emptySuggestion?.suggested_m_campaign_price ?? null,
                    calculation: emptySuggestion?.calculation ?? null,
                    last_synced_at: lp.updated_at || latestSyncedAt,
                    ignored: ignoredKeys.has(`empty_prices|${rowIgnoreKey}`),
                })
            }
        }

        // Section E: Shared-item sibling price inconsistency across stores
        if (activePricesAcrossStores.length >= 2) {
            const belongsToTarget = activePricesAcrossStores.some((p) => targetStoreIdSet.has(p.store_id))
            if (belongsToTarget) {
                const prices = activePricesAcrossStores.map((p) => p.live_price)
                const minP = Math.min(...prices)
                const maxP = Math.max(...prices)
                if (minP > 0 && ((maxP - minP) / minP) * 100 > 5) {
                    const primaryStoreEntry =
                        activePricesAcrossStores.find((p) => targetStoreIdSet.has(p.store_id)) ||
                        activePricesAcrossStores[0]
                    missing_data.push({
                        issue_type: 'shared_item_price_mismatch',
                        label: `Cross-store price gap (Rs.${minP}–Rs.${maxP})`,
                        product_id: item.product_id,
                        product_name: item.product_name,
                        image_url: item.image_url,
                        seller_sku: primaryStoreEntry.seller_sku,
                        store_id: primaryStoreEntry.store_id,
                        store_name: primaryStoreEntry.store_name,
                        details: activePricesAcrossStores
                            .map((p) => `${p.store_name}: Rs.${p.live_price}`)
                            .join(' | '),
                    })
                }
            }
        }
    }

    // ── Section C: SEO / CONTENT ISSUES (active daraz_listings) ─────────────
    for (const listing of listingsRows) {
        const statusStr = String(listing.status || '').toLowerCase()
        if (statusStr !== 'active' && statusStr !== 'live') continue

        const images: string[] = Array.isArray(listing.images) ? listing.images : []
        const title = String(listing.title || '').trim()
        const descPlain = String(listing.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
        const hlPlain = String(listing.highlights || '').replace(/<[^>]+>/g, '\n').trim()
        const hlLines = hlPlain.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)

        const score = computeContentScore({
            imagesCount: images.length,
            highlights: listing.highlights,
            description: listing.description,
        })
        const updatedMs = lastUpdatedMs(listing)
        const daysSinceUpdate = updatedMs ? Math.floor((Date.now() - updatedMs) / (24 * 3600 * 1000)) : null
        const outdated = isOutdated(listing, DARAZ_OUTDATED_DAYS)

        const issues: string[] = []
        if (!title) issues.push('Missing title')
        else if (title.length < 40) issues.push(`Short title (${title.length} chars)`)
        else if (!title.includes('|') && !title.includes('-') && title.split(/\s+/).length < 6) {
            issues.push('Weak SEO keyword structure')
        }
        if (!descPlain) issues.push('Missing description')
        else if (descPlain.length < 150) issues.push(`Short description (${descPlain.length} chars)`)
        if (hlLines.length === 0) issues.push('Missing highlights')
        else if (hlLines.length < 4) issues.push(`Only ${hlLines.length} highlight bullets`)
        if (score.status !== 'excellent') issues.push(`Content score: ${score.status}`)
        if (outdated) issues.push(`Outdated (${daysSinceUpdate != null ? `${daysSinceUpdate}d` : '90d+'})`)
        if (images.length < 3) issues.push(`Low images (${images.length})`)
        if (!images[0] || !String(images[0]).startsWith('http')) issues.push('Broken/missing thumbnail')

        // Required Daraz category specs missing (from sync content_missing or last_push_error)
        const storedMissingSpecs = (Array.isArray(listing.content_missing) ? listing.content_missing : [])
            .filter((m: any) => typeof m === 'string' && m.startsWith('Missing spec:'))
            .map((m: string) => m.replace(/^Missing spec:\s*/i, '').trim())
            .filter(Boolean)
        const errorMissingSpecs = extractMissingSpecLabelsFromPushError(listing.last_push_error)
        const missingSpecsSet = new Map<string, string>()
        for (const lbl of [...storedMissingSpecs, ...errorMissingSpecs]) {
            if (!missingSpecsSet.has(lbl.toLowerCase())) missingSpecsSet.set(lbl.toLowerCase(), lbl)
        }
        const missing_specs = Array.from(missingSpecsSet.values())
        for (const lbl of missing_specs) {
            issues.push(`Missing spec: ${lbl}`)
        }

        const queueEntry = seoQueueMap[listing.id] || null
        if (issues.length > 0 || queueEntry) {
            seo_issues.push({
                listing_id: listing.id,
                product_id: listing.product_id,
                seller_sku: listing.seller_sku,
                slot: listing.slot,
                store_id: listing.store_id,
                store_name: listing.seller_account || storeNameById.get(listing.store_id) || 'Unknown',
                daraz_item_id: listing.daraz_item_id || null,
                primary_category_id: listing.primary_category_id || null,
                title: title || null,
                description: listing.description || null,
                highlights: listing.highlights || null,
                image_url: images[0] || null,
                image_count: images.length,
                content_score: score.status,
                content_missing: score.missing,
                missing_specs,
                last_push_error: listing.last_push_error || null,
                days_since_update: daysSinceUpdate,
                is_outdated: outdated,
                issues,
                has_draft: Boolean(listing.has_draft),
                seo_status: queueEntry?.status || (listing.has_draft ? 'preview_ready' : 'none'),
                preview_title: queueEntry?.preview_title ?? listing.draft_title ?? null,
                preview_description: queueEntry?.preview_description ?? listing.draft_description ?? null,
                preview_highlights: queueEntry?.preview_highlights ?? (listing.draft_highlights ? [listing.draft_highlights] : null),
                preview_notes: queueEntry?.preview_notes ?? null,
                preview_submitted_at: queueEntry?.preview_submitted_at ?? listing.draft_saved_at ?? null,
                last_synced_at: listing.last_synced_at || latestSyncedAt,
            })
        }
    }

    // ── Section E: UNMATCHED ACTIVE DARAZ SKUS ──────────────────────────────
    for (const u of unmatchedRows) {
        const statusStr = String(u.status || '').toLowerCase()
        if (statusStr && statusStr !== 'active' && statusStr !== 'live') continue
        unmatched.push({
            store_id: u.store_id,
            store_name: u.seller_account || storeNameById.get(u.store_id) || 'Unknown',
            seller_sku: u.seller_sku,
            daraz_item_id: u.daraz_item_id || null,
            title: u.title || null,
            status: u.status || 'active',
            image_url: u.image_url || null,
            last_seen_at: u.last_seen_at || null,
        })
    }

    // Sort sections by highest business impact
    price_variance.sort((a, b) => Math.abs(b.variance_percent) - Math.abs(a.variance_percent))
    stock_out.sort((a, b) => b.sold_60d - a.sold_60d)
    low_stock.sort((a, b) => (a.days_left ?? 9999) - (b.days_left ?? 9999))
    below_breakeven.sort((a, b) => (a.profit_rs ?? 0) - (b.profit_rs ?? 0))
    empty_prices.sort((a, b) => (b.purchasing_price > 0 ? 1 : 0) - (a.purchasing_price > 0 ? 1 : 0))
    seo_issues.sort((a, b) => {
        const rank = (s: string) => (s === 'preview_ready' ? 0 : s === 'queued_for_muse' ? 1 : 2)
        if (rank(a.seo_status) !== rank(b.seo_status)) return rank(a.seo_status) - rank(b.seo_status)
        return b.issues.length - a.issues.length
    })

    const reportId = `${dateStr}_${targetStore ? targetStore.id : 'all'}`
    const baseUrl = (process.env.NEXT_PUBLIC_APP_URL || 'https://www.daraz.sajhacart.com.np').replace(/\/$/, '')
    const reportUrl = `${baseUrl}/dashboard/sales/daraz/daily-analysis?date=${encodeURIComponent(dateStr)}${targetStore ? `&store=${encodeURIComponent(targetStore.id)}` : ''}`

    const summary = {
        active_skus_checked: activeSkuCount,
        price_variance_count: price_variance.length,
        stock_out_count: stock_out.length,
        low_stock_count: low_stock.length,
        seo_issues_count: seo_issues.length,
        seo_previews_ready: seo_issues.filter((s) => s.seo_status === 'preview_ready').length,
        empty_prices_count: empty_prices.length,
        below_breakeven_count: below_breakeven.length,
        unmatched_count: unmatched.length,
        missing_data_count: missing_data.length,
    }

    const storeDisplay = targetStore ? targetStore.name : 'All Stores'
    const summaryMessage = [
        `📊 *Daraz Daily Analysis — ${storeDisplay}* (${dateStr})`,
        `• Price Variance (>5%): *${summary.price_variance_count}*`,
        `• Below Breakeven / Loss: *${summary.below_breakeven_count}*`,
        `• Stock Out: *${summary.stock_out_count}* | Low Stock (<15): *${summary.low_stock_count}*`,
        `• Empty Price Fields: *${summary.empty_prices_count}*`,
        `• SEO / Content Issues: *${summary.seo_issues_count}*${summary.seo_previews_ready > 0 ? ` (${summary.seo_previews_ready} previews ready)` : ''}`,
        `• Unmatched Active SKUs: *${summary.unmatched_count}*`,
        `🔗 Review & Approve in ERP: ${reportUrl}`,
    ].join('\n')

    return {
        id: reportId,
        date: dateStr,
        store: targetStore,
        stores: allActiveStores,
        store_sync_status: storeSyncStatus,
        last_synced_at: latestSyncedAt,
        sync_error: storeSyncError,
        rotation: {
            day_name: rotationInfo.day_name,
            is_saturday: rotationInfo.is_saturday,
            should_run_today: rotationInfo.should_run_today,
            scheduled_store: rotationInfo.scheduled_store,
            config: rotationInfo.config,
        },
        summary,
        report_url: reportUrl,
        summary_message: summaryMessage,
        price_variance,
        stock_out,
        low_stock,
        seo_issues,
        empty_prices,
        unmatched,
        below_breakeven,
        missing_data,
        audit_log: auditEntries,
    }
}

// ── Action Submission Processor ─────────────────────────────────────────────

export interface DailyAnalysisSubmitRow {
    seller_sku: string
    store?: string
    store_id?: string
    product_id?: string | null
    listing_id?: string | null
    slot?: number | null
    section?: string
    action:
        | 'price_update'
        | 'restock'
        | 'seo_fix'
        | 'seo_approve_push'
        | 'create_inventory'
        | 'link_sku'
        | 'ignore'
    approved_price?: number | null
    campaign_price?: number | null
    m_campaign_price?: number | null
    restock_qty?: number | null
    target_product_id?: string | null
    title?: string | null
    description?: string | null
    highlights?: string[] | string | null
    attributes?: Record<string, string> | null
    idempotency_key?: string | null
}

export async function executeDailyAnalysisSubmission(
    supabase: any,
    opts: {
        reportId: string
        rows: DailyAnalysisSubmitRow[]
        actorId: string
        actorName: string
        source: 'erp_ui' | 'api'
        scope: ListingScope
        batchIdempotencyKey?: string | null
    }
) {
    const dateFromReportId = opts.reportId.split('_')[0] || getNepalDateStr()
    const results: any[] = []
    let seoQueueCache: Record<string, SeoQueueItem> | null = null

    for (let i = 0; i < opts.rows.length; i++) {
        const row = opts.rows[i]
        const rowIdem =
            row.idempotency_key ||
            (opts.batchIdempotencyKey ? `${opts.batchIdempotencyKey}:row:${i}:${row.seller_sku}` : null)

        const storeRec = await resolveStoreRecord(supabase, row.store_id || row.store || '')
        const storeId = storeRec?.id || row.store_id || ''
        const storeName = storeRec?.seller_account || row.store || 'Unknown'

        if (opts.scope.restricted && storeId && !opts.scope.allowedStoreIds.includes(storeId)) {
            results.push({
                seller_sku: row.seller_sku,
                store: storeName,
                action: row.action,
                success: false,
                error: 'You do not have permission for this seller account',
            })
            continue
        }

        try {
            if (row.action === 'price_update') {
                if (!storeId) throw new Error('Valid store_id or store name is required')
                if (!row.approved_price || Number(row.approved_price) <= 0) {
                    throw new Error('approved_price must be a positive number')
                }
                const res = await updateAndVerifyDarazPrice({
                    storeId,
                    storeName,
                    sellerSku: row.seller_sku,
                    approvedPrice: Number(row.approved_price),
                    campaignPrice: row.campaign_price !== undefined ? row.campaign_price : undefined,
                    mCampaignPrice: row.m_campaign_price !== undefined ? row.m_campaign_price : undefined,
                    productId: row.product_id || null,
                    slot: row.slot || null,
                    actorId: opts.actorId,
                    actorName: opts.actorName,
                    source: opts.source,
                    idempotencyKey: rowIdem,
                    reportId: opts.reportId,
                })
                results.push({
                    seller_sku: row.seller_sku,
                    store: storeName,
                    action: row.action,
                    ...res,
                })
            } else if (row.action === 'restock') {
                if (!storeId) throw new Error('Valid store_id or store name is required')
                if (row.restock_qty === undefined || row.restock_qty === null || Number(row.restock_qty) < 0) {
                    throw new Error('restock_qty must be a non-negative integer')
                }
                const res = await updateAndVerifyDarazStock({
                    storeId,
                    storeName,
                    sellerSku: row.seller_sku,
                    quantity: Number(row.restock_qty),
                    productId: row.product_id || null,
                    actorId: opts.actorId,
                    actorName: opts.actorName,
                    source: opts.source,
                    idempotencyKey: rowIdem,
                    reportId: opts.reportId,
                })
                results.push({
                    seller_sku: row.seller_sku,
                    store: storeName,
                    action: row.action,
                    ...res,
                })
            } else if (row.action === 'seo_fix') {
                if (!seoQueueCache) seoQueueCache = await getSeoQueueMap(supabase)
                let listing: any = null
                if (row.listing_id) {
                    const { data } = await supabase
                        .from('daraz_listings')
                        .select('*')
                        .eq('id', row.listing_id)
                        .maybeSingle()
                    listing = data
                } else if (storeId && row.seller_sku) {
                    const { data } = await supabase
                        .from('daraz_listings')
                        .select('*')
                        .eq('store_id', storeId)
                        .ilike('seller_sku', row.seller_sku)
                        .maybeSingle()
                    listing = data
                }
                if (!listing) throw new Error('Daraz listing not found for SEO queue')

                seoQueueCache[listing.id] = {
                    listing_id: listing.id,
                    product_id: listing.product_id,
                    seller_sku: listing.seller_sku,
                    store_id: listing.store_id,
                    store_name: listing.seller_account || storeName,
                    daraz_item_id: listing.daraz_item_id || null,
                    current_title: listing.title || null,
                    current_description: listing.description || null,
                    current_highlights: listing.highlights || null,
                    issues: Array.isArray(listing.content_missing) ? listing.content_missing : [],
                    status: 'queued_for_muse',
                    requested_at: new Date().toISOString(),
                    requested_by: opts.actorName,
                }
                await saveSeoQueueMap(supabase, seoQueueCache)
                const audit = await appendDailyAuditEntry(supabase, {
                    actor_id: opts.actorId,
                    actor_name: opts.actorName,
                    source: opts.source,
                    action: 'seo_fix_queued',
                    store_id: listing.store_id,
                    store_name: listing.seller_account || storeName,
                    seller_sku: listing.seller_sku,
                    product_id: listing.product_id,
                    listing_id: listing.id,
                    after: { seo_status: 'queued_for_muse' },
                    success: true,
                    report_id: opts.reportId,
                })
                results.push({
                    seller_sku: listing.seller_sku,
                    store: listing.seller_account || storeName,
                    listing_id: listing.id,
                    action: row.action,
                    success: true,
                    seo_status: 'queued_for_muse',
                    audit_id: audit.id,
                })
            } else if (row.action === 'seo_approve_push') {
                // ONLY allowed when initiated explicitly from ERP UI after Devid reviews preview
                if (opts.source !== 'erp_ui') {
                    throw new Error('SEO push requires explicit human approval inside the ERP report UI.')
                }
                if (!row.listing_id) throw new Error('listing_id is required to approve and push SEO')
                if (!seoQueueCache) seoQueueCache = await getSeoQueueMap(supabase)

                const { data: listing } = await supabase
                    .from('daraz_listings')
                    .select('*')
                    .eq('id', row.listing_id)
                    .maybeSingle()
                if (!listing) throw new Error('Daraz listing not found')

                const queueEntry = seoQueueCache[row.listing_id]
                const pickText = (...vals: Array<string | null | undefined>) => {
                    for (const v of vals) {
                        if (typeof v === 'string' && v.trim().length > 0) return v.trim()
                    }
                    return ''
                }
                const normalizeHl = (val: string | string[] | null | undefined): string => {
                    if (Array.isArray(val)) return val.map((x) => String(x || '').trim()).filter(Boolean).join('\n')
                    return typeof val === 'string' ? val.trim() : ''
                }

                const titleToPush = pickText(
                    row.title,
                    queueEntry?.preview_title,
                    listing.draft_title,
                    listing.title
                )
                const descToPush = pickText(
                    row.description,
                    queueEntry?.preview_description,
                    listing.draft_description,
                    listing.description
                )
                const hlToPush = pickText(
                    normalizeHl(row.highlights),
                    normalizeHl(queueEntry?.preview_highlights),
                    listing.draft_highlights,
                    listing.highlights
                )

                if (!titleToPush) {
                    throw new Error('Title is required to push to Daraz')
                }
                if (!descToPush) {
                    throw new Error('Description is required to push to Daraz')
                }

                let pushRes: any
                try {
                    // Save edits to draft first, then push Title, Description & Highlights via Daraz API
                    await saveListingDraft(
                        opts.scope,
                        row.listing_id,
                        {
                            title: titleToPush,
                            description: descToPush,
                            highlights: hlToPush || undefined,
                        },
                        'ui'
                    )
                    pushRes = await pushListing(
                        opts.scope,
                        row.listing_id,
                        {
                            title: titleToPush,
                            description: descToPush,
                            highlights: hlToPush || undefined,
                            attributes:
                                row.attributes && typeof row.attributes === 'object'
                                    ? row.attributes
                                    : undefined,
                        },
                        'ui'
                    )
                } catch (pushErr: any) {
                    const errMsg = pushErr?.message || 'Daraz SEO push failed'
                    await appendDailyAuditEntry(supabase, {
                        actor_id: opts.actorId,
                        actor_name: opts.actorName,
                        source: 'erp_ui',
                        action: 'seo_push',
                        store_id: listing.store_id,
                        store_name: listing.seller_account || storeName,
                        seller_sku: listing.seller_sku,
                        product_id: listing.product_id,
                        listing_id: listing.id,
                        before: { title: listing.title },
                        after: { title: titleToPush },
                        verified: false,
                        success: false,
                        error: errMsg,
                        report_id: opts.reportId,
                    })
                    throw new Error(errMsg)
                }

                const pushedAt = new Date().toISOString()
                seoQueueCache[row.listing_id] = {
                    ...(seoQueueCache[row.listing_id] || {
                        listing_id: row.listing_id,
                        seller_sku: listing.seller_sku,
                        store_id: listing.store_id,
                        store_name: listing.seller_account || storeName,
                        requested_at: pushedAt,
                        requested_by: opts.actorName,
                    }),
                    status: 'pushed',
                    preview_title: titleToPush,
                    preview_description: descToPush,
                    preview_highlights: hlToPush ? hlToPush.split(/\r?\n/).filter(Boolean) : [],
                    pushed_at: pushedAt,
                    pushed_by: opts.actorName,
                }
                await saveSeoQueueMap(supabase, seoQueueCache)

                const audit = await appendDailyAuditEntry(supabase, {
                    actor_id: opts.actorId,
                    actor_name: opts.actorName,
                    source: 'erp_ui',
                    action: 'seo_push',
                    store_id: listing.store_id,
                    store_name: listing.seller_account || storeName,
                    seller_sku: listing.seller_sku,
                    product_id: listing.product_id,
                    listing_id: listing.id,
                    before: { title: listing.title },
                    after: {
                        title: titleToPush,
                        highlights_updated: Boolean(hlToPush),
                        description_length: descToPush.length,
                        pushed_at: pushedAt,
                    },
                    verified: true,
                    verification_note: 'Title, Description & Highlights pushed to Daraz',
                    success: true,
                    report_id: opts.reportId,
                })

                results.push({
                    seller_sku: listing.seller_sku,
                    store_id: listing.store_id,
                    store: listing.seller_account || storeName,
                    listing_id: listing.id,
                    action: row.action,
                    success: true,
                    verified: true,
                    verification_note: 'Title, Description & Highlights pushed to Daraz',
                    push_result: pushRes,
                    audit_id: audit.id,
                })
            } else if (row.action === 'create_inventory') {
                if (!storeId) throw new Error('store_id or store name is required')
                const { data: unmatchedRow } = await supabase
                    .from('daraz_unmatched_skus')
                    .select('*')
                    .eq('store_id', storeId)
                    .ilike('seller_sku', row.seller_sku)
                    .maybeSingle()

                const prodName = (row.title || unmatchedRow?.title || row.seller_sku).trim()
                const { data: newProd, error: insErr } = await supabase
                    .from('products')
                    .insert({
                        product_name: prodName,
                        image_url: unmatchedRow?.image_url || null,
                        seller_sku1: row.seller_sku,
                        seller_account1: storeName,
                        is_deleted: false,
                    })
                    .select('id, product_name')
                    .single()
                if (insErr) throw new Error(insErr.message)

                await supabase
                    .from('daraz_unmatched_skus')
                    .delete()
                    .eq('store_id', storeId)
                    .ilike('seller_sku', row.seller_sku)

                await revalidateDarazAvgPricesCache()
                const audit = await appendDailyAuditEntry(supabase, {
                    actor_id: opts.actorId,
                    actor_name: opts.actorName,
                    source: opts.source,
                    action: 'create_inventory',
                    store_id: storeId,
                    store_name: storeName,
                    seller_sku: row.seller_sku,
                    product_id: newProd?.id,
                    after: { product_id: newProd?.id, product_name: prodName, seller_sku1: row.seller_sku },
                    success: true,
                    report_id: opts.reportId,
                })
                results.push({
                    seller_sku: row.seller_sku,
                    store: storeName,
                    action: row.action,
                    success: true,
                    product_id: newProd?.id,
                    audit_id: audit.id,
                })
            } else if (row.action === 'link_sku') {
                if (!storeId) throw new Error('store_id or store name is required')
                const targetPid = (row.target_product_id || row.product_id || '').trim()
                if (!targetPid) throw new Error('target_product_id is required for link_sku')

                const { data: prod, error: prodErr } = await supabase
                    .from('products')
                    .select('id, product_name, seller_sku1, seller_sku2, seller_sku3, seller_sku4, seller_account1, seller_account2, seller_account3, seller_account4')
                    .eq('id', targetPid)
                    .maybeSingle()
                if (prodErr || !prod) throw new Error('Target ERP inventory product not found')

                let freeSlot: number | null = null
                for (let s = 1; s <= 4; s++) {
                    const existingSku = String((prod as any)[`seller_sku${s}`] || '').trim()
                    if (!existingSku) {
                        freeSlot = s
                        break
                    }
                    if (existingSku.toLowerCase() === row.seller_sku.trim().toLowerCase()) {
                        freeSlot = s
                        break
                    }
                }
                if (!freeSlot) throw new Error('All 4 Seller SKU slots on this ERP product are already filled')

                const { error: updErr } = await supabase
                    .from('products')
                    .update({
                        [`seller_sku${freeSlot}`]: row.seller_sku,
                        [`seller_account${freeSlot}`]: storeName,
                    })
                    .eq('id', prod.id)
                if (updErr) throw new Error(updErr.message)

                await supabase
                    .from('daraz_unmatched_skus')
                    .delete()
                    .eq('store_id', storeId)
                    .ilike('seller_sku', row.seller_sku)

                await revalidateDarazAvgPricesCache()
                const audit = await appendDailyAuditEntry(supabase, {
                    actor_id: opts.actorId,
                    actor_name: opts.actorName,
                    source: opts.source,
                    action: 'link_sku',
                    store_id: storeId,
                    store_name: storeName,
                    seller_sku: row.seller_sku,
                    product_id: prod.id,
                    after: { slot: freeSlot, product_name: prod.product_name },
                    success: true,
                    report_id: opts.reportId,
                })
                results.push({
                    seller_sku: row.seller_sku,
                    store: storeName,
                    action: row.action,
                    success: true,
                    product_id: prod.id,
                    slot: freeSlot,
                    audit_id: audit.id,
                })
            } else if (row.action === 'ignore') {
                const sectionPrefix = row.section || 'price_variance'
                await addIgnoredKey(supabase, dateFromReportId, `${sectionPrefix}|${storeId}|${row.seller_sku.toLowerCase()}`)
                await appendDailyAuditEntry(supabase, {
                    actor_id: opts.actorId,
                    actor_name: opts.actorName,
                    source: opts.source,
                    action: 'ignore',
                    store_id: storeId,
                    store_name: storeName,
                    seller_sku: row.seller_sku,
                    product_id: row.product_id,
                    after: { ignored_section: sectionPrefix },
                    success: true,
                    report_id: opts.reportId,
                })
                results.push({
                    seller_sku: row.seller_sku,
                    store: storeName,
                    action: row.action,
                    success: true,
                })
            } else {
                throw new Error(`Unsupported action "${String(row.action)}"`)
            }
        } catch (err: any) {
            results.push({
                seller_sku: row.seller_sku,
                store_id: storeId || undefined,
                store: storeName,
                listing_id: row.listing_id,
                action: row.action,
                success: false,
                error: err?.message || 'Action failed',
            })
        }
    }

    const succeeded = results.filter((r) => r.success).length
    const failed = results.length - succeeded

    return {
        report_id: opts.reportId,
        total: results.length,
        succeeded,
        failed,
        results,
    }
}
