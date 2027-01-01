'use server'

import { createClient, createAdminClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { invalidateMemoryCachePrefix } from '@/lib/cache/memory-cache'
import { getGoogleSheetsClient } from '@/lib/google-sheets'
import axios from 'axios'
import crypto from 'crypto'
import { createClient as createJSClient } from '@supabase/supabase-js'

const STORE_NAME_MAP: Record<string, string> = {
    'lamichhaneram100@gmail.com': 'Balaju',
    'shop.bagmati@gmail.com': 'BTAS',
    'Bagmationline8@gmail.com': 'Bagmati',
    'supplierslamichhane9@gmail.com': 'Cosmetics'
}

export interface LivePriceDetail {
    price: number
    special_price: number | null
    store_name: string
    quantity: number
    store_id: string
    status?: string | null
    updated_at?: string | null
    daraz_url?: string | null
    daraz_item_id?: string | null
}

import { CompetitorItem, getCompetitorDataForProducts } from './competitor-actions'
import { getDarazOtherFees } from './daraz-commission-actions'
import {
    calculateExactBreakevenPrice,
    calculateExactProductProfit,
    calculateDarazFeeBreakdown,
    getDarazHandlingFee
} from '@/features/sales/utils/daraz-fee-calculator'
import type { OtherFeeItem } from '@/features/sales/utils/daraz-fee-calculator'
import { REGULAR_PRICE_MARKUP } from '@/lib/daraz/pricing-constants'

export interface SkuPriceSet {
    seller_sku: string | null
    market_price: number | null
    campaign_price: number | null
    mega_campaign_price: number | null
}

export interface DarazAvgPriceItem {
    sku_prices?: Record<number, SkuPriceSet> // key: slot 1..4 (Live 1..4)
    sku_urls?: Record<number, string>        // key: slot 1..4 -> Daraz product page URL
    product_id: string
    product_name: string
    image_url: string | null
    seller_skus: string[]
    seller_sku1: string | null
    seller_sku2: string | null
    seller_sku3: string | null
    seller_sku4: string | null
    seller_accounts: string[]
    purchasing_price: number // Priority: Last Price -> Est Price -> Wholesale -> 0
    purchasing_remark: string | null
    commission_percent: number | null // Daraz fee % based on delivered orders
    is_default_commission: boolean
    breakeven_price: number // purchasing_price / (1 - commission_percent)
    regular_sales_price: number // breakeven_price * REGULAR_PRICE_MARKUP (1.20)
    market_price: number | null
    market_price_profit: number | null // market_price - (market_price * commission) - purchasing_price
    campaign_price: number | null
    campaign_price_profit: number | null
    mega_campaign_price?: number | null
    mega_campaign_price_profit?: number | null
    updated_at: string | null
    live_prices?: Record<string, LivePriceDetail>
    website_regular_price?: number | null
    website_special_price?: number | null
    fmarket_price?: number | null
    mrp_price?: number | null
    sold_qty?: number
    sold_qty_by_account?: Record<string, number>
    seller_account1?: string | null
    seller_account2?: string | null
    seller_account3?: string | null
    seller_account4?: string | null
    sales_priority?: boolean
    priority_seller_account?: string | null
    is_price_locked?: boolean
    is_new_pushed?: boolean
    pushed_at?: string | null
    is_final_stock_locked?: boolean
    final_stock_qty?: number | null
    final_stock_error?: string | null
    final_stock_locked_at?: string | null
    competitors?: CompetitorItem[]
    weekly_competitor_sold?: number
    has_price_alert?: boolean
    daraz_category?: string | null
    category_path?: string | null
    exact_category_commission?: number | null
    exact_total_commission?: number | null
    exact_commission_breakdown?: {
        rawCategoryRate: number
        effectiveCategoryRate: number
        handlingFee: number
        handlingFeeBracket: string
        handlingFeePercent: number
        otherFeesPercent: number
        referencePrice: number
        isLivePrice: boolean
    } | null
}

async function getSoldQuantitiesMap(days: number) {
    const supabase = await createAdminClient()

    const safeDays = Number.isFinite(Number(days)) && Number(days) > 0 ? Number(days) : 60
    const startDate = new Date()
    startDate.setDate(startDate.getDate() - safeDays)
    const startDateStr = startDate.toISOString().split('T')[0]

    const FETCH_SIZE = 1000
    const NON_SOLD_STATUSES = new Set([
        'returned delivered',
        'customer return delivered',
        'cancelled',
        'cancel',
        'unpaid',
    ])

    // 1. Fetch order IDs in the date window directly using order_date index (avoids full-table scan/sort on id)
    const orderInfoMap = new Map<string, { order_status: string; deleted: boolean }>()
    for (let from = 0; ; from += FETCH_SIZE) {
        const { data: orders, error: ordersErr } = await supabase
            .from('daraz_orders')
            .select('id, order_status, deleted')
            .eq('deleted', false)
            .gte('order_date', startDateStr)
            .order('order_date', { ascending: false })
            .range(from, from + FETCH_SIZE - 1)

        if (ordersErr) {
            console.error('[getSoldQuantitiesMap] orders fetch error:', ordersErr.message)
            break
        }
        if (!orders || orders.length === 0) break

        for (const o of orders) {
            if (!o.deleted) {
                orderInfoMap.set(String(o.id), {
                    order_status: String(o.order_status || ''),
                    deleted: Boolean(o.deleted),
                })
            }
        }
        if (orders.length < FETCH_SIZE) break
    }

    const validOrderIds = Array.from(orderInfoMap.keys())
    if (validOrderIds.length === 0) {
        return new Map<string, { total: number; accounts: Record<string, number> }>()
    }

    // 2. Fetch order items for those order IDs in gentle chunks of 250 (low concurrency protects Supabase Disk IO)
    const CHUNK_SIZE = 250
    const chunks: string[][] = []
    for (let i = 0; i < validOrderIds.length; i += CHUNK_SIZE) {
        chunks.push(validOrderIds.slice(i, i + CHUNK_SIZE))
    }

    const soldQtyMap = new Map<string, { total: number; accounts: Record<string, number> }>()
    const CONCURRENCY = 3
    for (let c = 0; c < chunks.length; c += CONCURRENCY) {
        const batch = chunks.slice(c, c + CONCURRENCY)
        const results = await Promise.all(
            batch.map(async (orderIds) => {
                const collected: any[] = []
                for (let from = 0; ; from += FETCH_SIZE) {
                    const { data, error } = await supabase
                        .from('daraz_order_items')
                        .select('order_id, product_id, quantity, item_status, seller_account')
                        .in('order_id', orderIds)
                        .not('product_id', 'is', null)
                        .range(from, from + FETCH_SIZE - 1)
                    if (error) {
                        console.error('[getSoldQuantitiesMap] items chunk error:', error.message)
                        break
                    }
                    if (!data || data.length === 0) break
                    collected.push(...data)
                    if (data.length < FETCH_SIZE) break
                }
                return collected
            })
        )

        for (const rows of results) {
            for (const item of rows) {
                const orderInfo = orderInfoMap.get(String(item.order_id))
                if (!orderInfo || orderInfo.deleted) continue
                const status = String(item.item_status || orderInfo.order_status || '').trim().toLowerCase()
                if (NON_SOLD_STATUSES.has(status)) continue

                const qty = Number(item.quantity) || 1
                const pid = item.product_id
                const sellerAccount = item.seller_account || 'Unknown'
                if (pid) {
                    if (!soldQtyMap.has(pid)) {
                        soldQtyMap.set(pid, { total: 0, accounts: {} })
                    }
                    const entry = soldQtyMap.get(pid)!
                    entry.total += qty
                    entry.accounts[sellerAccount] = (entry.accounts[sellerAccount] || 0) + qty
                }
            }
        }
    }

    return soldQtyMap
}

async function fetchAllRows(
    client: any,
    table: string,
    selectQuery: string = '*',
    orderOptions?: { column: string; ascending?: boolean }[]
) {
    const BATCH_SIZE = 1000
    const MAX_PAGES = 40 // safety ceiling: 40,000 rows
    const allData: any[] = []

    try {
        for (let page = 0; page < MAX_PAGES; page++) {
            let data: any[] | null = null
            let lastError: any = null
            for (let attempt = 0; attempt < 2; attempt++) {
                let q = client.from(table).select(selectQuery)
                if (orderOptions && orderOptions.length > 0) {
                    orderOptions.forEach(o => {
                        q = q.order(o.column, { ascending: o.ascending ?? true })
                    })
                }
                const res = await q.range(page * BATCH_SIZE, (page + 1) * BATCH_SIZE - 1)
                if (!res.error) {
                    data = res.data || []
                    lastError = null
                    break
                }
                lastError = res.error
                if (!/statement timeout/i.test(String(res.error.message || ''))) break
                await new Promise(r => setTimeout(r, 1500))
            }
            if (lastError) {
                console.error(`fetchAllRows page ${page} error for table ${table}:`, lastError.message)
                break
            }
            if (!data || data.length === 0) break
            allData.push(...data)
            if (data.length < BATCH_SIZE) break
        }
        return allData
    } catch (err) {
        console.error(`fetchAllRows error for table ${table}:`, err)
        return allData
    }
}

// In-memory cache & in-flight deduplication for Average Sales Price
let inMemoryAvgPricesCache = new Map<string, { data: any[]; timestamp: number }>()
const inFlightAvgPrices = new Map<string, Promise<any[]>>()
const AVG_PRICES_CACHE_TTL = 90 * 1000 // 90 seconds

export async function getDarazAvgPrices(days: number | string = 60, forceFresh: boolean = false) {
    const key = `days_${days}`
    const now = Date.now()

    if (!forceFresh && inMemoryAvgPricesCache.has(key)) {
        const entry = inMemoryAvgPricesCache.get(key)!
        if (now - entry.timestamp < AVG_PRICES_CACHE_TTL) {
            const cached = entry.data
            // Safety check: if cached data has items but all have 0 SKUs, or cached data has no categories or exact commission yet, bypass cache
            if (cached && cached.length > 0) {
                const hasSkus = cached.some(item => (item.seller_skus && item.seller_skus.length > 0))
                const hasCategories = cached.some(item => !!item.daraz_category)
                const hasExactComm = cached.some(item => item.exact_total_commission != null)
                const hasSoldQty = days === 'new_listed' || cached.some(item => (item.sold_qty || 0) > 0)
                if (hasSkus && hasCategories && hasExactComm && hasSoldQty) {
                    return cached
                }
            }
        }
    }

    if (!forceFresh && inFlightAvgPrices.has(key)) {
        return inFlightAvgPrices.get(key)!
    }

    const promise = (async () => {
        const fresh = await _getDarazAvgPricesInner(days)
        if (fresh && fresh.length > 0 && (days === 'new_listed' || fresh.some(item => (item.sold_qty || 0) > 0))) {
            inMemoryAvgPricesCache.set(key, { data: fresh, timestamp: Date.now() })
        }
        return fresh
    })().finally(() => {
        inFlightAvgPrices.delete(key)
    })

    inFlightAvgPrices.set(key, promise)
    return promise
}

export async function revalidateDarazAvgPricesCache() {
    try {
        inMemoryAvgPricesCache.clear()
        revalidatePath('/dashboard/sales/daraz/average-sales-price')
    } catch (e) {
        // ignore
    }
    return { success: true }
}

async function _getDarazAvgPricesInner(days: number | string = 60) {
    const supabase = await createAdminClient()

    const daysNum = typeof days === 'number' ? days : 60
    // 1. Fetch soldQtyMap concurrently
    const soldQtyMapPromise = getSoldQuantitiesMap(daysNum)

    // 2. Fetch inventory products & latest purchase prices via fast RPC (skips slow 8-CTE stock calculation)
    const productsPromise = (async () => {
        const PAGE = 1000
        const out: any[] = []
        for (let page = 0; page < 40; page++) {
            const { data, error } = await supabase
                .rpc('get_latest_product_prices')
                .range(page * PAGE, (page + 1) * PAGE - 1)
            if (error) {
                console.warn('[getDarazAvgPrices] get_latest_product_prices RPC fallback:', error.message)
                return fetchAllRows(supabase, 'inventory_price_reports_view', 'product_id, product_code, product_name, image_url, product_type, est_price, seller_sku, updated_at, last_price')
            }
            if (!data || data.length === 0) break
            out.push(...data)
            if (data.length < PAGE) break
        }
        return out
    })()

    // 3. Fetch MRP prices concurrently (PAGINATED)
    const mrpPricesPromise = fetchAllRows(supabase, 'mrp_prices', 'inventory_id, product_name, mrp_price', [
        { column: 'applied_date', ascending: false },
        { column: 'created_at', ascending: false }
    ])

    // 4. Fetch products SKUs, priorities, lock flags, push flags concurrently (PAGINATED with safe fallback)
    const skusPromise = (async () => {
        try {
            const res = await fetchAllRows(supabase, 'products', 'id, product_id, category_name, category_path, marketplace_category, seller_sku1, seller_account1, seller_sku2, seller_account2, seller_sku3, seller_account3, seller_sku4, seller_account4, sales_priority, priority_seller_account, commission_percent, is_price_locked, is_new_pushed, pushed_at, is_final_stock_locked, final_stock_qty, final_stock_error, final_stock_locked_at')
            if (res && res.length > 0) return res
        } catch (err) {
            console.warn('fetchAllRows with final stock columns failed, falling back to base columns:', err)
        }
        return fetchAllRows(supabase, 'products', 'id, product_id, category_name, category_path, marketplace_category, seller_sku1, seller_account1, seller_sku2, seller_account2, seller_sku3, seller_account3, seller_sku4, seller_account4, sales_priority, priority_seller_account, commission_percent, is_price_locked, is_new_pushed, pushed_at')
    })()

    // 5. Fetch combos concurrently (PAGINATED)
    const combosPromise = fetchAllRows(supabase, 'product_combos', 'parent_product_id, child_product_id, quantity')

    // 6. Fetch wholesale prices concurrently (PAGINATED)
    const wholesalePricesPromise = fetchAllRows(supabase, 'product_wholesale_prices', 'product_id, wholesale_price')

    // 7. Fetch daraz average prices (editable fields) concurrently (PAGINATED)
    const dbPricesPromise = fetchAllRows(supabase, 'daraz_avg_prices', '*')

    // 8. Fetch Website Prices from Ecommerce DB concurrently (PAGINATED)
    const ecommerceSupabaseUrl = process.env.NEXT_PUBLIC_ECOMMERCE_SUPABASE_URL
    const ecommerceSupabaseKey = process.env.NEXT_PUBLIC_ECOMMERCE_SUPABASE_ANON_KEY
    let ecommercePromise: Promise<any[]> = Promise.resolve([])
    if (ecommerceSupabaseUrl && ecommerceSupabaseKey) {
        try {
            const ecommerceSupabase = createJSClient(ecommerceSupabaseUrl, ecommerceSupabaseKey)
            ecommercePromise = fetchAllRows(ecommerceSupabase, 'ecommerce_products', 'inventory_id, regular_price, special_price')
        } catch (err) {
            console.error('Failed to init ecommerce client:', err)
        }
    }

    // 9. Fetch Live Prices count concurrently for pagination count
    const liveCountPromise = supabase
        .from('daraz_live_prices')
        .select('*', { count: 'exact', head: true })

    // 10. Fetch Daraz Other Fees
    const otherFeesPromise = getDarazOtherFees()

    // 11. Fetch Daraz Category Commissions (PAGINATED for full category tree)
    const commissionsPromise = fetchAllRows(supabase, 'daraz_category_commissions', 'leaf_category, category_path, commission_rate')

    // 12. Per-SKU prices (table may not exist yet -> safe fallback)
    const skuPricesPromise: Promise<any[]> = (async () => {
        try {
            return await fetchAllRows(supabase, 'daraz_sku_prices', '*')
        } catch {
            return []
        }
    })()

    // 13. Daraz listing URLs per (product_id, slot) and (store_id, seller_sku) for quick product-page links
    const listingUrlsPromise: Promise<any[]> = (async () => {
        try {
            return await fetchAllRows(
                supabase,
                'daraz_listings',
                'product_id, slot, store_id, seller_sku, daraz_url, daraz_item_id, daraz_sku_id'
            )
        } catch {
            return []
        }
    })()

    // 14. Master Products local prices (F.Market + Website 2-way sync)
    const masterPricesPromise: Promise<any[]> = (async () => {
        try {
            const admin = await createAdminClient()
            return await fetchAllRows(admin, 'marketplace_products', 'platform, product_id, price')
        } catch {
            return []
        }
    })()

    // Await all independent calls concurrently!
    const [
        soldQtyMap,
        productsData,
        mrpPricesData,
        skusData,
        combosData,
        wholesalePricesData,
        dbPrices,
        webProducts,
        liveCountRes,
        otherFeesList,
        skuPricesData,
        commissionsData,
        listingUrlsData,
        masterPricesData
    ] = await Promise.all([
        soldQtyMapPromise,
        productsPromise,
        mrpPricesPromise,
        skusPromise,
        combosPromise,
        wholesalePricesPromise,
        dbPricesPromise,
        ecommercePromise,
        liveCountPromise,
        otherFeesPromise,
        skuPricesPromise,
        commissionsPromise,
        listingUrlsPromise,
        masterPricesPromise
    ])

    const normalizeDarazProductUrl = (rawUrl?: string | null, itemId?: string | null, skuId?: string | null): string | null => {
        const u = String(rawUrl || '').trim()
        if (u) {
            if (u.startsWith('//')) return `https:${u}`
            if (/^https?:\/\//i.test(u)) return u
            return `https://${u}`
        }
        const cleanItem = String(itemId || '').trim()
        if (cleanItem) {
            const cleanSku = String(skuId || '').trim()
            return `https://www.daraz.com.np/products/-i${cleanItem}${cleanSku ? `-s${cleanSku}` : ''}.html`
        }
        return null
    }

    const listingUrlByProdSlot = new Map<string, { url: string; itemId: string | null }>()
    const listingUrlByStoreSku = new Map<string, { url: string; itemId: string | null }>()
    const listingUrlBySku = new Map<string, { url: string; itemId: string | null }>()

    ;(listingUrlsData || []).forEach((r: any) => {
        const url = normalizeDarazProductUrl(r.daraz_url, r.daraz_item_id, r.daraz_sku_id)
        if (!url) return
        const entry = { url, itemId: r.daraz_item_id ? String(r.daraz_item_id) : null }
        if (r.product_id && r.slot != null) {
            listingUrlByProdSlot.set(`${r.product_id}|${r.slot}`, entry)
        }
        const lowerSku = String(r.seller_sku || '').trim().toLowerCase()
        if (lowerSku) {
            if (r.store_id) listingUrlByStoreSku.set(`${r.store_id}|${lowerSku}`, entry)
            if (!listingUrlBySku.has(lowerSku)) listingUrlBySku.set(lowerSku, entry)
        }
    })

    const skuPricesMap = new Map<string, Record<number, SkuPriceSet>>()
    ;(skuPricesData || []).forEach((r: any) => {
        const pid = String(r.product_id)
        if (!skuPricesMap.has(pid)) skuPricesMap.set(pid, {})
        skuPricesMap.get(pid)![Number(r.slot)] = {
            seller_sku: r.seller_sku || null,
            market_price: r.market_price != null ? Number(r.market_price) : null,
            campaign_price: r.campaign_price != null ? Number(r.campaign_price) : null,
            mega_campaign_price: r.mega_campaign_price != null ? Number(r.mega_campaign_price) : null
        }
    })

    // Parallel fetch live prices page-by-page concurrently!
    const allDbLivePrices: any[] = []
    const livePricesCount = liveCountRes.count
    const liveCountError = liveCountRes.error
    if (!liveCountError && livePricesCount !== null && livePricesCount > 0) {
        const totalLivePages = Math.ceil(livePricesCount / 1000)
        const livePromises = []
        for (let page = 0; page < totalLivePages; page++) {
            livePromises.push(
                supabase
                    .from('daraz_live_prices')
                    .select('*')
                    .range(page * 1000, (page + 1) * 1000 - 1)
            )
        }
        const liveResults = await Promise.all(livePromises)
        for (const res of liveResults) {
            if (res.error) {
                console.error('daraz_live_prices fetch page error:', res.error.message)
                continue
            }
            if (res.data) {
                allDbLivePrices.push(...res.data)
            }
        }
    }

    const mrpMapById = new Map<string, number>()
    const mrpMapByName = new Map<string, number>()

    if (mrpPricesData) {
        mrpPricesData.forEach((item: any) => {
            if (item.inventory_id && !mrpMapById.has(item.inventory_id)) {
                mrpMapById.set(item.inventory_id, Number(item.mrp_price))
            }
            const nameKey = item.product_name?.toLowerCase().trim()
            if (nameKey && !mrpMapByName.has(nameKey)) {
                mrpMapByName.set(nameKey, Number(item.mrp_price))
            }
        })
    }

    const skuMap = new Map<string, any>()
    const skuByCodeMap = new Map<string, any>()
    const reverseSkuMap = new Map<string, string>() // Map SKU to Product ID

    if (skusData) {
        skusData.forEach((s: any) => {
            if (s.id) skuMap.set(s.id, s)
            if (s.product_id) skuByCodeMap.set(String(s.product_id), s)
            if (s.seller_sku1) reverseSkuMap.set(s.seller_sku1.toLowerCase().trim(), s.id)
            if (s.seller_sku2) reverseSkuMap.set(s.seller_sku2.toLowerCase().trim(), s.id)
            if (s.seller_sku3) reverseSkuMap.set(s.seller_sku3.toLowerCase().trim(), s.id)
            if (s.seller_sku4) reverseSkuMap.set(s.seller_sku4.toLowerCase().trim(), s.id)
        })
    }

    const categoryCommissionMap = new Map<string, number>()
    if (commissionsData) {
        commissionsData.forEach((c: any) => {
            const rate = Number(c.commission_rate)
            if (!isNaN(rate)) {
                if (c.leaf_category) {
                    categoryCommissionMap.set(c.leaf_category.toLowerCase().trim(), rate)
                }
                if (c.category_path) {
                    const p = c.category_path.toLowerCase().trim()
                    categoryCommissionMap.set(p, rate)
                    categoryCommissionMap.set(p.replace(/\s*>\s*/g, ' > '), rate)
                }
            }
        })
    }

    const comboComponentsMap: Record<string, Array<{ child_product_id: string, quantity: number }>> = {}
    combosData?.forEach((c: any) => {
        if (!comboComponentsMap[c.parent_product_id]) {
            comboComponentsMap[c.parent_product_id] = []
        }
        comboComponentsMap[c.parent_product_id].push({
            child_product_id: c.child_product_id,
            quantity: c.quantity
        })
    })

    const bestWholesaleMap = new Map<string, number>()
    wholesalePricesData?.forEach((wp: any) => {
        const currentMin = bestWholesaleMap.get(wp.product_id) || Infinity
        if (wp.wholesale_price < currentMin) {
            bestWholesaleMap.set(wp.product_id, Number(wp.wholesale_price))
        }
    })

    const basePricesMap: Record<string, { price: number, remark: string | null }> = {}
    productsData?.forEach((p: any) => {
        let price = p.last_price || p.est_price || 0
        let remark: string | null = null

        if (price === 0 && bestWholesaleMap.has(p.product_id)) {
            price = bestWholesaleMap.get(p.product_id)!
            remark = '(Est Price)'
        }

        basePricesMap[p.product_id] = { price, remark }
    })

    const calculatedComboPrices: Record<string, { price: number, remark: string | null }> = {}
    Object.keys(comboComponentsMap).forEach(parentId => {
        const components = comboComponentsMap[parentId]
        let hasWholesaleFallback = false
        const parentPrice = components.reduce((sum, comp) => {
            const childData = basePricesMap[comp.child_product_id] || { price: 0, remark: null }
            if (childData.remark === '(Est Price)') hasWholesaleFallback = true
            return sum + (childData.price * comp.quantity)
        }, 0)
        calculatedComboPrices[parentId] = {
            price: parentPrice,
            remark: hasWholesaleFallback ? '(Est Price)' : null
        }
    })

    const pricesMap = new Map<string, any>()
    if (dbPrices) {
        dbPrices.forEach((p: any) => pricesMap.set(p.product_id, p))
    }

    const livePricesMap = new Map<string, any[]>()
    if (allDbLivePrices.length > 0) {
        allDbLivePrices.forEach((lp: any) => {
            const sku = lp.seller_sku.toLowerCase().trim()
            if (!livePricesMap.has(sku)) {
                livePricesMap.set(sku, [])
            }
            livePricesMap.get(sku)!.push(lp)
        })
    }

    const websitePricesMap = new Map<string, { regular_price: number | null, special_price: number | null }>()
    if (webProducts) {
        webProducts.forEach((wp: any) => {
            if (wp.inventory_id) {
                websitePricesMap.set(wp.inventory_id, {
                    regular_price: wp.regular_price ? Number(wp.regular_price) : null,
                    special_price: wp.special_price ? Number(wp.special_price) : null
                })
            }
        })
    }

    // Overlay ERP Master Products Website & F.Market prices for 2-way sync
    const fmarketPricesMap = new Map<string, number>()
    if (Array.isArray(masterPricesData)) {
        masterPricesData.forEach((mp: any) => {
            const pid = String(mp.product_id || '')
            const val = Number(mp.price)
            if (!pid || !Number.isFinite(val) || val <= 0) return
            if (mp.platform === 'facebook') {
                fmarketPricesMap.set(pid, val)
            } else if (mp.platform === 'website') {
                const prev = websitePricesMap.get(pid)
                websitePricesMap.set(pid, {
                    regular_price: prev?.regular_price || Math.round(val * 1.15),
                    special_price: val,
                })
            }
        })
    }

    // 4. Combine all data
    const productIds = (productsData || []).map((p: any) => p.product_id).filter(Boolean)
    const competitorMap = await getCompetitorDataForProducts(productIds)

    const result: DarazAvgPriceItem[] = (productsData || []).map((p: any) => {
        let prodSkus = skuMap.get(p.product_id)
        if (!prodSkus && p.product_code) {
            prodSkus = skuByCodeMap.get(String(p.product_code))
        }
        if (!prodSkus && p.seller_sku) {
            const resolvedId = reverseSkuMap.get(p.seller_sku.toLowerCase().trim())
            if (resolvedId) prodSkus = skuMap.get(resolvedId)
        }
        prodSkus = prodSkus || {}
        const skus = [prodSkus.seller_sku1, prodSkus.seller_sku2, prodSkus.seller_sku3, prodSkus.seller_sku4].filter(Boolean)
        const sellerAccounts = [prodSkus.seller_account1, prodSkus.seller_account2, prodSkus.seller_account3, prodSkus.seller_account4].filter(Boolean)

        const comboData = calculatedComboPrices[p.product_id]
        const baseData = basePricesMap[p.product_id] || { price: 0, remark: null }

        const isCombo = !!comboData
        const purchasingPrice = isCombo ? comboData.price : baseData.price
        const purchasingRemark = isCombo ? comboData.remark : baseData.remark

        // 1. Live Prices & Product URLs Mapping across 4 slots
        const productLivePrices: Record<string, LivePriceDetail> = {}
        const productSkuUrls: Record<number, string> = {}
        const rawSkus = [prodSkus.seller_sku1, prodSkus.seller_sku2, prodSkus.seller_sku3, prodSkus.seller_sku4]
        const rawAccounts = [prodSkus.seller_account1, prodSkus.seller_account2, prodSkus.seller_account3, prodSkus.seller_account4]

        rawSkus.forEach((sku, idx) => {
            if (!sku) return
            const lowerSku = String(sku).toLowerCase().trim()
            const prices = livePricesMap.get(lowerSku)
            const targetAccount = rawAccounts[idx] ? String(rawAccounts[idx]).toLowerCase().trim() : null

            const slotNum = idx + 1
            const baseUrlEntry =
                listingUrlByProdSlot.get(`${p.product_id}|${slotNum}`) ||
                listingUrlBySku.get(lowerSku) ||
                null
            if (baseUrlEntry?.url) {
                productSkuUrls[slotNum] = baseUrlEntry.url
            }

            if (prices && prices.length > 0) {
                // 1. Try to find store matching targetAccount for this slot
                let sp = targetAccount
                    ? prices.find(p => p.store_name?.toLowerCase().includes(targetAccount) || p.account?.toLowerCase().includes(targetAccount))
                    : null

                // 2. Fallback to prices[idx] if available, else prices[0]
                if (!sp) {
                    sp = prices[idx] || prices[0]
                }

                const resolvedUrlEntry =
                    (sp.store_id ? listingUrlByStoreSku.get(`${sp.store_id}|${lowerSku}`) : null) ||
                    baseUrlEntry
                if (resolvedUrlEntry?.url) {
                    productSkuUrls[slotNum] = resolvedUrlEntry.url
                }

                const statusStr = (sp.status || '').toLowerCase().trim()
                const isInactive = statusStr === 'inactive' || statusStr === 'deleted' || statusStr === 'suspended' || statusStr === 'deactivated'

                if (!isInactive) {
                    const detail: LivePriceDetail = {
                        price: Number(sp.price || 0),
                        special_price: sp.special_price ? Number(sp.special_price) : null,
                        store_name: String(sp.store_name || 'Unknown'),
                        quantity: Number(sp.quantity || 0),
                        store_id: String(sp.store_id || ''),
                        status: sp.status || 'active',
                        updated_at: sp.updated_at || null,
                        daraz_url: resolvedUrlEntry?.url || null,
                        daraz_item_id: resolvedUrlEntry?.itemId || null
                    }

                    // Key by slot index (sku_slot_N) and by raw SKU name
                    productLivePrices[`${sku}_slot_${idx}`] = detail
                    if (!productLivePrices[sku]) {
                        productLivePrices[sku] = detail
                    }
                }
            }
        })

        // 2. Daraz Category & Exact Commission Lookup
        const rawCategory = prodSkus?.category_name || prodSkus?.marketplace_category || null
        const rawCategoryPath = prodSkus?.category_path || null
        let exactCategoryCommission: number | null = null

        // Priority 1: Exact full category path match
        if (rawCategoryPath) {
            const pathKey = rawCategoryPath.toLowerCase().trim()
            if (categoryCommissionMap.has(pathKey)) {
                exactCategoryCommission = categoryCommissionMap.get(pathKey)!
            } else {
                const normalized = pathKey.replace(/\s*>\s*/g, ' > ')
                if (categoryCommissionMap.has(normalized)) {
                    exactCategoryCommission = categoryCommissionMap.get(normalized)!
                }
            }
        }

        // Priority 2: Fallback to leaf category name
        if (exactCategoryCommission === null && rawCategory) {
            const key = rawCategory.toLowerCase().trim()
            if (categoryCommissionMap.has(key)) {
                exactCategoryCommission = categoryCommissionMap.get(key)!
            } else {
                for (const [k, r] of Array.from(categoryCommissionMap.entries())) {
                    if (k.includes(key) || key.includes(k)) {
                        exactCategoryCommission = r
                        break
                    }
                }
            }
        }

        // Priority is exact leaf category commission from daraz_category_commissions.
        // Fallback to products table commission_percent, else 25%
        const dbComm = prodSkus.commission_percent
        let rawCommissionRate = 25.0
        let isDefaultCommission = true

        if (exactCategoryCommission !== null) {
            rawCommissionRate = exactCategoryCommission
            isDefaultCommission = false
        } else if (dbComm !== undefined && dbComm !== null) {
            rawCommissionRate = Number(dbComm)
            if (rawCommissionRate !== 25.00) {
                isDefaultCommission = false
            }
        }

        // 3. Exact breakeven price with tiered handling fee & 13% VAT rules
        const breakevenPrice = calculateExactBreakevenPrice({
            purchasingPrice,
            categoryCommissionRate: rawCommissionRate,
            otherFees: otherFeesList
        })

        const rawRegularSalesPrice = breakevenPrice * REGULAR_PRICE_MARKUP
        const regularSalesPrice = Math.ceil(rawRegularSalesPrice / 5) * 5

        const editableStats = pricesMap.get(p.product_id)
        const marketPrice = editableStats?.market_price || null
        const campaignPrice = editableStats?.campaign_price || null
        const megaCampaignPrice = editableStats?.mega_campaign_price || null

        const marketPriceProfit = marketPrice ? calculateExactProductProfit({
            sellingPrice: marketPrice,
            purchasingPrice,
            categoryCommissionRate: rawCommissionRate,
            otherFees: otherFeesList
        }).profit : null

        const campaignPriceProfit = campaignPrice ? calculateExactProductProfit({
            sellingPrice: campaignPrice,
            purchasingPrice,
            categoryCommissionRate: rawCommissionRate,
            otherFees: otherFeesList
        }).profit : null

        const megaCampaignPriceProfit = megaCampaignPrice ? calculateExactProductProfit({
            sellingPrice: megaCampaignPrice,
            purchasingPrice,
            categoryCommissionRate: rawCommissionRate,
            otherFees: otherFeesList
        }).profit : null

        // 4. Live selling price determination for handling fee from Live 1 to 4
        let liveSellingPrice: number | null = null
        if (prodSkus.sales_priority && prodSkus.priority_seller_account) {
            const pAcc = String(prodSkus.priority_seller_account).toLowerCase().trim()
            for (let i = 0; i < 4; i++) {
                const acc = rawAccounts[i] ? String(rawAccounts[i]).toLowerCase().trim() : ''
                const sku = rawSkus[i]
                if (acc.includes(pAcc) && sku) {
                    const detail = productLivePrices[`${sku}_slot_${i}`] || productLivePrices[sku]
                    if (detail && detail.price > 0) {
                        liveSellingPrice = detail.special_price || detail.price
                        break
                    }
                }
            }
        }
        if (!liveSellingPrice) {
            for (let i = 0; i < 4; i++) {
                const sku = rawSkus[i]
                if (sku) {
                    const detail = productLivePrices[`${sku}_slot_${i}`] || productLivePrices[sku]
                    if (detail && detail.price > 0) {
                        liveSellingPrice = detail.special_price || detail.price
                        break
                    }
                }
            }
        }

        // 5. Calculate Exact Total Commission
        let exactTotalCommission: number | null = null
        let exactCommissionBreakdown: any = null

        if (exactCategoryCommission !== null) {
            const refPrice = liveSellingPrice || marketPrice || campaignPrice || megaCampaignPrice || regularSalesPrice || 0
            if (refPrice > 0) {
                const breakdown = calculateDarazFeeBreakdown({
                    salesPrice: refPrice,
                    categoryCommissionRate: exactCategoryCommission,
                    otherFees: otherFeesList
                })
                exactTotalCommission = parseFloat(breakdown.totalEffectiveFeePercent.toFixed(2))
                exactCommissionBreakdown = {
                    rawCategoryRate: exactCategoryCommission,
                    effectiveCategoryRate: parseFloat(breakdown.effectiveCommissionRate.toFixed(2)),
                    handlingFee: breakdown.handlingFeeDetail?.totalFee || 0,
                    handlingFeeBracket: breakdown.handlingFeeDetail?.bracketLabel || '',
                    handlingFeePercent: parseFloat(((breakdown.handlingFeeDetail?.totalFee || 0) / refPrice * 100).toFixed(2)),
                    otherFeesPercent: parseFloat((breakdown.otherFeeDetails.filter(f => f.id !== 'handling_fee').reduce((sum, f) => sum + f.deductionAmount, 0) / refPrice * 100).toFixed(2)),
                    referencePrice: refPrice,
                    isLivePrice: !!liveSellingPrice
                }
            } else {
                const activeOtherFeesPct = otherFeesList
                    .filter(f => f.is_active && f.type === 'percentage')
                    .reduce((sum, f) => sum + (f.apply_vat ? f.rate * 1.13 : f.rate), 0)
                exactTotalCommission = parseFloat(((exactCategoryCommission * 1.13) + activeOtherFeesPct).toFixed(2))
            }
        }

        const websitePrices = websitePricesMap.get(p.product_id) || { regular_price: null, special_price: null }

        const mrpPrice = (p.product_id && mrpMapById.has(p.product_id))
            ? mrpMapById.get(p.product_id)
            : (p.product_name ? mrpMapByName.get(p.product_name.toLowerCase().trim()) : null)

        const salesEntry = soldQtyMap.get(p.product_id)
        const productCompetitors = competitorMap[p.product_id] || []
        const weeklyCompetitorSold = productCompetitors.reduce((sum, c) => sum + (c.sold_7d || 0), 0)
        const hasPriceAlert = productCompetitors.some(c => c.is_price_updated_7d)

        const dbSkuPricesForProd = skuPricesMap.get(String(p.product_id)) || {}
        const effectiveSkuPrices: Record<number, SkuPriceSet> = { ...dbSkuPricesForProd }
        for (let slot = 1; slot <= 4; slot++) {
            const sku = rawSkus[slot - 1]
            if (sku && !effectiveSkuPrices[slot] && (marketPrice !== null || campaignPrice !== null || megaCampaignPrice !== null)) {
                effectiveSkuPrices[slot] = {
                    seller_sku: sku,
                    market_price: marketPrice,
                    campaign_price: campaignPrice,
                    mega_campaign_price: megaCampaignPrice
                }
            }
        }

        return {
            sku_prices: effectiveSkuPrices,
            sku_urls: Object.keys(productSkuUrls).length > 0 ? productSkuUrls : undefined,
            product_id: p.product_id,
            product_name: p.product_name,
            image_url: p.image_url,
            seller_skus: skus,
            seller_sku1: prodSkus.seller_sku1 || null,
            seller_sku2: prodSkus.seller_sku2 || null,
            seller_sku3: prodSkus.seller_sku3 || null,
            seller_sku4: prodSkus.seller_sku4 || null,
            seller_account1: prodSkus.seller_account1 || null,
            seller_account2: prodSkus.seller_account2 || null,
            seller_account3: prodSkus.seller_account3 || null,
            seller_account4: prodSkus.seller_account4 || null,
            seller_accounts: sellerAccounts,
            purchasing_price: purchasingPrice,
            purchasing_remark: purchasingRemark,
            commission_percent: rawCommissionRate,
            is_default_commission: isDefaultCommission,
            breakeven_price: breakevenPrice,
            regular_sales_price: regularSalesPrice,
            market_price: marketPrice,
            market_price_profit: marketPriceProfit,
            campaign_price: campaignPrice,
            campaign_price_profit: campaignPriceProfit,
            mega_campaign_price: megaCampaignPrice,
            mega_campaign_price_profit: megaCampaignPriceProfit,
            updated_at: editableStats?.updated_at || null,
            live_prices: productLivePrices,
            website_regular_price: websitePrices.regular_price,
            website_special_price: websitePrices.special_price,
            fmarket_price: fmarketPricesMap.get(p.product_id) ?? null,
            mrp_price: mrpPrice || null,
            sold_qty: salesEntry ? salesEntry.total : 0,
            sold_qty_by_account: salesEntry ? salesEntry.accounts : {},
            sales_priority: prodSkus.sales_priority || false,
            priority_seller_account: prodSkus.priority_seller_account || null,
            is_price_locked: prodSkus?.is_price_locked || false,
            is_new_pushed: prodSkus?.is_new_pushed || false,
            pushed_at: prodSkus?.pushed_at || null,
            is_final_stock_locked: prodSkus?.is_final_stock_locked || false,
            final_stock_qty: prodSkus?.final_stock_qty != null ? prodSkus.final_stock_qty : null,
            final_stock_error: prodSkus?.final_stock_error || null,
            final_stock_locked_at: prodSkus?.final_stock_locked_at || null,
            competitors: productCompetitors,
            weekly_competitor_sold: weeklyCompetitorSold,
            has_price_alert: hasPriceAlert,
            daraz_category: rawCategory,
            category_path: rawCategoryPath,
            exact_category_commission: exactCategoryCommission,
            exact_total_commission: exactTotalCommission,
            exact_commission_breakdown: exactCommissionBreakdown
        }
    })

    // Sort by sold_qty descending, or by is_new_pushed desc if selected option is 'new_listed'
    if (days === 'new_listed') {
        result.sort((a, b) => {
            if (a.is_new_pushed && !b.is_new_pushed) return -1
            if (!a.is_new_pushed && b.is_new_pushed) return 1
            if (a.is_new_pushed && b.is_new_pushed) {
                const timeA = a.pushed_at ? new Date(a.pushed_at).getTime() : 0
                const timeB = b.pushed_at ? new Date(b.pushed_at).getTime() : 0
                if (timeA !== timeB) return timeB - timeA
            }
            return (b.sold_qty || 0) - (a.sold_qty || 0)
        })
    } else {
        result.sort((a, b) => (b.sold_qty || 0) - (a.sold_qty || 0))
    }

    return result
}

export async function updateDarazAvgPrice(productId: string, data: { market_price?: number | null, campaign_price?: number | null, mega_campaign_price?: number | null }) {
    const supabase = await createClient()

    // Assuming daraz_avg_prices exists. If not, this triggers an error you'll know to run the SQL migration.
    // Try to update first, if it fails, maybe insert
    const { data: existing, error: fetchErr } = await supabase
        .from('daraz_avg_prices')
        .select('product_id')
        .eq('product_id', productId)
        .maybeSingle()

    if (fetchErr) {
        throw new Error('Database error. Did you run the SQL migration?')
    }

    if (existing) {
        const { error } = await supabase
            .from('daraz_avg_prices')
            .update(data)
            .eq('product_id', productId)
        if (error) throw new Error(error.message)
    } else {
        const { error } = await supabase
            .from('daraz_avg_prices')
            .insert([{ product_id: productId, ...data }])
        if (error) throw new Error(error.message)
    }

    revalidatePath('/dashboard/sales/daraz/average-sales-price')
    return { success: true }
}

export async function bulkUpdateDarazAvgPrice(updates: { product_id: string, market_price?: number | null, campaign_price?: number | null, mega_campaign_price?: number | null }[]) {
    const supabase = await createClient()

    if (!updates || updates.length === 0) return { success: true }

    // Single upsert replaces NÃ—2 (SELECT + UPDATE/INSERT) loop.
    // Requires unique index on daraz_avg_prices(product_id) â€” see migration 20260820_add_missing_indexes.sql
    const rows = updates.map(update => {
        const row: any = { product_id: update.product_id }
        if (update.market_price !== undefined) row.market_price = update.market_price
        if (update.campaign_price !== undefined) row.campaign_price = update.campaign_price
        if (update.mega_campaign_price !== undefined) row.mega_campaign_price = update.mega_campaign_price
        return row
    })

    // Process in batches of 500 to stay within Supabase request size limits
    const BATCH_SIZE = 500
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
        const batch = rows.slice(i, i + BATCH_SIZE)
        const { error } = await supabase
            .from('daraz_avg_prices')
            .upsert(batch, { onConflict: 'product_id', ignoreDuplicates: false })
        if (error) {
            console.error('[bulkUpdateDarazAvgPrice] Upsert error:', error.message)
            throw new Error(error.message)
        }
    }

    revalidatePath('/dashboard/sales/daraz/average-sales-price')
    return { success: true }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ Per-SKU prices (Live 1-4 slots) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export interface SkuPriceInput {
    slot: number // 1..4
    seller_sku?: string | null
    market_price: number | null
    campaign_price: number | null
    mega_campaign_price: number | null
}

async function getWritableClient() {
    try {
        return await createAdminClient()
    } catch {
        return await createClient()
    }
}

/**
 * Upsert per-SKU prices for one product. Slots passed in replace those slots' values.
 * Also mirrors the first slot that has a value into the global daraz_avg_prices row so legacy
 * tools (bulk markups, website sync, etc.) keep working.
 */
export async function saveSkuPrices(productId: string, slots: SkuPriceInput[]) {
    const supabase = await getWritableClient()
    const clean = (v: number | null | undefined) => (v != null && !isNaN(Number(v)) && Number(v) > 0 ? Number(v) : null)

    const rows = slots
        .filter(s => s.slot >= 1 && s.slot <= 4)
        .map(s => ({
            product_id: productId,
            slot: s.slot,
            seller_sku: s.seller_sku || null,
            market_price: clean(s.market_price),
            campaign_price: clean(s.campaign_price),
            mega_campaign_price: clean(s.mega_campaign_price),
            updated_at: new Date().toISOString()
        }))

    if (rows.length === 0) return { success: true }

    const { error } = await supabase.from('daraz_sku_prices').upsert(rows, { onConflict: 'product_id,slot' })
    if (error) throw new Error(`${error.message}. Did you run migration 20261207_create_daraz_sku_prices.sql?`)

    // Mirror lowest slot with a value into global price (fallback for legacy features)
    const { data: all } = await supabase.from('daraz_sku_prices').select('*').eq('product_id', productId).order('slot', { ascending: true })
    const first = (key: 'market_price' | 'campaign_price' | 'mega_campaign_price') => {
        const r = (all || []).find((x: any) => x[key] != null)
        return r ? Number(r[key]) : null
    }
    await updateDarazAvgPrice(productId, {
        market_price: first('market_price'),
        campaign_price: first('campaign_price'),
        mega_campaign_price: first('mega_campaign_price')
    })

    inMemoryAvgPricesCache.clear()
    revalidatePath('/dashboard/sales/daraz/average-sales-price')
    return { success: true }
}

/**
 * Bulk upsert per-SKU prices for multiple products and mirror first-slot prices to daraz_avg_prices.
 */
export async function bulkSaveSkuPrices(updates: { product_id: string, slots: SkuPriceInput[] }[]) {
    if (!updates || updates.length === 0) return { success: true }
    const supabase = await getWritableClient()
    const clean = (v: number | null | undefined) => (v != null && !isNaN(Number(v)) && Number(v) > 0 ? Number(v) : null)
    const now = new Date().toISOString()

    const rows: any[] = []
    const globalUpdates: { product_id: string, market_price?: number | null, campaign_price?: number | null, mega_campaign_price?: number | null }[] = []

    for (const u of updates) {
        const sortedSlots = [...(u.slots || [])].filter(s => s.slot >= 1 && s.slot <= 4).sort((a, b) => a.slot - b.slot)
        for (const s of sortedSlots) {
            rows.push({
                product_id: u.product_id,
                slot: s.slot,
                seller_sku: s.seller_sku || null,
                market_price: clean(s.market_price),
                campaign_price: clean(s.campaign_price),
                mega_campaign_price: clean(s.mega_campaign_price),
                updated_at: now
            })
        }
        if (sortedSlots.length > 0) {
            const firstVal = (key: 'market_price' | 'campaign_price' | 'mega_campaign_price') => {
                const found = sortedSlots.find(s => clean(s[key]) != null)
                return found ? clean(found[key]) : null
            }
            globalUpdates.push({
                product_id: u.product_id,
                market_price: firstVal('market_price'),
                campaign_price: firstVal('campaign_price'),
                mega_campaign_price: firstVal('mega_campaign_price')
            })
        }
    }

    const BATCH_SIZE = 500
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
        const batch = rows.slice(i, i + BATCH_SIZE)
        const { error } = await supabase.from('daraz_sku_prices').upsert(batch, { onConflict: 'product_id,slot' })
        if (error) {
            throw new Error(`${error.message}. Did you run migration 20261207_create_daraz_sku_prices.sql?`)
        }
    }

    if (globalUpdates.length > 0) {
        await bulkUpdateDarazAvgPrice(globalUpdates)
    }

    inMemoryAvgPricesCache.clear()
    revalidatePath('/dashboard/sales/daraz/average-sales-price')
    return { success: true }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ Google Sheet sync â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Layout (A..W):
// S.N | Product Name | Seller SKU 1 | SKU1 Daraz | SKU1 Campaign | SKU1 Mega | ... (x4) |
// Purchasing Price | Commission (%) | Breakeven Price | Regular Sales Price | Product ID (DO NOT EDIT)

const SHEET_ID = '1ztKJH0rrE1Od2lXJA2f8AoQ_FQ3fmnpqQietx2ZulZE'
const SHEET_TAB = 'Daraz Avg Price'
const RANGE = `${SHEET_TAB}!A:W`
const SHEET_LAST_COL = 'W'
const SHEET_ID_HEADER = 'Product ID (DO NOT EDIT)'

function buildSheetHeaders() {
    const h = ['S.N', 'Product Name']
    for (let n = 1; n <= 4; n++) {
        h.push(`Seller SKU ${n}`, `SKU${n} Daraz`, `SKU${n} Campaign`, `SKU${n} Mega`)
    }
    h.push('Purchasing Price', 'Commission (%)', 'Breakeven Price', 'Regular Sales Price', SHEET_ID_HEADER)
    return h
}

function parseSheetPrice(v: any): number | null {
    if (v === undefined || v === null || String(v).trim() === '') return null
    const n = parseFloat(String(v).replace(/[^0-9.]/g, ''))
    return isNaN(n) || n <= 0 ? null : n
}

export async function syncDarazAvgPricesGoogleSheets() {
    try {
        const sheets = await getGoogleSheetsClient()
        const appData = await getDarazAvgPrices(60, true)

        // App -> Sheet. ('Sync with Sheets' never overwrites the DB; use 'Sync by Sheet' to pull.)
        const writeValues: string[][] = [buildSheetHeaders()]
        appData.forEach((item, index) => {
            const skus = [item.seller_sku1, item.seller_sku2, item.seller_sku3, item.seller_sku4]
            const row: string[] = [String(index + 1), item.product_name || '']
            for (let slot = 1; slot <= 4; slot++) {
                const sp = item.sku_prices?.[slot]
                row.push(
                    skus[slot - 1] || '',
                    sp?.market_price != null ? String(sp.market_price) : '',
                    sp?.campaign_price != null ? String(sp.campaign_price) : '',
                    sp?.mega_campaign_price != null ? String(sp.mega_campaign_price) : ''
                )
            }
            row.push(
                item.purchasing_price.toFixed(2),
                (item.commission_percent !== null ? item.commission_percent : 25).toFixed(2) + '%',
                item.breakeven_price.toFixed(2),
                item.regular_sales_price.toFixed(2),
                item.product_id
            )
            writeValues.push(row)
        })

        // Clear the whole tab area first (old layouts may have different widths)
        await sheets.spreadsheets.values.clear({
            spreadsheetId: SHEET_ID,
            range: `${SHEET_TAB}!A1:Z${Math.max(1000, writeValues.length + 5)}`
        }).catch(() => { })

        await sheets.spreadsheets.values.update({
            spreadsheetId: SHEET_ID,
            range: `${SHEET_TAB}!A1:${SHEET_LAST_COL}${writeValues.length}`,
            valueInputOption: 'USER_ENTERED',
            requestBody: { values: writeValues }
        })

        revalidatePath('/dashboard/sales/daraz/average-sales-price')
        return { success: true, message: 'Synced successfully with Google Sheets' }
    } catch (error: any) {
        console.error('Sync Error:', error)
        return { success: false, message: error.message || 'Unknown error occurred during sync' }
    }
}

export async function pullDarazAvgPricesFromGoogleSheets() {
    try {
        const sheets = await getGoogleSheetsClient()
        const appData = await getDarazAvgPrices(60, true)

        const response = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: RANGE })
        const rows = response?.data?.values || []
        const headerRow: string[] = (rows[0] || []).map((h: any) => String(h || '').trim())
        if (rows.length < 2) return { success: true, message: 'Sheet has no data rows' }

        const idCol = headerRow.indexOf(SHEET_ID_HEADER)
        if (idCol === -1) {
            return { success: false, message: `Column "${SHEET_ID_HEADER}" not found. Run "Webapp to Sheet" first to create the new layout.` }
        }
        const groups = [1, 2, 3, 4].map(n => ({
            skuCol: headerRow.indexOf(`Seller SKU ${n}`),
            marketCol: headerRow.indexOf(`SKU${n} Daraz`),
            campaignCol: headerRow.indexOf(`SKU${n} Campaign`),
            megaCol: headerRow.indexOf(`SKU${n} Mega`)
        }))
        if (groups.every(g => g.marketCol === -1)) {
            return { success: false, message: 'New per-SKU columns not found in sheet. Run "Webapp to Sheet" first to create the new layout.' }
        }

        const appMap = new Map(appData.map(i => [String(i.product_id), i]))
        let updatedProducts = 0
        let skipped = 0

        for (let r = 1; r < rows.length; r++) {
            const row = rows[r]
            const productId = row[idCol] ? String(row[idCol]).trim() : ''
            const item = productId ? appMap.get(productId) : undefined
            if (!item) continue

            const appSkus = [item.seller_sku1, item.seller_sku2, item.seller_sku3, item.seller_sku4]
            const changes: SkuPriceInput[] = []

            groups.forEach((g, gi) => {
                if (g.marketCol === -1) return
                const sheetSku = g.skuCol !== -1 && row[g.skuCol] ? String(row[g.skuCol]).trim().toLowerCase() : ''
                // Match by SKU text (safe if SKU order changed in app); fall back to same position
                const slot = sheetSku ? appSkus.findIndex(s => s && s.trim().toLowerCase() === sheetSku) + 1 : (appSkus[gi] ? gi + 1 : 0)
                if (slot <= 0) {
                    if (sheetSku) skipped++
                    return
                }
                const market = parseSheetPrice(g.marketCol !== -1 ? row[g.marketCol] : null)
                const campaign = parseSheetPrice(g.campaignCol !== -1 ? row[g.campaignCol] : null)
                const mega = parseSheetPrice(g.megaCol !== -1 ? row[g.megaCol] : null)
                // Empty cell = "no change"
                if (market === null && campaign === null && mega === null) return

                const existing = item.sku_prices?.[slot]
                const next = {
                    market_price: market ?? existing?.market_price ?? null,
                    campaign_price: campaign ?? existing?.campaign_price ?? null,
                    mega_campaign_price: mega ?? existing?.mega_campaign_price ?? null
                }
                const same = next.market_price === (existing?.market_price ?? null)
                    && next.campaign_price === (existing?.campaign_price ?? null)
                    && next.mega_campaign_price === (existing?.mega_campaign_price ?? null)
                if (same) return
                changes.push({ slot, seller_sku: appSkus[slot - 1] || null, ...next })
            })

            if (changes.length > 0) {
                await saveSkuPrices(item.product_id, changes)
                updatedProducts++
            }
        }

        revalidatePath('/dashboard/sales/daraz/average-sales-price')
        return {
            success: true,
            message: `Pulled per-SKU prices for ${updatedProducts} product(s)` + (skipped ? ` (${skipped} SKU cell(s) skipped: SKU not found in app)` : '')
        }
    } catch (error: any) {
        console.error('Pull Sync Error:', error)
        return { success: false, message: error.message || 'Unknown error occurred during pull' }
    }
}

