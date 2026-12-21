import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import {
    fetchAllVisibleDrafts,
    getConnectorStatus,
} from '@/lib/connector-v1/serializer'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/counts
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const supabase = await createAdminClient()
        const drafts = await fetchAllVisibleDrafts(supabase, auth.ctx.scope)

        const counts = {
            all: drafts.length,
            image_only: 0,
            pending: 0,
            flagged: 0,
            ready: 0,
            qc_pass: 0,
            pushed: 0,
        }

        for (const d of drafts) {
            const st = getConnectorStatus(d)
            counts[st]++
        }

        return connectorOk(counts)
    } catch (err: any) {
        console.error('[ConnectorV1 GET /counts] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to load product counts', 500)
    }
}
