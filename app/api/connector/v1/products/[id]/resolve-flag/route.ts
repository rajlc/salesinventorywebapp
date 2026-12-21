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
    fetchVisibleDraftById,
    loadLookups,
    serializeProductDetail,
} from '@/lib/connector-v1/serializer'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/products/{id}/resolve-flag
export async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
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
        const replay = findProductIdempotentReplay(existing, 'POST /products/:id/resolve-flag', idempotencyKey)
        if (replay) return replay

        const nowIso = new Date().toISOString()
        const previousReason = existing.attributes?.flag_reason || null

        let nextAttrs: Record<string, any> = {
            ...(existing.attributes && typeof existing.attributes === 'object' ? existing.attributes : {}),
        }
        delete nextAttrs.flagged
        delete nextAttrs.flag_reason
        delete nextAttrs.flag_reason_code
        delete nextAttrs.flagged_at

        nextAttrs = appendDraftActivity(nextAttrs, {
            actor_id: auth.ctx.userId,
            actor_name: auth.ctx.userName,
            source: 'api',
            action: 'resolve_flag',
            summary: previousReason ? `Resolved flag: ${previousReason}` : 'Resolved flag via Connector API',
        })

        const previewDraft = {
            ...existing,
            attributes: nextAttrs,
            updated_at: nowIso,
        }
        const pricing = await computeProductPricingAndProfit(supabase, previewDraft)
        const payloadData = serializeProductDetail(previewDraft, lookups, pricing)
        const responseBody = { success: true, data: payloadData }

        nextAttrs = recordProductIdempotentResponse(
            nextAttrs,
            'POST /products/:id/resolve-flag',
            idempotencyKey,
            200,
            responseBody
        )

        const { data: updated, error } = await supabase
            .from('daraz_draft_listings')
            .update({
                attributes: nextAttrs,
                updated_at: nowIso,
            })
            .eq('id', id)
            .select('*')
            .single()

        if (error || !updated) {
            throw error || new Error('Failed to resolve product flag')
        }

        return connectorOk(serializeProductDetail(updated, lookups, pricing))
    } catch (err: any) {
        console.error('[ConnectorV1 POST /products/:id/resolve-flag] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to resolve flag', 500)
    }
}
