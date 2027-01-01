import { enrichStoresWithSyncModes } from '@/lib/daraz/store-sync-config'
import { callTelegramApi, getTelegramBotSettings } from '@/lib/daraz/telegram-bot-service'

// ── Types ────────────────────────────────────────────────────────────────────

export interface StoreOrderSummary {
    store_id: string | null
    store_name: string
    orders: number
    sales: number
    returned_orders: number
    returned_amount: number
}

export interface StoreListingSummary {
    store_name: string
    count: number
}

export interface StoreDeliveredSummary {
    store_name: string
    delivered_qty: number
    delivered_revenue: number
    delivered_profit: number
    synced_count: number
    unsynced_count: number
}

export interface DailyBusinessSummaryRow {
    summary_date: string // YYYY-MM-DD (Nepal Time Asia/Kathmandu)
    is_finalized: boolean
    finalized_at: string | null
    // 1. Daraz Orders
    total_daraz_orders: number
    total_daraz_sales: number
    total_returned_orders: number
    total_returned_amount: number
    store_orders_breakdown: StoreOrderSummary[]
    // 2. New Product Listings
    total_new_listings: number
    unique_new_products: number
    store_listings_breakdown: StoreListingSummary[]
    // 3. Purchases
    buy_purchase_amount: number
    buy_purchase_count: number
    sell_purchase_amount: number
    sell_purchase_count: number
    total_purchase_amount: number
    // 4. Delivered & Profit
    total_delivered_qty: number
    total_delivered_revenue: number
    total_delivered_cost: number
    total_delivered_fees: number
    total_delivered_profit: number
    delivered_synced_count: number
    delivered_unsynced_count: number
    store_delivered_breakdown: StoreDeliveredSummary[]
    // Telegram audit
    telegram_sent_at: string | null
    telegram_message_id: string | null
    // Meta
    computed_at: string
}

export interface MetricDelta {
    current: number
    previous: number
    diff: number
    percent: number | null // null when previous === 0 and current === 0, or 100 when previous === 0 and current > 0
}

export interface PeriodComparisonBlock {
    label: string
    start_date: string
    end_date: string
    days: number
    orders: MetricDelta
    sales: MetricDelta
    returned_orders: MetricDelta
    new_listings: MetricDelta
    buy_purchase: MetricDelta
    sell_purchase: MetricDelta
    total_purchase: MetricDelta
    delivered_qty: MetricDelta
    delivered_profit: MetricDelta
}

export interface DailySummaryDashboardPayload {
    range: {
        preset: string
        start_date: string
        end_date: string
        days: number
        includes_today: boolean
        is_today_only: boolean
        nepal_today: string
        nepal_now_label: string
    }
    totals: DailyBusinessSummaryRow
    daily_series: DailyBusinessSummaryRow[]
    vs_previous: PeriodComparisonBlock
    vs_7day_avg: PeriodComparisonBlock | null
    telegram_preview: string
    telegram_status: {
        configured: boolean
        group_ids: string[]
        last_sent_at: string | null
        last_message_id: string | null
    }
}

// ── Nepal Time Helpers (Asia/Kathmandu = UTC+05:45) ──────────────────────────

const NEPAL_TZ = 'Asia/Kathmandu'
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function round2(n: number): number {
    return Math.round((Number(n) || 0) * 100) / 100
}

export function getNepalTodayStr(now = new Date()): string {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: NEPAL_TZ,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(now)
}

export function formatNepalClock12h(now = new Date()): string {
    try {
        return new Intl.DateTimeFormat('en-US', {
            timeZone: NEPAL_TZ,
            hour: '2-digit',
            minute: '2-digit',
            hour12: true,
        }).format(now)
    } catch {
        return '11:59 PM'
    }
}

export function formatHumanDateNpt(ymd: string): string {
    if (!ISO_DATE_RE.test(ymd)) return ymd
    const [y, m, d] = ymd.split('-').map(Number)
    const dt = new Date(Date.UTC(y, m - 1, d, 6, 0, 0))
    const dayStr = String(d).padStart(2, '0')
    const monthStr = new Intl.DateTimeFormat('en-US', {
        month: 'long',
        timeZone: 'UTC',
    }).format(dt)
    return `${dayStr} ${monthStr} ${y}`
}

export function utcIsoToNepalDateStr(iso?: string | null): string | null {
    if (!iso) return null
    const s = String(iso).trim()
    if (ISO_DATE_RE.test(s)) return s
    const dt = new Date(s)
    if (isNaN(dt.getTime())) return null
    return getNepalTodayStr(dt)
}

export function nepalRangeToUtcBounds(startDate: string, endDate: string): {
    startUtc: string
    endUtc: string
} {
    const startUtc = new Date(`${startDate}T00:00:00+05:45`).toISOString()
    const endUtc = new Date(`${endDate}T23:59:59.999+05:45`).toISOString()
    return { startUtc, endUtc }
}

export function addDaysYmd(ymd: string, deltaDays: number): string {
    const [y, m, d] = ymd.split('-').map(Number)
    const dt = new Date(Date.UTC(y, m - 1, d + deltaDays))
    return dt.toISOString().slice(0, 10)
}

export function enumerateDatesYmd(startDate: string, endDate: string, maxDays = 93): string[] {
    if (!ISO_DATE_RE.test(startDate) || !ISO_DATE_RE.test(endDate) || startDate > endDate) {
        return []
    }
    const out: string[] = []
    let cur = startDate
    while (cur <= endDate && out.length < maxDays) {
        out.push(cur)
        cur = addDaysYmd(cur, 1)
    }
    return out
}

export function resolveDateRangePreset(params: {
    preset?: string | null
    start?: string | null
    end?: string | null
}): { preset: string; startDate: string; endDate: string } {
    const today = getNepalTodayStr()
    const presetRaw = (params.preset || '').trim().toLowerCase()
    const startParam = (params.start || '').trim()
    const endParam = (params.end || '').trim()

    if (presetRaw === 'custom' && ISO_DATE_RE.test(startParam) && ISO_DATE_RE.test(endParam)) {
        const s = startParam <= endParam ? startParam : endParam
        const e = startParam <= endParam ? endParam : startParam
        return { preset: 'custom', startDate: s, endDate: e }
    }
    if (presetRaw === 'yesterday') {
        const y = addDaysYmd(today, -1)
        return { preset: 'yesterday', startDate: y, endDate: y }
    }
    if (presetRaw === 'last7' || presetRaw === '7d' || presetRaw === 'last_7_days') {
        return { preset: 'last7', startDate: addDaysYmd(today, -6), endDate: today }
    }
    if (presetRaw === 'last30' || presetRaw === '30d' || presetRaw === 'last_30_days') {
        return { preset: 'last30', startDate: addDaysYmd(today, -29), endDate: today }
    }
    if (ISO_DATE_RE.test(startParam) && ISO_DATE_RE.test(endParam)) {
        const s = startParam <= endParam ? startParam : endParam
        const e = startParam <= endParam ? endParam : startParam
        const preset = s === today && e === today ? 'today' : s === addDaysYmd(today, -1) && e === addDaysYmd(today, -1) ? 'yesterday' : 'custom'
        return { preset, startDate: s, endDate: e }
    }
    return { preset: 'today', startDate: today, endDate: today }
}

// ── Seller Voucher Extractor (matches Profit Tracker report-actions.ts) ──────

