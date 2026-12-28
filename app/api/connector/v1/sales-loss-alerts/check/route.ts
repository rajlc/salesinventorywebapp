import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { runLossOrderMonitor } from '@/lib/daraz/loss-order-monitor-service'

export const maxDuration = 120

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/sales-loss-alerts/check
// Body: { send_telegram?: boolean (default true), force_resend?: boolean (default false), store?: string }
// Designed to be called every 30–60 min by Muse AI automation!
// Scans Pending / Packed / Ready to Ship orders in Sales Entry for profit < 0,
// sends interactive Telegram alert cards (Stock Out / Increase Price / Skip) for newly detected loss orders,
// and returns the full list + summary to Muse AI.
export async function POST(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const body = (await req.json().catch(() => ({}))) || {}
        const sendTelegram = body.send_telegram !== false
        const forceResend = Boolean(body.force_resend)
        const store = typeof body.store === 'string' && body.store.trim() ? body.store.trim() : null

        const supabase = await createAdminClient()
        const result = await runLossOrderMonitor(supabase, {
            sendTelegram,
            forceResend,
            sellerAccount: store,
        })

        return connectorOk(result)
    } catch (err: any) {
        console.error('[ConnectorV1 POST /sales-loss-alerts/check] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Sales loss monitor check failed', 500)
    }
}
