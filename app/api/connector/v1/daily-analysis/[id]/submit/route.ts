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
    executeDailyAnalysisSubmission,
    type DailyAnalysisSubmitRow,
} from '@/lib/daraz/daily-analysis-service'

export const maxDuration = 300

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/daily-analysis/{id}/submit
// Body: { rows: [{ seller_sku, store, action: price_update|restock|seo_fix|create_inventory|link_sku|ignore, approved_price, campaign_price, m_campaign_price, restock_qty }], idempotency_key? }
export async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const { id } = await context.params
        const body = await req.json().catch(() => null)
        if (!body || !Array.isArray(body.rows) || body.rows.length === 0) {
            return connectorError(
                'VALIDATION',
                'Request body must include a non-empty "rows" array.',
                422
            )
        }

        // Strict guard: automation API can never push SEO without explicit human approval inside the ERP UI
        if (body.rows.some((r: any) => r?.action === 'seo_approve_push')) {
            return connectorError(
                'UNAUTHORIZED',
                'SEO push requires explicit human approval inside the ERP Daily Analysis page.',
                403
            )
        }

        const supabase = await createAdminClient()
        const batchIdem = extractIdempotencyKey(req, body)

        const result = await executeDailyAnalysisSubmission(supabase, {
            reportId: id,
            rows: body.rows as DailyAnalysisSubmitRow[],
            actorId: auth.ctx.userId,
            actorName: auth.ctx.userName,
            source: 'api',
            scope: auth.ctx.scope,
            batchIdempotencyKey: batchIdem,
        })

        return connectorOk(result)
    } catch (err: any) {
        console.error('[ConnectorV1 POST /daily-analysis/:id/submit] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to submit daily analysis actions', 500)
    }
}
