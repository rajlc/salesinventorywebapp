import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    appendDraftActivity,
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    extractIdempotencyKey,
    findProductIdempotentReplay,
    recordProductIdempotentResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import {
    computeProductPricingAndProfit,
    evaluateQcChecklist,
    fetchVisibleDraftById,
    loadLookups,
    serializeProductDetail,
} from '@/lib/connector-v1/serializer'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/products/{id}/qc-pass
export async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'qc')
        if (!auth.ok) return auth.response

        const { id } = await context.params
        const body = await req.json().catch(() => ({}))

        const supabase = await createAdminClient()
        const [existing, lookups] = await Promise.all([
            fetchVisibleDraftById(supabase, auth.ctx.scope, id),
            loadLookups(supabase, auth.ctx.scope),
        ])

        if (!existing) {
            return connectorError('NOT_FOUND', `Product "${id}" not found.`, 404)
        }

        const idempotencyKey = extractIdempotencyKey(req, body)
        const replay = findProductIdempotentReplay(existing, 'POST /products/:id/qc-pass', idempotencyKey)
        if (replay) return replay

        if (existing.status === 'pushed') {
            return connectorError('CONFLICT', 'Product is already pushed to Daraz.', 409)
        }

        if (existing.attributes?.flagged) {
            return connectorError(
                'CONFLICT',
                'Flagged product cannot be marked QC Pass until the flag is resolved.',
                409,
                { reason: 'product_flagged' }
            )
        }

        const pricing = await computeProductPricingAndProfit(supabase, existing)
        const evaluation = evaluateQcChecklist(existing, pricing)

        if (!evaluation.passed) {
            return connectorError(
                'VALIDATION',
                `QC Pass checklist failed: ${evaluation.failedChecks.join(', ')}`,
                422,
                {
                    checks: evaluation.checks,
                    failed_checks: evaluation.failedChecks,
                }
            )
        }

        const nowIso = new Date().toISOString()
        const nextStatus =
            existing.status === 'draft' || existing.status === 'failed'
                ? 'generated'
                : existing.status

        let nextAttrs: Record<string, any> = {
            ...(existing.attributes && typeof existing.attributes === 'object' ? existing.attributes : {}),
            qc_passed: true,
            qc_passed_at: nowIso,
        }

        nextAttrs = appendDraftActivity(nextAttrs, {
            actor_id: auth.ctx.userId,
            actor_name: auth.ctx.userName,
            source: 'api',
            action: 'qc_pass',
            summary: 'Marked product as QC Pass via Connector API',
            changes: { checks: evaluation.checks },
        })

        const previewDraft = {
            ...existing,
            status: nextStatus,
            attributes: nextAttrs,
            updated_at: nowIso,
        }
        const payloadData = {
            ...serializeProductDetail(previewDraft, lookups, pricing),
            checks: evaluation.checks,
        }
        const responseBody = { success: true, data: payloadData }

        nextAttrs = recordProductIdempotentResponse(
            nextAttrs,
            'POST /products/:id/qc-pass',
            idempotencyKey,
            200,
            responseBody
        )

        const { data: updated, error } = await supabase
            .from('daraz_draft_listings')
            .update({
                status: nextStatus,
                attributes: nextAttrs,
                auto_ai_scheduled_at: null,
                updated_at: nowIso,
            })
            .eq('id', id)
            .select('*')
            .single()

        if (error || !updated) {
            throw error || new Error('Failed to mark product QC Pass')
        }

        return connectorOk({
            ...serializeProductDetail(updated, lookups, pricing),
            checks: evaluation.checks,
        })
    } catch (err: any) {
        console.error('[ConnectorV1 POST /products/:id/qc-pass] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to run QC Pass', 500)
    }
}
