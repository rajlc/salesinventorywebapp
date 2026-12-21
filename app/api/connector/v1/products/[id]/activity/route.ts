import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
    type DraftActivityEntry,
} from '@/lib/connector-v1/auth-and-errors'
import { fetchVisibleDraftById } from '@/lib/connector-v1/serializer'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/products/{id}/activity
export async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const { id } = await context.params
        const supabase = await createAdminClient()
        const draft = await fetchVisibleDraftById(supabase, auth.ctx.scope, id)
        if (!draft) {
            return connectorError('NOT_FOUND', `Product "${id}" not found.`, 404)
        }

        const rawLog: DraftActivityEntry[] = Array.isArray(draft.attributes?._activity_log)
            ? draft.attributes._activity_log
            : []

        // Return newest first
        const entries = [...rawLog].sort((a, b) => (b.at || '').localeCompare(a.at || ''))
        return connectorOk(entries)
    } catch (err: any) {
        console.error('[ConnectorV1 GET /products/:id/activity] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to load product activity log', 500)
    }
}