export interface StoreSyncStatusEntry {
    store_id: string
    store_name: string
    last_synced_at: string | null
    synced_count: number
    sync_error: string | null
}

export async function getDarazStoreSyncStatus(): Promise<Record<string, StoreSyncStatusEntry>> {
    try {
        const supabase = await createAdminClient()
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', 'daraz_store_sync_status')
            .maybeSingle()
        if (data?.value && typeof data.value === 'object') {
            return data.value as Record<string, StoreSyncStatusEntry>
        }
    } catch {
        // ignore
    }
    return {}
}

export async function syncLiveSellerPrices(opts?: { storeId?: string; useAdminClient?: boolean }) {
    try {
        const supabase = opts?.useAdminClient ? await createAdminClient() : await createClient()
        const adminSupabase = await createAdminClient()
        const appKey = process.env.NEXT_PUBLIC_DARAZ_APP_KEY
        const appSecret = process.env.DARAZ_APP_SECRET
        const apiUrl = process.env.DARAZ_API_URL || 'https://api.daraz.com.np/rest'

        if (!appKey || !appSecret) {
            throw new Error('Missing Daraz API credentials')
        }

        let tokenQuery = supabase.from('daraz_api_tokens').select('*').eq('app_type', 'order')
        if (opts?.storeId) {
            tokenQuery = tokenQuery.eq('store_id', opts.storeId)
        }
        const { data: tokens, error: tokensErr } = await tokenQuery
        if (tokensErr || !tokens || tokens.length === 0) {
            throw new Error(opts?.storeId ? 'No Daraz API token found for the selected store' : 'No connected seller stores found')
        }

        // Load store display names from online_stores as fallback
        const { data: onlineStores } = await adminSupabase
            .from('online_stores')
            .select('id, seller_account')
        const onlineStoreNameById = new Map<string, string>(
            (onlineStores || []).map((s: any) => [String(s.id), String(s.seller_account || '')])
        )

        const allLivePricesToUpsert: any[] = []
        const activeSkusPerStore = new Map<string, Set<string>>()
        const failedStores = new Map<string, string>() // store_id -> reason (skip cleanup so live prices are not wiped)
        const syncedCountPerStore = new Map<string, number>()

        for (const token of tokens) {
            const storeName =
                onlineStoreNameById.get(String(token.store_id)) ||
                STORE_NAME_MAP[token.account] ||
                (token.account ? token.account.split('@')[0] : 'Unknown Store')
            const limit = 50
            let offset = 0
            let hasMore = true
            activeSkusPerStore.set(token.store_id, new Set<string>())
            syncedCountPerStore.set(token.store_id, 0)

            while (hasMore) {
                const params: Record<string, any> = {
                    app_key: appKey,
                    access_token: token.access_token,
                    timestamp: new Date().getTime(),
                    sign_method: 'sha256',
                    filter: 'all',
                    limit: limit,
                    offset: offset
                }

                const apiPath = '/products/get'
                const keys = Object.keys(params).sort()
                let str = apiPath
                keys.forEach(k => { str += k + params[k] })
                params.sign = crypto.createHmac('sha256', appSecret).update(str).digest('hex').toUpperCase()

                try {
                    const res = await axios.get(`${apiUrl}${apiPath}`, { params })
                    if (res.data?.code && String(res.data.code) !== '0') {
                        failedStores.set(token.store_id, `${storeName}: ${res.data.message || 'API error ' + res.data.code}`)
                        console.error(`Daraz API error for ${storeName}:`, res.data.code, res.data.message)
                        hasMore = false
                        break
                    }
                    const data = res.data?.data?.products || []

                    for (const prod of data) {
                        const skus = prod.skus || []
                        for (const sku of skus) {
                            if (sku.SellerSku) {
                                const statusVal = (sku.Status || sku.status || prod.primary_status || prod.status || 'active').toString().toLowerCase()
                                const isInactive = statusVal === 'inactive' || statusVal === 'deleted' || statusVal === 'suspended' || statusVal === 'deactivated'

                                if (!isInactive) {
                                    activeSkusPerStore.get(token.store_id)!.add(sku.SellerSku.toLowerCase().trim())

                                    let stockQty = 0

                                    // 1. Check Multi-Warehouse Inventories first
                                    if (Array.isArray(sku.multiWarehouseInventories) && sku.multiWarehouseInventories.length > 0) {
                                        const mwSum = sku.multiWarehouseInventories.reduce((acc: number, item: any) => {
                                            const q = parseInt(item.totalQuantity ?? item.quantity ?? item.sellableQuantity ?? item.multiWarehouseQuantity ?? 0)
                                            return acc + (isNaN(q) ? 0 : q)
                                        }, 0)
                                        if (mwSum > 0) stockQty = mwSum
                                    }

                                    // 2. Check Available field if stockQty still 0
                                    if (stockQty === 0 && (sku.Available !== undefined && sku.Available !== null || sku.available !== undefined && sku.available !== null)) {
                                        const avail = parseInt(sku.Available ?? sku.available)
                                        if (!isNaN(avail) && avail > 0) stockQty = avail
                                    }

                                    // 3. Fallback to standard quantity field
                                    if (stockQty === 0 && sku.quantity !== undefined && sku.quantity !== null) {
                                        const q = parseInt(sku.quantity)
                                        if (!isNaN(q)) stockQty = q
                                    }

                                    syncedCountPerStore.set(token.store_id, (syncedCountPerStore.get(token.store_id) || 0) + 1)
                                    allLivePricesToUpsert.push({
                                        store_id: token.store_id,
                                        store_name: storeName,
                                        seller_sku: sku.SellerSku,
                                        sku_id: sku.SkuId ? String(sku.SkuId) : null,
                                        price: parseFloat(sku.price) || 0,
                                        special_price: sku.special_price ? parseFloat(sku.special_price) : null,
                                        quantity: stockQty,
                                        updated_at: new Date().toISOString()
                                    })
                                }
                            }
                        }
                    }

                    if (data.length < limit) {
                        hasMore = false
                    } else {
                        offset += limit
                        await new Promise(r => setTimeout(r, 200)) // rate limit protection
                        if (offset > 15000) hasMore = false // fail safe
                    }
                } catch (err: any) {
                    console.error(`Failed to fetch live prices & stock for ${storeName} at offset ${offset}:`, err.message)
                    failedStores.set(token.store_id, `${storeName}: ${err.message}`)
                    hasMore = false // break this store loop on error and continue to next
                }
            }
        }

        if (allLivePricesToUpsert.length > 0) {
            // Upsert active SKUs in batches of 500
            for (let i = 0; i < allLivePricesToUpsert.length; i += 500) {
                const batch = allLivePricesToUpsert.slice(i, i + 500)
                const { error: upsertErr } = await supabase.from('daraz_live_prices').upsert(batch, { onConflict: 'store_id,seller_sku' })
                if (upsertErr) {
                    // Fallback retry if 'status' column doesn't exist in DB schema yet
                    if (upsertErr.message.includes('status') || upsertErr.code === 'PGRST204') {
                        const batchWithoutStatus = batch.map(({ status, ...rest }) => rest)
                        const { error: retryErr } = await supabase.from('daraz_live_prices').upsert(batchWithoutStatus, { onConflict: 'store_id,seller_sku' })
                        if (retryErr) {
                            console.error('Failed to upsert daraz live prices fallback batch:', retryErr.message)
                            throw new Error(`Failed to upsert daraz live prices batch: ${retryErr.message}`)
                        }
                    } else {
                        console.error('Failed to upsert daraz live prices batch:', upsertErr.message)
                        throw new Error(`Failed to upsert daraz live prices batch: ${upsertErr.message}`)
                    }
                }
            }
        }

        // Clean up: Delete any old SKUs in daraz_live_prices that are now inactive or deleted in Daraz
        for (const token of tokens) {
            const activeSet = activeSkusPerStore.get(token.store_id)
            // Never clean up a store whose fetch failed (or returned nothing): it would wipe its live prices
            if (activeSet && activeSet.size > 0 && !failedStores.has(token.store_id)) {
                const { data: existingRows } = await supabase
                    .from('daraz_live_prices')
                    .select('seller_sku')
                    .eq('store_id', token.store_id)

                if (existingRows && existingRows.length > 0) {
                    const toDelete = existingRows
                        .map(r => r.seller_sku)
                        .filter(sku => sku && !activeSet.has(sku.toLowerCase().trim()))

                    if (toDelete.length > 0) {
                        for (let i = 0; i < toDelete.length; i += 100) {
                            const chunk = toDelete.slice(i, i + 100)
                            await supabase
                                .from('daraz_live_prices')
                                .delete()
                                .eq('store_id', token.store_id)
                                .in('seller_sku', chunk)
                        }
                    }
                }
            }
        }

        // Persist per-store last_synced_at & sync_error for Daily Analysis & Average Sales visibility
        const syncedAtIso = new Date().toISOString()
        const existingSyncStatus = await getDarazStoreSyncStatus()
        const nextSyncStatus: Record<string, StoreSyncStatusEntry> = { ...existingSyncStatus }
        for (const token of tokens) {
            const sid = String(token.store_id)
            const sName =
                onlineStoreNameById.get(sid) ||
                STORE_NAME_MAP[token.account] ||
                (token.account ? token.account.split('@')[0] : 'Unknown Store')
            const errMsg = failedStores.get(token.store_id) || null
            nextSyncStatus[sid] = {
                store_id: sid,
                store_name: sName,
                last_synced_at: errMsg ? (existingSyncStatus[sid]?.last_synced_at || null) : syncedAtIso,
                synced_count: syncedCountPerStore.get(token.store_id) || 0,
                sync_error: errMsg,
            }
        }
        try {
            await adminSupabase.from('app_settings').upsert(
                {
                    key: 'daraz_store_sync_status',
                    value: nextSyncStatus,
                    updated_at: syncedAtIso,
                },
                { onConflict: 'key' }
            )
        } catch (syncStatusErr: any) {
            console.warn('[syncLiveSellerPrices] Failed to persist daraz_store_sync_status:', syncStatusErr?.message)
        }

        // Trigger automatic website price push if discount settings are active
        try {
            await autoUpdateWebsitePrices({ useAdminClient: opts?.useAdminClient })
        } catch (err: any) {
            console.error('[AUTO-PRICE] Auto update website prices error:', err.message)
        }

        try {
            revalidatePath('/dashboard/sales/daraz/average-sales-price')
            revalidatePath('/dashboard/sales/daraz/daily-analysis')
        } catch {
            // ignore when called outside request context
        }
        inMemoryAvgPricesCache.clear()
        const failedMsg = failedStores.size > 0 ? ` | FAILED stores (token may be expired, reconnect): ${Array.from(failedStores.values()).join('; ')}` : ''
        return {
            success: true,
            count: allLivePricesToUpsert.length,
            synced_at: syncedAtIso,
            store_status: nextSyncStatus,
            message: `Successfully synced Live Prices & Live Stock for ${allLivePricesToUpsert.length} SKUs${opts?.storeId ? '' : ' across all stores'}${failedMsg}`
        }
    } catch (error: any) {
        console.error('syncLiveSellerPrices Error:', error)
        return { success: false, message: error.message || 'Unknown error occurred during live price sync' }
    }
}