function extractSellerVoucher(itemsDetail: any): number {
    if (!itemsDetail) return 0
    try {
        const parsed = typeof itemsDetail === 'string' ? JSON.parse(itemsDetail) : itemsDetail
        const list = Array.isArray(parsed) ? parsed : [parsed]
        let voucherSum = 0
        for (const item of list) {
            if (!item || typeof item !== 'object') continue
            const v = parseFloat(String(item.voucher_seller ?? item.VoucherSeller ?? item.seller_voucher ?? 0))
            if (!isNaN(v) && v > 0) voucherSum += v
        }
        return round2(voucherSum)
    } catch {
        return 0
    }
}

function makeEmptyDayRow(dateStr: string): DailyBusinessSummaryRow {
    return {
        summary_date: dateStr,
        is_finalized: false,
        finalized_at: null,
        total_daraz_orders: 0,
        total_daraz_sales: 0,
        total_returned_orders: 0,
        total_returned_amount: 0,
        store_orders_breakdown: [],
        total_new_listings: 0,
        unique_new_products: 0,
        store_listings_breakdown: [],
        buy_purchase_amount: 0,
        buy_purchase_count: 0,
        sell_purchase_amount: 0,
        sell_purchase_count: 0,
        total_purchase_amount: 0,
        total_delivered_qty: 0,
        total_delivered_revenue: 0,
        total_delivered_cost: 0,
        total_delivered_fees: 0,
        total_delivered_profit: 0,
        delivered_synced_count: 0,
        delivered_unsynced_count: 0,
        store_delivered_breakdown: [],
        telegram_sent_at: null,
        telegram_message_id: null,
        computed_at: new Date().toISOString(),
    }
}

function normalizeDbRow(raw: any): DailyBusinessSummaryRow {
    return {
        summary_date: String(raw.summary_date || '').slice(0, 10),
        is_finalized: Boolean(raw.is_finalized),
        finalized_at: raw.finalized_at || null,
        total_daraz_orders: Number(raw.total_daraz_orders || 0),
        total_daraz_sales: round2(Number(raw.total_daraz_sales || 0)),
        total_returned_orders: Number(raw.total_returned_orders || 0),
        total_returned_amount: round2(Number(raw.total_returned_amount || 0)),
        store_orders_breakdown: Array.isArray(raw.store_orders_breakdown) ? raw.store_orders_breakdown : [],
        total_new_listings: Number(raw.total_new_listings || 0),
        unique_new_products: Number(raw.unique_new_products || 0),
        store_listings_breakdown: Array.isArray(raw.store_listings_breakdown) ? raw.store_listings_breakdown : [],
        buy_purchase_amount: round2(Number(raw.buy_purchase_amount || 0)),
        buy_purchase_count: Number(raw.buy_purchase_count || 0),
        sell_purchase_amount: round2(Number(raw.sell_purchase_amount || 0)),
        sell_purchase_count: Number(raw.sell_purchase_count || 0),
        total_purchase_amount: round2(Number(raw.total_purchase_amount || 0)),
        total_delivered_qty: Number(raw.total_delivered_qty || 0),
        total_delivered_revenue: round2(Number(raw.total_delivered_revenue || 0)),
        total_delivered_cost: round2(Number(raw.total_delivered_cost || 0)),
        total_delivered_fees: round2(Number(raw.total_delivered_fees || 0)),
        total_delivered_profit: round2(Number(raw.total_delivered_profit || 0)),
        delivered_synced_count: Number(raw.delivered_synced_count || 0),
        delivered_unsynced_count: Number(raw.delivered_unsynced_count || 0),
        store_delivered_breakdown: Array.isArray(raw.store_delivered_breakdown) ? raw.store_delivered_breakdown : [],
        telegram_sent_at: raw.telegram_sent_at || null,
        telegram_message_id: raw.telegram_message_id || null,
        computed_at: raw.computed_at || raw.updated_at || new Date().toISOString(),
    }
}

// ── Live Computation Engine for a Date Range (Nepal Time) ────────────────────

const RETURNED_STATUSES = [
    'Customer Return',
    'Customer Returned',
    'Returned Delivered',
    'Customer Return Delivered',
]

const CANCELLED_STATUSES = new Set(['cancel', 'cancelled', 'canceled'])

async function fetchPaginated<T>(
    buildQuery: (from: number, to: number) => Promise<{ data: T[] | null; error: any }>,
    pageSize = 1000,
    maxPages = 20
): Promise<T[]> {
    const out: T[] = []
    for (let page = 0; page < maxPages; page++) {
        const from = page * pageSize
        const to = from + pageSize - 1
        const { data, error } = await buildQuery(from, to)
        if (error) {
            console.warn('[DailySummary] Paginated query warning:', error.message)
            break
        }
        if (!data || data.length === 0) break
        out.push(...data)
        if (data.length < pageSize) break
    }
    return out
}

/**
 * Computes fresh per-day business summaries across [startDate, endDate] in Nepal Time (Asia/Kathmandu)
 * from live source tables in parallel batches (avoids slow views / RPC timeouts).
 */
