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

const VALID_REASON_CODES = new Set([
    'no_wholesale',
    'unreadable_specs',
    'photo_mismatch',
    'wrong_store',
    'duplicate',
    'manual_check',
])

const REASON_CODE_LABELS: Record<string, string> = {
    no_wholesale: 'Missing wholesale price',
    unreadable_specs: 'Unreadable specs / blurry box text',
    photo_mismatch: 'Photos do not match title',
    wrong_store: 'Wrong or missing seller store',
    duplicate: 'Possible duplicate product',
    manual_check: 'Needs manual verification',
}

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/products/{id}/flag
// Body: { reason_code?: "...", reason?: "text", idempotency_key?: "..." }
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
        const replay = findProductIdempotentReplay(existing, 'POST /products/:id/flag', idempotencyKey)
        if (replay) return replay

        if (existing.status === 'pushed') {
            return connectorError('CONFLICT', 'Cannot flag an already pushed product.', 409)
        }

        const rawCode = typeof body?.reason_code === 'string' ? body.reason_code.trim().toLowerCase() : ''
        if (rawCode && !VALID_REASON_CODES.has(rawCode)) {
            return connectorError(
                'VALIDATION',
                `Invalid reason_code "${rawCode}". Allowed: ${Array.from(VALID_REASON_CODES).join(', ')}.`,
                422
            )
        }

        const reasonCode = rawCode || 'manual_check'
        const reasonText =
            (typeof body?.reason === 'string' && body.reason.trim()) ||
            REASON_CODE_LABELS[reasonCode] ||
            'Needs manual verification'

        const nowIso = new Date().toISOString()

        let nextAttrs: Record<string, any> = {
            ...(existing.attributes && typeof existing.attributes === 'object' ? existing.attributes : {}),
            flagged: true,
            flag_reason_code: reasonCode,
            flag_reason: reasonText,
            flagged_at: nowIso,
        }

        nextAttrs = appendDraftActivity(nextAttrs, {
            actor_id: auth.ctx.userId,
            actor_name: auth.ctx.userName,
            source: 'api',
            action: 'flag_product',
            summary: `Flagged (${reasonCode}): ${reasonText}`,
            changes: { reason_code: reasonCode, reason: reasonText },
        })

        const previewDraft = {
            ...existing,
            auto_ai_scheduled_at: null,
            attributes: nextAttrs,
            updated_at: nowIso,
        }
        const pricing = await computeProductPricingAndProfit(supabase, previewDraft)
        const payloadData = serializeProductDetail(previewDraft, lookups, pricing)
        const responseBody = { success: true, data: payloadData }

        nextAttrs = recordProductIdempotentResponse(
            nextAttrs,
            'POST /products/:id/flag',
            idempotencyKey,
            200,
            responseBody
        )

        const { data: updated, error } = await supabase
            .from('daraz_draft_listings')
            .update({
                auto_ai_scheduled_at: null,
                attributes: nextAttrs,
                updated_at: nowIso,
            })
            .eq('id', id)
            .select('*')
            .single()

        if (error || !updated) {
            throw error || new Error('Failed to flag product')
        }

        return connectorOk(serializeProductDetail(updated, lookups, pricing))
    } catch (err: any) {
        console.error('[ConnectorV1 POST /products/:id/flag] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to flag product', 500)
    }
}
