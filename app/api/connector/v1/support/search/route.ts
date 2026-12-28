import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { searchSupportProducts } from '@/lib/daraz/ai-support-service'

export const maxDuration = 30

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/support/search?q=piano&limit=15
// Fast product search for Muse AI chat/voice ("stock out piano" -> dropdown/list of matching products).
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const q = req.nextUrl.searchParams.get('q') || ''
        const limitRaw = Number(req.nextUrl.searchParams.get('limit') || '15')
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(25, Math.round(limitRaw))) : 15

        const supabase = await createAdminClient()
        const products = await searchSupportProducts(supabase, q, limit)
        return connectorOk({
            query: q,
            count: products.length,
            products,
        })
    } catch (err: any) {
        console.error('[ConnectorV1 GET /support/search] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Product search failed', 500)
    }
}
