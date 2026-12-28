import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { executeSupportAction } from '@/lib/daraz/ai-support-service'

export const maxDuration = 120

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/support/actions/{id}/execute
// Body: { cancel?: boolean, update_erp_cost?: boolean, selected_store_ids?: string[], overrides?: Record<string, { price?: number, stock?: number }> }
// Executes or cancels a pending_action created via POST /support/chat, pushing to Daraz and returning live read-back verification.
export async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const { id } = await context.params
        const actionId = String(id || '').trim()
        if (!actionId) {
            return connectorError('VALIDATION', 'Action id is required.', 422)
        }

        const body = (await req.json().catch(() => ({}))) || {}
        const supabase = await createAdminClient()

        const selectedStoreIds = Array.isArray(body.selected_store_ids)
            ? body.selected_store_ids.map((s: any) => String(s))
            : undefined

        if (auth.ctx.scope.restricted && selectedStoreIds) {
            const unauthorized = selectedStoreIds.find((sid: string) => !auth.ctx.scope.allowedStoreIds.includes(sid))
            if (unauthorized) {
                return connectorError('UNAUTHORIZED', 'You do not have permission for one or more selected stores.', 403)
            }
        }

        const result = await executeSupportAction(supabase, actionId, {
            actorId: auth.ctx.userId,
            actorName: `${auth.ctx.userName} (Muse AI)`,
            source: 'api',
            cancel: Boolean(body.cancel),
            updateErpCost: Boolean(body.update_erp_cost),
            selectedStoreIds:
                selectedStoreIds ||
                (auth.ctx.scope.restricted ? auth.ctx.scope.allowedStoreIds : undefined),
            overrides: body.overrides && typeof body.overrides === 'object' ? body.overrides : undefined,
        })

        return connectorOk(result)
    } catch (err: any) {
        console.error('[ConnectorV1 POST /support/actions/:id/execute] Error:', err)
        const status = /expired|not found/i.test(String(err?.message || '')) ? 404 : 500
        return connectorError(status === 404 ? 'NOT_FOUND' : 'INTERNAL', err?.message || 'Action execution failed', status)
    }
}