export async function computeLiveDailySummariesForRange(
    supabase: any,
    startDate: string,
    endDate: string
): Promise<Map<string, DailyBusinessSummaryRow>> {
    const dates = enumerateDatesYmd(startDate, endDate)
    const dayMap = new Map<string, DailyBusinessSummaryRow>()
    if (dates.length === 0) return dayMap

    const dateSet = new Set(dates)
    for (const d of dates) {
        dayMap.set(d, makeEmptyDayRow(d))
    }

    const { startUtc, endUtc } = nepalRangeToUtcBounds(startDate, endDate)
    const nowIso = new Date().toISOString()

    // Per-day nested accumulators
    const storeOrderAcc = new Map<string, Map<string, StoreOrderSummary>>()
    const storeListingAcc = new Map<string, Map<string, number>>()
    const storeDeliveredAcc = new Map<string, Map<string, StoreDeliveredSummary>>()

    const getStoreOrderEntry = (dateStr: string, storeName: string, storeId: string | null) => {
        if (!storeOrderAcc.has(dateStr)) storeOrderAcc.set(dateStr, new Map())
        const m = storeOrderAcc.get(dateStr)!
        if (!m.has(storeName)) {
            m.set(storeName, {
                store_id: storeId,
                store_name: storeName,
                orders: 0,
                sales: 0,
                returned_orders: 0,
                returned_amount: 0,
            })
        }
        return m.get(storeName)!
    }

    const getStoreDeliveredEntry = (dateStr: string, storeName: string) => {
        if (!storeDeliveredAcc.has(dateStr)) storeDeliveredAcc.set(dateStr, new Map())
        const m = storeDeliveredAcc.get(dateStr)!
        if (!m.has(storeName)) {
            m.set(storeName, {
                store_name: storeName,
                delivered_qty: 0,
                delivered_revenue: 0,
                delivered_profit: 0,
                synced_count: 0,
                unsynced_count: 0,
            })
        }
        return m.get(storeName)!
    }

    // 1. Load stores & disabled order-sync accounts
    const storesRes = await supabase
        .from('online_stores')
        .select('id, seller_account, is_active')
    const enrichedStores = await enrichStoresWithSyncModes((storesRes.data || []) as any[], supabase)

    const storeNameById = new Map<string, string>()
    const disabledSet = new Set<string>()
    for (const s of enrichedStores) {
        const name = String(s.seller_account || 'Unknown Store')
        storeNameById.set(String(s.id), name)
        if (s.order_sync_enabled === false) {
            disabledSet.add(name.trim().toLowerCase())
        }
    }
    const isStoreDisabled = (name: string) => disabledSet.has(name.trim().toLowerCase())

    // 2. Fetch all 4 business pillars in parallel!
    const [
        shippedOrders,
        returnedByRetDel,
        returnedByUpdated,
        pushedProducts,
        pushedDrafts,
        purchases,
        deliveredByDaraz,
        deliveredByFallback,
    ] = await Promise.all([
        // B1. Shipped Daraz Orders (shipped_at inside Nepal date range)
        fetchPaginated<any>((from, to) =>
            supabase
                .from('daraz_orders')
                .select('id, store_id, order_status, shipped_at, price')
                .or('deleted.is.null,deleted.eq.false')
                .gte('shipped_at', startUtc)
                .lte('shipped_at', endUtc)
                .order('shipped_at', { ascending: false })
                .range(from, to)
        ),

        // B2a. Returned Orders via returned_delivered_at
        fetchPaginated<any>((from, to) =>
            supabase
                .from('daraz_orders')
                .select('id, store_id, order_status, price, returned_delivered_at, customer_return_delivered_at, customer_returned_at, customer_return_at, updated_at')
                .or('deleted.is.null,deleted.eq.false')
                .in('order_status', RETURNED_STATUSES)
                .gte('returned_delivered_at', startUtc)
                .lte('returned_delivered_at', endUtc)
                .range(from, to)
        ),

        // B2b. Returned Orders via updated_at (catches Customer Return / Customer Return Delivered / legacy rows)
        fetchPaginated<any>((from, to) =>
            supabase
                .from('daraz_orders')
                .select('id, store_id, order_status, price, returned_delivered_at, customer_return_delivered_at, customer_returned_at, customer_return_at, updated_at')
                .or('deleted.is.null,deleted.eq.false')
                .in('order_status', RETURNED_STATUSES)
                .gte('updated_at', startUtc)
                .lte('updated_at', endUtc)
                .range(from, to)
        ),

        // C1. New Product Listings pushed via products.pushed_at
        fetchPaginated<any>((from, to) =>
            supabase
                .from('products')
                .select('id, product_name, pushed_at, seller_account1, seller_account2, seller_account3, seller_account4')
                .eq('is_deleted', false)
                .gte('pushed_at', startUtc)
                .lte('pushed_at', endUtc)
                .range(from, to)
        ),

        // C2. Any pushed drafts still in daraz_draft_listings (deduped against products)
        fetchPaginated<any>((from, to) =>
            supabase
                .from('daraz_draft_listings')
                .select('id, title, raw_name, target_stores, updated_at, attributes')
                .eq('status', 'pushed')
                .gte('updated_at', startUtc)
                .lte('updated_at', endUtc)
                .range(from, to)
        ),

        // D. Purchases (Buy vs Sell) by Nepal purchase_date
        fetchPaginated<any>((from, to) =>
            supabase
                .from('purchases')
                .select('purchase_date, purchase_type, total_amount')
                .gte('purchase_date', startDate)
                .lte('purchase_date', endDate)
                .order('purchase_date', { ascending: false })
                .range(from, to)
        ),

        // E1. Delivered orders via delivered_by_daraz
        fetchPaginated<any>((from, to) =>
            supabase
                .from('daraz_orders')
                .select('id, store_id, order_number, order_status, delivered_by_daraz, delivered_at, daraz_fees, price, items_detail')
                .eq('order_status', 'Delivered')
                .or('deleted.is.null,deleted.eq.false')
                .gte('delivered_by_daraz', startUtc)
                .lte('delivered_by_daraz', endUtc)
                .order('delivered_by_daraz', { ascending: false })
                .range(from, to)
        ),

        // E2. Delivered orders fallback when delivered_by_daraz is null
        fetchPaginated<any>((from, to) =>
            supabase
                .from('daraz_orders')
                .select('id, store_id, order_number, order_status, delivered_by_daraz, delivered_at, daraz_fees, price, items_detail')
                .eq('order_status', 'Delivered')
                .or('deleted.is.null,deleted.eq.false')
                .is('delivered_by_daraz', null)
                .gte('delivered_at', startUtc)
                .lte('delivered_at', endUtc)
                .order('delivered_at', { ascending: false })
                .range(from, to)
        ),
    ])

    // ── Process 1A: Shipped Sales Orders ──
    for (const order of shippedOrders) {
        const statusLower = String(order.order_status || '').trim().toLowerCase()
        if (CANCELLED_STATUSES.has(statusLower)) continue
        const storeName = storeNameById.get(String(order.store_id || '')) || 'Unknown Store'
        if (isStoreDisabled(storeName)) continue

        const dStr = utcIsoToNepalDateStr(order.shipped_at)
        if (!dStr || !dateSet.has(dStr)) continue

        const price = round2(parseFloat(String(order.price || 0)) || 0)
        const entry = getStoreOrderEntry(dStr, storeName, order.store_id ? String(order.store_id) : null)
        entry.orders += 1
        entry.sales = round2(entry.sales + price)

        const day = dayMap.get(dStr)!
        day.total_daraz_orders += 1
        day.total_daraz_sales = round2(day.total_daraz_sales + price)
    }

    // ── Process 1B: Returned Orders (NOT added to sales orders) ──
    const returnedById = new Map<string, any>()
    for (const r of [...returnedByRetDel, ...returnedByUpdated]) {
        if (r?.id) returnedById.set(String(r.id), r)
    }
    for (const order of returnedById.values()) {
        const storeName = storeNameById.get(String(order.store_id || '')) || 'Unknown Store'
        if (isStoreDisabled(storeName)) continue

        const eventTs =
            order.returned_delivered_at ||
            order.customer_return_delivered_at ||
            order.customer_returned_at ||
            order.customer_return_at ||
            order.updated_at
        const dStr = utcIsoToNepalDateStr(eventTs)
        if (!dStr || !dateSet.has(dStr)) continue

        const price = round2(parseFloat(String(order.price || 0)) || 0)
        const entry = getStoreOrderEntry(dStr, storeName, order.store_id ? String(order.store_id) : null)
        entry.returned_orders += 1
        entry.returned_amount = round2(entry.returned_amount + price)

        const day = dayMap.get(dStr)!
        day.total_returned_orders += 1
        day.total_returned_amount = round2(day.total_returned_amount + price)
    }

    // ── Process 2: New Product Listings (Pushed / Published) ──
    const seenProductNamesPerDay = new Set<string>()
    for (const prod of pushedProducts) {
        const dStr = utcIsoToNepalDateStr(prod.pushed_at)
        if (!dStr || !dateSet.has(dStr)) continue

        const prodTitleKey = `${dStr}|${String(prod.product_name || '').trim().toLowerCase()}`
        seenProductNamesPerDay.add(prodTitleKey)

        const accounts = Array.from(
            new Set(
                [prod.seller_account1, prod.seller_account2, prod.seller_account3, prod.seller_account4]
                    .map((a) => String(a || '').trim())
                    .filter(Boolean)
            )
        )
        const effectiveStores = accounts.length > 0 ? accounts : ['Unassigned']
        if (!storeListingAcc.has(dStr)) storeListingAcc.set(dStr, new Map())
        const m = storeListingAcc.get(dStr)!

        for (const st of effectiveStores) {
            m.set(st, (m.get(st) || 0) + 1)
        }

        const day = dayMap.get(dStr)!
        day.unique_new_products += 1
        day.total_new_listings += effectiveStores.length
    }

    // Include any pushed drafts not already represented by products.pushed_at on that date
    for (const draft of pushedDrafts) {
        const pushTs = draft.attributes?.manual_pushed_at || draft.updated_at
        const dStr = utcIsoToNepalDateStr(pushTs)
        if (!dStr || !dateSet.has(dStr)) continue

        const titleNorm = String(draft.title || draft.raw_name || '').trim().toLowerCase()
        if (titleNorm && seenProductNamesPerDay.has(`${dStr}|${titleNorm}`)) continue

        const manualStores: string[] = Array.isArray(draft.attributes?.manual_pushed_mappings)
            ? draft.attributes.manual_pushed_mappings
                .map((m: any) => String(m?.sellerAccount || '').trim())
                .filter(Boolean)
            : []
        const targetStoreNames: string[] = Array.isArray(draft.target_stores)
            ? draft.target_stores
                .map((sid: string) => storeNameById.get(String(sid)) || '')
                .filter(Boolean)
            : []
        const effectiveStores = Array.from(
            new Set(manualStores.length > 0 ? manualStores : targetStoreNames)
        )
        const finalStores = effectiveStores.length > 0 ? effectiveStores : ['Unassigned']

        if (!storeListingAcc.has(dStr)) storeListingAcc.set(dStr, new Map())
        const m = storeListingAcc.get(dStr)!
        for (const st of finalStores) {
            m.set(st, (m.get(st) || 0) + 1)
        }

        const day = dayMap.get(dStr)!
        day.unique_new_products += 1
        day.total_new_listings += finalStores.length
    }

    // ── Process 3: Purchases (Buy vs Sell) ──
    for (const p of purchases) {
        const dStr = String(p.purchase_date || '').slice(0, 10)
        if (!dStr || !dateSet.has(dStr)) continue
        const amt = round2(Number(p.total_amount || 0))
        if (!Number.isFinite(amt)) continue

        const day = dayMap.get(dStr)!
        const pType = String(p.purchase_type || 'Buy').trim().toLowerCase()
        if (pType === 'sell') {
            day.sell_purchase_amount = round2(day.sell_purchase_amount + amt)
            day.sell_purchase_count += 1
        } else {
            day.buy_purchase_amount = round2(day.buy_purchase_amount + amt)
            day.buy_purchase_count += 1
        }
        day.total_purchase_amount = round2(day.buy_purchase_amount + day.sell_purchase_amount)
    }

    // ── Process 4: Delivered Orders & Exact Profit Tracker Profit ──
    const deliveredById = new Map<string, any>()
    for (const o of [...deliveredByDaraz, ...deliveredByFallback]) {
        if (o?.id) deliveredById.set(String(o.id), o)
    }
    const deliveredOrders = Array.from(deliveredById.values())

    if (deliveredOrders.length > 0) {
        const orderIds = deliveredOrders.map((o) => o.id).filter(Boolean)
        const orderItems: any[] = []
        const chunkSize = 150
        for (let i = 0; i < orderIds.length; i += chunkSize) {
            const chunk = orderIds.slice(i, i + chunkSize)
            const { data: itemsChunk } = await supabase
                .from('daraz_order_items')
                .select(`
                    id,
                    order_id,
                    seller_sku,
                    product_id,
                    seller_account,
                    quantity,
                    amount,
                    total_amount,
                    purchase_cost,
                    product:products(id, est_price)
                `)
                .in('order_id', chunk)
            if (itemsChunk) orderItems.push(...itemsChunk)
        }

        // Lookup products by seller_sku for items without direct product relation
        const missingSkus = Array.from(
            new Set(
                orderItems
                    .filter((it) => !it.product && it.seller_sku)
                    .map((it) => String(it.seller_sku).toLowerCase().trim())
                    .filter(Boolean)
            )
        )
        const skuProductMap = new Map<string, { id: string; est_price: number }>()
        for (let i = 0; i < missingSkus.length; i += 40) {
            const skuChunk = missingSkus.slice(i, i + 40)
            const orFilter = skuChunk
                .map((s) => `seller_sku1.ilike.${s},seller_sku2.ilike.${s},seller_sku3.ilike.${s},seller_sku4.ilike.${s}`)
                .join(',')
            const { data: matchedProds } = await supabase
                .from('products')
                .select('id, est_price, seller_sku1, seller_sku2, seller_sku3, seller_sku4')
                .or(orFilter)
            for (const p of matchedProds || []) {
                for (const sk of [p.seller_sku1, p.seller_sku2, p.seller_sku3, p.seller_sku4]) {
                    if (sk) {
                        skuProductMap.set(String(sk).toLowerCase().trim(), {
                            id: String(p.id),
                            est_price: Number(p.est_price || 0),
                        })
                    }
                }
            }
        }

        // Batch lookup latest purchase cost for any items missing both purchase_cost and est_price
        const missingCostProdIds = new Set<string>()
        for (const it of orderItems) {
            const prod = it.product || (it.seller_sku ? skuProductMap.get(String(it.seller_sku).toLowerCase().trim()) : null)
            const cost = Number(it.purchase_cost || 0) || Number(prod?.est_price || 0)
            const prodUuid = it.product_id || prod?.id
            if (cost <= 0 && prodUuid) missingCostProdIds.add(String(prodUuid))
        }

        const latestPurchaseCostMap = new Map<string, number>()
        const missingProdIdArr = Array.from(missingCostProdIds)
        for (let i = 0; i < missingProdIdArr.length; i += 100) {
            const idChunk = missingProdIdArr.slice(i, i + 100)
            const { data: pRows } = await supabase
                .from('purchases')
                .select('product_id, unit_amount')
                .in('product_id', idChunk)
                .gt('unit_amount', 0)
                .order('purchase_date', { ascending: false })
            for (const pr of pRows || []) {
                const pid = String(pr.product_id)
                if (!latestPurchaseCostMap.has(pid)) {
                    latestPurchaseCostMap.set(pid, Number(pr.unit_amount || 0))
                }
            }
        }

        const itemsByOrder = new Map<string, any[]>()
        for (const it of orderItems) {
            const key = String(it.order_id)
            if (!itemsByOrder.has(key)) itemsByOrder.set(key, [])
            itemsByOrder.get(key)!.push(it)
        }

        for (const order of deliveredOrders) {
            const delTs = order.delivered_by_daraz || order.delivered_at
            const dStr = utcIsoToNepalDateStr(delTs)
            if (!dStr || !dateSet.has(dStr)) continue

            const fetchedItems = itemsByOrder.get(String(order.id)) || []
            const storeName =
                fetchedItems[0]?.seller_account ||
                storeNameById.get(String(order.store_id || '')) ||
                'Unknown Store'
            if (isStoreDisabled(storeName)) continue

            let revenue = fetchedItems.reduce(
                (sum, it) => sum + (Number(it.total_amount) || Number(it.amount) || 0),
                0
            )
            if (revenue === 0 && order.price) {
                revenue = parseFloat(String(order.price)) || 0
            }
            const sellerVoucher = extractSellerVoucher(order.items_detail)
            if (sellerVoucher > 0 && revenue >= sellerVoucher) {
                revenue = round2(revenue - sellerVoucher)
            }

            const totalCost = fetchedItems.reduce((sum, it) => {
                const qty = Number(it.quantity) || 1
                const prod = it.product || (it.seller_sku ? skuProductMap.get(String(it.seller_sku).toLowerCase().trim()) : null)
                const prodUuid = prod?.id || it.product_id
                const unitCost =
                    Number(it.purchase_cost || 0) ||
                    Number(prod?.est_price || 0) ||
                    (prodUuid ? (latestPurchaseCostMap.get(String(prodUuid)) || 0) : 0)
                return sum + qty * unitCost
            }, 0)

            const fees = Number(order.daraz_fees || 0)
            const isSynced = totalCost > 0 && fees > 0
            // Exact Profit Tracker formula: (revenue - totalPurchaseCost - fees) - 30
            const profit = isSynced ? round2(revenue - totalCost - fees - 30) : 0

            const day = dayMap.get(dStr)!
            day.total_delivered_qty += 1
            day.total_delivered_revenue = round2(day.total_delivered_revenue + revenue)
            day.total_delivered_cost = round2(day.total_delivered_cost + totalCost)
            day.total_delivered_fees = round2(day.total_delivered_fees + fees)
            if (isSynced) {
                day.total_delivered_profit = round2(day.total_delivered_profit + profit)
                day.delivered_synced_count += 1
            } else {
                day.delivered_unsynced_count += 1
            }

            const stDel = getStoreDeliveredEntry(dStr, storeName)
            stDel.delivered_qty += 1
            stDel.delivered_revenue = round2(stDel.delivered_revenue + revenue)
            if (isSynced) {
                stDel.delivered_profit = round2(stDel.delivered_profit + profit)
                stDel.synced_count += 1
            } else {
                stDel.unsynced_count += 1
            }
        }
    }

    // ── Finalize per-day breakdowns ──
    for (const dStr of dates) {
        const day = dayMap.get(dStr)!
        day.computed_at = nowIso

        const orderEntries = Array.from(storeOrderAcc.get(dStr)?.values() || []).sort(
            (a, b) => b.orders - a.orders || b.sales - a.sales || a.store_name.localeCompare(b.store_name)
        )
        day.store_orders_breakdown = orderEntries

        const listingEntries: StoreListingSummary[] = Array.from(storeListingAcc.get(dStr)?.entries() || [])
            .map(([store_name, count]) => ({ store_name, count }))
            .sort((a, b) => b.count - a.count || a.store_name.localeCompare(b.store_name))
        day.store_listings_breakdown = listingEntries

        const deliveredEntries = Array.from(storeDeliveredAcc.get(dStr)?.values() || []).sort(
            (a, b) => b.delivered_qty - a.delivered_qty || b.delivered_profit - a.delivered_profit || a.store_name.localeCompare(b.store_name)
        )
        day.store_delivered_breakdown = deliveredEntries
    }

    return dayMap
}