export async function syncLiveSellerPricesForProduct(productId: string) {
    try {
        const supabase = await createClient()
        const appKey = process.env.NEXT_PUBLIC_DARAZ_APP_KEY
        const appSecret = process.env.DARAZ_APP_SECRET
        const apiUrl = process.env.DARAZ_API_URL || 'https://api.daraz.com.np/rest'

        if (!appKey || !appSecret) {
            throw new Error('Missing Daraz API credentials')
        }

        const { data: skuRow, error: skuErr } = await supabase
            .from('products')
            .select('seller_sku1, seller_sku2, seller_sku3, seller_sku4')
            .eq('id', productId)
            .single()

        if (skuErr || !skuRow) throw new Error('Product not found')

        const productSkus = [skuRow.seller_sku1, skuRow.seller_sku2, skuRow.seller_sku3, skuRow.seller_sku4].filter(Boolean) as string[]
        if (productSkus.length === 0) throw new Error('Product has no seller SKUs configured')

        const { data: tokens, error: tokensErr } = await supabase.from('daraz_api_tokens').select('*').eq('app_type', 'order')
        if (tokensErr || !tokens || tokens.length === 0) {
            throw new Error('No connected seller stores found')
        }

        const allLivePricesToUpsert: any[] = []

        for (const token of tokens) {
            const storeName = STORE_NAME_MAP[token.account] || (token.account ? token.account.split('@')[0] : 'Unknown Store')

            const params: Record<string, any> = {
                app_key: appKey,
                access_token: token.access_token,
                timestamp: new Date().getTime(),
                sign_method: 'sha256',
                filter: 'all',
                sku_seller_list: JSON.stringify(productSkus)
            }

            const apiPath = '/products/get'
            const keys = Object.keys(params).sort()
            let str = apiPath
            keys.forEach(k => { str += k + params[k] })
            params.sign = crypto.createHmac('sha256', appSecret).update(str).digest('hex').toUpperCase()

            try {
                const res = await axios.get(`${apiUrl}${apiPath}`, { params })
                const data = res.data?.data?.products || []

                for (const prod of data) {
                    const skus = prod.skus || []
                    for (const sku of skus) {
                        if (sku.SellerSku) {
                            allLivePricesToUpsert.push({
                                store_id: token.store_id,
                                store_name: storeName,
                                seller_sku: sku.SellerSku,
                                sku_id: sku.SkuId ? String(sku.SkuId) : null,
                                price: parseFloat(sku.price) || 0,
                                special_price: sku.special_price ? parseFloat(sku.special_price) : null,
                                quantity: parseInt(sku.quantity) || 0,
                                updated_at: new Date().toISOString()
                            })
                        }
                    }
                }
            } catch (err: any) {
                console.error(`Failed to fetch live prices for ${storeName} for product ${productId}:`, err.message)
            }
        }

        if (allLivePricesToUpsert.length > 0) {
            const { error: upsertErr } = await supabase
                .from('daraz_live_prices')
                .upsert(allLivePricesToUpsert, { onConflict: 'store_id,seller_sku' })
            if (upsertErr) {
                console.error('Failed to upsert daraz live prices:', upsertErr.message)
                throw new Error(`Failed to upsert daraz live prices: ${upsertErr.message}`)
            }
        }

        // Trigger automatic website price push if discount settings are active
        try {
            await autoUpdateWebsitePrices()
        } catch (err: any) {
            console.error('[AUTO-PRICE] Auto update website prices error:', err.message)
        }

        revalidatePath('/dashboard/sales/daraz/average-sales-price')
        return { success: true, count: allLivePricesToUpsert.length, message: `Successfully synced live price for ${allLivePricesToUpsert.length} SKU(s) from Daraz` }
    } catch (error: any) {
        console.error('syncLiveSellerPricesForProduct Error:', error)
        return { success: false, message: error.message || 'Unknown error occurred during live price sync' }
    }
}



