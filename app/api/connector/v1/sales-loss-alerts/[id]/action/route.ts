import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import {
    findLossOrderAlert,
    resolveLossOrderAlert,
} from '@/lib/daraz/loss-order-monitor-service'
import {
    buildPriceAction,
    buildStockAction,
    executeSupportAction,
    getProductSnapshot,
} from '@/lib/daraz/ai-support-service'

export const maxDuration = 120

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/sales-loss-alerts/{id}/action
// {id} can be alert.short_id, alert.order_id, or alert.order_number
// Body:
//   { action: 'skip', note?: string }
//   { action: 'stock_out', confirm?: boolean (default false -> returns pending_action; true -> executes & verifies immediately), store_filter?: string }
//   { action: 'increase_price', confirm?: boolean, new_price?: number, new_cost?: number, update_erp_cost?: boolean, store_filter?: string }
export async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const { id } = await context.params
        const alertRef = String(id || '').trim()
        const body = await req.json().catch(() => null)
        if (!body || typeof body !== 'object') {
            return connectorError('VALIDATION', 'Invalid JSON request body.', 422)
        }

        const actionKind = String(body.action || '').trim().toLowerCase()
        if (!['skip', 'stock_out', 'increase_price'].includes(actionKind)) {
            return connectorError('VALIDATION', 'action must be one of: skip, stock_out, increase_price.', 422)
        }

        const supabase = await createAdminClient()
        const alert = await findLossOrderAlert(supabase, alertRef)
        if (!alert) {
            return connectorError('NOT_FOUND', `Loss order alert "${alertRef}" not found.`, 404)
        }

        if (actionKind === 'skip') {
            const updated = await resolveLossOrderAlert(supabase, alert.order_id, {
                status: 'skipped',
                actorName: `${auth.ctx.userName} (Muse AI)`,
                note: typeof body.note === 'string' ? body.note.trim() : 'Skipped via Muse AI',
            })
            return connectorOk({ alert: updated, status: 'skipped' })
        }

        const productId = (typeof body.product_id === 'string' && body.product_id.trim()) || alert.primary_product_id
        if (!productId) {
            return connectorError('VALIDATION', 'This loss order item is not linked to an ERP inventory product.', 422)
        }

        const snap = await getProductSnapshot(supabase, productId, { includeLedgerAndSales: false })
        if (!snap || snap.slots.filter((s) => s.store_id).length === 0) {
            return connectorError('VALIDATION', 'No active Daraz store SKU linked for this product.', 422)
        }

        const storeFilter = typeof body.store_filter === 'string' ? body.store_filter.trim() : null
        const pendingAction =
            actionKind === 'stock_out'
                ? await buildStockAction(supabase, snap, 0, storeFilter, alert.order_id)
                : await buildPriceAction(supabase, snap, {
                      newCost: typeof body.new_cost === 'number' && body.new_cost > 0 ? body.new_cost : null,
                      explicitSellingPrice:
                          typeof body.new_price === 'number' && body.new_price > 0 ? body.new_price : null,
                      storeFilter,
                      lossAlertId: alert.order_id,
                  })

        if (body.confirm === true) {
            const exec = await executeSupportAction(supabase, pendingAction.id, {
                actorId: auth.ctx.userId,
                actorName: `${auth.ctx.userName} (Muse AI)`,
                source: 'api',
                updateErpCost: Boolean(body.update_erp_cost),
                selectedStoreIds: auth.ctx.scope.restricted ? auth.ctx.scope.allowedStoreIds : undefined,
            })
            return connectorOk({
                executed: true,
                alert_id: alert.order_id,
                ...exec,
            })
        }

        return connectorOk({
            executed: false,
            requires_confirmation: true,
            alert_id: alert.order_id,
            pending_action: pendingAction,
            confirm_endpoint: `/api/connector/v1/support/actions/${pendingAction.id}/execute`,
        })
    } catch (err: any) {
        console.error('[ConnectorV1 POST /sales-loss-alerts/:id/action] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Loss alert action failed', 500)
    }
}
