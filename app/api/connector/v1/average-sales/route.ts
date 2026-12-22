import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import {
    getDarazAvgPrices,
    getDarazStoreSyncStatus,
} from '@/features/sales/actions/avg-price-actions'
import { resolveStoreRecord } from '@/lib/daraz/daraz-live-updater'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/average-sales?store=&stock=out|low&variance_above=5&empty_price=true&page=1&per_page=50
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const sp = req.nextUrl.searchParams
        const storeParam = (sp.get('store') || '').trim()
        const stockFilter = (sp.get('stock') || '').trim().toLowerCase() // out | low
        const varianceAboveRaw = sp.get('variance_above')
        const varianceAbove = varianceAboveRaw != null && varianceAboveRaw !== '' ? Number(varianceAboveRaw) : null
        const emptyPriceOnly = sp.get('empty_price') === 'true'
        const search = (sp.get('search') || '').trim().toLowerCase()
        const days = Math.max(1, parseInt(sp.get('days') || '60', 10) || 60)
        const page = Math.max(1, parseInt(sp.get('page') || '1', 10) || 1)
        const perPage = Math.min(200, Math.max(1, parseInt(sp.get('per_page') || '50', 10) || 50))

        const supabase = await createAdminClient()

        let resolvedStore: { id: string; seller_account: string } | null = null
        if (storeParam && storeParam.toLowerCase() !== 'all') {
            resolvedStore = await resolveStoreRecord(supabase, storeParam)
            if (!resolvedStore) {
                return connectorError('NOT_FOUND', `Store "${storeParam}" not found.`, 404)
            }
            if (auth.ctx.scope.restricted && !auth.ctx.scope.allowedStoreIds.includes(resolvedStore.id)) {
                return connectorError('UNAUTHORIZED', 'You do not have permission for this seller account.', 403)
            }
        }

        const [items, syncStatusMap] = await Promise.all([
            getDarazAvgPrices(days, false),
            getDarazStoreSyncStatus(),
        ])

        const allowedSet = auth.ctx.scope.restricted ? new Set(auth.ctx.scope.allowedStoreIds) : null

        // Flatten to SKU-level active records or product-level records matching filters
        const rows: any[] = []
        for (const item of items) {
            if (search) {
                const matchName = String(item.product_name || '').toLowerCase().includes(search)
                const matchSku = (item.seller_skus || []).some((s: any) => String(s || '').toLowerCase().includes(search))
                if (!matchName && !matchSku) continue
            }

            const rawSkus = [item.seller_sku1, item.seller_sku2, item.seller_sku3, item.seller_sku4]
            const rawAccounts = [item.seller_account1, item.seller_account2, item.seller_account3, item.seller_account4]

            const slotEntries: any[] = []
            for (let idx = 0; idx < 4; idx++) {
                const sku = (rawSkus[idx] || '').trim()
                if (!sku) continue
                const lp = item.live_prices?.[`${sku}_slot_${idx}`] || item.live_prices?.[sku] || null
                const lpStoreId = lp?.store_id ? String(lp.store_id) : ''

                if (allowedSet && lpStoreId && !allowedSet.has(lpStoreId)) continue
                if (resolvedStore) {
                    const accLower = String(rawAccounts[idx] || lp?.store_name || '').toLowerCase()
                    const storeLower = resolvedStore.seller_account.toLowerCase()
                    const matchStore =
                        lpStoreId === resolvedStore.id ||
                        (accLower && (accLower.includes(storeLower) || storeLower.includes(accLower)))
                    if (!matchStore) continue
                }

                const spSet = item.sku_prices?.[idx + 1]
                const darazPrice = spSet?.market_price ?? item.market_price ?? null
                const campaignPrice = spSet?.campaign_price ?? item.campaign_price ?? null
                const mCampaignPrice = spSet?.mega_campaign_price ?? item.mega_campaign_price ?? null
                const livePrice = lp ? Number(lp.special_price || lp.price || 0) : null
                const erpRegular = darazPrice ?? (item.regular_sales_price > 0 ? item.regular_sales_price : null)
                const variancePct =
                    livePrice && livePrice > 0 && erpRegular && erpRegular > 0
                        ? Number((((livePrice - erpRegular) / erpRegular) * 100).toFixed(2))
                        : null

                slotEntries.push({
                    slot: idx + 1,
                    seller_sku: sku,
                    store_id: lpStoreId || null,
                    store_name: lp?.store_name || rawAccounts[idx] || null,
                    live_price: livePrice,
                    live_mrp: lp ? Number(lp.price || 0) : null,
                    stock: lp ? Number(lp.quantity ?? 0) : null,
                    daraz_price: darazPrice,
                    campaign_price: campaignPrice,
                    m_campaign_price: mCampaignPrice,
                    variance_percent: variancePct,
                    last_synced_at: lp?.updated_at || (lpStoreId ? syncStatusMap[lpStoreId]?.last_synced_at : null) || null,
                })
            }

            if (resolvedStore && slotEntries.length === 0) continue

            // Apply stock filter
            if (stockFilter === 'out') {
                if (!slotEntries.some((s) => s.live_price !== null && s.stock === 0)) continue
            } else if (stockFilter === 'low') {
                if (!slotEntries.some((s) => s.live_price !== null && s.stock !== null && s.stock > 0 && s.stock < 15)) continue
            }

            // Apply variance_above filter
            if (varianceAbove !== null && Number.isFinite(varianceAbove)) {
                if (!slotEntries.some((s) => s.variance_percent !== null && Math.abs(s.variance_percent) > varianceAbove)) {
                    continue
                }
            }

            // Apply empty_price filter
            if (emptyPriceOnly) {
                const hasEmpty =
                    slotEntries.length > 0
                        ? slotEntries.some(
                              (s) =>
                                  !s.daraz_price ||
                                  s.daraz_price <= 0 ||
                                  !s.campaign_price ||
                                  s.campaign_price <= 0 ||
                                  !s.m_campaign_price ||
                                  s.m_campaign_price <= 0
                          )
                        : !item.market_price || !item.campaign_price || !item.mega_campaign_price
                if (!hasEmpty) continue
            }

            rows.push({
                product_id: item.product_id,
                product_name: item.product_name,
                image_url: item.image_url,
                purchasing_price: Number(item.purchasing_price || 0),
                commission_percent: item.exact_category_commission ?? item.commission_percent ?? null,
                total_commission_percent: item.exact_total_commission ?? null,
                breakeven_price: Number(item.breakeven_price || 0),
                regular_15_price: Number(item.regular_sales_price || 0),
                sold_qty: Number(item.sold_qty || 0),
                sales_window_days: days,
                daraz_category: item.category_path || item.daraz_category || null,
                skus: slotEntries,
                updated_at: item.updated_at || null,
            })
        }

        const total = rows.length
        const startIdx = (page - 1) * perPage
        const pageData = rows.slice(startIdx, startIdx + perPage)

        return connectorOk(pageData, 200, {
            page,
            per_page: perPage,
            total,
            store_sync_status: syncStatusMap,
        })
    } catch (err: any) {
        console.error('[ConnectorV1 GET /average-sales] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to load average sales data', 500)
    }
}
