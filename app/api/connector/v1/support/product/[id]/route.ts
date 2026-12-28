import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { getProductSnapshot } from '@/lib/daraz/ai-support-service'

export const maxDuration = 60

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/support/product/{id}
// Full 360 product snapshot: cost, commission, breakeven, 20% suggested price, ERP stock, 30/60d sales, live store slots & Daraz links.
export async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const { id } = await context.params
        const productId = String(id || '').trim()
        if (!productId) {
            return connectorError('VALIDATION', 'Product id is required.', 422)
        }

        const fast = req.nextUrl.searchParams.get('fast') === 'true'
        const supabase = await createAdminClient()
        const snapshot = await getProductSnapshot(supabase, productId, {
            includeLedgerAndSales: !fast,
        })
        if (!snapshot) {
            return connectorError('NOT_FOUND', `Product "${productId}" not found.`, 404)
        }

        return connectorOk(snapshot)
    } catch (err: any) {
        console.error('[ConnectorV1 GET /support/product/:id] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to load product snapshot', 500)
    }
}
