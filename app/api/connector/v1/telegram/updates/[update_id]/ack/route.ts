import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { markTelegramUpdateAckedInternal } from '@/lib/daraz/telegram-updates-store'

export const maxDuration = 30

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/telegram/updates/{update_id}/ack
// Body: { status: "done" | "ignored", note?: string }
export async function POST(
    req: NextRequest,
    context: { params: Promise<{ update_id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const { update_id } = await context.params
        const updateId = Number(update_id)
        if (!Number.isFinite(updateId) || updateId <= 0) {
            return connectorError('VALIDATION', 'Valid numeric update_id is required.', 422)
        }

        const body = await req.json().catch(() => null)
        if (!body || typeof body !== 'object') {
            return connectorError('VALIDATION', 'Invalid JSON request body.', 422)
        }

        const status = String(body.status || '').trim().toLowerCase()
        if (status !== 'done' && status !== 'ignored') {
            return connectorError('VALIDATION', 'status must be "done" or "ignored".', 422)
        }

        const note = typeof body.note === 'string' ? body.note.trim() : undefined
        const supabase = await createAdminClient()
        const updated = await markTelegramUpdateAckedInternal(
            supabase,
            updateId,
            status,
            note,
            `${auth.ctx.userName} (Muse AI)`
        )

        if (!updated) {
            return connectorError('NOT_FOUND', `Telegram update_id ${updateId} not found in recent log.`, 404)
        }

        return connectorOk({ update: updated })
    } catch (err: any) {
        console.error('[ConnectorV1 POST /telegram/updates/:update_id/ack] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to acknowledge Telegram update', 500)
    }
}
