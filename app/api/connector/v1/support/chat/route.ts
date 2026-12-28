import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { handleSupportMessage } from '@/lib/daraz/ai-support-service'

export const maxDuration = 60

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/support/chat
// Body: { message: string, product_id?: string, recent_messages?: Array<{role, text}> }
// Runs the full AI Support brain for Muse AI chat/voice:
// - If multiple products match (e.g. "stock out piano"), returns product_choices[] so Muse AI can show a selectable list!
// - If a single product matches a write command (stock out / restock / price increase / set price), returns pending_action for confirmation!
// - Then call POST /api/connector/v1/support/actions/{pending_action.id}/execute once confirmed.
export async function POST(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const body = await req.json().catch(() => null)
        if (!body || typeof body !== 'object') {
            return connectorError('VALIDATION', 'Invalid JSON request body.', 422)
        }

        const message = typeof body.message === 'string' ? body.message.trim() : ''
        if (!message) {
            return connectorError('VALIDATION', 'message is required.', 422)
        }

        const productId = typeof body.product_id === 'string' ? body.product_id.trim() : null
        const recentMessages = Array.isArray(body.recent_messages)
            ? body.recent_messages
                  .filter((m: any) => m && typeof m.text === 'string')
                  .slice(-6)
                  .map((m: any) => ({ role: String(m.role || 'user'), text: String(m.text) }))
            : []

        const supabase = await createAdminClient()
        const reply = await handleSupportMessage(supabase, {
            message,
            productId,
            recentMessages,
        })

        return connectorOk(reply)
    } catch (err: any) {
        console.error('[ConnectorV1 POST /support/chat] Error:', err)
        return connectorError('INTERNAL', err?.message || 'AI Support chat failed', 500)
    }
}
