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
import { processAndStoreConnectorImage } from '@/lib/connector-v1/images'

export const maxDuration = 60

const MAX_PRODUCT_IMAGES = 8

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/products/{id}/images/upload
// multipart/form-data: image (File), role, is_main, idempotency_key
export async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const { id } = await context.params

        let formData: FormData
        try {
            formData = await req.formData()
        } catch {
            return connectorError(
                'VALIDATION',
                'Expected multipart/form-data with file field "image".',
                422
            )
        }

        const supabase = await createAdminClient()
        const existing = await fetchVisibleDraftById(supabase, auth.ctx.scope, id)
        if (!existing) {
            return connectorError('NOT_FOUND', `Product "${id}" not found.`, 404)
        }

        const formIdempotency = formData.get('idempotency_key')
        const idempotencyKey =
            (typeof formIdempotency === 'string' && formIdempotency.trim()) ||
            extractIdempotencyKey(req)
        const replay = findProductIdempotentReplay(
            existing,
            'POST /products/:id/images/upload',
            idempotencyKey
        )
        if (replay) return replay

        const currentImages = normalizeDraftImages(existing)
        if (currentImages.length >= MAX_PRODUCT_IMAGES) {
            return connectorError(
                'CONFLICT',
                `Product already has the maximum of ${MAX_PRODUCT_IMAGES} images. Delete a non-original image first.`,
                409,
                { reason: 'max_images_reached', max_images: MAX_PRODUCT_IMAGES }
            )
        }

        const fileEntry = formData.get('image') || formData.get('file')
        if (!fileEntry || !(fileEntry instanceof File) || fileEntry.size === 0) {
            return connectorError('VALIDATION', 'Multipart file field "image" is required.', 422)
        }

        const role = normalizeRole(formData.get('role'), 'other')
        const rawIsMain = String(formData.get('is_main') || '').trim().toLowerCase()
        const isMain = rawIsMain === 'true' || rawIsMain === '1' || rawIsMain === 'yes'

        let ingested
        try {
            const arrayBuffer = await fileEntry.arrayBuffer()
            const buf = Buffer.from(arrayBuffer)
            ingested = await processAndStoreConnectorImage(supabase, buf, role)
        } catch (imgErr: any) {
            return connectorError(
                'VALIDATION',
                `Could not process uploaded image: ${imgErr?.message || 'Invalid image file'}`,
                422,
                { reason: 'invalid_image_file' }
            )
        }

        const newItem: ConnectorImageItem = {
            id: ingested.id,
            url: ingested.url,
            is_main: isMain || currentImages.length === 0,
            role: ingested.role,
            width: ingested.width,
            height: ingested.height,
        }

        const nextListRaw = isMain ? [newItem, ...currentImages] : [...currentImages, newItem]
        const nextList: ConnectorImageItem[] = nextListRaw.map((img, idx) => ({
            ...img,
            is_main: idx === 0,
        }))

        const savedNewImage = nextList.find((img) => img.id === newItem.id) || newItem

        let nextAttrs: Record<string, any> = {
            ...(existing.attributes && typeof existing.attributes === 'object' ? existing.attributes : {}),
            _images_meta: toStoredImagesMeta(nextList),
        }

        nextAttrs = appendDraftActivity(nextAttrs, {
            actor_id: auth.ctx.userId,
            actor_name: auth.ctx.userName,
            source: 'api',
            action: 'upload_image',
            summary: `Uploaded ${role} image file${savedNewImage.is_main ? ' (set as Main)' : ''}`,
            changes: { image_id: savedNewImage.id, role, is_main: savedNewImage.is_main },
        })

        const payloadData = {
            image: savedNewImage,
            images: nextList,
        }
        const responseBody = { success: true, data: payloadData }

        nextAttrs = recordProductIdempotentResponse(
            nextAttrs,
            'POST /products/:id/images/upload',
            idempotencyKey,
            201,
            responseBody
        )

        const { error } = await supabase
            .from('daraz_draft_listings')
            .update({
                images: nextList.map((img) => img.url),
                attributes: nextAttrs,
                updated_at: new Date().toISOString(),
            })
            .eq('id', id)

        if (error) throw error

        return connectorOk(payloadData, 201)
    } catch (err: any) {
        console.error('[ConnectorV1 POST /products/:id/images/upload] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to upload image', 500)
    }
}
