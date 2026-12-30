import { randomBytes } from 'crypto'
import {
    calculateExactBreakevenPrice,
    calculateExactProductProfit,
    DEFAULT_OTHER_FEES,
    type OtherFeeItem,
} from '@/features/sales/utils/daraz-fee-calculator'
import { getDarazOtherFees } from '@/features/sales/actions/daraz-commission-actions'
import { revalidateDarazAvgPricesCache } from '@/features/sales/actions/avg-price-actions'
import {
    loadAllCategoryCommissions,
    matchExactCategoryCommission,
} from '@/lib/daraz/category-commission-service'
import {
    readBackDarazSku,
    updateAndVerifyDarazPrice,
    updateAndVerifyDarazStock,
} from '@/lib/daraz/daraz-live-updater'
import { getValidAccessToken } from '@/lib/daraz/client'
import { resolveGeminiApiKeys } from '@/lib/daraz/ai-generate-service'
import { REGULAR_PRICE_MARKUP } from '@/lib/daraz/pricing-constants'
import { roundToFive } from '@/lib/connector-v1/serializer'
import { getLatestAiReport } from '@/lib/daraz/ai-product-analysis-service'
import {
    resolveLossOrderAlert,
    runLossOrderMonitor,
} from '@/lib/daraz/loss-order-monitor-service'
import { recordPurchasePriceChange } from '@/lib/marketplace/master-meta'

// ── Types ───────────────────────────────────────────────────────────────────

export interface SupportProductSlot {
    slot: number
    store_id: string
    store_name: string
    seller_sku: string
    live_price: number | null
    live_mrp: number | null
    live_stock: number | null
    live_status: string | null
    daraz_url: string | null
    daraz_item_id: string | null
    saved_daraz_price: number | null
    saved_campaign_price: number | null
    saved_m_campaign_price: number | null
    profit_rs: number | null
    profit_pct: number | null
    content_score: string | null
}

export interface SupportProductHit {
    product_id: string
    product_name: string
    image_url: string | null
    skus: Array<{
        slot: number
        store_name: string
        seller_sku: string
        live_price: number | null
        live_stock: number | null
        daraz_url: string | null
    }>
}

export interface ProductSnapshot {
    product_id: string
    product_name: string
    image_url: string | null
    category_path: string | null
    purchasing_price: number
    purchasing_source: string
    commission_percent: number
    total_commission_percent: number | null
    breakeven_price: number
    regular_20_price: number
    suggested_campaign_price: number
    suggested_m_campaign_price: number
    ledger_stock: number | null
    sold_30d: number
    sold_60d: number
    slots: SupportProductSlot[]
}

export interface PendingActionTarget {
    store_id: string
    store_name: string
    seller_sku: string
    slot: number
    current_price: number | null
    current_stock: number | null
    new_price?: number | null
    new_campaign_price?: number | null
    new_m_campaign_price?: number | null
    new_stock?: number | null
    reserved_order_qty?: number | null
    daraz_url?: string | null
    new_profit_rs?: number | null
    new_profit_pct?: number | null
}

export interface VerificationResultItem {
    store_id: string
    store_name: string
    seller_sku: string
    success: boolean
    verified: boolean
    live_price?: number | null
    live_stock?: number | null
    reserved_order_qty?: number | null
    daraz_url?: string | null
    note?: string
    error?: string
}

export interface PendingSupportAction {
    id: string
    type: 'stock_out' | 'restock' | 'price_update'
    product_id: string
    product_name: string
    image_url: string | null
    current_cost: number | null
    new_cost: number | null
    new_breakeven: number | null
    new_regular_20: number | null
    targets: PendingActionTarget[]
    selected_target_keys?: string[]
    locked_single_sku?: boolean
    status: 'pending' | 'applied' | 'cancelled' | 'failed'
    update_erp_cost?: boolean
    loss_alert_id?: string | null
    created_at: string
    applied_at?: string | null
    verification_results?: VerificationResultItem[]
}

export function getTargetKey(t: { store_id: string; seller_sku: string }): string {
    return `${t.store_id}|${String(t.seller_sku || '').trim().toLowerCase()}`
}

export interface SupportChatMessage {
    id: string
    role: 'user' | 'assistant'
    text: string
    created_at: string
    product_snapshot?: ProductSnapshot | null
    product_choices?: { command: string; extra_arg?: string; items: SupportProductHit[] } | null
    pending_action?: PendingSupportAction | null
    verification?: { action_id: string; type: string; product_name: string; erp_cost_updated?: number | null; results: VerificationResultItem[] } | null
    summary_data?: any | null
    dead_stock_items?: any[] | null
}

const PENDING_ACTIONS_KEY = 'daraz_ai_support_pending_actions'
const HISTORY_PREFIX = 'daraz_ai_support_history:'

export const SUPPORT_COMMANDS = [
    { command: '/checkproduct', label: 'Check Product', description: 'Full product info, live prices across stores, profit & Daraz links', example: '/checkproduct Vacuum Flask' },
    { command: '/checkstock', label: 'Check Stock', description: 'Check ERP Stock Ledger + Daraz live stock per store', example: '/checkstock Hair Serum' },
    { command: '/stockout', label: 'Stock Out', description: 'Mark a product out of stock (0) on Daraz with live verification', example: '/stockout Garlic Chopper' },
    { command: '/restock', label: 'Stock In / Restock', description: 'Set Daraz stock quantity (e.g. /restock <product> 50)', example: '/restock Weighing Scale 50' },
    { command: '/priceincrease', label: 'Price Increase', description: 'Recalculate 20% profit price after cost increase & push to Daraz', example: '/priceincrease Weighing Scale 480' },
    { command: '/setprice', label: 'Set Daraz Price', description: 'Set a custom selling price directly on Daraz', example: '/setprice Weighing Scale 999' },
    { command: '/lossorders', label: 'Loss Orders', description: 'Check Pending / Packed / Ready to Ship orders showing loss (< Rs. 0)', example: '/lossorders' },
    { command: '/lowstock', label: 'Out & Low Stock', description: 'Show out-of-stock and low-stock products from latest AI Analysis', example: '/lowstock' },
    { command: '/variance', label: 'Price Variance', description: 'Show below-breakeven & >5% price variance alerts', example: '/variance' },
    { command: '/deadstock', label: 'Dead Stock', description: 'Top dead stock items from latest AI Analysis report', example: '/deadstock' },
    { command: '/summary', label: 'AI Summary', description: 'Latest AI Product Analysis health score & highlights', example: '/summary' },
]

// ── URL normalization ───────────────────────────────────────────────────────