// ── Persistence Layer (`daily_business_summaries`) ───────────────────────────

export async function saveDailySummariesToDb(
    supabase: any,
    rows: DailyBusinessSummaryRow[],
    opts?: { finalizePastDates?: boolean; forceFinalizeAll?: boolean }
): Promise<void> {
    if (!rows.length) return
    const todayNpt = getNepalTodayStr()
    const nowIso = new Date().toISOString()

    // Preserve existing telegram_sent_at & telegram_message_id so re-computations never wipe audit info
    const dateKeys = rows.map((r) => r.summary_date)
    const { data: existingRows } = await supabase
        .from('daily_business_summaries')
        .select('summary_date, telegram_sent_at, telegram_message_id, is_finalized, finalized_at')
        .in('summary_date', dateKeys)

    const existingMap = new Map<string, any>()
    for (const ex of existingRows || []) {
        existingMap.set(String(ex.summary_date).slice(0, 10), ex)
    }

    const payload = rows.map((r) => {
        const ex = existingMap.get(r.summary_date)
        const shouldFinalize =
            Boolean(opts?.forceFinalizeAll) ||
            (Boolean(opts?.finalizePastDates) && r.summary_date < todayNpt) ||
            Boolean(r.is_finalized)
        return {
            summary_date: r.summary_date,
            is_finalized: shouldFinalize,
            finalized_at: shouldFinalize ? (r.finalized_at || ex?.finalized_at || nowIso) : null,
            total_daraz_orders: r.total_daraz_orders,
            total_daraz_sales: round2(r.total_daraz_sales),
            total_returned_orders: r.total_returned_orders,
            total_returned_amount: round2(r.total_returned_amount),
            store_orders_breakdown: r.store_orders_breakdown,
            total_new_listings: r.total_new_listings,
            unique_new_products: r.unique_new_products,
            store_listings_breakdown: r.store_listings_breakdown,
            buy_purchase_amount: round2(r.buy_purchase_amount),
            buy_purchase_count: r.buy_purchase_count,
            sell_purchase_amount: round2(r.sell_purchase_amount),
            sell_purchase_count: r.sell_purchase_count,
            total_purchase_amount: round2(r.total_purchase_amount),
            total_delivered_qty: r.total_delivered_qty,
            total_delivered_revenue: round2(r.total_delivered_revenue),
            total_delivered_cost: round2(r.total_delivered_cost),
            total_delivered_fees: round2(r.total_delivered_fees),
            total_delivered_profit: round2(r.total_delivered_profit),
            delivered_synced_count: r.delivered_synced_count,
            delivered_unsynced_count: r.delivered_unsynced_count,
            store_delivered_breakdown: r.store_delivered_breakdown,
            telegram_sent_at: r.telegram_sent_at || ex?.telegram_sent_at || null,
            telegram_message_id: r.telegram_message_id || ex?.telegram_message_id || null,
            computed_at: nowIso,
            updated_at: nowIso,
        }
    })

    const { error } = await supabase
        .from('daily_business_summaries')
        .upsert(payload, { onConflict: 'summary_date' })
    if (error) {
        console.warn('[DailySummary] Save warning:', error.message)
    }
}

