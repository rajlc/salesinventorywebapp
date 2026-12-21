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

// GET /api/connector/v1/suppliers?search=baje
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const search = (req.nextUrl.searchParams.get('search') || '').trim().toLowerCase()

        const supabase = await createAdminClient()
        const lookups = await loadLookups(supabase, auth.ctx.scope)

        let results = lookups.allSuppliers
        if (search) {
            results = results.filter((sup) => {
                if (sup.name.toLowerCase().includes(search)) return true
                return sup.aliases.some((alias) => alias.toLowerCase().includes(search))
            })
        }

        return connectorOk(results)
    } catch (err: any) {
        console.error('[ConnectorV1 GET /suppliers] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to load suppliers', 500)
    }
}