function normalizeDarazUrl(rawUrl?: string | null, itemId?: string | null, skuId?: string | null): string | null {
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

function storeNamesRoughMatch(a?: string | null, b?: string | null): boolean {
    const x = String(a || '').toLowerCase().replace(/[^a-z0-9]/g, '')
    const y = String(b || '').toLowerCase().replace(/[^a-z0-9]/g, '')
    if (!x || !y) return false
    return x === y || x.includes(y) || y.includes(x)
}

// ── Fast Product Search (powers @P -> @Pa autocomplete & Telegram Inline Mode) ─

export async function searchSupportProducts(
    supabase: any,
    rawQuery: string,
    limit = 12
): Promise<SupportProductHit[]> {
    const q = (rawQuery || '').trim()
    const safeLimit = Math.max(1, Math.min(25, limit))

    let products: any[] = []
    if (!q) {
        const { data } = await supabase
            .from('products')
            .select('id, product_name, image_url, seller_sku1, seller_account1, seller_sku2, seller_account2, seller_sku3, seller_account3, seller_sku4, seller_account4')
            .eq('is_deleted', false)
            .not('seller_sku1', 'is', null)
            .order('product_name', { ascending: true })
            .limit(safeLimit)
        products = data || []
    } else {
        const clean = q.replace(/[%_,()"]/g, ' ').replace(/\s+/g, ' ').trim()
        const pattern = `"%${clean}%"`
        const prefixPattern = `"${clean}%"`

        // 1. Prefix matches first (exact "@P" -> "@Pa" feel!)
        const { data: prefixRows } = await supabase
            .from('products')
            .select('id, product_name, image_url, seller_sku1, seller_account1, seller_sku2, seller_account2, seller_sku3, seller_account3, seller_sku4, seller_account4')
            .eq('is_deleted', false)
            .or(
                `product_name.ilike.${prefixPattern},seller_sku1.ilike.${prefixPattern},seller_sku2.ilike.${prefixPattern},seller_sku3.ilike.${prefixPattern},seller_sku4.ilike.${prefixPattern}`
            )
            .order('product_name', { ascending: true })
            .limit(safeLimit)

        const seen = new Set<string>()
        for (const r of prefixRows || []) {
            seen.add(String(r.id))
            products.push(r)
        }

        // 2. Contains matches (multi-word or middle-of-name)
        if (products.length < safeLimit) {
            const words = clean.split(/\s+/).filter((w) => w.length >= 2)
            let queryBuilder = supabase
                .from('products')
                .select('id, product_name, image_url, seller_sku1, seller_account1, seller_sku2, seller_account2, seller_sku3, seller_account3, seller_sku4, seller_account4')
                .eq('is_deleted', false)

            if (words.length >= 2) {
                for (const w of words.slice(0, 4)) {
                    queryBuilder = queryBuilder.ilike('product_name', `%${w}%`)
                }
            } else {
                queryBuilder = queryBuilder.or(
                    `product_name.ilike.${pattern},seller_sku1.ilike.${pattern},seller_sku2.ilike.${pattern},seller_sku3.ilike.${pattern},seller_sku4.ilike.${pattern}`
                )
            }

            const { data: containsRows } = await queryBuilder
                .order('product_name', { ascending: true })
                .limit(safeLimit * 2)

            for (const r of containsRows || []) {
                if (!seen.has(String(r.id)) && products.length < safeLimit) {
                    seen.add(String(r.id))
                    products.push(r)
                }
            }
        }
    }

    if (products.length === 0) return []

    const productIds = products.map((p) => String(p.id))
    const allSkus = Array.from(
        new Set(
            products
                .flatMap((p) => [p.seller_sku1, p.seller_sku2, p.seller_sku3, p.seller_sku4])
                .map((s) => String(s || '').trim())
                .filter(Boolean)
        )
    )

    const [listingsRes, liveRes] = await Promise.all([
        supabase
            .from('daraz_listings')
            .select('product_id, slot, store_id, seller_account, seller_sku, daraz_url, daraz_item_id, daraz_sku_id, price, special_price, status')
            .in('product_id', productIds),
        allSkus.length > 0
            ? supabase
                  .from('daraz_live_prices')
                  .select('store_id, store_name, seller_sku, sku_id, price, special_price, quantity, updated_at')
                  .in('seller_sku', allSkus)
            : Promise.resolve({ data: [] }),
    ])

    const listingByProdSlot = new Map<string, any>()
    for (const l of listingsRes.data || []) {
        listingByProdSlot.set(`${l.product_id}|${l.slot}`, l)
    }

    const liveBySku = new Map<string, any[]>()
    for (const lp of liveRes.data || []) {
        const key = String(lp.seller_sku || '').trim().toLowerCase()
        if (!liveBySku.has(key)) liveBySku.set(key, [])
        liveBySku.get(key)!.push(lp)
    }

    return products.map((p) => {
        const skus: SupportProductHit['skus'] = []
        for (let i = 1; i <= 4; i++) {
            const sku = String(p[`seller_sku${i}`] || '').trim()
            if (!sku) continue
            const acc = String(p[`seller_account${i}`] || '').trim()
            const l = listingByProdSlot.get(`${p.id}|${i}`)
            const lpList = liveBySku.get(sku.toLowerCase()) || []
            const lp =
                (l?.store_id ? lpList.find((x) => x.store_id === l.store_id) : null) ||
                (acc ? lpList.find((x) => storeNamesRoughMatch(x.store_name, acc)) : null) ||
                lpList[0] ||
                null
            const effectivePrice =
                (lp ? Number(lp.special_price || lp.price || 0) || null : null) ??
                (l ? Number(l.special_price || l.price || 0) || null : null)
            skus.push({
                slot: i,
                store_name: lp?.store_name || l?.seller_account || acc || 'Store',
                seller_sku: sku,
                live_price: effectivePrice,
                live_stock: lp?.quantity != null ? Number(lp.quantity) : null,
                daraz_url: normalizeDarazUrl(l?.daraz_url, l?.daraz_item_id, l?.daraz_sku_id),
            })
        }
        return {
            product_id: String(p.id),
            product_name: String(p.product_name || ''),
            image_url: p.image_url || null,
            skus,
        }
    })
}

// ── Fast Single-Product ERP Stock Ledger Calculation (matches stock_ledger_view without full-table timeout!) ─

async function computeSingleProductLedgerStock(supabase: any, productId: string): Promise<number | null> {
    try {
        const [
            openingRes,
            manualRes,
            damageRes,
            damageResolvedRes,
            purchaseRes,
            darazRes,
            mktRes,
            webRes,
            storeRes,
            parentCombosRes,
        ] = await Promise.all([
            supabase.from('opening_stocks').select('quantity').eq('product_id', productId),
            supabase.from('manual_adjustments').select('quantity').eq('product_id', productId),
            supabase.from('damaged_stocks').select('quantity').eq('product_id', productId).eq('status', 'Damaged'),
            supabase
                .from('damage_resolutions')
                .select('resolved_qty')
                .eq('product_id', productId)
                .in('resolution_type', ['Repaired', 'Exchanged']),
            supabase.from('purchases').select('quantity').eq('product_id', productId),
            supabase
                .from('daraz_order_items')
                .select('quantity, item_status, daraz_orders!inner(order_status)')
                .eq('product_id', productId),
            supabase
                .from('marketplace_order_items')
                .select('quantity, marketplace_orders!inner(order_status)')
                .eq('product_id', productId),
            supabase
                .from('website_order_items')
                .select('quantity, website_orders!inner(order_status)')
                .eq('product_id', productId),
            supabase.from('store_sales_items').select('qty').eq('product_id', productId),
            supabase.from('product_combos').select('parent_product_id, quantity').eq('child_product_id', productId),
        ])

        const sumCol = (rows: any[] | null | undefined, col: string) =>
            (rows || []).reduce((acc, r) => acc + (Number(r?.[col]) || 0), 0)

        const opening = sumCol(openingRes.data, 'quantity')
        const manual = sumCol(manualRes.data, 'quantity')
        const grossDamage = (damageRes.data || []).reduce((acc: number, r: any) => acc + Math.abs(Number(r?.quantity) || 0), 0)
        const resolvedDamage = sumCol(damageResolvedRes.data, 'resolved_qty')
        const netDamage = Math.max(0, grossDamage - resolvedDamage)
        const purchase = sumCol(purchaseRes.data, 'quantity')
        const storeSales = sumCol(storeRes.data, 'qty')

        const darazSalesStatuses = new Set([
            'shipped', 'delivered', 'returning to seller', 'returning_to_seller',
            'shipped_back', 'failed_delivery', 'delivery_failed', 'customer return',
            'customer_return', 'returned', 'returned delivered', 'returned_delivered',
            'shipped_back_success', 'customer return delivered', 'customer_return_delivered',
            'return delivered', 'fail delivered', 'delivery failed',
        ])
        const darazReturnStatuses = new Set([
            'returned delivered', 'returned_delivered', 'shipped_back_success',
            'customer return delivered', 'customer_return_delivered', 'return delivered',
            'returned', 'fail delivered', 'delivery failed',
        ])

        let darazSales = 0
        let darazReturns = 0
        for (const r of darazRes.data || []) {
            const ord = Array.isArray(r.daraz_orders) ? r.daraz_orders[0] : r.daraz_orders
            const st = String(r.item_status || ord?.order_status || '').trim().toLowerCase()
            const q = Number(r.quantity) || 0
            if (darazSalesStatuses.has(st)) darazSales += q
            if (darazReturnStatuses.has(st)) darazReturns += q
        }

        const mktSalesStatuses = new Set(['shipped', 'delivered', 'fail delivered', 'delivery failed', 'returning to seller'])
        const mktReturnStatuses = new Set(['fail delivered', 'delivery failed', 'returning to seller'])
        let mktSales = 0
        let mktReturns = 0
        for (const r of mktRes.data || []) {
            const ord = Array.isArray(r.marketplace_orders) ? r.marketplace_orders[0] : r.marketplace_orders
            const st = String(ord?.order_status || '').trim().toLowerCase()
            const q = Number(r.quantity) || 0
            if (mktSalesStatuses.has(st)) mktSales += q
            if (mktReturnStatuses.has(st)) mktReturns += q
        }

        const webExcluded = new Set([
            'returned delivered', 'returned_delivered', 'shipped_back_success',
            'customer return delivered', 'customer_return_delivered', 'return delivered',
            'returned', 'fail delivered', 'delivery failed', 'cancelled', 'canceled',
        ])
        let webOut = 0
        for (const r of webRes.data || []) {
            const ord = Array.isArray(r.website_orders) ? r.website_orders[0] : r.website_orders
            const st = String(ord?.order_status || '').trim().toLowerCase()
            if (!webExcluded.has(st)) webOut += Number(r.quantity) || 0
        }

        // Auto-adjust for parent combos using this product as a child component
        let autoAdjust = 0
        const parentCombos = parentCombosRes.data || []
        if (parentCombos.length > 0) {
            const comboShipped = new Set(['shipped', 'delivered', 'returning to seller', 'returning_to_seller'])
            const parentIds = parentCombos.map((c: any) => c.parent_product_id).filter(Boolean)
            const multByParent = new Map<string, number>()
            for (const c of parentCombos) {
                multByParent.set(String(c.parent_product_id), (multByParent.get(String(c.parent_product_id)) || 0) + (Number(c.quantity) || 1))
            }
            const [cDaraz, cMkt, cWeb, cStore] = await Promise.all([
                supabase.from('daraz_order_items').select('product_id, quantity, daraz_orders!inner(order_status)').in('product_id', parentIds),
                supabase.from('marketplace_order_items').select('product_id, quantity, marketplace_orders!inner(order_status)').in('product_id', parentIds),
                supabase.from('website_order_items').select('product_id, quantity, website_orders!inner(order_status)').in('product_id', parentIds),
                supabase.from('store_sales_items').select('product_id, qty').in('product_id', parentIds),
            ])
            for (const r of cDaraz.data || []) {
                const ord = Array.isArray(r.daraz_orders) ? r.daraz_orders[0] : r.daraz_orders
                if (comboShipped.has(String(ord?.order_status || '').trim().toLowerCase())) {
                    autoAdjust -= (Number(r.quantity) || 0) * (multByParent.get(String(r.product_id)) || 1)
                }
            }
            for (const r of cMkt.data || []) {
                const ord = Array.isArray(r.marketplace_orders) ? r.marketplace_orders[0] : r.marketplace_orders
                if (comboShipped.has(String(ord?.order_status || '').trim().toLowerCase())) {
                    autoAdjust -= (Number(r.quantity) || 0) * (multByParent.get(String(r.product_id)) || 1)
                }
            }
            for (const r of cWeb.data || []) {
                const ord = Array.isArray(r.website_orders) ? r.website_orders[0] : r.website_orders
                if (comboShipped.has(String(ord?.order_status || '').trim().toLowerCase())) {
                    autoAdjust -= (Number(r.quantity) || 0) * (multByParent.get(String(r.product_id)) || 1)
                }
            }
            for (const r of cStore.data || []) {
                autoAdjust -= (Number(r.qty) || 0) * (multByParent.get(String(r.product_id)) || 1)
            }
        }

        return opening + manual + autoAdjust - netDamage + purchase - (darazSales + mktSales + storeSales) + (darazReturns + mktReturns) - webOut
    } catch {
        return null
    }
}

// ── Pending / Packed Active Order Qty per SKU & Store (same logic as Average Sales Price "Out of Stock") ─

export async function computeActiveReservedOrderQtyBySku(
    supabase: any,
    productId: string,
    skus: string[] = []
): Promise<{ bySku: Record<string, number>; byStoreId: Record<string, number>; byAccount: Record<string, number> }> {
    const bySku: Record<string, number> = {}
    const byStoreId: Record<string, number> = {}
    const byAccount: Record<string, number> = {}
    if (!productId && skus.length === 0) return { bySku, byStoreId, byAccount }

    try {
        const activeStatuses = ['Pending', 'Packed', 'pending', 'packed']
        const seenItemIds = new Set<string>()
        const selectCols = 'id, quantity, seller_sku, seller_account, daraz_orders!inner(order_status, store_id, deleted, online_stores(seller_account))'
        const cleanSkus = Array.from(new Set(skus.map((s) => String(s || '').trim()).filter(Boolean)))

        const accumulate = (rows: any[], multiplier = 1) => {
            for (const row of rows || []) {
                if (row.id && seenItemIds.has(row.id)) continue
                if (row.id) seenItemIds.add(row.id)

                const order = Array.isArray(row.daraz_orders) ? row.daraz_orders[0] : row.daraz_orders
                if (!order || order.deleted === true) continue
                const qty = (Number(row.quantity) || 0) * multiplier
                if (qty <= 0) continue

                if (row.seller_sku) {
                    const s = String(row.seller_sku).trim().toLowerCase()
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
            accumulate(skuRes?.data || [], 1)
        }
    } catch (err) {
        console.warn('[AiSupport] computeActiveReservedOrderQtyBySku error:', err)
    }

    return { bySku, byStoreId, byAccount }
}

function resolveSlotReservedQty(
    slot: { seller_sku: string; store_id: string; store_name: string },
    reserved: { bySku: Record<string, number>; byStoreId: Record<string, number>; byAccount: Record<string, number> }
): number {
    const skuKey = String(slot.seller_sku || '').trim().toLowerCase()
    if (skuKey && reserved.bySku[skuKey] !== undefined) return reserved.bySku[skuKey]
    if (slot.store_id && reserved.byStoreId[slot.store_id] !== undefined) return reserved.byStoreId[slot.store_id]
    if (slot.store_name) {
        const storeKey = slot.store_name.trim().toLowerCase()
        const firstWord = storeKey.split(/\s+/)[0]
        let sum = 0
        for (const [accKey, accQty] of Object.entries(reserved.byAccount)) {
            if (
                accKey === storeKey ||
                accKey.includes(storeKey) ||
                storeKey.includes(accKey) ||
                (firstWord && accKey.includes(firstWord))
            ) {
                sum += accQty
            }
        }
        return sum
    }
    return 0
}

// ── Complete Product 360° Snapshot (fast single-product queries) ────────────

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
    return new Promise((resolve) => {
        const t = setTimeout(() => resolve(fallback), ms)
        promise
            .then((val) => {
                clearTimeout(t)
                resolve(val)
            })
            .catch(() => {
                clearTimeout(t)
                resolve(fallback)
            })
    })
}

export async function getProductSnapshot(
    supabase: any,
    productId: string,
    opts?: { includeLedgerAndSales?: boolean }
): Promise<ProductSnapshot | null> {
    const includeSlow = opts?.includeLedgerAndSales !== false
    const { data: prod } = await supabase
        .from('products')
        .select('*')
        .eq('id', productId)
        .maybeSingle()
    if (!prod) return null

    const rawSkus = [prod.seller_sku1, prod.seller_sku2, prod.seller_sku3, prod.seller_sku4]
        .map((s) => String(s || '').trim())
        .filter(Boolean)

    const cutoff60 = new Date(Date.now() - 60 * 24 * 3600 * 1000).toISOString().split('T')[0]
    const cutoff30 = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().split('T')[0]

    const [
        storesRes,
        listingsRes,
        liveRes,
        skuPricesRes,
        avgPriceRes,
        purchRes,
        wsRes,
        otherFeesRaw,
        commCache,
        ledgerStockVal,
        orderItemsRes,
    ] = await Promise.all([
        supabase.from('online_stores').select('id, seller_account').eq('is_active', true),
        supabase
            .from('daraz_listings')
            .select('id, slot, store_id, seller_account, seller_sku, daraz_url, daraz_item_id, daraz_sku_id, content_score, category_path, price, special_price, status')
            .eq('product_id', productId),
        rawSkus.length > 0
            ? supabase
                  .from('daraz_live_prices')
                  .select('store_id, store_name, seller_sku, sku_id, price, special_price, quantity, updated_at')
                  .in('seller_sku', rawSkus)
            : Promise.resolve({ data: [] }),
        supabase.from('daraz_sku_prices').select('*').eq('product_id', productId),
        supabase.from('daraz_avg_prices').select('*').eq('product_id', productId).maybeSingle(),
        supabase
            .from('purchases')
            .select('unit_amount, purchase_date, created_at, purchase_type')
            .eq('product_id', productId)
            .neq('purchase_type', 'Sell')
            .order('purchase_date', { ascending: false })
            .order('created_at', { ascending: false })
            .limit(1),
        supabase
            .from('product_wholesale_prices')
            .select('wholesale_price')
            .eq('product_id', productId)
            .order('wholesale_price', { ascending: true })
            .limit(1),
        getDarazOtherFees().catch(() => []),
        loadAllCategoryCommissions(supabase).catch(() => []),
        includeSlow
            ? withTimeout(computeSingleProductLedgerStock(supabase, productId), 3500, null)
            : Promise.resolve(null),
        includeSlow
            ? withTimeout(
                  Promise.resolve(
                      supabase
                          .from('daraz_order_items')
                          .select('quantity, item_status, daraz_orders!inner(order_date, order_status, deleted)')
                          .eq('product_id', productId)
                          .gte('daraz_orders.order_date', cutoff60)
                          .limit(500)
                  ),
                  2500,
                  { data: [] }
              )
            : Promise.resolve({ data: [] }),
    ])

    const activeStores: Array<{ id: string; seller_account: string }> = storesRes.data || []
    const otherFees: OtherFeeItem[] = otherFeesRaw && otherFeesRaw.length > 0 ? otherFeesRaw : DEFAULT_OTHER_FEES

    // Determine purchasing price (same priority as Average Sales Price: latest purchase -> est_price -> wholesale)
    const latestPurchase = Number(purchRes.data?.[0]?.unit_amount || 0)
    const estPrice = Number(prod.est_price || 0)
    const minWs = Number(wsRes.data?.[0]?.wholesale_price || 0)
    let purchasing_price = 0
    let purchasing_source = 'Not set'
    if (latestPurchase > 0) {
        purchasing_price = latestPurchase
        purchasing_source = 'Latest Purchase'
    } else if (estPrice > 0) {
        purchasing_price = estPrice
        purchasing_source = 'Est. Price'
    } else if (minWs > 0) {
        purchasing_price = minWs
        purchasing_source = 'Wholesale Price'
    }

    const listings: any[] = listingsRes.data || []
    const categoryPath =
        prod.category_path ||
        listings.find((l) => l.category_path)?.category_path ||
        prod.category_name ||
        prod.marketplace_category ||
        null

    const matchedComm = matchExactCategoryCommission(commCache as any, categoryPath)
    const rawComm =
        matchedComm !== null
            ? matchedComm
            : prod.commission_percent != null && Number.isFinite(Number(prod.commission_percent))
                ? Number(prod.commission_percent)
                : 12.0

    const breakeven_price =
        purchasing_price > 0
            ? calculateExactBreakevenPrice({
                  purchasingPrice: purchasing_price,
                  categoryCommissionRate: rawComm,
                  otherFees,
              })
            : 0
    const regular_20_price = breakeven_price > 0 ? Math.ceil((breakeven_price * REGULAR_PRICE_MARKUP) / 5) * 5 : 0
    const suggested_campaign_price = regular_20_price > 0 ? roundToFive(regular_20_price * 0.95) : 0
    const suggested_m_campaign_price = suggested_campaign_price > 0 ? roundToFive(suggested_campaign_price * 0.97) : 0

    // Sales 30d / 60d
    const nonSold = new Set(['returned delivered', 'customer return delivered', 'cancelled', 'cancel', 'unpaid'])
    let sold_30d = 0
    let sold_60d = 0
    for (const oi of orderItemsRes.data || []) {
        const ord = oi.daraz_orders
        if (!ord || ord.deleted) continue
        const st = String(oi.item_status || ord.order_status || '').trim().toLowerCase()
        if (nonSold.has(st)) continue
        const q = Number(oi.quantity) || 1
        sold_60d += q
        const dt = String(ord.order_date || '').slice(0, 10)
        if (dt >= cutoff30) sold_30d += q
    }

    const skuPricesBySlot = new Map<number, any>()
    for (const sp of skuPricesRes.data || []) skuPricesBySlot.set(Number(sp.slot), sp)
    const avgRow = avgPriceRes.data || null

    const liveBySku = new Map<string, any[]>()
    for (const lp of liveRes.data || []) {
        const key = String(lp.seller_sku || '').trim().toLowerCase()
        if (!liveBySku.has(key)) liveBySku.set(key, [])
        liveBySku.get(key)!.push(lp)
    }

    // Case-insensitive fallback if any SKU didn't match exact case in daraz_live_prices
    const unmatchedSkus = rawSkus.filter((s) => !liveBySku.has(s.toLowerCase()))
    if (unmatchedSkus.length > 0) {
        const orExpr = unmatchedSkus
            .map((s) => `seller_sku.ilike.${s.replace(/[,()]/g, '')}`)
            .join(',')
        if (orExpr) {
            const { data: ciRows } = await supabase
                .from('daraz_live_prices')
                .select('store_id, store_name, seller_sku, sku_id, price, special_price, quantity, updated_at')
                .or(orExpr)
            for (const lp of ciRows || []) {
                const key = String(lp.seller_sku || '').trim().toLowerCase()
                if (!liveBySku.has(key)) liveBySku.set(key, [])
                liveBySku.get(key)!.push(lp)
            }
        }
    }

    const slots: SupportProductSlot[] = []
    let sampleTotalCommPct: number | null = null

    for (let slot = 1; slot <= 4; slot++) {
        const sku = String(prod[`seller_sku${slot}`] || '').trim()
        if (!sku) continue
        const accName = String(prod[`seller_account${slot}`] || '').trim()
        const l =
            listings.find((x) => Number(x.slot) === slot) ||
            listings.find((x) => String(x.seller_sku || '').trim().toLowerCase() === sku.toLowerCase()) ||
            null
        const lpList = liveBySku.get(sku.toLowerCase()) || []
        const lp =
            (l?.store_id ? lpList.find((x) => x.store_id === l.store_id) : null) ||
            (accName ? lpList.find((x) => storeNamesRoughMatch(x.store_name, accName)) : null) ||
            lpList[0] ||
            null

        const matchedStore =
            (lp?.store_id ? activeStores.find((s) => s.id === lp.store_id) : null) ||
            (l?.store_id ? activeStores.find((s) => s.id === l.store_id) : null) ||
            (accName ? activeStores.find((s) => storeNamesRoughMatch(s.seller_account, accName)) : null) ||
            null

        const store_id = matchedStore?.id || lp?.store_id || l?.store_id || ''
        const store_name = matchedStore?.seller_account || lp?.store_name || l?.seller_account || accName || 'Store'

        const live_mrp =
            (lp?.price != null ? Number(lp.price) : null) ??
            (l?.price != null ? Number(l.price) : null)
        const live_special =
            (lp?.special_price != null && Number(lp.special_price) > 0 ? Number(lp.special_price) : null) ??
            (l?.special_price != null && Number(l.special_price) > 0 ? Number(l.special_price) : null)
        const live_price = live_special ?? live_mrp
        const live_stock = lp?.quantity != null ? Number(lp.quantity) : null

        const spRow = skuPricesBySlot.get(slot)
        slots.push({
            slot,
            store_id,
            store_name,
            seller_sku: sku,
            live_price,
            live_mrp,
            live_stock,
            live_status: l?.status || null,
            daraz_url: normalizeDarazUrl(l?.daraz_url, l?.daraz_item_id, l?.daraz_sku_id),
            daraz_item_id: l?.daraz_item_id ? String(l.daraz_item_id) : null,
            saved_daraz_price: spRow?.market_price != null ? Number(spRow.market_price) : (avgRow?.market_price != null ? Number(avgRow.market_price) : null),
            saved_campaign_price: spRow?.campaign_price != null ? Number(spRow.campaign_price) : (avgRow?.campaign_price != null ? Number(avgRow.campaign_price) : null),
            saved_m_campaign_price: spRow?.mega_campaign_price != null ? Number(spRow.mega_campaign_price) : (avgRow?.mega_campaign_price != null ? Number(avgRow.mega_campaign_price) : null),
            profit_rs: null,
            profit_pct: null,
            content_score: l?.content_score || null,
        })
    }

    // Best-effort live Daraz API fallback ONLY for slots still missing cached live_price or live_stock
    const missingLiveSlots = slots.filter((s) => s.store_id && (s.live_price === null || s.live_stock === null))
    if (missingLiveSlots.length > 0 && missingLiveSlots.length <= 4) {
        await Promise.all(
            missingLiveSlots.map(async (s) => {
                try {
                    const token = await withTimeout(getValidAccessToken(s.store_id, 'order'), 2000, '')
                    if (!token) return
                    const rb = await withTimeout(readBackDarazSku(token, s.seller_sku), 3000, null)
                    if (rb && rb.found) {
                        if (rb.effective_price !== null) s.live_price = rb.effective_price
                        if (rb.price !== null) s.live_mrp = rb.price
                        if (rb.quantity !== null) s.live_stock = rb.quantity
                        if (rb.status) s.live_status = rb.status
                        if (!s.daraz_url && rb.item_id) {
                            s.daraz_url = normalizeDarazUrl(null, rb.item_id, rb.sku_id)
                        }
                        // Backfill cache so subsequent checks are instant
                        await supabase
                            .from('daraz_live_prices')
                            .upsert(
                                {
                                    store_id: s.store_id,
                                    store_name: s.store_name,
                                    seller_sku: s.seller_sku,
                                    sku_id: rb.sku_id || null,
                                    price: rb.price,
                                    special_price: rb.special_price,
                                    quantity: rb.quantity ?? 0,
                                    updated_at: new Date().toISOString(),
                                },
                                { onConflict: 'store_id,seller_sku' }
                            )
                            .catch(() => {})
                    }
                } catch {
                    // non-fatal
                }
            })
        )
    }

    // Compute exact profit Rs/% for each slot now that live_price is populated
    for (const s of slots) {
        if (s.live_price && s.live_price > 0 && purchasing_price > 0) {
            const pr = calculateExactProductProfit({
                sellingPrice: s.live_price,
                purchasingPrice: purchasing_price,
                categoryCommissionRate: rawComm,
                otherFees,
            })
            if (pr.profit !== null) {
                s.profit_rs = Number(pr.profit.toFixed(2))
                s.profit_pct = Number(((pr.profit / purchasing_price) * 100).toFixed(1))
            }
            if (pr.breakdown && sampleTotalCommPct === null) {
                sampleTotalCommPct = Number(pr.breakdown.totalEffectiveFeePercent.toFixed(2))
            }
        }
    }

    return {
        product_id: String(prod.id),
        product_name: String(prod.product_name || ''),
        image_url: prod.image_url || null,
        category_path: categoryPath,
        purchasing_price,
        purchasing_source,
        commission_percent: Number(rawComm.toFixed(2)),
        total_commission_percent: sampleTotalCommPct,
        breakeven_price,
        regular_20_price,
        suggested_campaign_price,
        suggested_m_campaign_price,
        ledger_stock: ledgerStockVal !== null && Number.isFinite(ledgerStockVal) ? ledgerStockVal : null,
        sold_30d,
        sold_60d,
        slots,
    }
}

// ── Pending Confirmation Actions Persistence ────────────────────────────────

async function loadPendingActionsMap(supabase: any): Promise<Record<string, PendingSupportAction>> {
    const { data } = await supabase.from('app_settings').select('value').eq('key', PENDING_ACTIONS_KEY).maybeSingle()
    const raw = data?.value?.actions
    return raw && typeof raw === 'object' ? { ...raw } : {}
}

async function savePendingActionsMap(supabase: any, map: Record<string, PendingSupportAction>) {
    // Keep only the most recent 150 actions so app_settings stays tiny
    const entries = Object.entries(map)
        .sort((a, b) => (b[1].created_at || '').localeCompare(a[1].created_at || ''))
        .slice(0, 150)
    await supabase.from('app_settings').upsert(
        {
            key: PENDING_ACTIONS_KEY,
            value: { actions: Object.fromEntries(entries) },
            updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
    )
}

export async function createPendingAction(
    supabase: any,
    payload: Omit<PendingSupportAction, 'id' | 'status' | 'created_at'>
): Promise<PendingSupportAction> {
    const id = randomBytes(5).toString('hex')
    const action: PendingSupportAction = {
        id,
        status: 'pending',
        created_at: new Date().toISOString(),
        ...payload,
    }
    const map = await loadPendingActionsMap(supabase)
    map[id] = action
    await savePendingActionsMap(supabase, map)
    return action
}

export async function getPendingAction(supabase: any, actionId: string): Promise<PendingSupportAction | null> {
    const map = await loadPendingActionsMap(supabase)
    return map[actionId] || null
}

// ── Chat History (Webapp) ───────────────────────────────────────────────────

export async function getSupportHistory(supabase: any, userId: string): Promise<SupportChatMessage[]> {
    const { data } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', `${HISTORY_PREFIX}${userId}`)
        .maybeSingle()
    return Array.isArray(data?.value?.messages) ? data.value.messages : []
}

export async function saveSupportHistory(supabase: any, userId: string, messages: SupportChatMessage[]) {
    await supabase.from('app_settings').upsert(
        {
            key: `${HISTORY_PREFIX}${userId}`,
            value: { messages: messages.slice(-60) },
            updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
    )
}

// ── Build Confirmation Action Cards ─────────────────────────────────────────

function filterSlotsByStoreAndSku(
    slots: SupportProductSlot[],
    storeFilter?: string | null,
    skuFilter?: string | null
): SupportProductSlot[] {
    const active = slots.filter((s) => s.store_id)
    const cleanSku = String(skuFilter || '').trim().toLowerCase()

    if (cleanSku) {
        const exactBoth = storeFilter
            ? active.filter(
                  (s) =>
                      s.seller_sku.trim().toLowerCase() === cleanSku &&
                      storeNamesRoughMatch(s.store_name, storeFilter)
              )
            : []
        if (exactBoth.length > 0) return exactBoth

        const exactSku = active.filter((s) => s.seller_sku.trim().toLowerCase() === cleanSku)
        if (exactSku.length > 0) return exactSku
    }

    if (storeFilter) {
        const byStore = active.filter((s) => storeNamesRoughMatch(s.store_name, storeFilter))
        if (byStore.length > 0) return byStore
    }

    return active
}

export async function togglePendingActionTarget(
    supabase: any,
    actionId: string,
    mode: { targetIndex?: number; selectAll?: boolean; onlyIndex?: number }
): Promise<PendingSupportAction | null> {
    const map = await loadPendingActionsMap(supabase)
    const action = map[actionId]
    if (!action || action.status !== 'pending') return action || null

    const allKeys = action.targets.map((t) => getTargetKey(t))
    let current = Array.isArray(action.selected_target_keys)
        ? action.selected_target_keys.filter((k) => allKeys.includes(k))
        : [...allKeys]

    if (mode.selectAll) {
        current = [...allKeys]
    } else if (mode.onlyIndex !== undefined && action.targets[mode.onlyIndex]) {
        current = [getTargetKey(action.targets[mode.onlyIndex])]
    } else if (mode.targetIndex !== undefined && action.targets[mode.targetIndex]) {
        const k = getTargetKey(action.targets[mode.targetIndex])
        if (current.includes(k)) {
            current = current.filter((x) => x !== k)
        } else {
            current = [...current, k]
        }
    }

    action.selected_target_keys = current
    map[actionId] = action
    await savePendingActionsMap(supabase, map)
    return action
}

export async function buildStockAction(
    supabase: any,
    snap: ProductSnapshot,
    qty: number,
    storeFilter?: string | null,
    lossAlertId?: string | null,
    skuFilter?: string | null
): Promise<PendingSupportAction> {
    const type: 'stock_out' | 'restock' = qty === 0 ? 'stock_out' : 'restock'
    const matchedSlots = filterSlotsByStoreAndSku(snap.slots, storeFilter, skuFilter)

    // When marking Out of Stock, calculate Pending + Packed active order qty per SKU/store
    // (same logic as Average Sales Price "Out of Stock (Zero All)" — Daraz rejects total stock < pending+packed qty!)
    const reserved =
        type === 'stock_out' && matchedSlots.length > 0
            ? await computeActiveReservedOrderQtyBySku(
                  supabase,
                  snap.product_id,
                  matchedSlots.map((s) => s.seller_sku)
              )
            : { bySku: {}, byStoreId: {}, byAccount: {} }

    const targets: PendingActionTarget[] = matchedSlots.map((s) => {
        const reservedQty = type === 'stock_out' ? resolveSlotReservedQty(s, reserved) : 0
        return {
            store_id: s.store_id,
            store_name: s.store_name,
            seller_sku: s.seller_sku,
            slot: s.slot,
            current_price: s.live_price,
            current_stock: s.live_stock,
            new_stock: type === 'stock_out' ? reservedQty : qty,
            reserved_order_qty: type === 'stock_out' ? reservedQty : null,
            daraz_url: s.daraz_url,
        }
    })

    return createPendingAction(supabase, {
        type,
        product_id: snap.product_id,
        product_name: snap.product_name,
        image_url: snap.image_url,
        current_cost: snap.purchasing_price || null,
        new_cost: null,
        new_breakeven: null,
        new_regular_20: null,
        loss_alert_id: lossAlertId || null,
        locked_single_sku: Boolean(lossAlertId && skuFilter),
        selected_target_keys: targets.map((t) => getTargetKey(t)),
        targets,
    })
}

export async function buildPriceAction(
    supabase: any,
    snap: ProductSnapshot,
    opts: {
        newCost?: number | null
        explicitSellingPrice?: number | null
        storeFilter?: string | null
        skuFilter?: string | null
        lossAlertId?: string | null
    }
): Promise<PendingSupportAction> {
    const otherFeesRaw = await getDarazOtherFees().catch(() => [])
    const otherFees: OtherFeeItem[] = otherFeesRaw && otherFeesRaw.length > 0 ? otherFeesRaw : DEFAULT_OTHER_FEES

    const effectiveCost = opts.newCost && opts.newCost > 0 ? opts.newCost : snap.purchasing_price
    const newBreakeven =
        effectiveCost > 0
            ? calculateExactBreakevenPrice({
                  purchasingPrice: effectiveCost,
                  categoryCommissionRate: snap.commission_percent,
                  otherFees,
              })
            : 0
    const newRegular20 = newBreakeven > 0 ? Math.ceil((newBreakeven * REGULAR_PRICE_MARKUP) / 5) * 5 : 0
    const targetDarazPrice =
        opts.explicitSellingPrice && opts.explicitSellingPrice > 0
            ? Math.round(opts.explicitSellingPrice)
            : newRegular20
    const targetCampaign = targetDarazPrice > 0 ? roundToFive(targetDarazPrice * 0.95) : null
    const targetMCampaign = targetCampaign && targetCampaign > 0 ? roundToFive(targetCampaign * 0.97) : null

    const profitCalc =
        targetDarazPrice > 0 && effectiveCost > 0
            ? calculateExactProductProfit({
                  sellingPrice: targetDarazPrice,
                  purchasingPrice: effectiveCost,
                  categoryCommissionRate: snap.commission_percent,
                  otherFees,
              })
            : null
    const newProfitRs = profitCalc?.profit != null ? Number(profitCalc.profit.toFixed(2)) : null
    const newProfitPct =
        newProfitRs !== null && effectiveCost > 0 ? Number(((newProfitRs / effectiveCost) * 100).toFixed(1)) : null

    const matchedSlots = filterSlotsByStoreAndSku(snap.slots, opts.storeFilter, opts.skuFilter)
    const targets: PendingActionTarget[] = matchedSlots.map((s) => ({
        store_id: s.store_id,
        store_name: s.store_name,
        seller_sku: s.seller_sku,
        slot: s.slot,
        current_price: s.live_price,
        current_stock: s.live_stock,
        new_price: targetDarazPrice || null,
        new_campaign_price: targetCampaign,
        new_m_campaign_price: targetMCampaign,
        daraz_url: s.daraz_url,
        new_profit_rs: newProfitRs,
        new_profit_pct: newProfitPct,
    }))

    return createPendingAction(supabase, {
        type: 'price_update',
        product_id: snap.product_id,
        product_name: snap.product_name,
        image_url: snap.image_url,
        current_cost: snap.purchasing_price || null,
        new_cost: opts.newCost && opts.newCost > 0 ? opts.newCost : null,
        new_breakeven: newBreakeven || null,
        new_regular_20: newRegular20 || null,
        loss_alert_id: opts.lossAlertId || null,
        locked_single_sku: Boolean(opts.lossAlertId && opts.skuFilter),
        selected_target_keys: targets.map((t) => getTargetKey(t)),
        targets,
    })
}

// ── Execute Confirmed Action + Live Daraz Read-Back Verification ────────────

export async function executeSupportAction(
    supabase: any,
    actionId: string,
    opts: {
        actorId: string
        actorName: string
        source: 'erp_ui' | 'api'
        cancel?: boolean
        updateErpCost?: boolean
        selectedStoreIds?: string[]
        selectedTargetKeys?: string[]
        overrides?: Record<string, { price?: number; stock?: number }> // keyed by store_id|sku
    }
): Promise<{
    action: PendingSupportAction
    erp_cost_updated: number | null
    results: VerificationResultItem[]
}> {
    const map = await loadPendingActionsMap(supabase)
    const action = map[actionId]
    if (!action) throw new Error('This confirmation action expired or was not found.')

    if (opts.cancel) {
        action.status = 'cancelled'
        action.applied_at = new Date().toISOString()
        map[actionId] = action
        await savePendingActionsMap(supabase, map)
        return { action, erp_cost_updated: null, results: [] }
    }

    if (action.status === 'applied') {
        return {
            action,
            erp_cost_updated: action.update_erp_cost ? action.new_cost : null,
            results: action.verification_results || [],
        }
    }

    let erpCostUpdated: number | null = null
    if (action.type === 'price_update' && opts.updateErpCost && action.new_cost && action.new_cost > 0) {
        try {
            await supabase
                .from('products')
                .update({ est_price: action.new_cost })
                .eq('id', action.product_id)

            // Also update wholesale price if a row already exists so Average Sales Price reflects it everywhere
            const { data: existingWs } = await supabase
                .from('product_wholesale_prices')
                .select('id')
                .eq('product_id', action.product_id)
                .order('wholesale_price', { ascending: true })
                .limit(1)
            if (existingWs && existingWs.length > 0) {
                await supabase
                    .from('product_wholesale_prices')
                    .update({ wholesale_price: action.new_cost })
                    .eq('id', existingWs[0].id)
            }
            erpCostUpdated = action.new_cost
            await recordPurchasePriceChange(supabase, {
                productId: action.product_id,
                productName: action.product_name,
                oldPrice: action.current_cost,
                newPrice: action.new_cost,
                source: 'ai_support',
                changedBy: opts.actorName,
            })
            await revalidateDarazAvgPricesCache()
        } catch (err: any) {
            console.warn('[AiSupport] Failed to update ERP cost:', err?.message)
        }
    }

    const targets =
        opts.selectedTargetKeys && opts.selectedTargetKeys.length > 0
            ? action.targets.filter((t) => opts.selectedTargetKeys!.includes(getTargetKey(t)))
            : opts.selectedStoreIds && opts.selectedStoreIds.length > 0
                ? action.targets.filter((t) => opts.selectedStoreIds!.includes(t.store_id))
                : Array.isArray(action.selected_target_keys)
                    ? action.targets.filter((t) => action.selected_target_keys!.includes(getTargetKey(t)))
                    : action.targets

    if (targets.length === 0) {
        throw new Error('Select at least 1 store/SKU before confirming.')
    }

    const results: VerificationResultItem[] = []
    for (const t of targets) {
        const overrideKey = `${t.store_id}|${t.seller_sku.toLowerCase()}`
        const ov = opts.overrides?.[overrideKey]

        if (action.type === 'stock_out' || action.type === 'restock') {
            const qty = ov?.stock !== undefined ? Number(ov.stock) : Number(t.new_stock ?? 0)
            const res: any = await updateAndVerifyDarazStock({
                storeId: t.store_id,
                storeName: t.store_name,
                sellerSku: t.seller_sku,
                quantity: qty,
                isStockOut: action.type === 'stock_out',
                reservedOrderQty: t.reserved_order_qty ?? null,
                productId: action.product_id,
                actorId: opts.actorId,
                actorName: opts.actorName,
                source: opts.source,
                idempotencyKey: `support:${action.id}:${t.store_id}:${t.seller_sku}`,
                reportId: `ai_support_${action.id}`,
            })
            results.push({
                store_id: t.store_id,
                store_name: t.store_name,
                seller_sku: t.seller_sku,
                success: Boolean(res.success),
                verified: Boolean(res.verified),
                live_stock: res.read_back?.quantity ?? (res.success ? qty : t.current_stock),
                live_price: res.read_back?.effective_price ?? t.current_price,
                reserved_order_qty: res.reserved_order_qty ?? t.reserved_order_qty ?? null,
                daraz_url: t.daraz_url,
                note: res.verification_note || (res.verified ? `Verified on Daraz: Stock = ${qty}` : 'Updated on Daraz'),
                error: res.error || undefined,
            })
        } else if (action.type === 'price_update') {
            const price = ov?.price !== undefined ? Number(ov.price) : Number(t.new_price || 0)
            const camp = price > 0 ? roundToFive(price * 0.95) : t.new_campaign_price
            const mCamp = camp && camp > 0 ? roundToFive(camp * 0.97) : t.new_m_campaign_price
            const res: any = await updateAndVerifyDarazPrice({
                storeId: t.store_id,
                storeName: t.store_name,
                sellerSku: t.seller_sku,
                approvedPrice: price,
                campaignPrice: camp,
                mCampaignPrice: mCamp,
                productId: action.product_id,
                slot: t.slot,
                actorId: opts.actorId,
                actorName: opts.actorName,
                source: opts.source,
                idempotencyKey: `support:${action.id}:${t.store_id}:${t.seller_sku}`,
                reportId: `ai_support_${action.id}`,
            })
            results.push({
                store_id: t.store_id,
                store_name: t.store_name,
                seller_sku: t.seller_sku,
                success: Boolean(res.success),
                verified: Boolean(res.verified),
                live_price: res.read_back?.effective_price ?? (res.success ? price : t.current_price),
                live_stock: res.read_back?.quantity ?? t.current_stock,
                daraz_url: t.daraz_url,
                note: res.verification_note || (res.verified ? `Verified on Daraz: Rs. ${price}` : 'Updated on Daraz'),
                error: res.error || undefined,
            })
        }
    }

    const anyOk = results.some((r) => r.success)
    action.status = anyOk ? 'applied' : 'failed'
    action.update_erp_cost = Boolean(opts.updateErpCost && erpCostUpdated !== null)
    action.applied_at = new Date().toISOString()
    action.verification_results = results
    map[actionId] = action
    await savePendingActionsMap(supabase, map)

    if (anyOk && action.loss_alert_id) {
        await resolveLossOrderAlert(supabase, action.loss_alert_id, {
            status: action.type === 'price_update' ? 'price_updated' : 'stock_out',
            actorName: opts.actorName,
            note:
                action.type === 'price_update'
                    ? `Price pushed to Daraz (${results.filter((r) => r.success).map((r) => `${r.store_name}: Rs.${r.live_price ?? '-'}`).join(', ')})`
                    : `Stock updated to 0 on Daraz (${results.filter((r) => r.success).map((r) => r.store_name).join(', ')})`,
        }).catch(() => {})
    }

    return { action, erp_cost_updated: erpCostUpdated, results }
}

// ── Natural Language Intent Parser (OpenAI / Gemini) ────────────────────────

interface ParsedIntent {
    intent: 'check_product' | 'check_stock' | 'stock_out' | 'restock' | 'price_increase' | 'set_price' | 'dead_stock' | 'low_stock' | 'price_variance' | 'loss_orders' | 'summary' | 'help' | 'chat'
    product_query?: string
    number_value?: number | null
    store_filter?: string | null
    reply?: string
}

async function classifyIntentWithAi(
    supabase: any,
    userText: string,
    recentContext: Array<{ role: string; text: string }>
): Promise<ParsedIntent | null> {
    try {
        const { data: row } = await supabase.from('app_settings').select('value').eq('key', 'daraz_ai_settings').maybeSingle()
        const aiSettings: Record<string, any> = row?.value || {}
        const wantsOpenAi =
            aiSettings.provider === 'openai' || (aiSettings.model && String(aiSettings.model).startsWith('gpt'))

        const system = `You are a Daraz Nepal ERP Support Assistant router.
Parse the user's message into a single JSON object so the ERP backend can fetch live database data or propose a verified Daraz action.
NEVER invent prices or stock numbers.
Valid intents:
- "check_product": user wants full details, prices, profit, or Daraz link for a product
- "check_stock": user wants ERP stock & Daraz live stock for a product
- "stock_out": user wants to mark a product out of stock (quantity 0) on Daraz
- "restock": user wants to set a specific Daraz stock quantity (put quantity in number_value)
- "price_increase": user says a product's purchase/wholesale cost increased or wants a new 20% selling price based on a new cost (put new cost in number_value if mentioned)
- "set_price": user explicitly gives a new Daraz selling price to set, increase to, OR decrease/reduce/lower to (put new selling price in number_value)
- "dead_stock": user asks about dead stock / unsold inventory
- "loss_orders": user asks about orders in loss / negative profit orders in sales entry
- "summary": user asks for today's analysis summary / health report / overview
- "help": user asks what you can do
- "chat": general conversational question (provide concise helpful answer in "reply")

Context of recent messages (use to resolve "this product" / "it" if user refers to the last product discussed):
${recentContext.slice(-4).map((m) => `${m.role}: ${m.text.slice(0, 200)}`).join('\n')}

Respond ONLY with valid JSON:
{"intent": "...", "product_query": "short product name or SKU or empty string", "number_value": number_or_null, "store_filter": "store name like BTAS/Bagmati/Balaju/Cosmetics or null", "reply": "optional reply if intent is chat"}`

        if (!wantsOpenAi) {
            const keys = resolveGeminiApiKeys(aiSettings)
            if (keys.length === 0) return null
            const models = Array.from(new Set([aiSettings.model && String(aiSettings.model).startsWith('gemini') ? aiSettings.model : 'gemini-3.5-flash', 'gemini-3.5-flash', 'gemini-2.5-flash-lite']))
            for (const m of models) {
                for (const key of keys) {
                    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
                        body: JSON.stringify({
                            contents: [{ role: 'user', parts: [{ text: userText }] }],
                            systemInstruction: { parts: [{ text: system }] },
                            generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
                        }),
                    })
                    if (res.ok) {
                        const d = await res.json()
                        const txt = d.candidates?.[0]?.content?.parts?.[0]?.text || '{}'
                        return JSON.parse(txt) as ParsedIntent
                    }
                    if (res.status === 404) break
                }
            }
            return null
        }

        const apiKey = String(aiSettings.openaiApiKey || aiSettings.apiKey || process.env.OPENAI_API_KEY || '').trim()
        if (!apiKey) return null
        const model = aiSettings.model && !String(aiSettings.model).startsWith('gemini') ? aiSettings.model : 'gpt-4o-mini'
        const res = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({
                model,
                temperature: 0.1,
                response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: system },
                    { role: 'user', content: userText },
                ],
            }),
        })
        if (!res.ok) return null
        const d = await res.json()
        return JSON.parse(d.choices?.[0]?.message?.content || '{}') as ParsedIntent
    } catch {
        return null
    }
}

