import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { syncLiveSellerPrices } from '@/features/sales/actions/avg-price-actions'
import { syncDarazListingsAction } from '@/features/inventory/actions/daraz-listings-sync'
import { resolveStoreRecord } from '@/lib/daraz/daraz-live-updater'
import { getNepalDateStr, resolveScheduledStoreForDate } from '@/lib/daraz/daily-analysis-service'

export const maxDuration = 300

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/sync
// Body: { store?: string, all?: boolean, include_listings?: boolean }
export async function POST(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const body = await req.json().catch(() => ({}))
        const supabase = await createAdminClient()

        let storeId: string | undefined = undefined
        let storeName = 'All Stores'

        if (!body?.all) {
            const rawStore = String(body?.store_id || body?.store || '').trim()
            if (rawStore) {
                const rec = await resolveStoreRecord(supabase, rawStore)
                if (!rec) return connectorError('NOT_FOUND', `Store "${rawStore}" not found.`, 404)
                if (auth.ctx.scope.restricted && !auth.ctx.scope.allowedStoreIds.includes(rec.id)) {
                    return connectorError('UNAUTHORIZED', 'You do not have permission for this seller account.', 403)
                }
                storeId = rec.id
                storeName = rec.seller_account
            } else {
                const rotation = await resolveScheduledStoreForDate(supabase, getNepalDateStr())
                if (rotation.scheduled_store) {
                    storeId = rotation.scheduled_store.id
                    storeName = rotation.scheduled_store.name
                }
            }
        } else if (auth.ctx.scope.restricted) {
            return connectorError('UNAUTHORIZED', 'Restricted tokens cannot sync all stores at once; pass a permitted store.', 403)
        }

        const liveSync = await syncLiveSellerPrices({
            storeId,
            useAdminClient: true,
        })

        let listingsSync = null
        if (body?.include_listings !== false) {
            listingsSync = await syncDarazListingsAction({
                storeId,
                skipAuthCheck: true,
            })
        }

        return connectorOk({
            store_id: storeId || 'all',
            store_name: storeName,
            synced_at: liveSync.synced_at || new Date().toISOString(),
            live_sync: {
                success: liveSync.success,
                count: liveSync.count ?? 0,
                message: liveSync.message,
            },
            listings_sync: listingsSync
                ? {
                      success: listingsSync.success,
                      matched: listingsSync.totalMatched,
                      unmatched: listingsSync.totalUnmatched,
                      removed: listingsSync.totalRemoved,
                  }
                : null,
        })
    } catch (err: any) {
        console.error('[ConnectorV1 POST /sync] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Sync failed', 500)
    }
}
