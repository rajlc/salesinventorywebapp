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
    computeDraftTypeForDb,
    computeProductPricingAndProfit,
    fetchVisibleDraftById,
    loadLookups,
    serializeProductDetail,
    toNumberOrNull,
} from '@/lib/connector-v1/serializer'
import {
    AiGenerationError,
    generateDarazListingContent,
} from '@/lib/daraz/ai-generate-service'

export const maxDuration = 60

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/products/{id}/generate-ai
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
        const replay = findProductIdempotentReplay(existing, 'POST /products/:id/generate-ai', idempotencyKey)
        if (replay) return replay

        if (existing.status === 'pushed') {
            return connectorError('CONFLICT', 'Cannot regenerate AI content for an already pushed product.', 409)
        }

        const images: string[] = Array.isArray(existing.images) ? existing.images : []
        const isImageOnlyName =
            !existing.raw_name?.trim() ||
            existing.raw_name.startsWith('[Image Only]') ||
            existing.raw_name.startsWith('Raw Product')
        const effectiveName = !isImageOnlyName
            ? String(existing.raw_name).trim()
            : images.length > 0
                ? 'Product from uploaded image'
                : ''

        if (!effectiveName && images.length === 0) {
            return connectorError(
                'VALIDATION',
                'Product must have either a product name or at least one image before generating AI content.',
                422
            )
        }

        // Preserve target_stores strictly — NEVER auto-assign a store when none is selected
        const targetStoreIds: string[] = Array.isArray(existing.target_stores) ? existing.target_stores : []
        const storeNames =
            targetStoreIds.length > 0
                ? targetStoreIds.map((sid) => lookups.storesById.get(sid)?.name || sid)
                : ['Default Store']

        // Read configured default model from app_settings
        const { data: aiSettingsRow } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', 'daraz_ai_integration')
            .maybeSingle()
        const configuredModel =
            (typeof body?.model === 'string' && body.model.trim()) ||
            aiSettingsRow?.value?.model ||
            'gemini-3.5-flash'

        // If draft already has a category set (e.g. from Seller Center), preserve it and skip AI category guessing
        const hasExistingCategory = Boolean(existing.category_id && existing.category_path)

        let aiResult
        try {
            aiResult = await generateDarazListingContent({
                productName: effectiveName,
                price: toNumberOrNull(existing.special_price) ?? toNumberOrNull(existing.price) ?? 500,
                imageUrl: images[0] || null,
                imageUrls: images,
                storeNames,
                categoryPath: existing.category_path || 'General',
                model: configuredModel,
                skipCategoryResolution: hasExistingCategory,
            })
        } catch (aiErr: any) {
            if (aiErr instanceof AiGenerationError && aiErr.isRateLimited) {
                return connectorError('RATE_LIMIT', aiErr.message, 429)
            }
            const status = aiErr instanceof AiGenerationError ? aiErr.statusCode : 500
            return connectorError(
                status === 429 ? 'RATE_LIMIT' : 'INTERNAL',
                aiErr?.message || 'AI generation failed',
                status >= 400 && status < 600 ? status : 500
            )
        }

        // Map per-store titles/descriptions/highlights without adding any unassigned store
        const titlesPerStore: Record<string, string> = {}
        const descriptionsPerStore: Record<string, string> = {}
        const highlightsPerStore: Record<string, string[]> = {}

        const fallbackAiTitle =
            (aiResult.titles && typeof aiResult.titles === 'object'
                ? (Object.values(aiResult.titles).find((v) => typeof v === 'string' && v.trim()) as string | undefined)
                : undefined) || effectiveName

        for (const sid of targetStoreIds) {
            const sName = lookups.storesById.get(sid)?.name || sid
            titlesPerStore[sid] = aiResult.titles?.[sName] || fallbackAiTitle
            const sDesc = aiResult.descriptions?.[sName] || aiResult.description || ''
            if (sDesc) descriptionsPerStore[sid] = sDesc
            const sHl = aiResult.highlights_per_store?.[sName] || aiResult.highlights || []
            if (Array.isArray(sHl) && sHl.length > 0) highlightsPerStore[sid] = sHl
        }

        const finalTitle = Object.values(titlesPerStore)[0] || fallbackAiTitle
        if (targetStoreIds.length === 0 && finalTitle) {
            titlesPerStore.__manual__ = finalTitle
        }

        const resolvedCategoryId = hasExistingCategory
            ? existing.category_id
            : (aiResult.category_id ?? existing.category_id ?? null)
        const resolvedCategoryPath = hasExistingCategory
            ? existing.category_path
            : (aiResult.category_suggestion || existing.category_path || null)

        // Merge attributes carefully: NEVER overwrite wholesale/supplier/images_meta; force brand = 'No Brand'
        const mergedAttributes: Record<string, any> = {
            ...(existing.attributes && typeof existing.attributes === 'object' ? existing.attributes : {}),
            ...(aiResult.attributes && typeof aiResult.attributes === 'object' ? aiResult.attributes : {}),
            brand: 'No Brand',
            descriptions_per_store: descriptionsPerStore,
            highlights_per_store: highlightsPerStore,
            auto_ai_generated_at: new Date().toISOString(),
            auto_ai_provider: aiResult.usedProvider,
        }

        // Compute suggested prices using current wholesale + category (never modifying wholesale_price)
        const pricingPreviewDraft = {
            ...existing,
            category_id: resolvedCategoryId,
            category_path: resolvedCategoryPath,
            attributes: mergedAttributes,
        }
        const pricing = await computeProductPricingAndProfit(supabase, pricingPreviewDraft)

        let nextSpecialPrice = toNumberOrNull(existing.special_price)
        let nextListedPrice = toNumberOrNull(existing.price)
        if (pricing.suggested_sales_price !== null) {
            nextSpecialPrice = pricing.suggested_sales_price
            if (!nextListedPrice || nextListedPrice < nextSpecialPrice) {
                nextListedPrice = Math.round(nextSpecialPrice * 1.25)
            }
            if (
                pricing.suggested_campaign_price !== null &&
                toNumberOrNull(mergedAttributes.campaign_price) === null
            ) {
                mergedAttributes.campaign_price = pricing.suggested_campaign_price
            }
            if (
                pricing.suggested_m_campaign_price !== null &&
                toNumberOrNull(mergedAttributes.mega_campaign_price) === null
            ) {
                mergedAttributes.mega_campaign_price = pricing.suggested_m_campaign_price
            }
        }

        const nextRawName = isImageOnlyName && finalTitle ? finalTitle : existing.raw_name
        const nextDraftType = computeDraftTypeForDb({
            status: 'generated',
            raw_name: nextRawName,
            images,
            product_link: mergedAttributes.product_link || null,
            title: finalTitle,
            description: aiResult.description || '',
            highlights: aiResult.highlights || [],
            category_id: resolvedCategoryId,
        })
        mergedAttributes.draft_type = nextDraftType

        const attrsWithActivity = appendDraftActivity(mergedAttributes, {
            actor_id: auth.ctx.userId,
            actor_name: auth.ctx.userName,
            source: 'generate_ai',
            action: 'generate_ai',
            summary: `Generated AI listing via ${aiResult.usedProvider}`,
            changes: {
                provider: aiResult.usedProvider,
                title: finalTitle,
                category_id: resolvedCategoryId,
                suggested_sales_price: pricing.suggested_sales_price,
            },
        })

        const nowIso = new Date().toISOString()
        const updatePayload: Record<string, any> = {
            raw_name: nextRawName,
            title: finalTitle,
            titles_per_store: titlesPerStore,
            description: aiResult.description || '',
            highlights: aiResult.highlights || [],
            category_id: resolvedCategoryId,
            category_path: resolvedCategoryPath,
            special_price: nextSpecialPrice,
            price: nextListedPrice,
            status: 'generated',
            auto_ai_scheduled_at: null,
            error: null,
            updated_at: nowIso,
        }

        const finalDraftPreview = {
            ...existing,
            ...updatePayload,
            attributes: attrsWithActivity,
        }
        const finalPricing = await computeProductPricingAndProfit(supabase, finalDraftPreview)
        const payloadData = serializeProductDetail(finalDraftPreview, lookups, finalPricing)
        const responseBody = { success: true, data: payloadData }

        updatePayload.attributes = recordProductIdempotentResponse(
            attrsWithActivity,
            'POST /products/:id/generate-ai',
            idempotencyKey,
            200,
            responseBody
        )

        const { data: updated, error } = await supabase
            .from('daraz_draft_listings')
            .update(updatePayload)
            .eq('id', id)
            .select('*')
            .single()

        if (error || !updated) {
            throw error || new Error('Failed to save generated listing')
        }

        return connectorOk(serializeProductDetail(updated, lookups, finalPricing))
    } catch (err: any) {
        console.error('[ConnectorV1 POST /products/:id/generate-ai] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to generate AI content', 500)
    }
}