/**
 * Push the Daraz Price (market_price) for one product to Daraz as a special price.
 * Special price date range: today -> 4 years from today.
 */
export async function pushPriceToDaraz(productId: string, targetStoreIds?: string[], customPrice?: number) {
    try {
        let supabase
        try {
            supabase = await createAdminClient()
        } catch {
            supabase = await createClient()
        }

        const appKey = process.env.NEXT_PUBLIC_DARAZ_APP_KEY
        const appSecret = process.env.DARAZ_APP_SECRET
        const apiUrl = process.env.DARAZ_API_URL || 'https://api.daraz.com.np/rest'

        if (!appKey || !appSecret) throw new Error('Missing Daraz API credentials')

        // 1. Resolve product by UUID 'id' OR numeric 'product_id'
        let productRow: any = null

        const { data: byId } = await supabase
            .from('products')
            .select('id, product_id, seller_sku1, seller_sku2, seller_sku3, seller_sku4, regular_price, special_price, est_price')
            .eq('id', productId)
            .maybeSingle()

        productRow = byId

        if (!productRow) {
            const { data: byProdId } = await supabase
                .from('products')
                .select('id, product_id, seller_sku1, seller_sku2, seller_sku3, seller_sku4, regular_price, special_price, est_price')
                .eq('product_id', productId)
                .maybeSingle()
            productRow = byProdId
        }

        if (!productRow) throw new Error('Product not found in inventory')

        const productSkus = [productRow.seller_sku1, productRow.seller_sku2, productRow.seller_sku3, productRow.seller_sku4].filter(Boolean) as string[]
        if (productSkus.length === 0) throw new Error('Product has no seller SKUs configured')

        // 2. Resolve price in daraz_avg_prices by UUID OR string product_id
        let priceRow: any = null

        const { data: priceByUuid } = await supabase
            .from('daraz_avg_prices')
            .select('market_price')
            .eq('product_id', productRow.id)
            .maybeSingle()

        priceRow = priceByUuid

        if ((!priceRow || !priceRow.market_price) && productRow.product_id) {
            const { data: priceByProdId } = await supabase
                .from('daraz_avg_prices')
                .select('market_price')
                .eq('product_id', String(productRow.product_id))
                .maybeSingle()
            if (priceByProdId) priceRow = priceByProdId
        }

        // Per-SKU Daraz prices (Live 1-4 slots). Keyed by lowercase seller SKU.
        const perSkuPrice = new Map<string, number>()
        if (!customPrice) {
            try {
                const { data: skuRows } = await supabase
                    .from('daraz_sku_prices')
                    .select('seller_sku, market_price')
                    .eq('product_id', String(productRow.product_id))
                for (const r of skuRows || []) {
                    if (r.seller_sku && Number(r.market_price) > 0) perSkuPrice.set(String(r.seller_sku).toLowerCase().trim(), Number(r.market_price))
                }
            } catch { /* table not created yet */ }
        }

        const marketPrice = Number(customPrice) || Number(priceRow?.market_price) || Number(productRow?.special_price) || Number(productRow?.regular_price) || Number(productRow?.est_price) || 0
        if ((!marketPrice || marketPrice <= 0) && perSkuPrice.size === 0) throw new Error('Daraz Price is 0 or not set - enter a price first')

        let { data: tokens, error: tokensErr } = await supabase.from('daraz_api_tokens').select('*').eq('app_type', 'order')
        if (tokensErr || !tokens || tokens.length === 0) throw new Error('No connected seller stores found')

        if (targetStoreIds && targetStoreIds.length > 0) {
            tokens = tokens.filter(t => targetStoreIds.includes(t.store_id))
        }

        if (tokens.length === 0) throw new Error('No matching connected seller accounts found for selection')

        const { data: livePrices } = await supabase
            .from('daraz_live_prices')
            .select('seller_sku, store_id, price, sku_id')
            .in('seller_sku', productSkus)

        const storeSkuMap = new Map<string, Array<{ sku: string, skuId: string | null, currentPrice: number }>>()
        if (livePrices && livePrices.length > 0) {
            for (const lp of livePrices) {
                if (!storeSkuMap.has(lp.store_id)) storeSkuMap.set(lp.store_id, [])
                storeSkuMap.get(lp.store_id)!.push({
                    sku: lp.seller_sku,
                    skuId: lp.sku_id || null,
                    currentPrice: lp.price || 0
                })
            }
        } else {
            for (const token of tokens) {
                storeSkuMap.set(token.store_id, productSkus.map(sku => ({ sku, skuId: null, currentPrice: 0 })))
            }
        }

        const now = new Date()
        const pad = (n: number) => String(n).padStart(2, '0')
        const fmt = (d: Date) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
        const startDate = fmt(now)
        const endDate = fmt(new Date(now.getFullYear() + 4, now.getMonth(), now.getDate()))

        const results: { store: string; skus: string[]; success: boolean; message: string }[] = []

        for (const token of tokens) {
            const skusForStore = storeSkuMap.get(token.store_id)
            if (!skusForStore || skusForStore.length === 0) continue

            const storeName = STORE_NAME_MAP[token.account] || token.account

            // Daraz now requires SkuId (not SellerSku). Use SkuId if available, else fall back to SellerSku.
            const skuXml = skusForStore.map(({ sku, skuId, currentPrice }) => {
                const skuMarketPrice = perSkuPrice.get(String(sku).toLowerCase().trim()) || marketPrice
                if (!skuMarketPrice || skuMarketPrice <= 0) return ''
                const regularPrice = currentPrice > skuMarketPrice
                    ? currentPrice
                    : Math.ceil(skuMarketPrice * 1.2)
                // Daraz requires SkuId now; SellerSku is deprecated
                const identifierXml = skuId
                    ? '<SkuId>' + skuId + '</SkuId>'
                    : '<SellerSku><![CDATA[' + sku + ']]></SellerSku>'
                return '<Sku>' +
                    identifierXml +
                    '<Price>' + regularPrice.toFixed(2) + '</Price>' +
                    '<SalePrice>' + skuMarketPrice.toFixed(2) + '</SalePrice>' +
                    '<SaleStartDate>' + startDate + '</SaleStartDate>' +
                    '<SaleEndDate>' + endDate + '</SaleEndDate>' +
                    '</Sku>'
            }).join('')

            const xmlPayload = '<Request><Product><Skus>' + skuXml + '</Skus></Product></Request>'

            const apiPath = '/product/price_quantity/update'
            const callParams: Record<string, any> = {
                app_key: appKey,
                access_token: token.access_token,
                timestamp: String(new Date().getTime()),
                sign_method: 'sha256',
                payload: xmlPayload
            }
            const sortedKeys = Object.keys(callParams).sort()
            let signStr = apiPath
            sortedKeys.forEach(k => { signStr += k + callParams[k] })
            callParams.sign = crypto.createHmac('sha256', appSecret).update(signStr).digest('hex').toUpperCase()

            try {
                const res = await axios.post(apiUrl + apiPath, null, { params: callParams })
                const code = String(res.data?.code)
                if (code === '0') {
                    results.push({ store: storeName, skus: skusForStore.map(s => s.sku), success: true, message: 'Price pushed' })
                } else {
                    const detail = res.data?.detail ? JSON.stringify(res.data.detail) : ''
                    results.push({ store: storeName, skus: skusForStore.map(s => s.sku), success: false, message: `${res.data?.message || 'API error code ' + code} ${detail}` })
                }
            } catch (err: any) {
                results.push({ store: storeName, skus: skusForStore.map(s => s.sku), success: false, message: err?.response?.data?.message || err.message })
            }
        }

        const anySuccess = results.some(r => r.success)
        const summary = results.map(r => r.store + ': ' + r.message).join(' | ')

        return { success: anySuccess, message: summary, results }

    } catch (error: any) {
        console.error('pushPriceToDaraz Error:', error)
        return { success: false, message: error.message || 'Unknown error' }
    }
}