/**
 * Loads finalized summaries from DB for past dates; computes live for Today and any missing past dates
 * (automatically saving/backfilling them to `daily_business_summaries`).
 */
export async function getOrComputeDailySummaries(
    supabase: any,
    startDate: string,
    endDate: string,
    opts?: { forceRefresh?: boolean }
): Promise<DailyBusinessSummaryRow[]> {
    const dates = enumerateDatesYmd(startDate, endDate)
    if (dates.length === 0) return []

    const todayNpt = getNepalTodayStr()
    const { data: storedRows } = await supabase
        .from('daily_business_summaries')
        .select('*')
        .gte('summary_date', startDate)
        .lte('summary_date', endDate)
        .order('summary_date', { ascending: true })

    const storedMap = new Map<string, DailyBusinessSummaryRow>()
    for (const raw of storedRows || []) {
        const norm = normalizeDbRow(raw)
        storedMap.set(norm.summary_date, norm)
    }

    // Decide which dates need live computation:
    // - Always compute Today (and future if any) live so progress updates in real time
    // - Compute past dates if missing, not finalized, or forceRefresh=true
    const datesToCompute = dates.filter((d) => {
        if (opts?.forceRefresh) return true
        if (d >= todayNpt) return true
        const ex = storedMap.get(d)
        if (!ex || !ex.is_finalized) return true
        return false
    })

    if (datesToCompute.length > 0) {
        const minCompute = datesToCompute[0]
        const maxCompute = datesToCompute[datesToCompute.length - 1]
        const computedMap = await computeLiveDailySummariesForRange(supabase, minCompute, maxCompute)

        const toSave: DailyBusinessSummaryRow[] = []
        for (const d of datesToCompute) {
            const fresh = computedMap.get(d) || makeEmptyDayRow(d)
            const prev = storedMap.get(d)
            fresh.telegram_sent_at = prev?.telegram_sent_at || null
            fresh.telegram_message_id = prev?.telegram_message_id || null
            fresh.is_finalized = d < todayNpt
            storedMap.set(d, fresh)
            toSave.push(fresh)
        }

        await saveDailySummariesToDb(supabase, toSave, { finalizePastDates: true })
    }

    return dates.map((d) => storedMap.get(d) || makeEmptyDayRow(d))
}