function parseDirectCommand(raw: string): { cmd: string; rest: string } | null {
    const t = raw.trim()
    const m = t.match(/^\/?([a-zA-Z_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/)
    if (!m) return null
    const word = m[1].toLowerCase()
    const map: Record<string, string> = {
        checkproduct: 'check_product',
        product: 'check_product',
        check: 'check_product',
        analysis: 'check_product',
        analyze: 'check_product',
        analyse: 'check_product',
        checkstock: 'check_stock',
        stock: 'check_stock',
        stockout: 'stock_out',
        outofstock: 'stock_out',
        restock: 'restock',
        stockin: 'restock',
        priceincrease: 'price_increase',
        price: 'price_increase',
        pricedecrease: 'set_price',
        decreaseprice: 'set_price',
        setprice: 'set_price',
        deadstock: 'dead_stock',
        lowstock: 'low_stock',
        outofstocklist: 'low_stock',
        variance: 'price_variance',
        pricevariance: 'price_variance',
        lossorders: 'loss_orders',
        lossalerts: 'loss_orders',
        loss: 'loss_orders',
        summary: 'summary',
        help: 'help',
        start: 'help',
    }
    if (!map[word]) return null
    // Require leading slash OR exact command keyword (don't swallow sentences starting with "check ...")
    const hasSlash = t.startsWith('/')
    if (!hasSlash && ['check', 'stock', 'price', 'product', 'start', 'loss', 'analysis', 'analyze', 'analyse'].includes(word)) return null
    return { cmd: map[word], rest: (m[2] || '').trim() }
}

function extractTrailingNumberAndStore(text: string): {
    query: string
    num: number | null
    store: string | null
} {
    let working = text.trim()
    let store: string | null = null
    const storeMatch = working.match(/\b(bagmati|balaju|btas|cosmetics?|sajha\s*cart)\b/i)
    if (storeMatch) {
        store = storeMatch[1]
        working = working.replace(new RegExp(`\\b(on|in|for)?\\s*${storeMatch[1]}\\b`, 'i'), ' ').trim()
    }
    let num: number | null = null
    const numMatch = working.match(/(?:rs\.?|npr|to|=)?\s*(\d+(?:\.\d+)?)\s*$/i)
    if (numMatch) {
        num = Number(numMatch[1])
        working = working.slice(0, numMatch.index).replace(/\b(to|at|rs\.?|npr|cost|price|qty)\s*$/i, '').trim()
    }
    return { query: working.trim(), num, store }
}

// ── Main Message Handler (shared by Webapp AI Support & Telegram Bot) ───────

export async function handleSupportMessage(
    supabase: any,
    opts: {
        message: string
        productId?: string | null
        recentMessages?: Array<{ role: string; text: string }>
    }
): Promise<SupportChatMessage> {
    const rawText = (opts.message || '').trim().replace(/^`+|`+$/g, '').trim()
    const msgId = randomBytes(6).toString('hex')
    const now = new Date().toISOString()

    const reply = (partial: Omit<SupportChatMessage, 'id' | 'role' | 'created_at'>): SupportChatMessage => ({
        id: msgId,
        role: 'assistant',
        created_at: now,
        ...partial,
    })

    // Detect explicit #val=<num> and #uuid tags (used by Telegram inline selection & quick buttons)
    let explicitVal: number | null = null
    let workingRaw = rawText
    const valMatch = workingRaw.match(/#val=(\d+(?:\.\d+)?)\b/i)
    if (valMatch) {
        explicitVal = Number(valMatch[1])
        workingRaw = workingRaw.replace(valMatch[0], '').trim()
    }

    let explicitProductId = opts.productId || null
    const uuidMatch = workingRaw.match(/#([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
    const textWithoutUuid = uuidMatch ? workingRaw.replace(uuidMatch[0], '').trim() : workingRaw
    if (uuidMatch && !explicitProductId) explicitProductId = uuidMatch[1]

    // 1. Try fast deterministic slash/keyword command first
    let intent: ParsedIntent
    const direct = parseDirectCommand(textWithoutUuid)
    if (direct) {
        // When an explicit #uuid is already attached (e.g. from Telegram inline autocomplete),
        // don't accidentally parse numbers inside a product title like "Vacuum Flask 500" as a cost/qty.
        const parsed = extractTrailingNumberAndStore(direct.rest)
        const onlyNumAndStore = Boolean(explicitProductId) && parsed.query === ''
        const resolvedNum =
            explicitVal !== null
                ? explicitVal
                : !explicitProductId || onlyNumAndStore
                    ? parsed.num
                    : null
        intent = {
            intent: direct.cmd as ParsedIntent['intent'],
            product_query: parsed.query,
            number_value: resolvedNum,
            store_filter: parsed.store,
        }
    } else {
        // 2. Ask AI router (fast JSON classification) with heuristic fallback
        const aiIntent = await classifyIntentWithAi(supabase, textWithoutUuid, opts.recentMessages || [])
        if (aiIntent && aiIntent.intent) {
            intent = aiIntent
        } else {
            // Simple keyword heuristic fallback if AI key unavailable
            const lower = textWithoutUuid.toLowerCase()
            if (/loss\s*order|order.*loss|in\s*loss|negative\s*profit/.test(lower)) intent = { intent: 'loss_orders' }
            else if (/dead\s*stock|unsold/.test(lower)) intent = { intent: 'dead_stock' }
            else if (/summary|health|report/.test(lower)) intent = { intent: 'summary' }
            else if (/stock\s*out|mark.*0|zero\s*stock/.test(lower)) {
                const p = extractTrailingNumberAndStore(textWithoutUuid.replace(/stock\s*out|mark|out\s*of\s*stock/gi, ''))
                intent = { intent: 'stock_out', product_query: p.query, store_filter: p.store }
            } else if (/price|cost|increase/.test(lower)) {
                const p = extractTrailingNumberAndStore(textWithoutUuid.replace(/price|cost|increase[d]?|check|update/gi, ''))
                intent = { intent: 'price_increase', product_query: p.query, number_value: p.num, store_filter: p.store }
            } else {
                intent = { intent: 'check_product', product_query: textWithoutUuid }
            }
        }
    }

    // ── Handle non-product intents ──
    if (intent.intent === 'help') {
        return reply({
            text: [
                'I am your **Daraz AI Support** assistant! Here is what you can ask or type:',
                '• **`/checkproduct <name or SKU>`** — Live prices, stock, profit & Daraz links across all stores',
                '• **`/stockout <product>`** — Mark a product out of stock (`0`) on Daraz + live verification',
                '• **`/restock <product> <qty>`** — Update Daraz stock quantity + live verification',
                '• **`/priceincrease <product> <new cost>`** — Recalculate 20% profit price & update Daraz (+ optional ERP cost)',
                '• **`/checkstock <product>`** — Compare ERP Stock Ledger vs Daraz live stock',
                '• **`/deadstock`** — Top unsold inventory items by quantity & value',
                '• **`/summary`** — Latest AI Product Analysis summary',
                '',
                '💡 Tip: Type **`@`** to search products live as you type (`@p` → `@pa`)!',
            ].join('\n'),
        })
    }

    if (intent.intent === 'summary') {
        const latest = await getLatestAiReport(supabase, 'all')
        if (!latest) {
            return reply({
                text: 'No saved AI Product Analysis report yet. Open **AI Product Analysis** and click **AI Analysis** to generate your first snapshot.',
            })
        }
        const m = latest.metrics || {}
        const s = latest.ai_summary || {}
        return reply({
            text: [
                `📊 **Latest AI Analysis — ${latest.store_name}** (Health Score: **${latest.health_score ?? '-'}/100**)`,
                s.headline ? `_${s.headline}_` : '',
                `• Out of Stock: **${m.stock_out || 0}** | Low Stock: **${m.low_stock || 0}**`,
                `• Product Content Issues: **${m.content_issues || 0}**`,
                `• Price Variance (>5%): **${m.price_variance || 0}** | Below Breakeven: **${m.below_breakeven || 0}**`,
                `• Dead Stock (30d+): **${m.dead_stock || 0}** products (${m.dead_stock_units || 0} units, Rs. ${Math.round(m.dead_stock_value || 0).toLocaleString()})`,
            ]
                .filter(Boolean)
                .join('\n'),
            summary_data: latest,
        })
    }

    if (intent.intent === 'dead_stock') {
        const latest = await getLatestAiReport(supabase, 'all')
        const list: any[] = (latest?.findings?.dead?.dead_stock || []).slice(0, 10)
        if (list.length === 0) {
            return reply({
                text: 'No dead stock data found yet. Run **AI Product Analysis** once to populate Dead Stock.',
            })
        }
        const lines = list.map(
            (r, i) =>
                `${i + 1}. **${r.product_name}** — Qty: **${r.stock}** (Rs. ${Math.round(r.stock_value || 0).toLocaleString()}) · Sold 30/60/90d: ${r.sold_30}/${r.sold_60}/${r.sold_90}`
        )
        return reply({
            text: `💀 **Top ${list.length} Dead Stock Products (highest quantity unsold 60d+ first):**\n${lines.join('\n')}`,
            dead_stock_items: list,
        })
    }

    if (intent.intent === 'low_stock') {
        const latest = await getLatestAiReport(supabase, 'all')
        if (!latest) {
            return reply({
                text: 'No saved AI Product Analysis report yet. Open **AI Product Analysis** and click **AI Analysis** first.',
            })
        }
        const outList: any[] = latest?.findings?.stock?.out || []
        const lowList: any[] = latest?.findings?.stock?.low || []
        const lines: string[] = [
            `⚠️ **Stock Alerts — ${latest.store_name}** (Out of Stock: **${outList.length}** | Low Stock: **${lowList.length}**)`,
        ]
        if (outList.length > 0) {
            lines.push('\n**🔴 Top Out of Stock (0 on Daraz):**')
            for (const r of outList.slice(0, 8)) {
                lines.push(
                    `• **${r.product_name || r.title || r.seller_sku}** (${r.store_name || 'Store'} · \`${r.seller_sku}\`) — Sold 60d: **${r.sold_60d ?? 0}**`
                )
            }
        }
        if (lowList.length > 0) {
            lines.push('\n**🟡 Top Low Stock:**')
            for (const r of lowList.slice(0, 5)) {
                lines.push(
                    `• **${r.product_name || r.title || r.seller_sku}** (${r.store_name || 'Store'}) — Stock: **${r.current_stock ?? r.live_stock ?? '-'}** · Sold 60d: **${r.sold_60d ?? 0}**`
                )
            }
        }
        if (outList.length === 0 && lowList.length === 0) {
            lines.push('\n✅ Great news! No out-of-stock or low-stock alerts in the latest report.')
        }
        return reply({ text: lines.join('\n') })
    }

    if (intent.intent === 'price_variance') {
        const latest = await getLatestAiReport(supabase, 'all')
        if (!latest) {
            return reply({
                text: 'No saved AI Product Analysis report yet. Open **AI Product Analysis** and click **AI Analysis** first.',
            })
        }
        const belowList: any[] = latest?.findings?.price?.below_breakeven || []
        const varList: any[] = latest?.findings?.price?.variance || []
        const lines: string[] = [
            `📉 **Price Variance Alerts — ${latest.store_name}** (Below Breakeven: **${belowList.length}** | >5% Variance: **${varList.length}**)`,
        ]
        if (belowList.length > 0) {
            lines.push('\n**🔴 Selling Below Breakeven (Loss):**')
            for (const r of belowList.slice(0, 6)) {
                lines.push(
                    `• **${r.product_name || r.seller_sku}** (${r.store_name || 'Store'}): Live **Rs. ${r.live_price ?? '-'}** vs Breakeven **Rs. ${r.breakeven_price ?? '-'}** → Suggest **Rs. ${r.regular_15_price || r.suggested_price || '-'}**`
                )
            }
        }
        if (varList.length > 0) {
            lines.push('\n**🟠 Top >5% Price Variance (vs 20% Regular):**')
            for (const r of varList.slice(0, 6)) {
                const vp = r.variance_percent != null ? `${r.variance_percent > 0 ? '+' : ''}${Number(r.variance_percent).toFixed(1)}%` : ''
                lines.push(
                    `• **${r.product_name || r.seller_sku}** (${r.store_name || 'Store'}): Live **Rs. ${r.live_price ?? '-'}** vs Regular **Rs. ${r.regular_15_price ?? '-'}** (${vp})`
                )
            }
        }
        if (belowList.length === 0 && varList.length === 0) {
            lines.push('\n✅ All active SKUs are within 5% of your 20% target price!')
        }
        return reply({ text: lines.join('\n') })
    }

    if (intent.intent === 'loss_orders') {
        const res = await runLossOrderMonitor(supabase, { sendTelegram: false })
        if (res.active_loss_orders.length === 0) {
            return reply({
                text: `✅ Checked **${res.checked_active_orders}** active orders (**Pending / Packed / Ready to Ship**). None are currently showing a loss (< Rs. 0)!`,
            })
        }
        const lines: string[] = [
            `🔴 **Active Loss Orders (${res.active_loss_orders.length} of ${res.checked_active_orders} Pending / Packed / Ready to Ship orders):**`,
        ]
        for (const a of res.active_loss_orders.slice(0, 10)) {
            const absLoss = Math.abs(a.profit_amount).toFixed(2).replace(/\.00$/, '')
            const statusTag =
                a.status === 'skipped'
                    ? ' [Skipped]'
                    : a.status === 'stock_out'
                        ? ' [Stocked Out]'
                        : a.status === 'price_updated'
                            ? ' [Price Updated]'
                            : ''
            lines.push(
                `• **#${a.order_number}** (${a.order_status} · ${a.seller_account}) — **${a.primary_product_name}**: Sales **Rs. ${Math.round(a.total_sales)}** | Loss **-Rs. ${absLoss}**` +
                    (a.recommended_20_price ? ` · 20% Target: **Rs. ${a.recommended_20_price}**` : '') +
                    statusTag
            )
        }
        return reply({ text: lines.join('\n') })
    }

    if (intent.intent === 'chat') {
        return reply({
            text: intent.reply || 'Tell me a product name or use `/` commands like `/checkproduct`, `/stockout`, or `/priceincrease`.',
        })
    }

    // ── Product-based intents: resolve product cleanly ──
    let targetProductId = explicitProductId
    const q = (intent.product_query || '').trim()

    if (!targetProductId) {
        if (!q) {
            return reply({
                text: `Which product? Type **\`@\`** to search products live (e.g. \`@flask\`) or write a product name / SKU after \`/${intent.intent.replace(/_/g, '')}\`.`,
            })
        }
        const hits = await searchSupportProducts(supabase, q, 6)
        if (hits.length === 0) {
            return reply({
                text: `No product found for **"${q}"** — send exact name/SKU.`,
            })
        }
        // Auto-select if only 1 hit OR exact name/SKU match
        const exact = hits.find(
            (h) =>
                h.product_name.toLowerCase() === q.toLowerCase() ||
                h.skus.some((s) => s.seller_sku.toLowerCase() === q.toLowerCase())
        )
        if (hits.length === 1 || exact) {
            targetProductId = (exact || hits[0]).product_id
        } else {
            const cmdStr = `/${intent.intent.replace(/_/g, '')}`
            const extra = [
                intent.number_value != null ? String(intent.number_value) : '',
                intent.store_filter || '',
            ]
                .filter(Boolean)
                .join(' ')
            return reply({
                text: `I found **${hits.length}** products matching **"${q}"**. Tap the exact product below:`,
                product_choices: {
                    command: cmdStr,
                    extra_arg: extra || undefined,
                    items: hits,
                },
            })
        }
    }

    const needsLedgerAndSales = intent.intent === 'check_product' || intent.intent === 'check_stock'
    const snap = await getProductSnapshot(supabase, targetProductId, {
        includeLedgerAndSales: needsLedgerAndSales,
    })
    if (!snap) {
        return reply({ text: 'Sorry, that product could not be loaded from inventory.' })
    }

    // ── Execute read / propose action on resolved snapshot ──
    if (intent.intent === 'check_product') {
        const slotSummary =
            snap.slots.length > 0
                ? snap.slots
                      .map(
                          (s) =>
                              `• **${s.store_name}** (\`${s.seller_sku}\`): **${s.live_price ? `Rs. ${s.live_price}` : 'No live price'}** | Stock: **${s.live_stock ?? '—'}**${s.profit_rs !== null ? ` | Profit: **${s.profit_rs >= 0 ? '+' : ''}Rs. ${s.profit_rs}** (${s.profit_pct}%)` : ''}`
                      )
                      .join('\n')
                : '• No Daraz Seller SKUs linked yet.'
        return reply({
            text: [
                `📦 **${snap.product_name}**`,
                `Cost: **Rs. ${snap.purchasing_price}** (${snap.purchasing_source}) · Comm: **${snap.commission_percent}%** · Breakeven: **Rs. ${snap.breakeven_price}** · Regular (20%): **Rs. ${snap.regular_20_price}**`,
                `ERP Ledger Stock: **${snap.ledger_stock ?? '—'}** · Sold 30d/60d: **${snap.sold_30d} / ${snap.sold_60d}**`,
                slotSummary,
            ].join('\n'),
            product_snapshot: snap,
        })
    }

    if (intent.intent === 'check_stock') {
        const slotSummary =
            snap.slots.length > 0
                ? snap.slots
                      .map((s) => `• **${s.store_name}** (\`${s.seller_sku}\`): Daraz Stock **${s.live_stock ?? '—'}** (Price: ${s.live_price ? `Rs. ${s.live_price}` : '—'})`)
                      .join('\n')
                : '• No Daraz Seller SKUs linked.'
        return reply({
            text: `📊 **Stock Check — ${snap.product_name}**\nERP Stock Ledger: **${snap.ledger_stock ?? '—'}** units · Sold 30d/60d: **${snap.sold_30d} / ${snap.sold_60d}**\n${slotSummary}`,
            product_snapshot: snap,
        })
    }

    if (intent.intent === 'stock_out') {
        if (snap.slots.filter((s) => s.store_id).length === 0) {
            return reply({
                text: `**${snap.product_name}** has no active Daraz store SKU linked, so I cannot mark it out of stock on Daraz.`,
                product_snapshot: snap,
            })
        }
        const action = await buildStockAction(supabase, snap, 0, intent.store_filter)
        const hasReserved = action.targets.some((t) => (t.reserved_order_qty || 0) > 0)
        return reply({
            text: `⚠️ Ready to mark **${snap.product_name}** as **Out of Stock** on **${action.targets.length} store(s)**${hasReserved ? ' (automatically reserving Pending/Packed order qty so Daraz accepts sellable = 0)' : ''}. Select store(s) and tap **Confirm** to push & verify live on Daraz:`,
            pending_action: action,
        })
    }

    if (intent.intent === 'restock') {
        const qty = intent.number_value != null && intent.number_value >= 0 ? Math.round(intent.number_value) : 50
        if (snap.slots.filter((s) => s.store_id).length === 0) {
            return reply({
                text: `**${snap.product_name}** has no active Daraz store SKU linked.`,
                product_snapshot: snap,
            })
        }
        const action = await buildStockAction(supabase, snap, qty, intent.store_filter)
        return reply({
            text: `📦 Ready to restock **${snap.product_name}** to **${qty}** units on **${action.targets.length} store(s)**. Tap **Confirm** to push & verify live on Daraz:`,
            pending_action: action,
        })
    }

    if (intent.intent === 'price_increase' || intent.intent === 'set_price') {
        if (snap.slots.filter((s) => s.store_id).length === 0) {
            return reply({
                text: `**${snap.product_name}** has no active Daraz store SKU linked.`,
                product_snapshot: snap,
            })
        }
        const isExplicitPrice = intent.intent === 'set_price' && intent.number_value != null && intent.number_value > 0
        const newCost = !isExplicitPrice && intent.number_value != null && intent.number_value > 0 ? intent.number_value : null

        const action = await buildPriceAction(supabase, snap, {
            newCost,
            explicitSellingPrice: isExplicitPrice ? intent.number_value : null,
            storeFilter: intent.store_filter,
        })

        const newDarazPrice = action.targets[0]?.new_price || 0
        const intro = newCost
            ? `📈 Cost updated to **Rs. ${newCost}** (was Rs. ${snap.purchasing_price}). New Breakeven: **Rs. ${action.new_breakeven}** → Recommended **20% Profit Daraz Price: Rs. ${newDarazPrice}** (Campaign: Rs. ${action.targets[0]?.new_campaign_price}, M-Camp: Rs. ${action.targets[0]?.new_m_campaign_price}).`
            : isExplicitPrice
                ? `💰 Ready to set Daraz selling price of **${snap.product_name}** to **Rs. ${newDarazPrice}** across **${action.targets.length} store(s)**.`
                : `📈 Current cost is **Rs. ${snap.purchasing_price}** (Comm: ${snap.commission_percent}%). Recommended **20% Profit Daraz Price: Rs. ${newDarazPrice}** (Breakeven: Rs. ${action.new_breakeven}). You can edit the price below or confirm to push:`

        return reply({
            text: `${intro}\nChoose an option below to push & verify live on Daraz:`,
            product_snapshot: snap,
            pending_action: action,
        })
    }

    return reply({
        text: `Here are the live details for **${snap.product_name}**:`,
        product_snapshot: snap,
    })
}