export interface SkuPushEntry {
    seller_sku: string
    store_id?: string | null // preferred: exact store
    account?: string | null  // fallback: seller account name (e.g. "Balaju Shop")
    price: number
}

/**
 * Push a different Daraz special price for each seller SKU (each SKU belongs to one seller account/store).
 * Special price date range: today -> 4 years from today.
 */
export async function pushSkuPricesToDaraz(entries: SkuPushEntry[]) {
    try {
        let supabase
        try {
            supabase = await createAdminClient()
        } catch {
            supabase = await createClient()
        }

        const appKey = process.env.NEXT_PUBLIC_DARAZ_APP_KEY
        const appSecret = process.env.DARAZ_APP_SECRET
        const apiUrl = process.env.DARAZ_API_URL || 'https://api.daraz.com.np/rest'
        if (!appKey || !appSecret) throw new Error('Missing Daraz API credentials')

        const valid = (entries || []).filter(e => e.seller_sku && Number(e.price) > 0)
        if (valid.length === 0) throw new Error('No SKU with a Daraz price to push')

        const { data: tokens, error: tokensErr } = await supabase.from('daraz_api_tokens').select('*').eq('app_type', 'order')
        if (tokensErr || !tokens || tokens.length === 0) throw new Error('No connected seller stores found')

        const resolveToken = (e: SkuPushEntry) => {
            if (e.store_id) {
                const t = tokens.find((x: any) => x.store_id === e.store_id)
                if (t) return t
            }
            if (e.account) {
                const a = e.account.toLowerCase().trim()
                return tokens.find((x: any) => {
                    const n = (STORE_NAME_MAP[x.account] || '').toLowerCase()
                    return (n && (a.includes(n) || n.includes(a))) || String(x.account || '').toLowerCase().includes(a)
                }) || null
            }
            return null
        }

        const { data: liveRows } = await supabase
            .from('daraz_live_prices')
            .select('seller_sku, store_id, price, sku_id')
            .in('seller_sku', valid.map(v => v.seller_sku))

        const now = new Date()
        const pad = (n: number) => String(n).padStart(2, '0')
        const fmt = (d: Date) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
        const startDate = fmt(now)
        const endDate = fmt(new Date(now.getFullYear() + 4, now.getMonth(), now.getDate()))

        // Group by store token
        const groups = new Map<string, { token: any, items: SkuPushEntry[] }>()
        const results: { store: string; skus: string[]; success: boolean; message: string }[] = []
        for (const e of valid) {
            const token = resolveToken(e)
            if (!token) {
                results.push({ store: e.account || 'Unknown', skus: [e.seller_sku], success: false, message: 'Seller account not connected' })
                continue
            }
            if (!groups.has(token.store_id)) groups.set(token.store_id, { token, items: [] })
            groups.get(token.store_id)!.items.push(e)
        }

        for (const { token, items } of Array.from(groups.values())) {
            const storeName = STORE_NAME_MAP[token.account] || token.account
            const skuXml = items.map(e => {
                const live = (liveRows || []).find((l: any) => l.store_id === token.store_id && String(l.seller_sku).toLowerCase() === e.seller_sku.toLowerCase())
                const salePrice = Number(e.price)
                const currentPrice = Number(live?.price) || 0
                const regularPrice = currentPrice > salePrice ? currentPrice : Math.ceil(salePrice * 1.2)
                const identifierXml = live?.sku_id
                    ? '<SkuId>' + live.sku_id + '</SkuId>'
                    : '<SellerSku><![CDATA[' + e.seller_sku + ']]></SellerSku>'
                return '<Sku>' + identifierXml +
                    '<Price>' + regularPrice.toFixed(2) + '</Price>' +
                    '<SalePrice>' + salePrice.toFixed(2) + '</SalePrice>' +
                    '<SaleStartDate>' + startDate + '</SaleStartDate>' +
                    '<SaleEndDate>' + endDate + '</SaleEndDate>' +
                    '</Sku>'
            }).join('')

            const apiPath = '/product/price_quantity/update'
            const callParams: Record<string, any> = {
                app_key: appKey,
                access_token: token.access_token,
                timestamp: String(new Date().getTime()),
                sign_method: 'sha256',
                payload: '<Request><Product><Skus>' + skuXml + '</Skus></Product></Request>'
            }
            let signStr = apiPath
            Object.keys(callParams).sort().forEach(k => { signStr += k + callParams[k] })
            callParams.sign = crypto.createHmac('sha256', appSecret).update(signStr).digest('hex').toUpperCase()

            const skuList = items.map(i => i.seller_sku)
            try {
                const res = await axios.post(apiUrl + apiPath, null, { params: callParams })
                const code = String(res.data?.code)
                if (code === '0') {
                    results.push({ store: storeName, skus: skuList, success: true, message: 'Price pushed' })
                } else {
                    const detail = res.data?.detail ? JSON.stringify(res.data.detail) : ''
                    results.push({ store: storeName, skus: skuList, success: false, message: `${res.data?.message || 'API error code ' + code} ${detail}` })
                }
            } catch (err: any) {
                results.push({ store: storeName, skus: skuList, success: false, message: err?.response?.data?.message || err.message })
            }
        }

        const anySuccess = results.some(r => r.success)
        const summary = results.map(r => `${r.store} (${r.skus.join(', ')}): ${r.message}`).join(' | ')
        return { success: anySuccess, message: summary, results }
    } catch (error: any) {
        console.error('pushSkuPricesToDaraz Error:', error)
        return { success: false, message: error.message || 'Unknown error' }
    }
}

