import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { buildDailyAnalysisReport } from '@/lib/daraz/daily-analysis-service'
import { syncLiveSellerPrices } from '@/features/sales/actions/avg-price-actions'
import { syncDarazListingsAction } from '@/features/inventory/actions/daraz-listings-sync'
import { resolveStoreRecord } from '@/lib/daraz/daraz-live-updater'

export const maxDuration = 300

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/daily-analysis?store=&date=&sync=false
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const sp = req.nextUrl.searchParams
        const storeParam = (sp.get('store') || '').trim()
        const dateParam = (sp.get('date') || '').trim()
        const wantSync = sp.get('sync') === 'true'

        const supabase = await createAdminClient()

        if (wantSync) {
            if (!auth.ctx.tokenScopes.includes('write')) {
                return connectorError('UNAUTHORIZED', 'Token requires "write" scope to trigger sync=true.', 403)
            }
            let syncStoreId: string | undefined = undefined
            if (storeParam && storeParam.toLowerCase() !== 'all') {
                const rec = await resolveStoreRecord(supabase, storeParam)
                if (rec) syncStoreId = rec.id
            }
            await syncLiveSellerPrices({ storeId: syncStoreId, useAdminClient: true })
            await syncDarazListingsAction({ storeId: syncStoreId, skipAuthCheck: true })
        }

        const report = await buildDailyAnalysisReport(supabase, {
            date: dateParam || undefined,
            store: storeParam || undefined,
            scope: auth.ctx.scope,
            forceFresh: wantSync,
        })

        return connectorOk(report)
    } catch (err: any) {
        console.error('[ConnectorV1 GET /daily-analysis] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to build daily analysis report', 500)
    }
}