// ── Aggregation & Period Comparisons ─────────────────────────────────────────

export function aggregateDailyRows(
    rows: DailyBusinessSummaryRow[],
    labelDate: string
): DailyBusinessSummaryRow {
    const agg = makeEmptyDayRow(labelDate)
    if (rows.length === 0) return agg

    const storeOrdersMap = new Map<string, StoreOrderSummary>()
    const storeListingsMap = new Map<string, number>()
    const storeDeliveredMap = new Map<string, StoreDeliveredSummary>()

    agg.is_finalized = rows.every((r) => r.is_finalized)
    agg.computed_at = rows[rows.length - 1].computed_at
    agg.telegram_sent_at = rows[rows.length - 1].telegram_sent_at
    agg.telegram_message_id = rows[rows.length - 1].telegram_message_id

    for (const r of rows) {
        agg.total_daraz_orders += r.total_daraz_orders
        agg.total_daraz_sales = round2(agg.total_daraz_sales + r.total_daraz_sales)
        agg.total_returned_orders += r.total_returned_orders
        agg.total_returned_amount = round2(agg.total_returned_amount + r.total_returned_amount)

        agg.total_new_listings += r.total_new_listings
        agg.unique_new_products += r.unique_new_products

        agg.buy_purchase_amount = round2(agg.buy_purchase_amount + r.buy_purchase_amount)
        agg.buy_purchase_count += r.buy_purchase_count
        agg.sell_purchase_amount = round2(agg.sell_purchase_amount + r.sell_purchase_amount)
        agg.sell_purchase_count += r.sell_purchase_count
        agg.total_purchase_amount = round2(agg.total_purchase_amount + r.total_purchase_amount)

        agg.total_delivered_qty += r.total_delivered_qty
        agg.total_delivered_revenue = round2(agg.total_delivered_revenue + r.total_delivered_revenue)
        agg.total_delivered_cost = round2(agg.total_delivered_cost + r.total_delivered_cost)
        agg.total_delivered_fees = round2(agg.total_delivered_fees + r.total_delivered_fees)
        agg.total_delivered_profit = round2(agg.total_delivered_profit + r.total_delivered_profit)
        agg.delivered_synced_count += r.delivered_synced_count
        agg.delivered_unsynced_count += r.delivered_unsynced_count

        for (const s of r.store_orders_breakdown || []) {
            const ex = storeOrdersMap.get(s.store_name)
            if (!ex) {
                storeOrdersMap.set(s.store_name, { ...s })
            } else {
                ex.orders += s.orders
                ex.sales = round2(ex.sales + s.sales)
                ex.returned_orders += s.returned_orders
                ex.returned_amount = round2(ex.returned_amount + (s.returned_amount || 0))
            }
        }

        for (const l of r.store_listings_breakdown || []) {
            storeListingsMap.set(l.store_name, (storeListingsMap.get(l.store_name) || 0) + l.count)
        }

        for (const d of r.store_delivered_breakdown || []) {
            const ex = storeDeliveredMap.get(d.store_name)
            if (!ex) {
                storeDeliveredMap.set(d.store_name, { ...d })
            } else {
                ex.delivered_qty += d.delivered_qty
                ex.delivered_revenue = round2(ex.delivered_revenue + d.delivered_revenue)
                ex.delivered_profit = round2(ex.delivered_profit + d.delivered_profit)
                ex.synced_count += d.synced_count
                ex.unsynced_count += d.unsynced_count
            }
        }
    }

    agg.store_orders_breakdown = Array.from(storeOrdersMap.values()).sort(
        (a, b) => b.orders - a.orders || b.sales - a.sales || a.store_name.localeCompare(b.store_name)
    )
    agg.store_listings_breakdown = Array.from(storeListingsMap.entries())
        .map(([store_name, count]) => ({ store_name, count }))
        .sort((a, b) => b.count - a.count || a.store_name.localeCompare(b.store_name))
    agg.store_delivered_breakdown = Array.from(storeDeliveredMap.values()).sort(
        (a, b) => b.delivered_qty - a.delivered_qty || b.delivered_profit - a.delivered_profit || a.store_name.localeCompare(b.store_name)
    )

    return agg
}

function makeDelta(current: number, previous: number): MetricDelta {
    const c = round2(current)
    const p = round2(previous)
    const diff = round2(c - p)
    let percent: number | null = null
    if (p === 0) {
        percent = c === 0 ? 0 : c > 0 ? 100 : -100
    } else {
        percent = round2(((c - p) / Math.abs(p)) * 100)
    }
    return { current: c, previous: p, diff, percent }
}

function buildComparisonBlock(
    label: string,
    startDate: string,
    endDate: string,
    days: number,
    current: DailyBusinessSummaryRow,
    baseline: DailyBusinessSummaryRow,
    divideBaselineBy = 1
): PeriodComparisonBlock {
    const div = Math.max(1, divideBaselineBy)
    return {
        label,
        start_date: startDate,
        end_date: endDate,
        days,
        orders: makeDelta(current.total_daraz_orders, baseline.total_daraz_orders / div),
        sales: makeDelta(current.total_daraz_sales, baseline.total_daraz_sales / div),
        returned_orders: makeDelta(current.total_returned_orders, baseline.total_returned_orders / div),
        new_listings: makeDelta(current.total_new_listings, baseline.total_new_listings / div),
        buy_purchase: makeDelta(current.buy_purchase_amount, baseline.buy_purchase_amount / div),
        sell_purchase: makeDelta(current.sell_purchase_amount, baseline.sell_purchase_amount / div),
        total_purchase: makeDelta(current.total_purchase_amount, baseline.total_purchase_amount / div),
        delivered_qty: makeDelta(current.total_delivered_qty, baseline.total_delivered_qty / div),
        delivered_profit: makeDelta(current.total_delivered_profit, baseline.total_delivered_profit / div),
    }
}

// ── Full Dashboard Payload Builder ───────────────────────────────────────────