export async function getProductActiveOrderQtyByStore(
    productId: string,
    skus: string[] = []
): Promise<{ bySku: Record<string, number>; byStoreId: Record<string, number>; byAccount: Record<string, number> }> {
    const bySku: Record<string, number> = {}
    const byStoreId: Record<string, number> = {}
    const byAccount: Record<string, number> = {}
    if (!productId && skus.length === 0) return { bySku, byStoreId, byAccount }

    try {
        const supabase = await createClient()
        const activeStatuses = ['Pending', 'Packed', 'pending', 'packed']
        const seenItemIds = new Set<string>()

        const accumulate = (rows: any[], multiplier = 1) => {
            for (const row of rows || []) {
                if (row.id && seenItemIds.has(row.id)) continue
                if (row.id) seenItemIds.add(row.id)

                const order = Array.isArray(row.daraz_orders) ? row.daraz_orders[0] : row.daraz_orders
                if (!order || order.deleted === true) continue
                const qty = (Number(row.quantity) || 0) * multiplier
                if (qty <= 0) continue

                if (row.seller_sku) {
                    const s = String(row.seller_sku).trim()
                    if (s) bySku[s] = (bySku[s] || 0) + qty
                }
                if (order.store_id) {
                    const sid = String(order.store_id)
                    byStoreId[sid] = (byStoreId[sid] || 0) + qty
                }
                const storeObj = Array.isArray(order.online_stores) ? order.online_stores[0] : order.online_stores
                const accRaw = row.seller_account || storeObj?.seller_account || ''
                if (accRaw) {
                    const acc = String(accRaw).trim().toLowerCase()
                    if (acc) byAccount[acc] = (byAccount[acc] || 0) + qty
                }
            }
        }

        const selectCols = 'id, quantity, seller_sku, seller_account, daraz_orders!inner(order_status, store_id, deleted, online_stores(seller_account))'
        const cleanSkus = Array.from(new Set(skus.map(s => s?.trim()).filter(Boolean)))

        const queries: PromiseLike<any>[] = []
        if (productId) {
            queries.push(
                supabase
                    .from('daraz_order_items')
                    .select(selectCols)
                    .eq('product_id', productId)
                    .in('daraz_orders.order_status', activeStatuses)
            )
            queries.push(
                supabase
                    .from('product_combos')
                    .select('parent_product_id, quantity')
                    .eq('child_product_id', productId)
            )
        }
        if (cleanSkus.length > 0) {
            queries.push(
                supabase
                    .from('daraz_order_items')
                    .select(selectCols)
                    .in('seller_sku', cleanSkus)
                    .in('daraz_orders.order_status', activeStatuses)
            )
        }

        const results = await Promise.all(queries)
        let idx = 0
        if (productId) {
            const directRes = results[idx++]
            const comboRes = results[idx++]
            if (directRes?.error) console.error('getProductActiveOrderQtyByStore directItems error:', directRes.error)
            accumulate(directRes?.data || [], 1)

            const parentCombos = comboRes?.data || []
            if (parentCombos.length > 0) {
                await Promise.all(
                    parentCombos.map(async (combo: any) => {
                        const { data: comboItems } = await supabase
                            .from('daraz_order_items')
                            .select(selectCols)
                            .eq('product_id', combo.parent_product_id)
                            .in('daraz_orders.order_status', activeStatuses)
                        accumulate(comboItems || [], Number(combo.quantity) || 1)
                    })
                )
            }
        }
        if (cleanSkus.length > 0) {
            const skuRes = results[idx++]
            if (skuRes?.error) console.error('getProductActiveOrderQtyByStore skuItems error:', skuRes.error)
            accumulate(skuRes?.data || [], 1)
        }
    } catch (err) {
        console.error('getProductActiveOrderQtyByStore error:', err)
    }

    return { bySku, byStoreId, byAccount }
}

