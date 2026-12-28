import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { listStoredTelegramUpdates } from '@/lib/daraz/telegram-updates-store'

export const maxDuration = 30

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/telegram/updates?chat_id=-1005970715517&after_update_id=0&limit=50&status=all|pending|done|ignored
// Returns stored Telegram webhook updates (for Muse AI audit, polling, or Product List by API listing intake).
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const sp = req.nextUrl.searchParams
        const chatId = sp.get('chat_id') || null
        const afterRaw = sp.get('after_update_id')
        const afterUpdateId = afterRaw !== null && afterRaw !== '' ? Number(afterRaw) : 0
        const limitRaw = sp.get('limit')
        const limit = limitRaw ? Number(limitRaw) : 50
        const statusParam = (sp.get('status') || 'all').toLowerCase()
        const ackStatus = (['all', 'pending', 'done', 'ignored'].includes(statusParam)
            ? statusParam
            : 'all') as 'all' | 'pending' | 'done' | 'ignored'

        const supabase = await createAdminClient()
        const result = await listStoredTelegramUpdates(supabase, {
            chatId,
            afterUpdateId: Number.isFinite(afterUpdateId) ? afterUpdateId : 0,
            ackStatus,
            limit: Number.isFinite(limit) ? limit : 50,
        })

        return connectorOk(result)
    } catch (err: any) {
        console.error('[ConnectorV1 GET /telegram/updates] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to list Telegram updates', 500)
    }
}