export async function buildDailySummaryDashboard(
    supabase: any,
    params: {
        preset?: string | null
        start?: string | null
        end?: string | null
        forceRefresh?: boolean
    }
): Promise<DailySummaryDashboardPayload> {
    const todayNpt = getNepalTodayStr()
    const { preset, startDate, endDate } = resolveDateRangePreset(params)
    const dates = enumerateDatesYmd(startDate, endDate)
    const days = Math.max(1, dates.length)

    // Previous equivalent period: [startDate - days .. startDate - 1]
    const prevEnd = addDaysYmd(startDate, -1)
    const prevStart = addDaysYmd(startDate, -days)

    // For single-day views (Today / Yesterday / 1-day custom), also compute Last 7-Day Daily Avg!
    const isSingleDay = days === 1
    const avg7End = addDaysYmd(startDate, -1)
    const avg7Start = addDaysYmd(startDate, -7)

    // Fetch current + previous (+ 7d avg if single day) in parallel
    const [currentSeries, prevSeries, avg7Series, tgSettings] = await Promise.all([
        getOrComputeDailySummaries(supabase, startDate, endDate, { forceRefresh: params.forceRefresh }),
        getOrComputeDailySummaries(supabase, prevStart, prevEnd),
        isSingleDay
            ? getOrComputeDailySummaries(supabase, avg7Start, avg7End)
            : Promise.resolve(null),
        getTelegramBotSettings(supabase).catch(() => null),
    ])

    const totals =
        currentSeries.length === 1
            ? currentSeries[0]
            : aggregateDailyRows(currentSeries, `${startDate}..${endDate}`)
    const prevTotals = aggregateDailyRows(prevSeries, `${prevStart}..${prevEnd}`)

    const prevLabel =
        preset === 'today'
            ? 'Yesterday'
            : preset === 'yesterday'
                ? 'Day Before'
                : `Previous ${days} Days`

    const vs_previous = buildComparisonBlock(prevLabel, prevStart, prevEnd, days, totals, prevTotals, 1)

    let vs_7day_avg: PeriodComparisonBlock | null = null
    if (isSingleDay && avg7Series && avg7Series.length > 0) {
        const avg7Totals = aggregateDailyRows(avg7Series, `${avg7Start}..${avg7End}`)
        vs_7day_avg = buildComparisonBlock(
            '7-Day Daily Avg',
            avg7Start,
            avg7End,
            avg7Series.length,
            totals,
            avg7Totals,
            avg7Series.length
        )
    }

    const groupIds = (tgSettings?.allowed_chat_ids || []).filter((id) => id.startsWith('-'))
    const previewText = formatDailyBusinessTelegramMessage(totals, {
        dateLabel: isSingleDay
            ? formatHumanDateNpt(startDate)
            : `${formatHumanDateNpt(startDate)} – ${formatHumanDateNpt(endDate)}`,
    })

    return {
        range: {
            preset,
            start_date: startDate,
            end_date: endDate,
            days,
            includes_today: startDate <= todayNpt && endDate >= todayNpt,
            is_today_only: startDate === todayNpt && endDate === todayNpt,
            nepal_today: todayNpt,
            nepal_now_label: `${formatHumanDateNpt(todayNpt)} · ${formatNepalClock12h()} (NPT)`,
        },
        totals,
        daily_series: currentSeries,
        vs_previous,
        vs_7day_avg,
        telegram_preview: previewText,
        telegram_status: {
            configured: Boolean(tgSettings?.enabled && tgSettings?.bot_token && groupIds.length > 0),
            group_ids: groupIds,
            last_sent_at: totals.telegram_sent_at,
            last_message_id: totals.telegram_message_id,
        },
    }
}

// ── Exact Telegram Report Formatter (Zero-Value Fields Hidden!) ──────────────

function fmtRs(amount: number): string {
    const rounded = Math.round(Number(amount) || 0)
    if (rounded < 0) {
        return `-Rs. ${Math.abs(rounded).toLocaleString('en-US')}`
    }
    return `Rs. ${rounded.toLocaleString('en-US')}`
}

export function formatDailyBusinessTelegramMessage(
    summary: DailyBusinessSummaryRow,
    opts?: { dateLabel?: string; generatedClockLabel?: string }
): string {
    const SEP = '━━━━━━━━━━━━━━━'
    const dateLabel = opts?.dateLabel || formatHumanDateNpt(summary.summary_date)
    const generatedClock = opts?.generatedClockLabel || `${formatNepalClock12h()} (NPT)`

    const blocks: string[] = []

    // Header
    blocks.push(`📅 Date: ${dateLabel}\n\n📊 DAILY BUSINESS REPORT`)

    // 1. DARAZ ORDER SUMMARY (only non-zero stores & fields)
    const activeOrderStores = (summary.store_orders_breakdown || []).filter(
        (s) => s.orders > 0 || s.sales > 0 || s.returned_orders > 0
    )
    const hasOrderSection =
        activeOrderStores.length > 0 ||
        summary.total_daraz_orders > 0 ||
        summary.total_daraz_sales > 0 ||
        summary.total_returned_orders > 0

    if (hasOrderSection) {
        const lines: string[] = ['🛒 1. DARAZ ORDER SUMMARY']
        for (const s of activeOrderStores) {
            const storeLines: string[] = [`🏪 ${s.store_name}`]
            if (s.orders > 0) storeLines.push(`• Orders: ${s.orders.toLocaleString('en-US')}`)
            if (s.sales > 0) storeLines.push(`• Sales: ${fmtRs(s.sales)}`)
            if (s.returned_orders > 0) storeLines.push(`• Returned Orders: ${s.returned_orders.toLocaleString('en-US')}`)
            lines.push(storeLines.join('\n'))
        }

        const totalLines: string[] = []
        if (summary.total_daraz_orders > 0) {
            totalLines.push(`📦 Total Orders: ${summary.total_daraz_orders.toLocaleString('en-US')}`)
        }
        if (summary.total_daraz_sales > 0) {
            totalLines.push(`💰 Total Sales: ${fmtRs(summary.total_daraz_sales)}`)
        }
        if (summary.total_returned_orders > 0) {
            totalLines.push(`↩️  Total Returned Orders: ${summary.total_returned_orders.toLocaleString('en-US')}`)
        }
        if (totalLines.length > 0) {
            lines.push(totalLines.join('\n'))
        }
        blocks.push(lines.join('\n\n'))
    }

    // 2. NEW PRODUCT LISTINGS (only non-zero stores & totals)
    const activeListingStores = (summary.store_listings_breakdown || []).filter((l) => l.count > 0)
    if (summary.total_new_listings > 0 || activeListingStores.length > 0) {
        const lines: string[] = ['🆕 2. NEW PRODUCT LISTINGS']
        for (const l of activeListingStores) {
            lines.push(`🏪 ${l.store_name}: ${l.count.toLocaleString('en-US')} ${l.count === 1 ? 'Product' : 'Products'}`)
        }
        if (summary.total_new_listings > 0) {
            lines.push(`📦 Total New Listings: ${summary.total_new_listings.toLocaleString('en-US')}`)
        }
        blocks.push(lines.join('\n\n'))
    }

    // 3. PURCHASE SUMMARY (always include Buy Purchase & Sell Purchase)
    {
        const lines: string[] = ['🛍️ 3. PURCHASE SUMMARY']
        lines.push(`🟢 Buy Purchase: ${fmtRs(summary.buy_purchase_amount)}`)
        lines.push(`🔵 Sell Purchase: ${fmtRs(summary.sell_purchase_amount)}`)
        if (summary.total_purchase_amount > 0) {
            lines.push(`💰 Total Purchase Transactions: ${fmtRs(summary.total_purchase_amount)}`)
        }
        blocks.push(lines.join('\n\n'))
    }

    // 4. DELIVERED ORDER SUMMARY (only non-zero fields)
    if (summary.total_delivered_qty > 0 || summary.total_delivered_profit !== 0) {
        const lines: string[] = ['🚚 4. DELIVERED ORDER SUMMARY']
        if (summary.total_delivered_qty > 0) {
            lines.push(`📦 Delivered Quantity: ${summary.total_delivered_qty.toLocaleString('en-US')}`)
        }
        if (summary.total_delivered_profit !== 0) {
            lines.push(`💵 Total Delivered Profit: ${fmtRs(summary.total_delivered_profit)}`)
        }
        blocks.push(lines.join('\n\n'))
    }

    // 5. DAILY BUSINESS OVERVIEW (only non-zero fields)
    const overviewBullets: string[] = []
    if (summary.total_daraz_orders > 0) {
        overviewBullets.push(`• Total Orders: ${summary.total_daraz_orders.toLocaleString('en-US')}`)
    }
    if (summary.total_returned_orders > 0) {
        overviewBullets.push(`• Returned Orders: ${summary.total_returned_orders.toLocaleString('en-US')}`)
    }
    if (summary.total_new_listings > 0) {
        overviewBullets.push(`• New Products: ${summary.total_new_listings.toLocaleString('en-US')}`)
    }
    if (summary.buy_purchase_amount > 0) {
        overviewBullets.push(`• Buy Purchase: ${fmtRs(summary.buy_purchase_amount)}`)
    }
    if (summary.sell_purchase_amount > 0) {
        overviewBullets.push(`• Sell Purchase: ${fmtRs(summary.sell_purchase_amount)}`)
    }
    if (summary.total_delivered_qty > 0) {
        overviewBullets.push(`• Delivered Quantity: ${summary.total_delivered_qty.toLocaleString('en-US')}`)
    }
    if (summary.total_delivered_profit !== 0) {
        overviewBullets.push(`• Delivered Profit: ${fmtRs(summary.total_delivered_profit)}`)
    }
    if (overviewBullets.length > 0) {
        blocks.push(`📈 5. DAILY BUSINESS OVERVIEW\n\n${overviewBullets.join('\n')}`)
    } else {
        blocks.push(`📈 5. DAILY BUSINESS OVERVIEW\n\n• No activity recorded for this date yet.`)
    }

    // Footer
    blocks.push(`✅ Report Generated Successfully\n\n🕒 Generated: ${generatedClock}`)

    return blocks.join(`\n\n${SEP}\n\n`)
}