/**
 * Push stock quantity for one or more SKUs to Daraz.
 * updates can be an array of { sku: string, quantity: number, store_id: string }
 */
export async function pushStockToDaraz(
    productId: string | Array<{ sku: string, quantity: number, store_id: string }>,
    updates?: Array<{ sku: string, quantity: number, store_id: string }>,
    supabaseClient?: any
) {
    try {
        const upds: Array<{ sku: string; quantity: number; store_id: string }> =
            Array.isArray(productId) ? productId : (updates || []);
        const supabase = supabaseClient || await createClient()
        const appKey = process.env.NEXT_PUBLIC_DARAZ_APP_KEY
        const appSecret = process.env.DARAZ_APP_SECRET
        const apiUrl = process.env.DARAZ_API_URL || 'https://api.daraz.com.np/rest'

        if (!appKey || !appSecret) throw new Error('Missing Daraz API credentials')

        const { data: tokens, error: tokensErr } = await supabase.from('daraz_api_tokens').select('*').eq('app_type', 'order')
        if (tokensErr || !tokens || tokens.length === 0) throw new Error('No connected seller stores found')

        // Get SKU IDs from live prices cache to use for updates
        const { data: livePrices } = await supabase
            .from('daraz_live_prices')
            .select('seller_sku, store_id, sku_id')
            .in('seller_sku', upds.map(u => u.sku))

        const skuIdMap = new Map<string, string>() // key: store_id:seller_sku
        if (livePrices) {
            (livePrices as any[]).forEach((lp: any) => {
                if (lp.sku_id && lp.store_id && lp.seller_sku) {
                    skuIdMap.set(`${lp.store_id}:${lp.seller_sku}`, String(lp.sku_id))
                }
            })
        }

        const storeUpdates = new Map<string, Array<{ sku: string; quantity: number; store_id: string }>>()
        upds.forEach(u => {
            if (!storeUpdates.has(u.store_id)) storeUpdates.set(u.store_id, [])
            storeUpdates.get(u.store_id)!.push(u)
        })

        const results: { store: string; skus: string[]; success: boolean; message: string }[] = []

        for (const token of tokens) {
            const upds = storeUpdates.get(token.store_id)
            if (!upds || upds.length === 0) continue

            const storeName = STORE_NAME_MAP[token.account] || token.account

            const skuXml = upds.map(({ sku, quantity }) => {
                const skuId = skuIdMap.get(`${token.store_id}:${sku}`)
                const identifierXml = skuId
                    ? '<SkuId>' + skuId + '</SkuId>'
                    : '<SellerSku><![CDATA[' + sku + ']]></SellerSku>'
                return '<Sku>' + identifierXml + '<Quantity>' + quantity + '</Quantity></Sku>'
            }).join('')

            const xmlPayload = '<Request><Product><Skus>' + skuXml + '</Skus></Product></Request>'

            const apiPath = '/product/price_quantity/update'
            const callParams: Record<string, any> = {
                app_key: appKey,
                access_token: token.access_token,
                timestamp: String(new Date().getTime()),
                sign_method: 'sha256',
                payload: xmlPayload
            }
            const sortedKeys = Object.keys(callParams).sort()
            let signStr = apiPath
            sortedKeys.forEach(k => { signStr += k + callParams[k] })
            callParams.sign = crypto.createHmac('sha256', appSecret).update(signStr).digest('hex').toUpperCase()

            try {
                const res = await axios.post(apiUrl + apiPath, null, { params: callParams })
                const code = String(res.data?.code)
                if (code === '0') {
                    results.push({ store: storeName, skus: upds.map(s => s.sku), success: true, message: 'Stock updated' })

                    // Optimistically update local cache
                    for (const u of upds) {
                        await supabase
                            .from('daraz_live_prices')
                            .update({ quantity: u.quantity })
                            .eq('store_id', u.store_id)
                            .eq('seller_sku', u.sku)
                    }
                } else {
                    const detail = res.data?.detail ? JSON.stringify(res.data.detail) : ''
                    results.push({ store: storeName, skus: upds.map(s => s.sku), success: false, message: `${res.data?.message || 'API error code ' + code} ${detail}` })
                }
            } catch (err: any) {
                results.push({ store: storeName, skus: upds.map(s => s.sku), success: false, message: err?.response?.data?.message || err.message })
            }
        }

        const anySuccess = results.some(r => r.success)
        revalidatePath('/dashboard/sales/daraz/average-sales-price')

        return {
            success: anySuccess,
            message: results.map(r => r.store + ': ' + r.message).join(' | '),
            results
        }

    } catch (error: any) {
        console.error('pushStockToDaraz Error:', error)
        return { success: false, message: error.message || 'Unknown error' }
    }
}

/**
 * Update Website prices in bulk by updating the ecommerce_products table in the Ecommerce DB.
 */
export async function updateWebsitePricesBulk(updates: { inventory_id: string, regular_price: number, special_price: number }[]) {
    const ecommerceSupabaseUrl = process.env.NEXT_PUBLIC_ECOMMERCE_SUPABASE_URL
    const ecommerceServiceRoleKey = process.env.ECOMMERCE_SUPABASE_SERVICE_ROLE_KEY

    try {
        const supabase = await createClient()
        const admin = await createAdminClient()
        const productIds = updates.map(u => u.inventory_id)
        const { data: dbProds } = await supabase
            .from('products')
            .select('id, is_price_locked')
            .in('id', productIds)

        const lockedMap = new Map<string, boolean>()
        dbProds?.forEach(p => lockedMap.set(p.id, !!p.is_price_locked))

        const ecommerceSupabase =
            ecommerceSupabaseUrl && ecommerceServiceRoleKey
                ? createJSClient(ecommerceSupabaseUrl, ecommerceServiceRoleKey)
                : null

        let successCount = 0
        let errorCount = 0
        const now = new Date().toISOString()
        const localRows: any[] = []

        for (const upd of updates) {
            if (lockedMap.get(upd.inventory_id)) {
                console.log(`[WEBSITE-PRICE-BULK] Skipping locked product inventory_id ${upd.inventory_id}`)
                continue
            }

            // Always persist in ERP Master Products (2-way sync between Average Sales Price & Master Products)
            const effectiveSpecial = Number(upd.special_price || upd.regular_price || 0)
            if (effectiveSpecial > 0) {
                localRows.push({
                    platform: 'website',
                    product_id: upd.inventory_id,
                    price: effectiveSpecial,
                    updated_at: now,
                })
            }

            // Mirror to external ecommerce_products DB if configured
            if (ecommerceSupabase) {
                const { error } = await ecommerceSupabase
                    .from('ecommerce_products')
                    .update({
                        regular_price: upd.regular_price,
                        special_price: upd.special_price
                    })
                    .eq('inventory_id', upd.inventory_id)

                if (error) {
                    console.error(`Failed to update website price for inventory_id ${upd.inventory_id}:`, error.message)
                    errorCount++
                } else {
                    successCount++
                }
            } else {
                successCount++
            }
        }

        if (localRows.length > 0) {
            for (let i = 0; i < localRows.length; i += 200) {
                await admin
                    .from('marketplace_products')
                    .upsert(localRows.slice(i, i + 200), { onConflict: 'platform,product_id' })
            }
            invalidateMemoryCachePrefix('mp_public:')
            invalidateMemoryCachePrefix('mp_ext_ecom_prices_v1')
            invalidateMemoryCachePrefix('daraz_avg_prices:')
            try {
                const { dispatchMasterWebhook } = await import('@/lib/marketplace/master-meta')
                await dispatchMasterWebhook(admin, 'price.updated', {
                    channel: 'website',
                    updated_count: localRows.length,
                    items: localRows.slice(0, 50).map((r) => ({ product_id: r.product_id, website_price: r.price })),
                })
            } catch {
                // non-fatal
            }
        }

        revalidatePath('/dashboard/sales/daraz/average-sales-price')
        revalidatePath('/dashboard/daraz-analysis/master-products')

        if (errorCount > 0) {
            return { success: true, message: `Saved ${localRows.length} Website price(s) in ERP/Master Products. ${errorCount} external storefront sync warning(s).` }
        }
        return { success: true, message: `Successfully updated Website price for ${successCount} product(s) (synced with Master Products).` }

    } catch (err: any) {
        console.error('Website Bulk Update Error:', err)
        return { success: false, message: err.message || 'Unknown error occurred.' }
    }
}

/**
 * Update Facebook Marketplace (F.Market) Price — 2-way synced with Daraz Analysis -> Master Products
 */
export async function updateFmarketPrice(productId: string, price: number | null) {
    try {
        const admin = await createAdminClient()
        const { saveMasterChannelPrices } = await import('@/lib/marketplace/master-meta')
        await saveMasterChannelPrices(admin, {
            productId,
            fmarketPrice: price,
        })
        revalidatePath('/dashboard/sales/daraz/average-sales-price')
        revalidatePath('/dashboard/daraz-analysis/master-products')
        return { success: true, price }
    } catch (err: any) {
        console.error('Update F.Market Price Error:', err)
        return { success: false, message: err.message || 'Failed to save F.Market price' }
    }
}

export async function updateProductCommissions(productIds: string[]) {
    if (!productIds || productIds.length === 0) return

    const supabase = await createClient()

    // 1. Fetch SKUs for these products to mapping
    const { data: skusData } = await supabase
        .from('products')
        .select('id, seller_sku1, seller_sku2, seller_sku3, seller_sku4')
        .in('id', productIds)

    if (!skusData) return

    const reverseSkuMap = new Map<string, string>()
    const allSkus: string[] = []
    skusData.forEach(s => {
        if (s.seller_sku1) {
            const sku = s.seller_sku1.toLowerCase().trim()
            reverseSkuMap.set(sku, s.id)
            allSkus.push(sku)
        }
        if (s.seller_sku2) {
            const sku = s.seller_sku2.toLowerCase().trim()
            reverseSkuMap.set(sku, s.id)
            allSkus.push(sku)
        }
        if (s.seller_sku3) {
            const sku = s.seller_sku3.toLowerCase().trim()
            reverseSkuMap.set(sku, s.id)
            allSkus.push(sku)
        }
        if (s.seller_sku4) {
            const sku = s.seller_sku4.toLowerCase().trim()
            reverseSkuMap.set(sku, s.id)
            allSkus.push(sku)
        }
    })

    // 2. Fetch delivered order items matching these product IDs OR matching SKUs
    // Fetch recent 1000 items to get a stable average
    let orderItemsQuery = supabase
        .from('daraz_order_items')
        .select(`
            product_id,
            seller_sku,
            amount,
            quantity,
            daraz_orders!inner(
                id,
                daraz_fees,
                order_status,
                deleted
            )
        `)
        .eq('daraz_orders.order_status', 'Delivered')
        .eq('daraz_orders.deleted', false)
        .not('daraz_orders.daraz_fees', 'is', null)

    // Build the or filter properly
    const filters = [`product_id.in.(${productIds.map(id => `"${id}"`).join(',')})`]
    if (allSkus.length > 0) {
        filters.push(`seller_sku.in.(${allSkus.map(s => `"${s}"`).join(',')})`)
    }
    orderItemsQuery = orderItemsQuery.or(filters.join(','))

    const { data: orderItems } = await orderItemsQuery
        .order('created_at', { ascending: false })
        .limit(1000)

    if (!orderItems || orderItems.length === 0) return

    // Compile order total revenue and order items count
    const orderRevenueMap = new Map<string, number>()
    const orderItemCountMap = new Map<string, number>()

    orderItems.forEach((item: any) => {
        const orderId = item.daraz_orders?.id
        if (!orderId) return
        const itemRevenue = (item.amount || 0) * (item.quantity || 1)
        orderRevenueMap.set(orderId, (orderRevenueMap.get(orderId) || 0) + itemRevenue)
        orderItemCountMap.set(orderId, (orderItemCountMap.get(orderId) || 0) + 1)
    })

    // Group rates by product
    const productRatesMap = new Map<string, { singleItemRates: number[], multiItemRates: number[] }>()

    orderItems.forEach((item: any) => {
        let pid = item.product_id
        if (!pid && item.seller_sku) {
            pid = reverseSkuMap.get(item.seller_sku.toLowerCase().trim())
        }
        if (!pid || !productIds.includes(pid)) return

        const orderId = item.daraz_orders?.id
        const orderFees = Math.abs(item.daraz_orders?.daraz_fees || 0)
        const orderRevenue = orderRevenueMap.get(orderId) || 0
        const orderItemCount = orderItemCountMap.get(orderId) || 1

        if (orderRevenue <= 0 || orderFees <= 0) return

        const rate = (orderFees + 30) / orderRevenue
        if (rate < 0.02 || rate > 0.65) return

        if (!productRatesMap.has(pid)) {
            productRatesMap.set(pid, { singleItemRates: [], multiItemRates: [] })
        }

        const entry = productRatesMap.get(pid)!
        if (orderItemCount === 1) {
            entry.singleItemRates.push(rate)
        } else {
            entry.multiItemRates.push(rate)
        }
    })

    // Update the products table
    for (const pid of productIds) {
        const commData = productRatesMap.get(pid)
        let commissionPercent = 25.00 // Default fallback

        if (commData) {
            if (commData.singleItemRates.length > 0) {
                const sum = commData.singleItemRates.reduce((a, b) => a + b, 0)
                commissionPercent = (sum / commData.singleItemRates.length) * 100
            } else if (commData.multiItemRates.length > 0) {
                const sum = commData.multiItemRates.reduce((a, b) => a + b, 0)
                commissionPercent = (sum / commData.multiItemRates.length) * 100
            }
        }

        await supabase
            .from('products')
            .update({ commission_percent: parseFloat(commissionPercent.toFixed(2)) })
            .eq('id', pid)
    }
}

