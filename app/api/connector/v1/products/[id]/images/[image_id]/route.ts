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
    fetchVisibleDraftById,
    normalizeDraftImages,
    normalizeRole,
    toStoredImagesMeta,
    type ConnectorImageItem,
} from '@/lib/connector-v1/serializer'
import { deleteUnusedMobileCaptureUrls } from '@/lib/supabase/storage-cleanup'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// PATCH /api/connector/v1/products/{id}/images/{image_id}
// Body: { is_main?: boolean, role?: "premium_cover|white_bg|original|other", sort_order?: number }
export async function PATCH(
    req: NextRequest,
    context: { params: Promise<{ id: string; image_id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const { id, image_id } = await context.params
        const body = await req.json().catch(() => null)
        if (!body || typeof body !== 'object') {
            return connectorError('VALIDATION', 'Invalid JSON request body.', 422)
        }

        const supabase = await createAdminClient()
        const existing = await fetchVisibleDraftById(supabase, auth.ctx.scope, id)
        if (!existing) {
            return connectorError('NOT_FOUND', `Product "${id}" not found.`, 404)
        }

        const endpointKey = `PATCH /products/:id/images/${image_id}`
        const idempotencyKey = extractIdempotencyKey(req, body)
        const replay = findProductIdempotentReplay(existing, endpointKey, idempotencyKey)
        if (replay) return replay

        const currentImages = normalizeDraftImages(existing)
        const targetIdx = currentImages.findIndex((img) => img.id === image_id)
        if (targetIdx === -1) {
            return connectorError('NOT_FOUND', `Image "${image_id}" not found on product "${id}".`, 404)
        }

        const list = [...currentImages]
        const [target] = list.splice(targetIdx, 1)

        // Update role (preserve 'original' protection — cannot strip 'original' tag via API)
        if (body.role !== undefined) {
            const nextRole = normalizeRole(body.role, target.role)
            if (target.role === 'original' && nextRole !== 'original') {
                return connectorError(
                    'CONFLICT',
                    'Cannot change the role of an original image away from "original".',
                    409,
                    { reason: 'original_image_protected' }
                )
            }
            target.role = nextRole
        }

        // Determine new position: is_main: true always moves to index 0; otherwise sort_order (1-based)
        let insertIdx = targetIdx
        if (body.is_main === true) {
            insertIdx = 0
        } else if (body.sort_order !== undefined && body.sort_order !== null) {
            const orderNum = Number(body.sort_order)
            if (!Number.isInteger(orderNum) || orderNum < 1) {
                return connectorError('VALIDATION', 'sort_order must be a positive integer (1-based).', 422)
            }
            insertIdx = Math.min(list.length, Math.max(0, orderNum - 1))
        }

        list.splice(insertIdx, 0, target)

        const normalizedList: ConnectorImageItem[] = list.map((img, idx) => ({
            ...img,
            is_main: idx === 0,
        }))

        const updatedImage = normalizedList.find((img) => img.id === target.id) || target

        let nextAttrs: Record<string, any> = {
            ...(existing.attributes && typeof existing.attributes === 'object' ? existing.attributes : {}),
            _images_meta: toStoredImagesMeta(normalizedList),
        }

        nextAttrs = appendDraftActivity(nextAttrs, {
            actor_id: auth.ctx.userId,
            actor_name: auth.ctx.userName,
            source: 'api',
            action: 'update_image',
            summary: `Updated image ${image_id} (role=${updatedImage.role}, is_main=${updatedImage.is_main})`,
            changes: {
                image_id,
                role: updatedImage.role,
                is_main: updatedImage.is_main,
                position: normalizedList.findIndex((img) => img.id === image_id) + 1,
            },
        })

        const payloadData = {
            image: updatedImage,
            images: normalizedList,
        }
        const responseBody = { success: true, data: payloadData }

        nextAttrs = recordProductIdempotentResponse(
            nextAttrs,
            endpointKey,
            idempotencyKey,
            200,
            responseBody
        )

        const { error } = await supabase
            .from('daraz_draft_listings')
            .update({
                images: normalizedList.map((img) => img.url),
                attributes: nextAttrs,
                updated_at: new Date().toISOString(),
            })
            .eq('id', id)

        if (error) throw error

        return connectorOk(payloadData)
    } catch (err: any) {
        console.error('[ConnectorV1 PATCH /products/:id/images/:image_id] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to update image', 500)
    }
}

// DELETE /api/connector/v1/products/{id}/images/{image_id}
// Only non-original images may be deleted via API.
export async function DELETE(
    req: NextRequest,
    context: { params: Promise<{ id: string; image_id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const { id, image_id } = await context.params
        const supabase = await createAdminClient()
        const existing = await fetchVisibleDraftById(supabase, auth.ctx.scope, id)
        if (!existing) {
            return connectorError('NOT_FOUND', `Product "${id}" not found.`, 404)
        }

        const currentImages = normalizeDraftImages(existing)
        const target = currentImages.find((img) => img.id === image_id)
        if (!target) {
            return connectorError('NOT_FOUND', `Image "${image_id}" not found on product "${id}".`, 404)
        }

        if (target.role === 'original') {
            return connectorError(
                'CONFLICT',
                'Original image cannot be deleted or replaced via API.',
                409,
                { reason: 'original_image_protected' }
            )
        }

        const remaining: ConnectorImageItem[] = currentImages
            .filter((img) => img.id !== image_id)
            .map((img, idx) => ({
                ...img,
                is_main: idx === 0,
            }))

        let nextAttrs: Record<string, any> = {
            ...(existing.attributes && typeof existing.attributes === 'object' ? existing.attributes : {}),
            _images_meta: toStoredImagesMeta(remaining),
        }

        nextAttrs = appendDraftActivity(nextAttrs, {
            actor_id: auth.ctx.userId,
            actor_name: auth.ctx.userName,
            source: 'api',
            action: 'delete_image',
            summary: `Deleted ${target.role} image ${image_id}`,
            changes: { image_id, role: target.role },
        })

        const { error } = await supabase
            .from('daraz_draft_listings')
            .update({
                images: remaining.map((img) => img.url),
                attributes: nextAttrs,
                updated_at: new Date().toISOString(),
            })
            .eq('id', id)

        if (error) throw error

        // Clean up unused file from Supabase storage
        await deleteUnusedMobileCaptureUrls(supabase, [target.url]).catch(() => {})

        return connectorOk({
            deleted_id: image_id,
            images: remaining,
        })
    } catch (err: any) {
        console.error('[ConnectorV1 DELETE /products/:id/images/:image_id] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to delete image', 500)
    }
}