// ── End-of-Day Finalizer & ERP Support Telegram Sender ───────────────────────

export async function finalizeAndSaveDailySummary(
    supabase: any,
    targetDate?: string | null
): Promise<DailyBusinessSummaryRow> {
    const dateStr = targetDate && ISO_DATE_RE.test(targetDate) ? targetDate : getNepalTodayStr()
    const computedMap = await computeLiveDailySummariesForRange(supabase, dateStr, dateStr)
    const row = computedMap.get(dateStr) || makeEmptyDayRow(dateStr)
    row.is_finalized = true
    row.finalized_at = new Date().toISOString()

    await saveDailySummariesToDb(supabase, [row], { forceFinalizeAll: true })
    return row
}

export async function sendDailySummaryToErpSupportTelegram(
    supabase: any,
    opts?: {
        targetDate?: string | null
        finalize?: boolean
        forceResend?: boolean
    }
): Promise<{
    success: boolean
    date: string
    sent_count: number
    skipped?: boolean
    reason?: string
    chat_ids: string[]
    message_ids: string[]
    preview: string
    summary: DailyBusinessSummaryRow
    error?: string
}> {
    const dateStr = opts?.targetDate && ISO_DATE_RE.test(opts.targetDate) ? opts.targetDate : getNepalTodayStr()

    // Compute fresh live summary for the date & persist
    const computedMap = await computeLiveDailySummariesForRange(supabase, dateStr, dateStr)
    const summary = computedMap.get(dateStr) || makeEmptyDayRow(dateStr)
    if (opts?.finalize) {
        summary.is_finalized = true
        summary.finalized_at = new Date().toISOString()
    }

    // Check existing telegram_sent_at for idempotency on scheduled runs
    const { data: existingRow } = await supabase
        .from('daily_business_summaries')
        .select('telegram_sent_at, telegram_message_id')
        .eq('summary_date', dateStr)
        .maybeSingle()

    const preview = formatDailyBusinessTelegramMessage(summary)

    await saveDailySummariesToDb(supabase, [summary], {
        forceFinalizeAll: Boolean(opts?.finalize),
        finalizePastDates: true,
    })

    if (!opts?.forceResend && existingRow?.telegram_sent_at) {
        return {
            success: true,
            skipped: true,
            reason: `Daily summary for ${dateStr} was already sent to Telegram at ${existingRow.telegram_sent_at}. Pass force=true to resend.`,
            date: dateStr,
            sent_count: 0,
            chat_ids: [],
            message_ids: existingRow.telegram_message_id ? [String(existingRow.telegram_message_id)] : [],
            preview,
            summary,
        }
    }

    const tgSettings = await getTelegramBotSettings(supabase)
    if (!tgSettings.enabled || !tgSettings.bot_token) {
        return {
            success: false,
            date: dateStr,
            sent_count: 0,
            chat_ids: [],
            message_ids: [],
            preview,
            summary,
            error: 'Telegram Bot is not enabled or bot_token is missing in ERP Support settings.',
        }
    }

    // Send ONLY to ERP Support group(s) (negative chat IDs in allowed_chat_ids)
    const erpGroupIds = (tgSettings.allowed_chat_ids || []).filter((id) => id.startsWith('-'))
    if (erpGroupIds.length === 0) {
        return {
            success: false,
            date: dateStr,
            sent_count: 0,
            chat_ids: [],
            message_ids: [],
            preview,
            summary,
            error: 'No ERP Support Telegram group chat ID (negative ID) configured in Telegram Bot settings.',
        }
    }

    const messageIds: string[] = []
    const errors: string[] = []

    for (const chatId of erpGroupIds) {
        try {
            const resp = await callTelegramApi(tgSettings.bot_token, 'sendMessage', {
                chat_id: chatId,
                text: preview,
                disable_web_page_preview: true,
            })
            if (resp?.message_id) {
                messageIds.push(String(resp.message_id))
            }
        } catch (err: any) {
            errors.push(`${chatId}: ${err?.message || 'Telegram send failed'}`)
        }
    }

    if (messageIds.length > 0) {
        const sentAt = new Date().toISOString()
        summary.telegram_sent_at = sentAt
        summary.telegram_message_id = messageIds[0]
        await supabase
            .from('daily_business_summaries')
            .update({
                telegram_sent_at: sentAt,
                telegram_message_id: messageIds[0],
                updated_at: sentAt,
            })
            .eq('summary_date', dateStr)
    }

    return {
        success: messageIds.length > 0,
        date: dateStr,
        sent_count: messageIds.length,
        chat_ids: erpGroupIds,
        message_ids: messageIds,
        preview,
        summary,
        error: errors.length > 0 ? errors.join('; ') : undefined,
    }
}