export async function recalculateAllProductCommissions() {
    const supabase = await createClient()
    const { data: products } = await supabase
        .from('products')
        .select('id')
        .eq('is_deleted', false)

    if (!products || products.length === 0) {
        return { success: true, count: 0 }
    }

    const productIds = products.map(p => p.id)

    // Process in chunks of 50 to avoid big IN filters
    const chunkSize = 50
    for (let i = 0; i < productIds.length; i += chunkSize) {
        const chunk = productIds.slice(i, i + chunkSize)
        await updateProductCommissions(chunk)
    }

    return { success: true, count: productIds.length }
}

export async function autoUpdateWebsitePrices(opts?: { useAdminClient?: boolean }) {
    const supabase = opts?.useAdminClient ? await createAdminClient() : await createClient()

    // 1. Fetch settings from app_settings
    const { data: settingData } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', 'website_discount_rules')
        .single()

    const settings = settingData?.value || { active: false, percent: 0 }
    if (!settings.active) {
        console.log('[AUTO-PRICE] Discount rules are inactive. Skipping auto website pricing push.')
        return { success: true, count: 0, message: 'Settings are inactive' }
    }

    const discountPercent = parseFloat(settings.percent) || 0

    // 2. Fetch all products (with pagination to bypass 1000 limit)
    const products: any[] = []
    let prodPage = 0
    let hasMoreProds = true

    while (hasMoreProds) {
        const { data: prodChunk, error: prodErr } = await supabase
            .from('products')
            .select('id, seller_sku1, seller_sku2, seller_sku3, seller_sku4, product_name, is_price_locked')
            .eq('is_deleted', false)
            .range(prodPage * 1000, (prodPage + 1) * 1000 - 1)

        if (prodErr) {
            console.error('[AUTO-PRICE] products fetch error:', prodErr.message)
            break
        }
        if (!prodChunk || prodChunk.length === 0) {
            hasMoreProds = false
            break
        }

        products.push(...prodChunk)

        if (prodChunk.length < 1000) {
            hasMoreProds = false
        } else {
            prodPage++
        }
    }

    if (products.length === 0) return { success: true, count: 0 }

    // 3. Fetch all live prices (with pagination to bypass 1000 limit)
    const livePricesMap = new Map<string, number>()
    let livePage = 0
    let hasMoreLive = true

    while (hasMoreLive) {
        const { data: liveChunk, error: liveErr } = await supabase
            .from('daraz_live_prices')
            .select('seller_sku, price, special_price')
            .range(livePage * 1000, (livePage + 1) * 1000 - 1)

        if (liveErr) {
            console.error('[AUTO-PRICE] live prices fetch error:', liveErr.message)
            break
        }
        if (!liveChunk || liveChunk.length === 0) {
            hasMoreLive = false
            break
        }

        liveChunk.forEach(lp => {
            if (!lp.seller_sku) return
            const sku = lp.seller_sku.toLowerCase().trim()
            const activePrice = lp.special_price !== null && lp.special_price > 0 ? lp.special_price : lp.price
            if (activePrice > 0) {
                const current = livePricesMap.get(sku) || Infinity
                if (activePrice < current) {
                    livePricesMap.set(sku, activePrice)
                }
            }
        })

        if (liveChunk.length < 1000) {
            hasMoreLive = false
        } else {
            livePage++
        }
    }

    // 4. Calculate updates for each product
    const updates: Array<{ inventory_id: string, regular_price: number, special_price: number | null }> = []

    products.forEach(p => {
        if (p.is_price_locked) return

        const skus = [p.seller_sku1, p.seller_sku2, p.seller_sku3, p.seller_sku4]
            .filter(Boolean)
            .map(s => s.toLowerCase().trim())

        if (skus.length === 0) return

        // Find the lowest active price across all SKUs
        let lowestPrice = Infinity
        skus.forEach(sku => {
            if (livePricesMap.has(sku)) {
                const price = livePricesMap.get(sku)!
                if (price < lowestPrice) {
                    lowestPrice = price
                }
            }
        })

        if (lowestPrice === Infinity || lowestPrice <= 0) return

        // Calculate discounted price
        const rawDiscountedPrice = lowestPrice * (1 - discountPercent / 100)

        // Round to nearest multiple of 5
        const roundedDiscountedPrice = Math.round(rawDiscountedPrice / 5) * 5
        const roundedRegularPrice = Math.round(lowestPrice / 5) * 5

        updates.push({
            inventory_id: p.id,
            regular_price: roundedRegularPrice,
            special_price: discountPercent > 0 ? roundedDiscountedPrice : null
        })
    })

    if (updates.length === 0) return { success: true, count: 0 }

    // 5. Connect to Ecommerce DB and push
    const ecommerceSupabaseUrl = process.env.NEXT_PUBLIC_ECOMMERCE_SUPABASE_URL
    const ecommerceServiceRoleKey = process.env.ECOMMERCE_SUPABASE_SERVICE_ROLE_KEY

    if (!ecommerceSupabaseUrl || !ecommerceServiceRoleKey) {
        console.warn('[AUTO-PRICE] Ecommerce credentials missing. Cannot push.')
        return { success: false, message: 'Ecommerce credentials missing' }
    }

    const ecommerceSupabase = createJSClient(ecommerceSupabaseUrl, ecommerceServiceRoleKey)
    let successCount = 0

    // Upsert or update in chunks/loops
    for (const upd of updates) {
        const { error } = await ecommerceSupabase
            .from('ecommerce_products')
            .update({
                regular_price: upd.regular_price,
                special_price: upd.special_price
            })
            .eq('inventory_id', upd.inventory_id)

        if (!error) successCount++
    }

    console.log(`[AUTO-PRICE] Successfully auto-pushed prices for ${successCount} products to storefront website.`)
    return { success: true, count: successCount }
}

/**
 * Toggle the price lock state for a product
 */
export async function toggleProductPriceLock(productId: string, isLocked: boolean) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new Error('Not authenticated')

    const { error } = await supabase
        .from('products')
        .update({ is_price_locked: isLocked })
        .eq('id', productId)

    if (error) throw new Error(error.message)

    revalidatePath('/dashboard/sales/daraz/average-sales-price')
    return { success: true }
}

/**
 * Set Final Stock quantity and lock a product
 */
export async function setProductFinalStock(productId: string, qty: number) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new Error('Not authenticated')

    const safeQty = Math.max(0, Math.floor(qty))

    const { error } = await supabase
        .from('products')
        .update({
            is_final_stock_locked: true,
            final_stock_qty: safeQty,
            final_stock_error: null,
            final_stock_locked_at: new Date().toISOString()
        })
        .eq('id', productId)

    if (error) throw new Error(error.message)

    revalidatePath('/dashboard/sales/daraz/average-sales-price')
    return { success: true, final_stock_qty: safeQty, message: 'Final stock locked' }
}

/**
 * Release / Unlock Final Stock for a product
 */
export async function releaseProductFinalStock(productId: string): Promise<{ success: boolean; message?: string }> {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new Error('Not authenticated')

    const { error } = await supabase
        .from('products')
        .update({
            is_final_stock_locked: false,
            final_stock_qty: null,
            final_stock_error: null,
            final_stock_locked_at: null
        })
        .eq('id', productId)

    if (error) throw new Error(error.message)

    revalidatePath('/dashboard/sales/daraz/average-sales-price')
    return { success: true, message: 'Final stock released' }
}

/**
 * Automatically Zero Out / Stock Out a product across all connected Daraz seller accounts
 */
export async function triggerMultiAccountStockOut(productId: string, supabaseClient?: any) {
    const supabase = supabaseClient || await createAdminClient()

    try {
        // 1. Fetch product SKUs
        const { data: prod, error: prodErr } = await supabase
            .from('products')
            .select('id, product_name, seller_sku1, seller_sku2, seller_sku3, seller_sku4')
            .eq('id', productId)
            .single()

        if (prodErr || !prod) {
            throw new Error(`Product not found: ${productId}`)
        }

        const skus = [prod.seller_sku1, prod.seller_sku2, prod.seller_sku3, prod.seller_sku4]
            .filter((s): s is string => Boolean(s && s.trim()))

        if (skus.length === 0) {
            const msg = 'No seller SKUs configured for this product'
            await supabase.from('products').update({ final_stock_error: msg }).eq('id', productId)
            return { success: false, message: msg }
        }

        // 2. Fetch live listings across all stores for these SKUs
        const { data: liveList } = await supabase
            .from('daraz_live_prices')
            .select('seller_sku, store_id, store_name')
            .in('seller_sku', skus)

        const updates: Array<{ sku: string; quantity: number; store_id: string }> = []
        const seen = new Set<string>()

        if (liveList && liveList.length > 0) {
            for (const lp of liveList) {
                const key = `${lp.store_id}:${lp.seller_sku}`
                if (!seen.has(key)) {
                    seen.add(key)
                    updates.push({ sku: lp.seller_sku, quantity: 0, store_id: lp.store_id })
                }
            }
        }

        // If no live prices cached yet, query active store tokens and apply to each store
        if (updates.length === 0) {
            const { data: tokens } = await supabase
                .from('daraz_api_tokens')
                .select('store_id')
                .eq('app_type', 'order')

            if (tokens) {
                for (const t of tokens) {
                    for (const s of skus) {
                        updates.push({ sku: s, quantity: 0, store_id: t.store_id })
                    }
                }
            }
        }

        if (updates.length === 0) {
            const msg = 'No connected Daraz stores or SKUs found to zero out'
            await supabase.from('products').update({ final_stock_error: msg }).eq('id', productId)
            return { success: false, message: msg }
        }

        // 3. Push Quantity 0 to Daraz API across all seller accounts
        const pushRes = await pushStockToDaraz(productId, updates, supabase)

        if (pushRes.success) {
            // Clear any previous error on success
            await supabase
                .from('products')
                .update({
                    final_stock_error: null,
                    final_stock_qty: 0
                })
                .eq('id', productId)

            console.log(`[FinalStock] Automated Stock Out SUCCESS for product ${prod.product_name} (${productId}): ${pushRes.message}`)
            return { success: true, message: pushRes.message }
        } else {
            // Save exact API error to product
            const errorMsg = pushRes.message || 'Daraz API rejected stock zero update'
            await supabase
                .from('products')
                .update({ final_stock_error: errorMsg })
                .eq('id', productId)

            console.error(`[FinalStock] Automated Stock Out FAILED for product ${prod.product_name} (${productId}): ${errorMsg}`)
            return { success: false, message: errorMsg }
        }
    } catch (err: any) {
        const errorMsg = err.message || 'Unknown error during automated stock out'
        console.error(`[FinalStock] Exception during automated stock out for product ${productId}:`, err)
        try {
            await supabase.from('products').update({ final_stock_error: errorMsg }).eq('id', productId)
        } catch (_) { }
        return { success: false, message: errorMsg }
    }
}

/**
 * Check incoming order items and decrement final_stock_qty if locked.
 * Triggers multi-account Stock Out when reaching 0!
 */
export async function checkAndProcessFinalStockDecrement(
    orderNumber: string,
    items: Array<{ seller_sku?: string; quantity: number; product_id?: string; seller_account?: string }>,
    supabaseClient?: any
) {
    if (!items || items.length === 0) return

    const supabase = supabaseClient || await createAdminClient()

    try {
        // Collect all distinct SKUs
        const skusToSearch = Array.from(new Set(
            items
                .map(i => (i.seller_sku || '').trim())
                .filter(Boolean)
        ))

        if (skusToSearch.length === 0) return

        // 1. Fetch locked products that match any of these SKUs
        const { data: lockedProducts, error } = await supabase
            .from('products')
            .select('id, product_name, seller_sku1, seller_sku2, seller_sku3, seller_sku4, is_final_stock_locked, final_stock_qty, final_stock_error')
            .eq('is_final_stock_locked', true)

        if (error || !lockedProducts || lockedProducts.length === 0) return

        // Map SKU (lowercase) to product
        const skuToProdMap = new Map<string, any>()
        for (const p of lockedProducts) {
            const pSkus = [p.seller_sku1, p.seller_sku2, p.seller_sku3, p.seller_sku4]
                .filter(Boolean)
                .map(s => s.toLowerCase().trim())

            pSkus.forEach(s => skuToProdMap.set(s, p))
        }

        // Aggregate ordered qty by product_id
        const productDeltas = new Map<string, { product: any; delta: number; sku: string; seller_account?: string }>()

        for (const item of items) {
            const skuLower = (item.seller_sku || '').toLowerCase().trim()
            const matchingProd = skuToProdMap.get(skuLower)
            if (matchingProd) {
                const existing = productDeltas.get(matchingProd.id) || {
                    product: matchingProd,
                    delta: 0,
                    sku: item.seller_sku || '',
                    seller_account: item.seller_account
                }
                existing.delta += (item.quantity || 1)
                productDeltas.set(matchingProd.id, existing)
            }
        }

        // Process decrements
        for (const [prodId, { product, delta, sku, seller_account }] of productDeltas) {
            const currentQty = product.final_stock_qty ?? 0
            const newQty = Math.max(0, currentQty - delta)

            console.log(`[FinalStock] Decrementing final stock for ${product.product_name}: ${currentQty} -> ${newQty} (Order ${orderNumber})`)

            // Update product stock
            await supabase
                .from('products')
                .update({
                    final_stock_qty: newQty
                })
                .eq('id', prodId)

            let apiResult = 'Stock decremented'
            let zeroedOut = false

            // If stock reached 0, trigger automated multi-store stock out!
            if (newQty === 0) {
                zeroedOut = true
                console.log(`[FinalStock] Stock reached 0 for ${product.product_name}! Triggering Daraz Stock Out across all seller accounts...`)
                const stockOutRes = await triggerMultiAccountStockOut(prodId, supabase)
                apiResult = stockOutRes.message
            }

            // Insert audit log (ignore errors if table not created yet)
            try {
                await supabase
                    .from('final_stock_audit_logs')
                    .insert({
                        product_id: prodId,
                        order_number: orderNumber,
                        seller_sku: sku,
                        previous_qty: currentQty,
                        new_qty: newQty,
                        zeroed_out: zeroedOut,
                        daraz_api_result: apiResult
                    })
            } catch (auditErr) {
                console.warn('[FinalStock] Could not write audit log:', auditErr)
            }
        }
    } catch (err: any) {
        console.error('[FinalStock] Error processing final stock decrement:', err)
    }
}



