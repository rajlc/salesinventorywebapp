import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { loadLookups } from '@/lib/connector-v1/serializer'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/stores
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const supabase = await createAdminClient()
        const lookups = await loadLookups(supabase, auth.ctx.scope)

        return connectorOk(lookups.allStores)
    } catch (err: any) {
        console.error('[ConnectorV1 GET /stores] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to load stores', 500)
    }
}
