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
import { lastUpdatedMs } from '@/lib/daraz/listings'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/daraz-products?store=&status=&page=1&per_page=50&search=
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const sp = req.nextUrl.searchParams
        const storeParam = (sp.get('store') || '').trim()
        const statusParam = (sp.get('status') || '').trim().toLowerCase()
        const search = (sp.get('search') || '').trim().toLowerCase()
        const page = Math.max(1, parseInt(sp.get('page') || '1', 10) || 1)
        const perPage = Math.min(200, Math.max(1, parseInt(sp.get('per_page') || '50', 10) || 50))

        const supabase = await createAdminClient()

        let resolvedStoreId: string | null = null
        if (storeParam && storeParam.toLowerCase() !== 'all') {
            const storeRec = await resolveStoreRecord(supabase, storeParam)
            if (!storeRec) {
                return connectorError('NOT_FOUND', `Store "${storeParam}" not found.`, 404)
            }
            if (auth.ctx.scope.restricted && !auth.ctx.scope.allowedStoreIds.includes(storeRec.id)) {
                return connectorError('UNAUTHORIZED', 'You do not have permission for this seller account.', 403)
            }
            resolvedStoreId = storeRec.id
        }

        // Paginate all daraz_listings for full accuracy (no 1000 cap)
        const allListings: any[] = []
        for (let from = 0; from < 25_000; from += 1000) {
            let q = supabase.from('daraz_listings').select('*').order('created_at', { ascending: false })
            if (resolvedStoreId) {
                q = q.eq('store_id', resolvedStoreId)
            } else if (auth.ctx.scope.restricted) {
                q = q.in('store_id', auth.ctx.scope.allowedStoreIds)
            }
            const { data, error } = await q.range(from, from + 999)
            if (error) throw error
            if (!data || data.length === 0) break
            allListings.push(...data)
            if (data.length < 1000) break
        }

        const [avgPrices, syncStatusMap] = await Promise.all([
            getDarazAvgPrices(60, false),
            getDarazStoreSyncStatus(),
        ])

        const avgByProductId = new Map(avgPrices.map((p) => [String(p.product_id), p]))

        // Filter by status & search
        let filtered = allListings
        if (statusParam && statusParam !== 'all') {
            filtered = filtered.filter((r) => {
                const st = String(r.status || '').toLowerCase()
                if (statusParam === 'active') return !r.removed_from_daraz && (st === 'active' || st === 'live')
                if (statusParam === 'inactive') return !r.removed_from_daraz && (st === 'inactive' || st === 'offline')
                if (statusParam === 'deleted') return Boolean(r.removed_from_daraz) || st === 'deleted'
                if (statusParam === 'outdated') {
                    const ms = lastUpdatedMs(r)
                    return !r.removed_from_daraz && (!ms || Date.now() - ms > 90 * 24 * 3600 * 1000)
                }
                return st === statusParam
            })
        } else {
            filtered = filtered.filter((r) => !r.removed_from_daraz)
        }

        if (search) {
            filtered = filtered.filter((r) => {
                const title = String(r.title || '').toLowerCase()
                const sku = String(r.seller_sku || '').toLowerCase()
                const itemId = String(r.daraz_item_id || '').toLowerCase()
                const cat = String(r.category_path || '').toLowerCase()
                return title.includes(search) || sku.includes(search) || itemId.includes(search) || cat.includes(search)
            })
        }

        const total = filtered.length
        const startIdx = (page - 1) * perPage
        const slice = filtered.slice(startIdx, startIdx + perPage)

        const data = slice.map((r) => {
            const avg = avgByProductId.get(String(r.product_id))
            const slotNum = Number(r.slot || 1)
            const lp =
                avg?.live_prices?.[`${r.seller_sku}_slot_${slotNum - 1}`] ||
                avg?.live_prices?.[r.seller_sku] ||
                null
            const skuPrice = avg?.sku_prices?.[slotNum]
            const storeSync = r.store_id ? syncStatusMap[String(r.store_id)] : null
            const images = Array.isArray(r.images) ? r.images : []
            const updatedMs = lastUpdatedMs(r)
            const daysSinceUpdate = updatedMs ? Math.floor((Date.now() - updatedMs) / (24 * 3600 * 1000)) : null

            const liveSpecial = lp?.special_price ?? (r.special_price != null ? Number(r.special_price) : null)
            const livePrice = lp?.price ?? (r.price != null ? Number(r.price) : null)
            const effectiveSelling = liveSpecial ?? livePrice
            const purchasing = avg?.purchasing_price ? Number(avg.purchasing_price) : null
            const breakeven = avg?.breakeven_price ? Number(avg.breakeven_price) : null
            const marginPct =
                purchasing && purchasing > 0 && effectiveSelling && breakeven
                    ? Number((((effectiveSelling - breakeven) / purchasing) * 100).toFixed(2))
                    : null

            return {
                id: r.id,
                product_id: r.product_id,
                item_id: r.daraz_item_id || null,
                sku_id: r.daraz_sku_id || null,
                seller_sku: r.seller_sku,
                slot: slotNum,
                store_id: r.store_id,
                store: r.seller_account || lp?.store_name || null,
                title: r.title || null,
                status: r.removed_from_daraz ? 'deleted' : (r.status || 'unknown'),
                price: livePrice,
                special_price: liveSpecial,
                daraz_price: skuPrice?.market_price ?? avg?.market_price ?? null,
                campaign_price: skuPrice?.campaign_price ?? avg?.campaign_price ?? null,
                m_campaign_price: skuPrice?.mega_campaign_price ?? avg?.mega_campaign_price ?? null,
                stock: lp ? Number(lp.quantity ?? 0) : null,
                image_count: images.length,
                thumbnail_url: images[0] || null,
                category: r.category_path || avg?.category_path || avg?.daraz_category || null,
                content_score: r.content_score || 'incomplete',
                content_missing: Array.isArray(r.content_missing) ? r.content_missing : [],
                shared_item: Boolean(r.shared_item),
                has_draft: Boolean(r.has_draft),
                days_since_update: daysSinceUpdate,
                purchasing_price: purchasing,
                breakeven_price: breakeven,
                margin_percent: marginPct,
                last_synced_at: lp?.updated_at || r.last_synced_at || storeSync?.last_synced_at || null,
                sync_error: r.last_push_error || storeSync?.sync_error || null,
            }
        })

        return connectorOk(data, 200, {
            page,
            per_page: perPage,
            total,
        })
    } catch (err: any) {
        console.error('[ConnectorV1 GET /daraz-products] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to load Daraz products', 500)
    }
}
