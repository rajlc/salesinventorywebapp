import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import {
    getLossOrderAlertsState,
    runLossOrderMonitor,
} from '@/lib/daraz/loss-order-monitor-service'

export const maxDuration = 60

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/sales-loss-alerts?live=true&store=Bagmati
// Returns active loss orders from Daraz Sales Entry (Pending / Packed / Ready to Ship with profit < 0) + resolution state.
// By default runs a live read-only scan without sending Telegram alerts (use POST /check to scan & send Telegram alerts).
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const sp = req.nextUrl.searchParams
        const cachedOnly = sp.get('live') === 'false'
        const store = sp.get('store') || null
        const supabase = await createAdminClient()

        if (cachedOnly) {
            const state = await getLossOrderAlertsState(supabase)
            return connectorOk({
                last_checked_at: state.last_checked_at,
                alerts: state.alerts,
            })
        }

        const result = await runLossOrderMonitor(supabase, {
            sendTelegram: false,
            sellerAccount: store,
        })
        return connectorOk(result)
    } catch (err: any) {
        console.error('[ConnectorV1 GET /sales-loss-alerts] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to check sales loss alerts', 500)
    }
}
