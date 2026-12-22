import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    extractIdempotencyKey,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import {
    resolveStoreRecord,
    updateAndVerifyDarazStock,
} from '@/lib/daraz/daraz-live-updater'

export const maxDuration = 60

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/stock-update
// Body: { seller_sku, store_id|store, quantity (or restock_qty), product_id?, idempotency_key? }
export async function POST(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const body = await req.json().catch(() => null)
        if (!body || typeof body !== 'object') {
            return connectorError('VALIDATION', 'Invalid JSON request body.', 422)
        }

        const sellerSku = typeof body.seller_sku === 'string' ? body.seller_sku.trim() : ''
        const storeRef = String(body.store_id || body.store || '').trim()
        const rawQty = body.quantity ?? body.restock_qty
        const quantity = typeof rawQty === 'number' ? rawQty : Number(rawQty)

        if (!sellerSku) {
            return connectorError('VALIDATION', 'seller_sku is required.', 422)
        }
        if (!storeRef) {
            return connectorError('VALIDATION', 'store_id or store name is required.', 422)
        }
        if (!Number.isFinite(quantity) || quantity < 0 || !Number.isInteger(quantity)) {
            return connectorError('VALIDATION', 'quantity must be a non-negative integer.', 422)
        }

        const supabase = await createAdminClient()
        const storeRec = await resolveStoreRecord(supabase, storeRef)
        if (!storeRec) {
            return connectorError('NOT_FOUND', `Store "${storeRef}" not found.`, 404)
        }

        if (auth.ctx.scope.restricted && !auth.ctx.scope.allowedStoreIds.includes(storeRec.id)) {
            return connectorError('UNAUTHORIZED', 'You do not have permission for this seller account.', 403)
        }

        const idempotencyKey = extractIdempotencyKey(req, body)

        const result = await updateAndVerifyDarazStock({
            storeId: storeRec.id,
            storeName: storeRec.seller_account,
            sellerSku,
            quantity,
            productId: typeof body.product_id === 'string' ? body.product_id : null,
            actorId: auth.ctx.userId,
            actorName: auth.ctx.userName,
            source: 'api',
            idempotencyKey,
        })

        if (!result.success) {
            return connectorError('CONFLICT', result.error || 'Daraz stock update failed', 409, {
                result,
            })
        }

        return connectorOk(result)
    } catch (err: any) {
        console.error('[ConnectorV1 POST /stock-update] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Stock update failed', 500)
    }
}
