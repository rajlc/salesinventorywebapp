'use server'

import { createClient, createAdminClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { fetchDarazFinanceTransactions } from './daraz-finance-service'
import { unstable_cache } from 'next/cache'
import { format } from 'date-fns'
import { calculateDarazFeeBreakdown } from '@/features/sales/utils/daraz-fee-calculator'
import { getDarazOtherFees } from './daraz-commission-actions'
import { enrichStoresWithSyncModes } from '@/lib/daraz/store-sync-config'
import { withMemoryCache, getMemoryCache, setMemoryCache, invalidateMemoryCachePrefix } from '@/lib/cache/memory-cache'

export interface OrderReportItem {
    order_primary_id: string
    order_number: string
    invoice_number: string | null
    order_status: string
    delivered_at: string | null
    delivered_by_daraz?: string | null
    created_at: string
    seller_account: string | null
    total_revenue: number | null
    total_purchase_cost: number | null
    estimated_profit: number | null
    items_summary: any[]
}

export interface GetOrderReportParams {
    page?: number
    limit?: number
    search?: string
    startDate?: string
    endDate?: string
    syncStatus?: 'all' | 'synced' | 'not_synced'
    sellerAccount?: string
}




// In-memory cache for Daraz category commissions (5,229 rows)
let cachedCategoryCommissionMap: Map<string, number> | null = null
let cachedCategoryCommissionTime = 0
const CATEGORY_CACHE_TTL = 15 * 60 * 1000 // 15 minutes

export async function getCachedCategoryCommissionMap(): Promise<Map<string, number>> {
    const now = Date.now()
    if (cachedCategoryCommissionMap && (now - cachedCategoryCommissionTime) < CATEGORY_CACHE_TTL) {
        return cachedCategoryCommissionMap
    }
    const supabase = await createAdminClient()
    const map = new Map<string, number>()
    const ranges = [
        [0, 999],
        [1000, 1999],
        [2000, 2999],
        [3000, 3999],
        [4000, 4999],
        [5000, 5999]
    ]
    try {
        const results = await Promise.all(
            ranges.map(([start, end]) =>
                supabase
                    .from('daraz_category_commissions')
                    .select('leaf_category, category_path, commission_rate')
                    .range(start, end)
            )
        )
        for (const res of results) {
            if (res.data) {
                for (const row of res.data) {
                    const rate = Number(row.commission_rate)
                    if (!isNaN(rate)) {
                        if (row.leaf_category) map.set(row.leaf_category.toLowerCase().trim(), rate)
                        if (row.category_path) {
                            const p = row.category_path.toLowerCase().trim()
                            map.set(p, rate)
                            map.set(p.replace(/\s*>\s*/g, ' > '), rate)
                        }
                    }
                }
            }
        }
        cachedCategoryCommissionMap = map
        cachedCategoryCommissionTime = now
    } catch (err: any) {
        console.warn('Failed to load category commissions cache:', err.message)
    }
    return map
}

function findCategoryCommissionRate(
    categoryPath: string | null | undefined,
    fallbackLeaf: string | null | undefined,
    commissionMap: Map<string, number>
): number | null {
    // Priority 1: Exact full category path match (e.g. "Home Appliances > Small Kitchen Appliances > Coffee Machines & Accessories > Milk Frothers")
    if (categoryPath) {
        const pathKey = categoryPath.toLowerCase().trim()
        if (commissionMap.has(pathKey)) {
            return commissionMap.get(pathKey)!
        }
        const normalized = pathKey.replace(/\s*>\s*/g, ' > ')
        if (commissionMap.has(normalized)) {
            return commissionMap.get(normalized)!
        }
    }

    // Priority 2: Fallback to leaf category name
    const leaf = fallbackLeaf || categoryPath
    if (!leaf) return null
    const leafKey = leaf.toLowerCase().trim()
    if (commissionMap.has(leafKey)) {
        return commissionMap.get(leafKey)!
    }

    // Priority 3: Substring search as last resort
    for (const [k, r] of Array.from(commissionMap.entries())) {
        if (k.includes(leafKey) || leafKey.includes(k)) {
            return r
        }
    }
    return null
}

// --- Helper Functions ---

function extractSellerVoucher(itemsDetail: any): number {
    try {
        const arr = typeof itemsDetail === 'string'
            ? JSON.parse(itemsDetail || '[]')
            : (Array.isArray(itemsDetail) ? itemsDetail : [])
        if (!Array.isArray(arr) || arr.length === 0) return 0
        const delivered = arr.filter((d: any) => !d?.status || String(d.status).toLowerCase() === 'delivered')
        const target = delivered.length > 0 ? delivered : arr
        return target.reduce((sum: number, d: any) => sum + (Number(d?.voucher_seller) || 0), 0)
    } catch {
        return 0
    }
}

async function fetchProductPrices(supabase: any, productIds: number[]) {
    if (!productIds || productIds.length === 0) return {}

    // Optimization: Chunk if needed, but for now direct IN query
    const { data: priceData } = await supabase
        .from('inventory_price_reports_view')
        .select('product_code, last_price, est_price')
        .in('product_code', productIds)

    const priceMap: Record<number, { last_price: number | null, est_price: number | null }> = {}
    priceData?.forEach((p: any) => {
        priceMap[p.product_code] = {
            last_price: p.last_price,
            est_price: p.est_price
        }
    })
    return priceMap
}

function calculateItemCost(item: any, priceMap: Record<string, any>) {
    // Priority: locked purchase_cost > live inventory price
    if (item.purchase_cost && item.purchase_cost > 0) {
        return (item.purchase_cost * (item.quantity || 1))
    }

    const priceInfo = priceMap[item.product_id]
    const purchasePrice = priceInfo?.last_price || priceInfo?.est_price || 0

    return (purchasePrice * (item.quantity || 1))
}

function calculateOrderFinancials(order: any, priceMap: Record<string, any>) {
    const totalPurchaseCost = order.items?.reduce((sum: number, item: any) => {
        return sum + calculateItemCost(item, priceMap)
    }, 0) || 0

    const revenue = order.items?.reduce((sum: number, item: any) => sum + ((item.amount || 0) * (item.quantity || 1)), 0) || 0
    const totalFee = order.daraz_fees || 0
    const otherFee = 30
    const netProfit = revenue - totalFee - otherFee - totalPurchaseCost

    const sellerAccount = order.items?.[0]?.seller_account || 'Unknown'

    return {
        totalPurchaseCost,
        revenue,
        totalFee,
        netProfit,
        sellerAccount
    }
}

const getCachedPriceReportCatalog = unstable_cache(
    async () => {
        const supabase = await createAdminClient()
        const PAGE = 1000
        const [prices, skus] = await Promise.all([
            (async () => {
                const out: any[] = []
                for (let page = 0; page < 10; page++) {
                    const { data } = await supabase
                        .rpc('get_latest_product_prices')
                        .range(page * PAGE, (page + 1) * PAGE - 1)
                    if (!data || data.length === 0) break
                    out.push(...data)
                    if (data.length < PAGE) break
                }
                return out
            })(),
            (async () => {
                const out: any[] = []
                for (let page = 0; page < 10; page++) {
                    const { data } = await supabase
                        .from('products')
                        .select('id, seller_sku1, seller_sku2, seller_sku3, seller_sku4')
                        .eq('is_deleted', false)
                        .range(page * PAGE, (page + 1) * PAGE - 1)
                    if (!data || data.length === 0) break
                    out.push(...data)
                    if (data.length < PAGE) break
                }
                return out
            })()
        ])
        const skuById = new Map(skus.map((s: any) => [s.id, s]))
        return prices.map((p: any) => {
            const s = skuById.get(p.product_id)
            return {
                product_id: p.product_id,
                product_code: p.product_code,
                product_name: p.product_name,
                seller_sku1: s?.seller_sku1 ?? null,
                seller_sku2: s?.seller_sku2 ?? null,
                seller_sku3: s?.seller_sku3 ?? null,
                seller_sku4: s?.seller_sku4 ?? null,
                last_price: p.last_price,
                est_price: p.est_price,
            }
        })
    },
    ['inventory-price-reports-catalog-cache-v2'],
    { revalidate: 60 }
)

// Fetch detailed order info + inventory price info for the Details Page
export async function getDarazOrderDetailsForReport(orderNumber: string) {
    const supabase = await createClient()

    // 1. Fetch Order & Items
    console.log(`Debug: Fetching details for Order #${orderNumber} (Type: ${typeof orderNumber})`)
    const { data: order, error: orderError } = await supabase
        .from('daraz_orders')
        .select(`
            *,
            items:daraz_order_items(
                *,
                product:products(
                    id,
                    product_id,
                    product_name,
                    est_price
                )
            )
        `)
        .eq('order_number', orderNumber)
        .single()

    if (orderError || !order) {
        console.error('Order Fetch Error:', orderError)
        throw new Error('Order not found')
    }

    // 2. Fetch "Last Price" from inventory_price_reports_view for each item
    const productIds = order.items
        .map((item: any) => item.product_id)
        .filter((id: any) => id)

    // Also collect Names/SKUs for unlinked items to try and "soft link" them for display
    const unlinkedItems = order.items.filter((item: any) => !item.product_id)
    const unlinkedSkus = unlinkedItems.map((i: any) => i.seller_sku).filter(Boolean)
    const unlinkedNames = unlinkedItems.map((i: any) => i.product_name).filter(Boolean)

    let priceMap: Record<string, { last_price: number | null, est_price: number | null, product_code: any }> = {}
    let softLinkMap: Record<string, { last_price: number | null, est_price: number | null, product_code: any }> = {} // Key: "sku:..." or "name:..."
    let allProductsList: any[] = [] // For fuzzy matching

    if (productIds.length > 0) {
        const { data: prices } = await supabase
            .from('inventory_price_reports_view')
            .select('product_id, product_code, last_price, est_price')
            .in('product_id', productIds)

        if (prices) {
            prices.forEach((p: any) => {
                priceMap[p.product_id] = {
                    last_price: p.last_price,
                    est_price: p.est_price,
                    product_code: p.product_code
                }
            })
        }
    }

    // Fetch by SKU/Name if needed
    if (unlinkedSkus.length > 0 || unlinkedNames.length > 0) {
        // Fallback: Fetch price data (cached for 60s) if any unlinked items exist.
        // This guarantees we find matches without complex dynamic OR queries.
        const allProducts = await getCachedPriceReportCatalog()

        allProductsList = allProducts || []

        allProducts?.forEach((p: any) => {
            const info = { last_price: p.last_price, est_price: p.est_price, product_code: p.product_code }

            if (p.seller_sku1) softLinkMap[`sku:${p.seller_sku1.toLowerCase().trim()}`] = info
            if (p.seller_sku2) softLinkMap[`sku:${p.seller_sku2.toLowerCase().trim()}`] = info
            if (p.seller_sku3) softLinkMap[`sku:${p.seller_sku3.toLowerCase().trim()}`] = info
            if (p.seller_sku4) softLinkMap[`sku:${p.seller_sku4.toLowerCase().trim()}`] = info

            if (p.product_name) softLinkMap[`name:${p.product_name.toLowerCase().trim()}`] = info
        })
    }

    // 3. Attach purchase price info to items
    const enrichedItems = order.items.map((item: any) => {
        // Determine matched product ID (Code) from direct link if available
        let matchedProductCode = item.product?.product_id || null

        // If locked purchase_cost exists (> 0), use it.
        if (item.purchase_cost && item.purchase_cost > 0) {
            return {
                ...item,
                matched_product_code: matchedProductCode || (item.product_id ? priceMap[item.product_id]?.product_code : null),
                purchase_price: item.purchase_cost,
                purchase_price_source: 'Locked (Saved)'
            }
        }

        let priceInfo = priceMap[item.product_id]
        let source = 'Linked'

        // If not linked or no price via ID, try soft link
        if (!priceInfo) {
            const itemSku = (item.seller_sku || '').toLowerCase().trim()
            const itemName = (item.product_name || '').toLowerCase().trim()
            const skuKey = `sku:${itemSku}`
            const nameKey = `name:${itemName}`

            // 1. Exact Map Match
            priceInfo = softLinkMap[skuKey]
            if (priceInfo) source = 'SKU Match'

            if (!priceInfo) {
                priceInfo = softLinkMap[nameKey]
                if (priceInfo) source = 'Name Match'
            }

            // 2. Fuzzy/Partial SKU Match (Fallback)
            if (!priceInfo && itemSku && allProductsList.length > 0) {
                const fuzzyMatch = allProductsList.find((p: any) => {
                    const skus = [p.seller_sku1, p.seller_sku2, p.seller_sku3, p.seller_sku4].filter((s: any) => s).map((s: any) => s.toLowerCase().trim())
                    // Check if Item SKU contains Product SKU (e.g. "SKU-Color" contains "SKU")
                    // OR if Product SKU contains Item SKU (less common)
                    return skus.some((s: any) => s && s.length > 3 && itemSku.includes(s))
                })

                if (fuzzyMatch) {
                    priceInfo = {
                        last_price: fuzzyMatch.last_price,
                        est_price: fuzzyMatch.est_price,
                        product_code: fuzzyMatch.product_code
                    }
                    source = 'Partial SKU Match'
                }
            }
        }

        // Priority: Last Price -> Est Price -> 0
        const purchasePrice = priceInfo?.last_price || priceInfo?.est_price || 0
        const purchasePriceSource = purchasePrice > 0
            ? (priceInfo?.last_price ? `Last Price (${source})` : `Est. Price (${source})`)
            : 'None'

        // If we found a soft/fuzzy match and didn't have a direct link code, use the found code
        if (!matchedProductCode && priceInfo?.product_code) {
            matchedProductCode = priceInfo.product_code
        }

        return {
            ...item,
            matched_product_code: matchedProductCode,
            purchase_price: purchasePrice,
            purchase_price_source: purchasePriceSource
        }
    })

    // Polyfill online_stores.seller_account if missing (using first item's seller_account)
    const sellerAccount = order.items?.[0]?.seller_account || 'Unknown'

    // Filter enriched items to only show delivered ones in the Profit Tracker Detail View
    const deliveredEnrichedItems = enrichedItems.filter((i: any) => {
        const iStatus = (i.item_status || '').toLowerCase()
        return iStatus === 'delivered' || (!iStatus && order.order_status === 'Delivered')
    })

    const enrichedOrder = {
        ...order,
        items: deliveredEnrichedItems,
        online_stores: { seller_account: sellerAccount }
    }

    return enrichedOrder
}

// --- Main Actions ---

// Get List of Unique Seller Accounts
// In-memory cache for seller accounts to avoid scanning order items table on every request
let cachedSellerAccounts: string[] | null = null
let cachedSellerAccountsTime = 0
const SELLER_ACCOUNTS_CACHE_TTL = 10 * 1000 // 10 seconds

export async function getSellerAccounts(): Promise<string[]> {
    const now = Date.now()
    if (cachedSellerAccounts && (now - cachedSellerAccountsTime) < SELLER_ACCOUNTS_CACHE_TTL) {
        return cachedSellerAccounts
    }

    const supabase = await createClient()
    const accounts = new Set<string>()
    const disabledAccounts = new Set<string>()

    try {
        // 1. Fast lookup from online_stores table with sync modes
        const { data: stores } = await supabase
            .from('online_stores')
            .select('id, seller_account')
            .not('seller_account', 'is', null)

        if (stores && stores.length > 0) {
            const enriched = await enrichStoresWithSyncModes(stores as any[], supabase)
            enriched.forEach((s: any) => {
                if (!s.seller_account) return
                if (s.order_sync_enabled === false) {
                    disabledAccounts.add(s.seller_account)
                } else {
                    accounts.add(s.seller_account)
                }
            })
        }

        // 2. Also check daraz_api_tokens for configured stores
        const { data: tokens } = await supabase
            .from('daraz_api_tokens')
            .select('seller_account')
            .not('seller_account', 'is', null)

        if (tokens && tokens.length > 0) {
            tokens.forEach((t: any) => {
                if (t.seller_account && !disabledAccounts.has(t.seller_account)) {
                    accounts.add(t.seller_account)
                }
            })
        }

        // If stores/tokens found, cache and return immediately in ~15ms instead of 3,200ms
        if (accounts.size > 0 || disabledAccounts.size > 0) {
            const result = Array.from(accounts).sort()
            cachedSellerAccounts = result
            cachedSellerAccountsTime = now
            return result
        }

        // Fallback: Query recent order items
        const { data: recentItems } = await supabase
            .from('daraz_order_items')
            .select('seller_account')
            .not('seller_account', 'is', null)
            .order('created_at', { ascending: false })
            .limit(1000)

        if (recentItems) {
            recentItems.forEach((item: any) => {
                if (item.seller_account && !disabledAccounts.has(item.seller_account)) {
                    accounts.add(item.seller_account)
                }
            })
        }
    } catch (err) {
        console.error('Error fetching seller accounts:', err)
    }

    const finalResult = Array.from(accounts).sort()
    cachedSellerAccounts = finalResult
    cachedSellerAccountsTime = now
    return finalResult
}

export async function getProfitTrackerData(params: GetOrderReportParams) {
    const cacheKey = `profit_tracker:list:${JSON.stringify(params || {})}`
    const cached = getMemoryCache<any>(cacheKey)
    if (cached && !cached._isError && (cached.data?.length > 0 || (params?.page || 1) === 1)) {
        return cached
    }

    const result = await getProfitTrackerDataUncached(params)
    // Never cache error responses or suspicious empty pages beyond page 1
    if (!result._isError && (result.data.length > 0 || (params?.page || 1) === 1)) {
        setMemoryCache(cacheKey, result, 60)
    }
    return result
}

async function getProfitTrackerDataUncached(params: GetOrderReportParams) {
    const { page = 1, limit = 50, search, startDate, endDate, syncStatus = 'all', sellerAccount } = params

    try {
        const supabase = await createAdminClient()

        const from = (page - 1) * limit
        const to = from + limit - 1

        // 1. Get the list of paginated orders directly from daraz_orders (fast index scan)
        let selectFields = `
            id,
            order_number,
            invoice_number,
            order_status,
            delivered_at,
            delivered_by_daraz,
            created_at,
            daraz_fees,
            price
        `;
        if (sellerAccount && sellerAccount !== 'All') {
            selectFields += `, daraz_order_items!inner(seller_account)`;
        }

        let query = supabase
            .from('daraz_orders')
            .select(selectFields)
            .eq('order_status', 'Delivered')
            .or('deleted.is.null,deleted.eq.false');

        if (search && search.trim()) {
            query = query.or(`order_number.ilike.%${search.trim()}%,invoice_number.ilike.%${search.trim()}%`);
        }

        if (sellerAccount && sellerAccount !== 'All') {
            query = query.eq('daraz_order_items.seller_account', sellerAccount);
        }

        if (syncStatus === 'synced') {
            query = query.gt('daraz_fees', 0);
        } else if (syncStatus === 'not_synced') {
            query = query.or('daraz_fees.is.null,daraz_fees.lte.0');
        }

        if (startDate) {
            query = query.gte('delivered_by_daraz', startDate);
        }
        if (endDate) {
            const endDateTime = endDate.includes('T') ? endDate : `${endDate}T23:59:59.999Z`;
            query = query.lte('delivered_by_daraz', endDateTime);
        }

        query = query
            .order('delivered_by_daraz', { ascending: false, nullsFirst: false })
            .order('delivered_at', { ascending: false, nullsFirst: false })
            .order('created_at', { ascending: false, nullsFirst: false })
            .range(from, to);

        // 2. Fetch count and data concurrently
        const dataPromise = query;
        let totalCount = 0;

        const countPromise = (async () => {
            try {
                let countQuery = supabase
                    .from('daraz_orders')
                    .select(sellerAccount && sellerAccount !== 'All' ? 'id, daraz_order_items!inner(seller_account)' : 'id', { count: 'exact', head: true })
                    .eq('order_status', 'Delivered')
                    .or('deleted.is.null,deleted.eq.false');

                if (search && search.trim()) {
                    countQuery = countQuery.or(`order_number.ilike.%${search.trim()}%,invoice_number.ilike.%${search.trim()}%`);
                }

                if (sellerAccount && sellerAccount !== 'All') {
                    countQuery = countQuery.eq('daraz_order_items.seller_account', sellerAccount);
                }

                if (syncStatus === 'synced') {
                    countQuery = countQuery.gt('daraz_fees', 0);
                } else if (syncStatus === 'not_synced') {
                    countQuery = countQuery.or('daraz_fees.is.null,daraz_fees.lte.0');
                }

                if (startDate) {
                    countQuery = countQuery.gte('delivered_by_daraz', startDate);
                }
                if (endDate) {
                    const endDateTime = endDate.includes('T') ? endDate : `${endDate}T23:59:59.999Z`;
                    countQuery = countQuery.lte('delivered_by_daraz', endDateTime);
                }

                const { count: exactCount, error: countErr } = await countQuery;
                if (!countErr && exactCount !== null) {
                    return exactCount;
                }
                if (countErr) {
                    console.warn('[SERVER ACTION] daraz_orders count error, using RPC fallback:', countErr.message);
                }
            } catch (e) {
                console.error('Error fetching count from daraz_orders:', e);
            }

            // Fallback to RPC if needed
            try {
                const { data: rpcCount } = await supabase.rpc('get_order_report_count', {
                    search_term: search || '',
                    start_date_param: startDate || null,
                    end_date_param: endDate || null,
                    sync_status_param: syncStatus || 'all',
                    seller_account_param: sellerAccount === 'All' ? null : (sellerAccount || null)
                });
                return Number(rpcCount) || 0;
            } catch {
                return 0;
            }
        })();

        const [dataResult, resolvedCount] = await Promise.all([dataPromise, countPromise]);
        const { data, error } = dataResult;
        totalCount = resolvedCount;

        if (error) {
            console.warn('[SERVER ACTION] Query Warning in getProfitTrackerData:', error.message);
            return {
                data: [],
                totalCount: 0,
                page,
                limit,
                totalPages: 0,
                _isError: true
            };
        }

        const orderPrimaryIds = (data || []).map((o: any) => o.id || o.order_primary_id).filter(Boolean);

        let itemsByOrderMap: Record<string, any[]> = {};
        let itemsDetailByOrderMap: Record<string, any> = {};
        let categoryCommissionMap = new Map<string, number>();
        let otherFeesList: any[] = [];
        let latestPurchaseCostMap = new Map<string, number>();

        if (orderPrimaryIds.length > 0) {
            try {
                const [orderItemsRes, itemsDetailRes, otherFees] = await Promise.all([
                    supabase
                        .from('daraz_order_items')
                        .select(`
                            id,
                            order_id,
                            product_name,
                            seller_sku,
                            product_id,
                            seller_account,
                            quantity,
                            amount,
                            total_amount,
                            purchase_cost,
                            product:products(
                                id,
                                product_id,
                                category_name,
                                category_path,
                                marketplace_category,
                                commission_percent,
                                est_price
                            )
                        `)
                        .in('order_id', orderPrimaryIds),
                    supabase
                        .from('daraz_orders')
                        .select('id, items_detail')
                        .in('id', orderPrimaryIds),
                    getDarazOtherFees()
                ]);

                if (itemsDetailRes?.data) {
                    itemsDetailRes.data.forEach((row: any) => {
                        if (row.id) itemsDetailByOrderMap[row.id] = row.items_detail;
                    });
                }

                if (otherFees) {
                    otherFeesList = otherFees;
                }

                const orderItems = orderItemsRes.data || [];

                // Also map any items missing direct product link via seller_sku
                const missingSkus = orderItems
                    .filter((it: any) => !it.product && it.seller_sku)
                    .map((it: any) => it.seller_sku.toLowerCase().trim());

                const skuProductMap = new Map<string, any>();
                if (missingSkus.length > 0) {
                    const uniqueSkus = Array.from(new Set(missingSkus)).slice(0, 50);
                    const { data: matchedProds } = await supabase
                        .from('products')
                        .select('id, product_id, category_name, category_path, marketplace_category, commission_percent, est_price, seller_sku1, seller_sku2, seller_sku3, seller_sku4')
                        .or(uniqueSkus.map(s => `seller_sku1.ilike.${s},seller_sku2.ilike.${s},seller_sku3.ilike.${s},seller_sku4.ilike.${s}`).join(','));

                    if (matchedProds) {
                        matchedProds.forEach((p: any) => {
                            [p.seller_sku1, p.seller_sku2, p.seller_sku3, p.seller_sku4].forEach(sku => {
                                if (sku) skuProductMap.set(sku.toLowerCase().trim(), p);
                            });
                        });
                    }
                }

                // Batch lookup latest purchase cost for any products without cost
                const missingCostProductIds = new Set<string>();
                // Load fast cached category commission map
                categoryCommissionMap = await getCachedCategoryCommissionMap();

                orderItems.forEach((it: any) => {
                    const prod = it.product || (it.seller_sku ? skuProductMap.get(it.seller_sku.toLowerCase().trim()) : null);
                    const cost = Number(it.purchase_cost) || Number(prod?.est_price) || 0;
                    const prodUuid = it.product_id || prod?.id;
                    if (cost <= 0 && prodUuid) {
                        missingCostProductIds.add(prodUuid);
                    }
                });

                if (missingCostProductIds.size > 0) {
                    const { data: purchaseRows } = await supabase
                        .from('purchases')
                        .select('product_id, unit_amount')
                        .in('product_id', Array.from(missingCostProductIds))
                        .gt('unit_amount', 0)
                        .order('purchase_date', { ascending: false });

                    if (purchaseRows) {
                        purchaseRows.forEach((p: any) => {
                            if (!latestPurchaseCostMap.has(p.product_id)) {
                                latestPurchaseCostMap.set(p.product_id, Number(p.unit_amount) || 0);
                            }
                        });
                    }
                }

                if (orderItems && orderItems.length > 0) {
                    orderItems.forEach((item: any) => {
                        const key = item.order_id;
                        if (key) {
                            if (!itemsByOrderMap[key]) itemsByOrderMap[key] = [];
                            const prod = item.product || (item.seller_sku ? skuProductMap.get(item.seller_sku.toLowerCase().trim()) : null);
                            const enrichedItem = {
                                ...item,
                                product: prod,
                                raw_product_id: item.product_id || prod?.id || null,
                                product_id: prod?.product_id || item.product_id
                            };
                            itemsByOrderMap[key].push(enrichedItem);
                        }
                    });
                }
            } catch (itemErr) {
                console.error('Failed to batch fetch daraz_order_items:', itemErr);
            }
        }

        let formattedData = (data || []).map((order: any) => {
            const orderKey = order.id || order.order_primary_id;
            const fetchedItems = itemsByOrderMap[orderKey] || itemsByOrderMap[order.order_number] || order.items_summary || [];

            // 1. Calculate net revenue from order items total_amount (or fallback to order.price),
            // subtracting seller-funded vouchers (voucher_seller) so it matches Daraz Finance API "Product Price Paid by Buyer"
            let revenue = fetchedItems.reduce((sum: number, it: any) => {
                const itemAmt = Number(it.total_amount) || Number(it.amount) || 0;
                return sum + itemAmt;
            }, 0);
            if (revenue === 0 && order.price) {
                revenue = parseFloat(String(order.price)) || 0;
            }
            const sellerVoucher = extractSellerVoucher(itemsDetailByOrderMap[orderKey] ?? order.items_detail);
            if (sellerVoucher > 0 && revenue >= sellerVoucher) {
                revenue = Math.round((revenue - sellerVoucher) * 100) / 100;
            }

            // 2. Calculate purchase cost from items
            let totalPurchaseCost = fetchedItems.reduce((sum: number, it: any) => {
                const qty = Number(it.quantity) || 1;
                const prodUuid = it.product?.id || it.raw_product_id || it.product_id;
                const cost = Number(it.purchase_cost)
                    || Number(it.product?.est_price)
                    || (prodUuid ? (latestPurchaseCostMap.get(prodUuid) || 0) : 0);
                return sum + (qty * cost);
            }, 0);

            const fees = Number(order.daraz_fees) || 0;
            const hasValidPurchaseCost = totalPurchaseCost > 0;
            const hasDarazFees = fees > 0;
            const isSynced = hasValidPurchaseCost && hasDarazFees;
            const calculatedSyncStatus = isSynced ? 'synced' : 'not_synced';
            const deliveredByDaraz = order.delivered_by_daraz || order.delivered_at;

            const sellerAccountVal = fetchedItems[0]?.seller_account 
                || (Array.isArray(order.daraz_order_items) ? order.daraz_order_items[0]?.seller_account : null) 
                || order.seller_account 
                || 'Unknown';

            const estimatedProfit = Math.round(((revenue - totalPurchaseCost - fees) - 30) * 100) / 100;
            const profitPercentage = revenue > 0 ? parseFloat(((estimatedProfit / revenue) * 100).toFixed(2)) : 0;

            // Calculate expected Commission % from Average Sales Price
            const firstItem = fetchedItems[0];
            const prod = firstItem?.product;
            let orderAvgCommPct: number | null = null;

            if (prod) {
                const rawCategory = prod.category_name || prod.marketplace_category || null;
                const catRate = findCategoryCommissionRate(prod.category_path, rawCategory, categoryCommissionMap);

                // Only compute if exact leaf category commission was found (if missing, do not crosscheck)
                if (catRate !== null && revenue > 0) {
                    const breakdown = calculateDarazFeeBreakdown({
                        salesPrice: revenue,
                        categoryCommissionRate: catRate,
                        otherFees: otherFeesList
                    });
                    orderAvgCommPct = parseFloat(breakdown.totalEffectiveFeePercent.toFixed(2));
                } else {
                    orderAvgCommPct = null;
                }
            }

            const actualCommPct = (isSynced && revenue > 0 && fees > 0)
                ? parseFloat(((fees / revenue) * 100).toFixed(2))
                : null;

            const commDiff = (actualCommPct !== null && orderAvgCommPct !== null)
                ? parseFloat(Math.abs(actualCommPct - orderAvgCommPct).toFixed(2))
                : null;

            return {
                order_primary_id: orderKey,
                order_number: order.order_number,
                invoice_number: order.invoice_number,
                order_status: order.order_status,
                delivered_at: order.delivered_at,
                delivered_by_daraz: deliveredByDaraz,
                created_at: order.created_at,
                seller_account: sellerAccountVal,
                products: fetchedItems,
                items_summary: fetchedItems,
                total_revenue: revenue,
                total_purchase_cost: totalPurchaseCost,
                daraz_fees: fees,
                profit: estimatedProfit,
                profit_percentage: profitPercentage,
                sync_status: calculatedSyncStatus,
                commission_percentage: actualCommPct,
                exact_commission_percentage: orderAvgCommPct,
                avg_commission_percentage: orderAvgCommPct,
                commission_difference: commDiff
            };
        });

        return {
            data: formattedData,
            totalCount: totalCount,
            totalPages: Math.ceil(totalCount / limit),
            currentPage: page,
            firstItemOffset: from
        };
    } catch (e: any) {
        console.warn('[SERVER ACTION] Error in getProfitTrackerData:', e.message);
        return {
            data: [],
            totalCount: 0,
            page,
            limit,
            totalPages: 0,
            _isError: true
        };
    }
}

// Dynamic Aggregation for Daily Stats (Using database function for better performance)
export async function getDailyProfitStats(params: GetOrderReportParams) {
    const start = Date.now()
    try {
        const supabase = await createAdminClient()

        // Try using the get_cached_daily_profit_summary function (as suggested by the error)
        try {
            const { data, error } = await supabase.rpc('get_cached_daily_profit_summary', {
                search_term: params.search || '',
                sync_status_param: params.syncStatus || 'all',
                start_date_param: params.startDate || null,
                end_date_param: params.endDate || null,
                seller_account_param: params.sellerAccount || 'All'
            });

            if (error) {
                console.error('Error calling get_cached_daily_profit_summary function:', error);
                // If function doesn't exist, try alternative approach
                if (error.code === '42883' || error.code === '42P01' || error.code === 'PGRST202') {
                    console.warn('get_cached_daily_profit_summary function does not exist, using fallback');
                    return [];
                }
                return [];
            }

            const result = data.map((row: any) => ({
                date: row.date,
                seller: row.seller,
                profit: parseFloat(row.profit) || 0,
                revenue: parseFloat(row.revenue) || 0,
                cost: parseFloat(row.cost) || 0,
                orderCount: parseInt(row.order_count || row.orderCount) || 1,
                missing: parseInt(row.missing) || 0
            }));

            console.log(`[SERVER ACTION] getDailyProfitStats completed in ${Date.now() - start}ms, ${result.length} records`);
            return result;
        } catch (rpcError: any) {
            console.warn('RPC function get_cached_daily_profit_summary failed, using fallback:', rpcError.message);
            return [];
        }
    } catch (error: any) {
        console.error('Error in getDailyProfitStats:', error);
        // Return empty array instead of throwing to prevent breaking the UI
        return [];
    }
}

// Fetch exact unpaginated weekly financial breakdown details for a week period & store filter
export async function getWeeklyFinancialBreakdownDetails(params: {
    startDate: string
    endDate: string
    sellerAccount?: string
}) {
    const { startDate, endDate, sellerAccount } = params
    const supabase = await createAdminClient()

    let query = supabase
        .from('daraz_order_report_view')
        .select('*')

    if (startDate) {
        query = query.gte('delivery_date', startDate)
    }
    if (endDate) {
        const endDateTime = endDate.includes('T') ? endDate : `${endDate}T23:59:59.999Z`
        query = query.lte('delivery_date', endDateTime)
    }
    if (sellerAccount && sellerAccount !== 'All') {
        query = query.eq('seller_account', sellerAccount)
    }

    query = query.limit(5000)

    const { data: rawOrders, error } = await query

    if (error) {
        console.error('Error fetching weekly financial details:', error)
        throw new Error(`Failed to fetch weekly financial details: ${error.message}`)
    }

    const ordersList = rawOrders || []
    
    let totalRevenue = 0
    let totalFreeShip = 0
    let totalVoucher = 0
    let totalCommission = 0
    let totalPayment = 0
    let totalHandling = 0
    let totalCoins = 0
    let totalTax = 0
    let totalFees = 0
    let totalReceivable = 0
    let count = ordersList.length

    ordersList.forEach((o: any) => {
        const rev = o.total_revenue || 0
        const freeShip = rev * 0.04 * 1.13
        const voucher = rev * 0.03
        const comm = o.daraz_fees ? (o.daraz_fees * 0.4) : (rev * 0.0634)
        const pay = rev * 0.0282
        const handling = 11.30
        const coins = 5.65
        const tax = rev * 0.01
        
        const combined = freeShip + voucher + comm + pay + handling + coins + tax
        const fee = (o.daraz_fees && o.daraz_fees > 0) ? o.daraz_fees : combined

        totalRevenue += rev
        totalFreeShip += freeShip
        totalVoucher += voucher
        totalCommission += comm
        totalPayment += pay
        totalHandling += handling
        totalCoins += coins
        totalTax += tax
        totalFees += fee
        totalReceivable += (rev - fee)
    })

    return {
        orderCount: count,
        totalRevenue,
        totalFreeShip,
        totalVoucher,
        totalCommission,
        totalPayment,
        totalHandling,
        totalCoins,
        totalTax,
        totalFees,
        totalReceivable,
        orders: ordersList.map((o: any) => ({
            order_primary_id: o.order_primary_id,
            order_number: o.order_number,
            order_status: o.order_status,
            delivered_at: o.delivered_at || o.delivered_by_daraz || o.created_at,
            seller_account: o.seller_account,
            total_revenue: o.total_revenue || 0,
            daraz_fees: o.daraz_fees || 0,
            items_summary: o.items_summary || []
        }))
    }
}

// Fetch exact unpaginated monthly financial breakdown details for a month period & store filter
export async function getMonthlyFinancialBreakdownDetails(params: {
    monthKey: string // e.g. '2026-08'
    sellerAccount?: string
}) {
    const { monthKey, sellerAccount } = params
    const supabase = await createAdminClient()

    const startDate = `${monthKey}-01`
    const endDate = `${monthKey}-31T23:59:59.999Z`

    let query = supabase
        .from('daraz_order_report_view')
        .select('*')
        .gte('delivery_date', startDate)
        .lte('delivery_date', endDate)

    if (sellerAccount && sellerAccount !== 'All') {
        query = query.eq('seller_account', sellerAccount)
    }

    query = query.limit(10000)

    const { data: rawOrders, error } = await query

    if (error) {
        console.error('Error fetching monthly financial details:', error)
        throw new Error(`Failed to fetch monthly financial details: ${error.message}`)
    }

    const ordersList = rawOrders || []
    
    let totalRevenue = 0
    let totalFreeShip = 0
    let totalVoucher = 0
    let totalCommission = 0
    let totalPayment = 0
    let totalHandling = 0
    let totalCoins = 0
    let totalTax = 0
    let totalFees = 0
    let totalReceivable = 0
    let count = ordersList.length

    ordersList.forEach((o: any) => {
        const rev = o.total_revenue || 0
        const freeShip = rev * 0.04 * 1.13
        const voucher = rev * 0.03
        const comm = o.daraz_fees ? (o.daraz_fees * 0.4) : (rev * 0.0634)
        const pay = rev * 0.0282
        const handling = 11.30
        const coins = 5.65
        const tax = rev * 0.01
        
        const combined = freeShip + voucher + comm + pay + handling + coins + tax
        const fee = (o.daraz_fees && o.daraz_fees > 0) ? o.daraz_fees : combined

        totalRevenue += rev
        totalFreeShip += freeShip
        totalVoucher += voucher
        totalCommission += comm
        totalPayment += pay
        totalHandling += handling
        totalCoins += coins
        totalTax += tax
        totalFees += fee
        totalReceivable += (rev - fee)
    })

    return {
        orderCount: count,
        totalRevenue,
        totalFreeShip,
        totalVoucher,
        totalCommission,
        totalPayment,
        totalHandling,
        totalCoins,
        totalTax,
        totalFees,
        totalReceivable,
        orders: ordersList.map((o: any) => ({
            order_primary_id: o.order_primary_id,
            order_number: o.order_number,
            order_status: o.order_status,
            delivered_at: o.delivered_at || o.delivered_by_daraz || o.created_at,
            seller_account: o.seller_account,
            total_revenue: o.total_revenue || 0,
            daraz_fees: o.daraz_fees || 0,
            items_summary: o.items_summary || []
        }))
    }
}

// Sync/Lock Purchase Cost for an Order
export async function syncOrderPurchaseCost(orderNumber: string, storeIdParam?: string) {
    const supabase = await createAdminClient()

    // 1. Fetch Order Items & Meta for Finance Sync
    let orderQuery = supabase
        .from('daraz_orders')
        .select(`
        id,
        store_id,
        order_date,
        order_id,
        order_number,
        store:online_stores(seller_account),
        items:daraz_order_items(id, product_id, purchase_cost, seller_sku, product_name)
    `)
        .eq('order_number', orderNumber)

    if (storeIdParam) {
        orderQuery = orderQuery.eq('store_id', storeIdParam)
    }

    const { data: ordersList, error } = await orderQuery.limit(1)
    const order = ordersList?.[0]

    if (error || !order) {
        throw new Error(`Order ${orderNumber} not found in DB`)
    }

    const sellerAccountName = (order.store as any)?.seller_account || ''
    let storeId = order.store_id
    if (!storeId && sellerAccountName) {
        const { data: storeObj } = await supabase
            .from('online_stores')
            .select('id')
            .ilike('seller_account', sellerAccountName)
            .maybeSingle()
        if (storeObj?.id) {
            storeId = storeObj.id
        } else {
            const { data: tokenObj } = await supabase
                .from('daraz_api_tokens')
                .select('store_id')
                .ilike('account', sellerAccountName)
                .maybeSingle()
            if (tokenObj?.store_id) {
                storeId = tokenObj.store_id
            }
        }
    }

    const updates = []
    let debugLog: string[] = []
    let feeSyncResult = 'Skipped'
    let finalFee = 0

    // 1b. Sync Finance Fees (Matching order-sync page logic EXACTLY)
    if (storeId) {
        try {
            // Fetch Finance API transactions
            const targetId = order.order_id || orderNumber
            const transactions = await fetchDarazFinanceTransactions(targetId, storeId, order.order_date)

            // Helper to get fee total from transactions by keywords
            // CRITICAL: Sum ALL amounts (positive and negative) to handle reversals/refunds
            // Fees are negative in API. We want Cost (Positive). So we negate the sum.
            const parseAmount = (val: any): number => {
                if (val === null || val === undefined || val === '') return 0
                if (typeof val === 'number') return isNaN(val) ? 0 : val
                const num = parseFloat(String(val).replace(/,/g, '').trim())
                return isNaN(num) ? 0 : num
            }

            const getFinanceTotal = (keywords: string[]) => {
                if (!transactions || !transactions.length) return 0
                return transactions
                    .filter((t: any) => {
                        const name = (t.fee_name || '').toLowerCase()
                        const type = (t.transaction_type || t.fee_type || '').toLowerCase()
                        return keywords.some(k => name.includes(k) || type.includes(k))
                    })
                    .reduce((sum: number, t: any) => sum - parseAmount(t.amount), 0)
            }

            const hasFinance = transactions && transactions.length > 0

            if (!hasFinance) {
                console.log(`[SYNC DEBUG] Order ${orderNumber}: No transactions found yet. skipping fee update.`)
                feeSyncResult = 'Pending (No Finance Data)'
            } else {
                // Complete ledger calculation:
                // All non-product-price transactions are deductions/charges/credits from Daraz.
                // In Daraz API, fees are negative amounts (e.g. -150.48), while credits/discounts are positive (e.g. +175.01).
                // Net Daraz fee is the net deductions, so we negate the sum of all non-item-price transactions.
                const feeTransactions = transactions.filter((t: any) => {
                    const name = (t.fee_name || '').toLowerCase().trim()
                    return !name.includes('product price paid by buyer') && !name.includes('item price credit')
                })

                if (feeTransactions.length > 0) {
                    finalFee = feeTransactions.reduce((sum: number, t: any) => sum - parseAmount(t.amount), 0)
                } else {
                    const val_free_ship = getFinanceTotal(['free shipping', 'free_shipping'])
                    const val_voucher = getFinanceTotal(['co-funded', 'cofunded', 'co_funded'])
                    const val_commission = getFinanceTotal(['commission'])
                    const val_payment = getFinanceTotal(['payment fee'])
                    const val_handling = getFinanceTotal(['handling fee'])
                    const val_coin = getFinanceTotal(['coin'])
                    const val_tax = getFinanceTotal(['tax', 'vat', 'wht'])
                    const val_shipping = getFinanceTotal(['shipping fee'])
                    finalFee = val_free_ship + val_voucher + val_commission + val_payment + val_handling + val_coin + val_tax + val_shipping
                }

                // Round to 2 decimal places
                finalFee = Math.round((finalFee || 0) * 100) / 100

                console.log(`[SYNC DEBUG] Order ${orderNumber} (ID: ${targetId}): Found ${transactions?.length || 0} txns. Total Fee: ${finalFee}`)

                // Save to database by primary key so orders with null store_id are also updated reliably
                const { error: updateError } = await supabase
                    .from('daraz_orders')
                    .update({ daraz_fees: finalFee, store_id: storeId })
                    .eq('id', order.id)

                if (updateError) {
                    console.error(`[SYNC ERROR] Failed to update ${orderNumber}:`, updateError)
                    feeSyncResult = 'Update Failed'
                } else {
                    feeSyncResult = `Updated (Fee: Rs. ${finalFee.toFixed(2)})`
                    try {
                        const productIds = order.items?.map((it: any) => it.product_id).filter(Boolean) || []
                        if (productIds.length > 0) {
                            const { updateProductCommissions } = await import('./avg-price-actions')
                            await updateProductCommissions(productIds)
                        }
                    } catch (commErr: any) {
                        console.error(`[SYNC COMMISSION ERROR] Failed to update product commissions:`, commErr.message)
                    }
                }
            }

        } catch (feeErr: any) {
            debugLog.push(`Fee Sync Error: ${feeErr.message}`)
            feeSyncResult = `Error: ${feeErr.message}`
        }
    } else {
        feeSyncResult = 'Skipped (No Store ID)'
    }

    // 2. Identify items that need updates (Unlocked or 0 or Unlinked)
    let itemsToUpdate = order.items?.filter((item: any) => !item.purchase_cost || item.purchase_cost === 0 || !item.product_id) || []

    // 3. Resolve Prices and Re-Link if necessary
    if (itemsToUpdate.length > 0) {
        // Resolve unlinked items by seller_sku
        const unlinkedSkus = Array.from(
            new Set(
                itemsToUpdate
                    .filter((i: any) => !i.product_id && i.seller_sku)
                    .map((i: any) => String(i.seller_sku).trim().toLowerCase())
                    .filter(Boolean)
            )
        ) as string[]

        const skuToProductIdMap = new Map<string, string>()
        if (unlinkedSkus.length > 0) {
            const { data: skuMatchedProducts } = await supabase
                .from('products')
                .select('id, seller_sku1, seller_sku2, seller_sku3, seller_sku4')
                .eq('is_deleted', false)
                .or(unlinkedSkus.map(s => `seller_sku1.ilike.${s},seller_sku2.ilike.${s},seller_sku3.ilike.${s},seller_sku4.ilike.${s}`).join(','))

            skuMatchedProducts?.forEach((p: any) => {
                ;[p.seller_sku1, p.seller_sku2, p.seller_sku3, p.seller_sku4].forEach(sku => {
                    if (sku) {
                        const norm = String(sku).trim().toLowerCase()
                        if (norm && !skuToProductIdMap.has(norm)) {
                            skuToProductIdMap.set(norm, p.id)
                        }
                    }
                })
            })
        }

        const resolvedItemProductIds = itemsToUpdate.map((i: any) => {
            if (i.product_id) return i.product_id
            const sku = i.seller_sku ? String(i.seller_sku).trim().toLowerCase() : ''
            return sku ? (skuToProductIdMap.get(sku) || null) : null
        })

        const allProductIds = Array.from(new Set(resolvedItemProductIds.filter(Boolean))) as string[]

        const productTypeMap = new Map<string, string>()
        const productDetailsMap = new Map<string, any>()
        const comboComponentsMap = new Map<string, Array<{ child_product_id: string, quantity: number }>>()

        if (allProductIds.length > 0) {
            const { data: productDetails } = await supabase
                .from('products')
                .select('id, product_type, est_price')
                .in('id', allProductIds)

            productDetails?.forEach(pt => {
                productTypeMap.set(pt.id, pt.product_type)
                productDetailsMap.set(pt.id, pt)
            })

            const comboProductIds = productDetails?.filter(pt => pt.product_type === 'combo').map(pt => pt.id) || []
            if (comboProductIds.length > 0) {
                const { data: comboComponents } = await supabase
                    .from('product_combos')
                    .select('parent_product_id, child_product_id, quantity')
                    .in('parent_product_id', comboProductIds)

                comboComponents?.forEach(cc => {
                    if (!comboComponentsMap.has(cc.parent_product_id)) {
                        comboComponentsMap.set(cc.parent_product_id, [])
                    }
                    comboComponentsMap.get(cc.parent_product_id)!.push({
                        child_product_id: cc.child_product_id,
                        quantity: cc.quantity
                    })
                })
            }
        }

        const allChildIds = Array.from(new Set(
            Array.from(comboComponentsMap.values())
                .flat()
                .map(comp => comp.child_product_id)
        ))

        const allLinkedAndChildIds = Array.from(new Set([...allProductIds, ...allChildIds]))
        const priceMap = new Map<string, any>()
        const directPurchasePriceMap = new Map<string, number>()

        if (allLinkedAndChildIds.length > 0) {
            const [viewPricesRes, directPurchasesRes] = await Promise.all([
                supabase
                    .from('inventory_price_reports_view')
                    .select('product_id, last_price, est_price')
                    .in('product_id', allLinkedAndChildIds),
                supabase
                    .from('purchases')
                    .select('product_id, unit_amount, purchase_date, created_at')
                    .in('product_id', allLinkedAndChildIds)
                    .gt('unit_amount', 0)
                    .order('purchase_date', { ascending: false })
                    .order('created_at', { ascending: false })
            ])

            viewPricesRes.data?.forEach(p => {
                priceMap.set(p.product_id, p)
            })

            directPurchasesRes.data?.forEach((p: any) => {
                if (p.product_id && !directPurchasePriceMap.has(p.product_id)) {
                    const price = Number(p.unit_amount) || 0
                    if (price > 0) {
                        directPurchasePriceMap.set(p.product_id, price)
                    }
                }
            })
        }

        const resolveUnitPrice = (pid: string): number => {
            const livePrice = priceMap.get(pid)
            const pd = productDetailsMap.get(pid)
            return Number(livePrice?.last_price)
                || Number(directPurchasePriceMap.get(pid))
                || Number(livePrice?.est_price)
                || Number(pd?.est_price)
                || 0
        }

        // Process Updates
        for (let idx = 0; idx < itemsToUpdate.length; idx++) {
            const item = itemsToUpdate[idx]
            const targetProductId = resolvedItemProductIds[idx]
            let purchaseCost = Number(item.purchase_cost) || 0

            if (targetProductId && purchaseCost <= 0) {
                const pType = productTypeMap.get(targetProductId) || 'single'

                if (pType === 'combo') {
                    const components = comboComponentsMap.get(targetProductId) || []
                    let comboCost = 0
                    components.forEach(comp => {
                        const price = resolveUnitPrice(comp.child_product_id)
                        comboCost += (price * comp.quantity)
                    })
                    purchaseCost = comboCost > 0 ? comboCost : resolveUnitPrice(targetProductId)
                } else {
                    purchaseCost = resolveUnitPrice(targetProductId)
                }
            }

            const itemUpdatePayload: Record<string, any> = {}
            if (purchaseCost > 0 && (!item.purchase_cost || Number(item.purchase_cost) <= 0)) {
                itemUpdatePayload.purchase_cost = purchaseCost
            }
            if (targetProductId && !item.product_id) {
                itemUpdatePayload.product_id = targetProductId
            }

            if (Object.keys(itemUpdatePayload).length > 0) {
                await supabase.from('daraz_order_items').update(itemUpdatePayload).eq('id', item.id)
                updates.push({ item_id: item.id, cost: purchaseCost })
            }
        }
    }

    // Invalidate server-side Profit Tracker memory cache so immediate refetches return fresh DB values
    invalidateMemoryCachePrefix('profit_tracker:')

    try {
        revalidatePath('/dashboard/sales/daraz/profit-tracker')
        revalidatePath('/dashboard/sales/daraz/dashboard')
    } catch {
        // Ignored when invoked outside request context (e.g. background cron)
    }
    return {
        success: true,
        orderNumber,
        sellerAccount: sellerAccountName,
        fee: finalFee,
        feeSync: feeSyncResult,
        updatesCount: updates.length,
        log: debugLog
    }
}

// Fast Parallel Batch Sync for Bulk Sync Button (preloads orders, tokens, and costs in bulk)
export async function syncOrdersBatchFast(orderNumbers: string[]) {
    if (!orderNumbers || orderNumbers.length === 0) {
        return { results: [] as Array<{ orderNumber: string, sellerAccount?: string, status: 'success' | 'error', fee?: number, message: string, updatesCount?: number }> }
    }

    const supabase = await createAdminClient()

    // 1. Fetch all orders + items in a single query
    const { data: ordersList, error: ordersErr } = await supabase
        .from('daraz_orders')
        .select(`
            id,
            store_id,
            order_date,
            order_id,
            order_number,
            store:online_stores(seller_account),
            items:daraz_order_items(id, product_id, purchase_cost, seller_sku, product_name, seller_account)
        `)
        .in('order_number', orderNumbers)

    if (ordersErr) {
        throw new Error(`Failed to load batch orders: ${ordersErr.message}`)
    }

    const orderMap = new Map<string, any>()
    ;(ordersList || []).forEach((o: any) => {
        if (!orderMap.has(o.order_number)) {
            orderMap.set(o.order_number, o)
        }
    })

    // 2. Preload all stores & order API tokens in 2 tiny queries
    const [storesRes, tokensRes] = await Promise.all([
        supabase.from('online_stores').select('id, seller_account'),
        supabase.from('daraz_api_tokens').select('store_id, account, access_token').eq('app_type', 'order')
    ])

    const storeIdByAccount = new Map<string, string>()
    storesRes.data?.forEach((s: any) => {
        if (s.seller_account && s.id) {
            storeIdByAccount.set(String(s.seller_account).trim().toLowerCase(), s.id)
        }
    })

    const tokenByStoreId = new Map<string, string>()
    const storeIdByTokenAccount = new Map<string, string>()
    tokensRes.data?.forEach((t: any) => {
        if (t.store_id && t.access_token) {
            tokenByStoreId.set(t.store_id, t.access_token)
        }
        if (t.account && t.store_id) {
            storeIdByTokenAccount.set(String(t.account).trim().toLowerCase(), t.store_id)
        }
    })

    // 3. Batch-resolve missing purchase costs & unlinked SKUs across all orders in the batch
    const allItemsNeedingCost: Array<{ orderNumber: string, item: any }> = []
    for (const ordNum of orderNumbers) {
        const order = orderMap.get(ordNum)
        if (!order) continue
        for (const item of (order.items || [])) {
            if (!item.purchase_cost || Number(item.purchase_cost) <= 0 || !item.product_id) {
                allItemsNeedingCost.push({ orderNumber: ordNum, item })
            }
        }
    }

    const skuToProductIdMap = new Map<string, string>()
    const productTypeMap = new Map<string, string>()
    const productDetailsMap = new Map<string, any>()
    const comboComponentsMap = new Map<string, Array<{ child_product_id: string, quantity: number }>>()
    const directPurchasePriceMap = new Map<string, number>()

    if (allItemsNeedingCost.length > 0) {
        const unlinkedSkus = Array.from(new Set(
            allItemsNeedingCost
                .filter(({ item }) => !item.product_id && item.seller_sku)
                .map(({ item }) => String(item.seller_sku).trim().toLowerCase())
                .filter(Boolean)
        ))

        if (unlinkedSkus.length > 0) {
            const { data: skuMatched } = await supabase
                .from('products')
                .select('id, seller_sku1, seller_sku2, seller_sku3, seller_sku4')
                .eq('is_deleted', false)
                .or(unlinkedSkus.map(s => `seller_sku1.ilike.${s},seller_sku2.ilike.${s},seller_sku3.ilike.${s},seller_sku4.ilike.${s}`).join(','))

            skuMatched?.forEach((p: any) => {
                ;[p.seller_sku1, p.seller_sku2, p.seller_sku3, p.seller_sku4].forEach(sku => {
                    if (sku) {
                        const norm = String(sku).trim().toLowerCase()
                        if (norm && !skuToProductIdMap.has(norm)) {
                            skuToProductIdMap.set(norm, p.id)
                        }
                    }
                })
            })
        }

        const allProductIds = Array.from(new Set(
            allItemsNeedingCost.map(({ item }) => {
                if (item.product_id) return item.product_id
                const sku = item.seller_sku ? String(item.seller_sku).trim().toLowerCase() : ''
                return sku ? (skuToProductIdMap.get(sku) || null) : null
            }).filter(Boolean)
        )) as string[]

        if (allProductIds.length > 0) {
            const { data: prodDetails } = await supabase
                .from('products')
                .select('id, product_type, est_price')
                .in('id', allProductIds)

            prodDetails?.forEach(pt => {
                productTypeMap.set(pt.id, pt.product_type)
                productDetailsMap.set(pt.id, pt)
            })

            const comboIds = prodDetails?.filter(pt => pt.product_type === 'combo').map(pt => pt.id) || []
            if (comboIds.length > 0) {
                const { data: comboComps } = await supabase
                    .from('product_combos')
                    .select('parent_product_id, child_product_id, quantity')
                    .in('parent_product_id', comboIds)

                comboComps?.forEach(cc => {
                    if (!comboComponentsMap.has(cc.parent_product_id)) {
                        comboComponentsMap.set(cc.parent_product_id, [])
                    }
                    comboComponentsMap.get(cc.parent_product_id)!.push({
                        child_product_id: cc.child_product_id,
                        quantity: cc.quantity
                    })
                })
            }

            const allChildIds = Array.from(new Set(
                Array.from(comboComponentsMap.values()).flat().map(c => c.child_product_id)
            ))
            const allPriceIds = Array.from(new Set([...allProductIds, ...allChildIds]))

            if (allPriceIds.length > 0) {
                const { data: directPurchases } = await supabase
                    .from('purchases')
                    .select('product_id, unit_amount, purchase_date, created_at')
                    .in('product_id', allPriceIds)
                    .gt('unit_amount', 0)
                    .order('purchase_date', { ascending: false })
                    .order('created_at', { ascending: false })

                directPurchases?.forEach((p: any) => {
                    if (p.product_id && !directPurchasePriceMap.has(p.product_id)) {
                        const price = Number(p.unit_amount) || 0
                        if (price > 0) directPurchasePriceMap.set(p.product_id, price)
                    }
                })
            }
        }
    }

    const resolveUnitPrice = (pid: string): number => {
        const pd = productDetailsMap.get(pid)
        return Number(directPurchasePriceMap.get(pid)) || Number(pd?.est_price) || 0
    }

    const parseAmount = (val: any): number => {
        if (val === null || val === undefined || val === '') return 0
        if (typeof val === 'number') return isNaN(val) ? 0 : val
        const num = parseFloat(String(val).replace(/,/g, '').trim())
        return isNaN(num) ? 0 : num
    }

    const touchedProductIds = new Set<string>()

    // 4. Process all orders in this batch concurrently!
    const results = await Promise.all(
        orderNumbers.map(async (orderNumber) => {
            const order = orderMap.get(orderNumber)
            if (!order) {
                return {
                    orderNumber,
                    status: 'error' as const,
                    message: `Order ${orderNumber} not found in DB`
                }
            }

            const sellerAccountName = (order.store as any)?.seller_account || order.items?.[0]?.seller_account || ''
            let storeId = order.store_id
            if (!storeId && sellerAccountName) {
                const norm = sellerAccountName.trim().toLowerCase()
                storeId = storeIdByAccount.get(norm) || storeIdByTokenAccount.get(norm) || null
            }

            let feeSyncResult = 'Skipped'
            let finalFee = 0

            try {
                if (storeId) {
                    const preloadedToken = tokenByStoreId.get(storeId)
                    const targetId = order.order_id || orderNumber
                    const transactions = await fetchDarazFinanceTransactions(targetId, storeId, order.order_date, preloadedToken)

                    if (!transactions || transactions.length === 0) {
                        feeSyncResult = 'Pending (No Finance Data)'
                    } else {
                        const feeTransactions = transactions.filter((t: any) => {
                            const name = (t.fee_name || '').toLowerCase().trim()
                            return !name.includes('product price paid by buyer') && !name.includes('item price credit')
                        })

                        if (feeTransactions.length > 0) {
                            finalFee = feeTransactions.reduce((sum: number, t: any) => sum - parseAmount(t.amount), 0)
                        } else {
                            const getFinanceTotal = (keywords: string[]) =>
                                transactions
                                    .filter((t: any) => {
                                        const name = (t.fee_name || '').toLowerCase()
                                        const type = (t.transaction_type || t.fee_type || '').toLowerCase()
                                        return keywords.some(k => name.includes(k) || type.includes(k))
                                    })
                                    .reduce((sum: number, t: any) => sum - parseAmount(t.amount), 0)

                            finalFee =
                                getFinanceTotal(['free shipping', 'free_shipping']) +
                                getFinanceTotal(['co-funded', 'cofunded', 'co_funded']) +
                                getFinanceTotal(['commission']) +
                                getFinanceTotal(['payment fee']) +
                                getFinanceTotal(['handling fee']) +
                                getFinanceTotal(['coin']) +
                                getFinanceTotal(['tax', 'vat', 'wht']) +
                                getFinanceTotal(['shipping fee'])
                        }

                        finalFee = Math.round((finalFee || 0) * 100) / 100

                        const { error: updateError } = await supabase
                            .from('daraz_orders')
                            .update({ daraz_fees: finalFee, store_id: storeId })
                            .eq('id', order.id)

                        if (updateError) {
                            feeSyncResult = 'Update Failed'
                        } else {
                            feeSyncResult = `Updated (Fee: Rs. ${finalFee.toFixed(2)})`
                            ;(order.items || []).forEach((it: any) => {
                                if (it.product_id) touchedProductIds.add(it.product_id)
                            })
                        }
                    }
                } else {
                    feeSyncResult = 'Skipped (No Store ID)'
                }

                // Update missing item purchase costs / links for this order in parallel
                let updatesCount = 0
                const itemUpdates = (order.items || [])
                    .filter((item: any) => !item.purchase_cost || Number(item.purchase_cost) <= 0 || !item.product_id)
                    .map(async (item: any) => {
                        const sku = item.seller_sku ? String(item.seller_sku).trim().toLowerCase() : ''
                        const targetProductId = item.product_id || (sku ? (skuToProductIdMap.get(sku) || null) : null)
                        let purchaseCost = Number(item.purchase_cost) || 0

                        if (targetProductId && purchaseCost <= 0) {
                            const pType = productTypeMap.get(targetProductId) || 'single'
                            if (pType === 'combo') {
                                const comps = comboComponentsMap.get(targetProductId) || []
                                const comboCost = comps.reduce((s, c) => s + (resolveUnitPrice(c.child_product_id) * c.quantity), 0)
                                purchaseCost = comboCost > 0 ? comboCost : resolveUnitPrice(targetProductId)
                            } else {
                                purchaseCost = resolveUnitPrice(targetProductId)
                            }
                        }

                        const payload: Record<string, any> = {}
                        if (purchaseCost > 0 && (!item.purchase_cost || Number(item.purchase_cost) <= 0)) {
                            payload.purchase_cost = purchaseCost
                        }
                        if (targetProductId && !item.product_id) {
                            payload.product_id = targetProductId
                        }

                        if (Object.keys(payload).length > 0) {
                            await supabase.from('daraz_order_items').update(payload).eq('id', item.id)
                            updatesCount++
                        }
                    })

                if (itemUpdates.length > 0) {
                    await Promise.all(itemUpdates)
                }

                return {
                    orderNumber,
                    sellerAccount: sellerAccountName,
                    status: 'success' as const,
                    fee: finalFee,
                    updatesCount,
                    message: `${feeSyncResult} • Cost items: ${updatesCount}`
                }
            } catch (err: any) {
                return {
                    orderNumber,
                    sellerAccount: sellerAccountName,
                    status: 'error' as const,
                    message: err?.message || 'Sync failed'
                }
            }
        })
    )

    // 5. Batch-update product commissions once for the whole chunk (instead of per order)
    if (touchedProductIds.size > 0) {
        try {
            const { updateProductCommissions } = await import('./avg-price-actions')
            await updateProductCommissions(Array.from(touchedProductIds))
        } catch (commErr: any) {
            console.error('[BULK SYNC COMMISSION ERROR]:', commErr.message)
        }
    }

    // 6. Invalidate memory cache once per batch
    invalidateMemoryCachePrefix('profit_tracker:')

    return { results }
}

// Fetch all orders for a specific delivery date with commission difference tracking
export async function getDailyOrdersForDate(params: { dateStr: string, sellerAccount?: string }) {
    const { dateStr, sellerAccount } = params
    try {
        const supabase = await createAdminClient()

        let selectFields = `
            id,
            store_id,
            order_number,
            invoice_number,
            order_status,
            delivered_at,
            delivered_by_daraz,
            created_at,
            daraz_fees,
            price,
            items_detail
        `
        if (sellerAccount && sellerAccount !== 'All') {
            selectFields += `, daraz_order_items!inner(seller_account)`
        }

        let query = supabase
            .from('daraz_orders')
            .select(selectFields)
            .eq('order_status', 'Delivered')
            .or('deleted.is.null,deleted.eq.false')
            .gte('delivered_by_daraz', `${dateStr}T00:00:00.000Z`)
            .lte('delivered_by_daraz', `${dateStr}T23:59:59.999Z`)

        if (sellerAccount && sellerAccount !== 'All') {
            query = query.eq('daraz_order_items.seller_account', sellerAccount)
        }

        query = query.order('delivered_by_daraz', { ascending: false }).limit(2000)

        let { data, error } = await query

        if (error || !data || data.length === 0) {
            // Fallback checking delivered_at if delivered_by_daraz didn't match
            let fallbackQuery = supabase
                .from('daraz_orders')
                .select(selectFields)
                .eq('order_status', 'Delivered')
                .or('deleted.is.null,deleted.eq.false')
                .gte('delivered_at', `${dateStr}T00:00:00.000Z`)
                .lte('delivered_at', `${dateStr}T23:59:59.999Z`)

            if (sellerAccount && sellerAccount !== 'All') {
                fallbackQuery = fallbackQuery.eq('daraz_order_items.seller_account', sellerAccount)
            }

            const fallbackResult = await fallbackQuery.order('delivered_at', { ascending: false }).limit(2000)
            if (!fallbackResult.error && fallbackResult.data && fallbackResult.data.length > 0) {
                data = fallbackResult.data
            }
        }

        const rawOrders = data || []
        const orderPrimaryIds = rawOrders.map((o: any) => o.id).filter(Boolean)

        let itemsByOrderMap: Record<string, any[]> = {}
        let categoryCommissionMap = new Map<string, number>()
        let otherFeesList: any[] = []
        let latestPurchaseCostMap = new Map<string, number>()

        if (orderPrimaryIds.length > 0) {
            try {
                const chunkSize = 150
                let orderItems: any[] = []
                for (let i = 0; i < orderPrimaryIds.length; i += chunkSize) {
                    const chunk = orderPrimaryIds.slice(i, i + chunkSize)
                    const { data: chunkItems } = await supabase
                        .from('daraz_order_items')
                        .select(`
                            id,
                            order_id,
                            product_name,
                            seller_sku,
                            product_id,
                            seller_account,
                            quantity,
                            amount,
                            total_amount,
                            purchase_cost,
                            product:products(
                                id,
                                product_id,
                                category_name,
                                category_path,
                                marketplace_category,
                                commission_percent,
                                est_price
                            )
                        `)
                        .in('order_id', chunk)

                    if (chunkItems) {
                        orderItems.push(...chunkItems)
                    }
                }

                const otherFees = await getDarazOtherFees()
                if (otherFees) otherFeesList = otherFees

                const missingSkus: string[] = []
                const targetCategories = new Set<string>()

                orderItems.forEach((it: any) => {
                    if (!itemsByOrderMap[it.order_id]) itemsByOrderMap[it.order_id] = []
                    itemsByOrderMap[it.order_id].push(it)
                    if (!it.product && it.seller_sku) missingSkus.push(it.seller_sku.toLowerCase().trim())
                    if (it.product?.category_name) targetCategories.add(it.product.category_name.trim())
                    if (it.product?.marketplace_category) targetCategories.add(it.product.marketplace_category.trim())
                })

                const skuProductMap = new Map<string, any>()
                if (missingSkus.length > 0) {
                    const uniqueSkus = Array.from(new Set(missingSkus)).slice(0, 50)
                    const { data: matchedProds } = await supabase
                        .from('products')
                        .select('id, product_id, category_name, category_path, marketplace_category, commission_percent, est_price, seller_sku1, seller_sku2, seller_sku3, seller_sku4')
                        .or(uniqueSkus.map(s => `seller_sku1.ilike.${s},seller_sku2.ilike.${s},seller_sku3.ilike.${s},seller_sku4.ilike.${s}`).join(','))

                    if (matchedProds) {
                        matchedProds.forEach((p: any) => {
                            [p.seller_sku1, p.seller_sku2, p.seller_sku3, p.seller_sku4].forEach(sku => {
                                if (sku) skuProductMap.set(sku.toLowerCase().trim(), p)
                            })
                            if (p.category_name) targetCategories.add(p.category_name.trim())
                            if (p.marketplace_category) targetCategories.add(p.marketplace_category.trim())
                        })
                    }
                }

                // Batch lookup latest purchase cost for items missing cost
                const missingCostProductIds = new Set<string>()
                orderItems.forEach((it: any) => {
                    const prod = it.product || (it.seller_sku ? skuProductMap.get(it.seller_sku.toLowerCase().trim()) : null)
                    const cost = Number(it.purchase_cost) || Number(prod?.est_price) || 0
                    const prodUuid = it.product_id || prod?.id
                    if (cost <= 0 && prodUuid) {
                        missingCostProductIds.add(prodUuid)
                    }
                })

                if (missingCostProductIds.size > 0) {
                    const { data: purchaseRows } = await supabase
                        .from('purchases')
                        .select('product_id, unit_amount')
                        .in('product_id', Array.from(missingCostProductIds))
                        .gt('unit_amount', 0)
                        .order('purchase_date', { ascending: false })

                    if (purchaseRows) {
                        purchaseRows.forEach((p: any) => {
                            if (!latestPurchaseCostMap.has(p.product_id)) {
                                latestPurchaseCostMap.set(p.product_id, Number(p.unit_amount) || 0)
                            }
                        })
                    }
                }

                categoryCommissionMap = await getCachedCategoryCommissionMap()
            } catch (itemErr) {
                console.error('Failed to batch fetch daraz_order_items in getDailyOrdersForDate:', itemErr)
            }
        }

        const orders = rawOrders.map((o: any) => {
            const fetchedItems = itemsByOrderMap[o.id] || []

            let revenue = fetchedItems.reduce((sum: number, it: any) => sum + (Number(it.total_amount) || Number(it.amount) || 0), 0)
            if (revenue === 0 && o.price) {
                revenue = parseFloat(String(o.price)) || 0
            }
            const sellerVoucher = extractSellerVoucher(o.items_detail)
            if (sellerVoucher > 0 && revenue >= sellerVoucher) {
                revenue = Math.round((revenue - sellerVoucher) * 100) / 100
            }

            let totalPurchaseCost = fetchedItems.reduce((sum: number, it: any) => {
                const qty = Number(it.quantity) || 1
                const prodUuid = it.product?.id || it.product_id
                const cost = Number(it.purchase_cost)
                    || Number(it.product?.est_price)
                    || (prodUuid ? (latestPurchaseCostMap.get(prodUuid) || 0) : 0)
                return sum + (qty * cost)
            }, 0)

            const fees = Number(o.daraz_fees) || 0
            const hasValidCost = totalPurchaseCost > 0
            const hasValidFees = fees > 0
            const isSynced = hasValidCost && hasValidFees
            const estimatedProfit = Math.round(((revenue - totalPurchaseCost - fees) - 30) * 100) / 100
            const sellerAccountVal = fetchedItems[0]?.seller_account 
                || (Array.isArray(o.daraz_order_items) ? o.daraz_order_items[0]?.seller_account : null) 
                || o.seller_account 
                || 'Unknown'

            // Calculate Exact Commission & Diff
            const firstItem = fetchedItems[0]
            const prod = firstItem?.product
            let orderExactCommPct: number | null = null

            if (prod) {
                const rawCategory = prod.category_name || prod.marketplace_category || null
                const catRate = findCategoryCommissionRate(prod.category_path, rawCategory, categoryCommissionMap)

                if (catRate !== null && revenue > 0) {
                    const breakdown = calculateDarazFeeBreakdown({
                        salesPrice: revenue,
                        categoryCommissionRate: catRate,
                        otherFees: otherFeesList
                    })
                    orderExactCommPct = parseFloat(breakdown.totalEffectiveFeePercent.toFixed(2))
                }
            }

            const actualCommPct = (isSynced && revenue > 0 && fees > 0)
                ? parseFloat(((fees / revenue) * 100).toFixed(2))
                : null

            const commDiff = (actualCommPct !== null && orderExactCommPct !== null)
                ? parseFloat(Math.abs(actualCommPct - orderExactCommPct).toFixed(2))
                : null

            const isExactMissing = orderExactCommPct === null
            const isDiffAlert = commDiff !== null && commDiff > 1.8

            return {
                order_primary_id: o.id,
                store_id: o.store_id,
                order_number: o.order_number,
                invoice_number: o.invoice_number,
                order_status: o.order_status,
                delivered_at: o.delivered_at,
                delivered_by_daraz: o.delivered_by_daraz,
                seller_account: sellerAccountVal,
                total_revenue: revenue,
                total_purchase_cost: totalPurchaseCost,
                daraz_fees: fees,
                estimated_profit: estimatedProfit,
                profit: estimatedProfit,
                items_summary: fetchedItems,
                sync_status: isSynced ? 'synced' : 'not_synced',
                actual_commission_pct: actualCommPct,
                exact_commission_pct: orderExactCommPct,
                commission_diff: commDiff,
                is_exact_missing: isExactMissing,
                is_diff_alert: isDiffAlert
            }
        })

        const orderNumbers = orders.map((o: any) => o.order_number).filter(Boolean)
        const syncedCount = orders.filter((o: any) => o.sync_status === 'synced').length
        const unsyncedCount = orders.length - syncedCount

        return {
            orders,
            orderNumbers,
            totalCount: orders.length,
            syncedCount,
            unsyncedCount
        }
    } catch (err: any) {
        console.error('Error in getDailyOrdersForDate:', err.message)
        return {
            orders: [],
            orderNumbers: [],
            totalCount: 0,
            syncedCount: 0,
            unsyncedCount: 0
        }
    }
}

// Fetch aggregate commission alerts (count of diff > 1.8% and count of missing exact commission) per date
export async function getDailyCommissionAlerts(params: {
    startDate?: string
    endDate?: string
    sellerAccount?: string
}) {
    const { startDate, endDate, sellerAccount } = params
    try {
        const supabase = await createAdminClient()

        let selectFields = 'id, order_number, delivered_by_daraz, delivered_at, daraz_fees, price, items_detail'
        if (sellerAccount && sellerAccount !== 'All') {
            selectFields += ', daraz_order_items!inner(seller_account)'
        }

        let query = supabase
            .from('daraz_orders')
            .select(selectFields)
            .eq('order_status', 'Delivered')
            .or('deleted.is.null,deleted.eq.false')
            .order('delivered_by_daraz', { ascending: false })
            .limit(1500)

        if (startDate) {
            query = query.gte('delivered_by_daraz', startDate)
        } else {
            const d = new Date()
            d.setDate(d.getDate() - 45)
            query = query.gte('delivered_by_daraz', d.toISOString())
        }

        if (endDate) {
            const endDateTime = endDate.includes('T') ? endDate : `${endDate}T23:59:59.999Z`
            query = query.lte('delivered_by_daraz', endDateTime)
        }

        if (sellerAccount && sellerAccount !== 'All') {
            query = query.eq('daraz_order_items.seller_account', sellerAccount)
        }

        const { data: orders, error: ordersError } = await query
        if (ordersError || !orders || orders.length === 0) {
            return {}
        }

        const orderIds = orders.map((o: any) => o.id).filter(Boolean)

        const chunkSize = 150
        let allItems: any[] = []
        for (let i = 0; i < orderIds.length; i += chunkSize) {
            const chunk = orderIds.slice(i, i + chunkSize)
            const { data: chunkItems } = await supabase
                .from('daraz_order_items')
                .select(`
                    order_id,
                    product_name,
                    seller_sku,
                    product_id,
                    total_amount,
                    amount,
                    product:products(
                        id,
                        product_id,
                        category_name,
                        category_path,
                        marketplace_category,
                        commission_percent
                    )
                `)
                .in('order_id', chunk)

            if (chunkItems) {
                allItems.push(...chunkItems)
            }
        }

        const itemsByOrderMap: Record<string, any[]> = {}
        const missingSkus: string[] = []
        const targetCategories = new Set<string>()

        allItems.forEach((it: any) => {
            if (!itemsByOrderMap[it.order_id]) itemsByOrderMap[it.order_id] = []
            itemsByOrderMap[it.order_id].push(it)
            if (!it.product && it.seller_sku) missingSkus.push(it.seller_sku.toLowerCase().trim())
            if (it.product?.category_name) targetCategories.add(it.product.category_name.trim())
            if (it.product?.marketplace_category) targetCategories.add(it.product.marketplace_category.trim())
        })

        const skuProductMap = new Map<string, any>()
        if (missingSkus.length > 0) {
            const uniqueSkus = Array.from(new Set(missingSkus)).slice(0, 50)
            const { data: matchedProds } = await supabase
                .from('products')
                .select('id, product_id, category_name, category_path, marketplace_category, commission_percent, seller_sku1, seller_sku2, seller_sku3, seller_sku4')
                .or(uniqueSkus.map(s => `seller_sku1.ilike.${s},seller_sku2.ilike.${s},seller_sku3.ilike.${s},seller_sku4.ilike.${s}`).join(','))

            if (matchedProds) {
                matchedProds.forEach((p: any) => {
                    [p.seller_sku1, p.seller_sku2, p.seller_sku3, p.seller_sku4].forEach(sku => {
                        if (sku) skuProductMap.set(sku.toLowerCase().trim(), p)
                    })
                    if (p.category_name) targetCategories.add(p.category_name.trim())
                    if (p.marketplace_category) targetCategories.add(p.marketplace_category.trim())
                })
            }
        }

        const [categoryCommissionMap, otherFeesList] = await Promise.all([
            getCachedCategoryCommissionMap(),
            getDarazOtherFees()
        ])

        const alertsByDate: Record<string, { redDiffCount: number, missingExactCount: number, totalOrders: number }> = {}

        orders.forEach((order: any) => {
            const dateRaw = order.delivered_by_daraz || order.delivered_at
            if (!dateRaw) return
            const dateKey = format(new Date(dateRaw), 'yyyy-MM-dd')

            if (!alertsByDate[dateKey]) {
                alertsByDate[dateKey] = { redDiffCount: 0, missingExactCount: 0, totalOrders: 0 }
            }
            alertsByDate[dateKey].totalOrders++

            const orderItems = itemsByOrderMap[order.id] || []
            let revenue = orderItems.reduce((sum: number, it: any) => sum + (Number(it.total_amount) || Number(it.amount) || 0), 0)
            if (revenue === 0 && order.price) {
                revenue = parseFloat(String(order.price)) || 0
            }
            const sellerVoucher = extractSellerVoucher(order.items_detail)
            if (sellerVoucher > 0 && revenue >= sellerVoucher) {
                revenue = Math.round((revenue - sellerVoucher) * 100) / 100
            }

            const fees = Number(order.daraz_fees) || 0
            const firstItem = orderItems[0]
            const prod = firstItem?.product || (firstItem?.seller_sku ? skuProductMap.get(firstItem.seller_sku.toLowerCase().trim()) : null)

            let catRate: number | null = null
            if (prod) {
                const rawCategory = prod.category_name || prod.marketplace_category || null
                catRate = findCategoryCommissionRate(prod.category_path, rawCategory, categoryCommissionMap)
            }

            if (catRate === null) {
                alertsByDate[dateKey].missingExactCount++
            } else if (fees > 0 && revenue > 0) {
                const actualComm = (fees / revenue) * 100
                const breakdown = calculateDarazFeeBreakdown({
                    salesPrice: revenue,
                    categoryCommissionRate: catRate,
                    otherFees: otherFeesList || []
                })
                const exactComm = breakdown.totalEffectiveFeePercent
                const diff = Math.abs(actualComm - exactComm)
                if (diff > 1.8) {
                    alertsByDate[dateKey].redDiffCount++
                }
            }
        })

        return alertsByDate
    } catch (e: any) {
        console.warn('Error in getDailyCommissionAlerts:', e.message)
        return {}
    }
}

// Bulk Sync: Scans recent orders and attempts to fix missing costs/fees
export async function syncBulkOrderPurchaseCosts() {
    const supabase = await createClient()

    const { data: recentOrders } = await supabase
        .from('daraz_orders')
        .select('order_number')
        .order('created_at', { ascending: false })
        .limit(25)

    if (!recentOrders || recentOrders.length === 0) return { message: 'No orders found to sync.' }

    let successCount = 0
    let failCount = 0
    let details: string[] = []

    for (const order of recentOrders) {
        try {
            await syncOrderPurchaseCost(order.order_number)
            successCount++
        } catch (e: any) {
            failCount++
            details.push(`${order.order_number}: ${e.message}`)
        }
    }

    return {
        message: `Synced ${successCount} orders. Failed: ${failCount}`,
        debug: details.join(' | ')
    }
}

// Sync Specific Orders (from UI selection)
export async function syncSpecificOrders(orderNumbers: string[]) {
    if (!orderNumbers || orderNumbers.length === 0) return { message: 'No orders selected.' }

    let successCount = 0
    let failCount = 0
    let details: string[] = []

    for (const orderNumber of orderNumbers) {
        try {
            await syncOrderPurchaseCost(orderNumber)
            successCount++
        } catch (e: any) {
            failCount++
            details.push(`${orderNumber}: ${e.message}`)
        }
    }

    return {
        message: `Synced ${successCount}/${orderNumbers.length} selected orders.`,
        debug: details.join(' | ')
    }
}

// Function to get complete stats by date for all matching orders (ignoring pagination)
export async function getCompleteDateStats(params: GetOrderReportParams) {
    try {
        const supabase = await createAdminClient()

        // Use the fast cached RPC function get_cached_daily_profit_summary
        const { data, error } = await supabase.rpc('get_cached_daily_profit_summary', {
            search_term: params.search || '',
            sync_status_param: params.syncStatus || 'all',
            start_date_param: params.startDate || null,
            end_date_param: params.endDate || null,
            seller_account_param: params.sellerAccount || 'All'
        });

        if (error) {
            console.warn('[SERVER ACTION] getCompleteDateStats RPC Error:', error.message);
            return {};
        }

        // Process the data to match the expected format
        const dateStats: Record<string, { statsBySeller: Record<string, { profit: number, missing: number, revenue: number, cost: number, count: number }>, totalProfit: number, totalRevenue: number, orderNumbers: string[] }> = {};

        (data || []).forEach((row: any) => {
            const dateKey = row.date;
            if (!dateKey) return;
            if (!dateStats[dateKey]) {
                dateStats[dateKey] = { statsBySeller: {}, totalProfit: 0, totalRevenue: 0, orderNumbers: [] }
            }

            const seller = row.seller || 'Unknown';
            dateStats[dateKey].statsBySeller[seller] = {
                profit: parseFloat(row.profit) || 0,
                missing: parseInt(row.missing) || 0,
                revenue: parseFloat(row.revenue) || 0,
                cost: parseFloat(row.cost) || 0,
                count: parseInt(row.order_count || row.orderCount) || 1
            };

            dateStats[dateKey].totalProfit += parseFloat(row.profit) || 0;
            dateStats[dateKey].totalRevenue += parseFloat(row.revenue) || 0;
        });

        return dateStats;
    } catch (error: any) {
        console.warn('Error in getCompleteDateStats:', error.message);
        return {};
    }
}

// ============================================================================
// AUTOMATED DAILY PROFIT & DARAZ FEES SYNC (CRON TRIGGERED)
// ============================================================================
export interface DailyProfitSyncOptions {
    targetDate?: string           // YYYY-MM-DD (Defaults to today in Asia/Kathmandu)
    includeYesterday?: boolean   // Also check & sync unsynced orders from yesterday
    sellerAccount?: string       // Optional store filter
    concurrency?: number         // Parallel sync batch size (default: 4)
}

export async function syncDailyOrdersProfitFees(options: DailyProfitSyncOptions = {}) {
    const startTime = Date.now()
    const batchSize = Math.max(1, Math.min(options.concurrency || 8, 12))

    // 1. Determine target date in Nepal Time (Asia/Kathmandu: UTC+5:45)
    const nepalDateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kathmandu' })
    const todayNepal = nepalDateFormatter.format(new Date())
    const targetDate = options.targetDate || todayNepal

    console.log(`[DAILY PROFIT CRON] Running automated bulk sync for Nepal date: ${targetDate} (Current Nepal Time: ${new Date().toLocaleString('en-US', { timeZone: 'Asia/Kathmandu' })})`)

    // 2. Fetch all delivered orders for the target date
    const targetDayResult = await getDailyOrdersForDate({
        dateStr: targetDate,
        sellerAccount: options.sellerAccount
    })

    const targetDayOrders = targetDayResult.orders || []
    console.log(`[DAILY PROFIT CRON] Found ${targetDayOrders.length} delivered orders for ${targetDate}`)

    // 3. Optionally fetch unsynced orders from previous day to catch delayed Daraz finance entries
    let yesterdayUnsyncedOrders: any[] = []
    if (options.includeYesterday !== false) {
        const [y, m, d] = targetDate.split('-').map(Number)
        const prevDayObj = new Date(Date.UTC(y, m - 1, d - 1))
        const prevDayStr = prevDayObj.toISOString().split('T')[0]

        try {
            const prevDayResult = await getDailyOrdersForDate({
                dateStr: prevDayStr,
                sellerAccount: options.sellerAccount
            })
            yesterdayUnsyncedOrders = (prevDayResult.orders || []).filter(o => o.sync_status !== 'synced')
            if (yesterdayUnsyncedOrders.length > 0) {
                console.log(`[DAILY PROFIT CRON] Found ${yesterdayUnsyncedOrders.length} unsynced orders from previous day (${prevDayStr}) to recover`)
            }
        } catch (prevErr: any) {
            console.warn(`[DAILY PROFIT CRON] Warning checking previous day orders:`, prevErr.message)
        }
    }

    // Combine targets (avoid duplicates)
    const seenMap = new Set<string>()
    const allOrdersToSync: Array<{ order_number: string, store_id?: string, seller_account?: string }> = []

    for (const ord of [...targetDayOrders, ...yesterdayUnsyncedOrders]) {
        const key = `${ord.order_number}_${ord.store_id || ''}`
        if (!seenMap.has(key) && ord.order_number) {
            seenMap.add(key)
            allOrdersToSync.push({
                order_number: ord.order_number,
                store_id: ord.store_id,
                seller_account: ord.seller_account
            })
        }
    }

    if (allOrdersToSync.length === 0) {
        return {
            success: true,
            targetDate,
            processedCount: 0,
            syncedCount: 0,
            failedCount: 0,
            elapsed_ms: Date.now() - startTime,
            message: `No delivered orders found to sync for ${targetDate}.`
        }
    }

    // 4. Process in fast parallel batches (preloads orders, tokens, and costs in bulk)
    let successCount = 0
    let failedCount = 0
    let totalDeductions = 0
    const logs: Array<{ orderNumber: string, status: 'success' | 'failed', fee?: number, message: string }> = []

    const orderNumbersToSync = allOrdersToSync.map(o => o.order_number)
    for (let i = 0; i < orderNumbersToSync.length; i += batchSize) {
        const batch = orderNumbersToSync.slice(i, i + batchSize)
        try {
            const { results } = await syncOrdersBatchFast(batch)
            for (const r of results) {
                if (r.status === 'success') {
                    successCount++
                    const feeVal = typeof r.fee === 'number' ? r.fee : 0
                    totalDeductions += feeVal
                    logs.push({
                        orderNumber: r.orderNumber,
                        status: 'success',
                        fee: feeVal,
                        message: r.message
                    })
                } else {
                    failedCount++
                    logs.push({
                        orderNumber: r.orderNumber,
                        status: 'failed',
                        message: r.message
                    })
                }
            }
        } catch (err: any) {
            for (const orderNum of batch) {
                failedCount++
                logs.push({
                    orderNumber: orderNum,
                    status: 'failed',
                    message: err?.message || 'Batch sync failed'
                })
            }
        }
    }

    const elapsed = Date.now() - startTime
    console.log(`[DAILY PROFIT CRON] Completed bulk sync for ${targetDate}: ${successCount} synced, ${failedCount} failed in ${elapsed}ms`)

    return {
        success: true,
        targetDate,
        nepalTime: new Date().toLocaleString('en-US', { timeZone: 'Asia/Kathmandu' }),
        totalTargetOrders: allOrdersToSync.length,
        syncedCount: successCount,
        failedCount,
        totalDarazFeesCalculated: Math.round(totalDeductions * 100) / 100,
        elapsed_ms: elapsed,
        logs
    }
}

