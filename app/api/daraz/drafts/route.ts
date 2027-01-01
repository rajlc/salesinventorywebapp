import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    getRequestListingScope,
    filterVisibleDrafts,
    isDraftVisible,
    mergeTargetStoresForScope
} from '@/lib/daraz/listing-access'
import {
    collectMobileCaptureUrlsFromDraft,
    deleteUnusedMobileCaptureUrls
} from '@/lib/supabase/storage-cleanup'
import { resolveDarazCategoryByPath } from '@/lib/daraz/category-service'
import {
    deterministicImageId,
    normalizeDraftImages,
} from '@/lib/connector-v1/serializer'
import { withMemoryCache, invalidateMemoryCachePrefix } from '@/lib/cache/memory-cache'

const unauthorized = () => NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
const readOnly = () => NextResponse.json({ error: 'You have view-only access to Daraz Listing' }, { status: 403 })

// GET /api/daraz/drafts — fetch draft listings (restricted staff only see drafts of their allowed stores)
export async function GET() {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) return unauthorized()

        const rawDrafts = await withMemoryCache('daraz_drafts:all_v1', 8_000, async () => {
            const supabase = await createAdminClient()
            const { data, error } = await supabase
                .from('daraz_draft_listings')
                .select('*')
                .order('created_at', { ascending: false })

            if (error) throw error
            return data || []
        })

        const normalized = filterVisibleDrafts(scope, rawDrafts).map((item: any) => ({
            ...item,
            product_link: item.attributes?.product_link || null,
            draft_type: item.attributes?.draft_type || null,
            mrp_price: item.attributes?.mrp_price !== undefined && item.attributes?.mrp_price !== null
                ? Number(item.attributes.mrp_price)
                : (item.mrp_price !== undefined && item.mrp_price !== null ? Number(item.mrp_price) : null),
            campaign_price: item.campaign_price !== undefined && item.campaign_price !== null
                ? Number(item.campaign_price)
                : (item.attributes?.campaign_price !== undefined && item.attributes?.campaign_price !== null ? Number(item.attributes.campaign_price) : null),
            mega_campaign_price: item.mega_campaign_price !== undefined && item.mega_campaign_price !== null
                ? Number(item.mega_campaign_price)
                : (item.attributes?.mega_campaign_price !== undefined && item.attributes?.mega_campaign_price !== null ? Number(item.attributes.mega_campaign_price) : null)
        }))

        return NextResponse.json({ success: true, data: normalized })
    } catch (err: any) {
        return NextResponse.json({ error: err.message }, { status: 500 })
    }
}

// Helper to compute draft_type based on provided fields
function computeDraftType(item: {
    status?: string
    raw_name?: string | null
    images?: string[]
    product_link?: string | null
    title?: string | null
    description?: string | null
    highlights?: string[] | null
    category_id?: number | null
}): 'image_only' | 'link_only' | 'name_only' | 'pending' | 'ready' | 'pushed' {
    if (item.status === 'pushed') return 'pushed'

    const hasTitle = !!item.title && item.title.trim().length > 0
    const hasDesc = !!item.description && item.description.trim().length > 0
    const hasHighlights = Array.isArray(item.highlights) && item.highlights.length > 0
    const hasCategory = !!item.category_id

    // Fully generated / ready
    if (hasTitle && hasDesc && hasHighlights && hasCategory) {
        return 'ready'
    }

    const hasImages = Array.isArray(item.images) && item.images.length > 0
    const hasLink = !!item.product_link && item.product_link.trim().length > 0
    const raw = (item.raw_name || '').trim()
    const isGenericName = !raw || raw.startsWith('[Image Only]') || raw.startsWith('[Link') || raw.startsWith('Untitled')
    const hasCustomName = !!raw && !isGenericName

    // Single source additions
    if (hasImages && !hasLink && !hasCustomName) {
        return 'image_only'
    }
    if (hasLink && !hasImages && !hasCustomName) {
        return 'link_only'
    }
    if (hasCustomName && !hasImages && !hasLink) {
        return 'name_only'
    }

    // Combination / pending completion
    return 'pending'
}

// POST /api/daraz/drafts — create a new draft
export async function POST(req: NextRequest) {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) return unauthorized()
        if (!scope.canEdit) return readOnly()

        const supabase = await createAdminClient()
        const body = await req.json()

        // Restricted staff can only target stores inside their permission scope
        let effectiveTargetStores: string[] = Array.isArray(body.target_stores) ? body.target_stores : []
        if (scope.restricted) {
            const allowedSet = new Set(scope.allowedStoreIds)
            if (effectiveTargetStores.some(id => !allowedSet.has(id))) {
                return NextResponse.json({ error: 'You do not have permission for one of the selected seller accounts' }, { status: 403 })
            }
            if (effectiveTargetStores.length === 0 && scope.allowedStoreIds.length === 1) {
                effectiveTargetStores = [scope.allowedStoreIds[0]]
            }
        }

        const productLink = (body.product_link || body.attributes?.product_link || '').trim() || null
        const images = body.images || []
        let rawName = (body.raw_name || '').trim()

        // Smart name assignment if omitted
        if (!rawName) {
            if (images.length > 0 && !productLink) {
                const now = new Date()
                rawName = `[Image Only] - ${now.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })}`
            } else if (productLink) {
                try {
                    const host = new URL(productLink).hostname.replace('www.', '')
                    rawName = `[Link] - ${host}`
                } catch {
                    rawName = `[Link] - Competitor Product`
                }
            } else {
                rawName = 'Untitled Draft'
            }
        }

        const draftType = body.draft_type || computeDraftType({
            status: body.status,
            raw_name: rawName,
            images,
            product_link: productLink,
            title: body.title,
            description: body.description,
            highlights: body.highlights,
            category_id: body.category_id
        })

        const campaignPrice = body.campaign_price !== undefined && body.campaign_price !== null && body.campaign_price !== '' ? Number(body.campaign_price) : null
        const megaCampaignPrice = body.mega_campaign_price !== undefined && body.mega_campaign_price !== null && body.mega_campaign_price !== ''
            ? Number(body.mega_campaign_price)
            : (body.attributes?.mega_campaign_price !== undefined && body.attributes?.mega_campaign_price !== null && body.attributes?.mega_campaign_price !== ''
                ? Number(body.attributes.mega_campaign_price)
                : null)
        const mrpPrice = body.mrp_price !== undefined && body.mrp_price !== null
            ? Number(body.mrp_price)
            : (body.attributes?.mrp_price !== undefined && body.attributes?.mrp_price !== null ? Number(body.attributes.mrp_price) : null)

        const attributesPayload = {
            ...(body.attributes || {}),
            created_by: scope.userId,
            product_link: productLink,
            draft_type: draftType,
            stock: body.stock !== undefined && body.stock !== null && body.stock !== ''
                ? Number(body.stock)
                : (body.attributes?.stock !== undefined && body.attributes?.stock !== null ? Number(body.attributes.stock) : 100),
            ...(campaignPrice !== null ? { campaign_price: campaignPrice } : {}),
            ...(megaCampaignPrice !== null ? { mega_campaign_price: megaCampaignPrice } : {}),
            ...(mrpPrice !== null ? { mrp_price: mrpPrice } : {})
        }

        const initialStatus = body.status || (draftType === 'ready' ? 'generated' : 'draft')
        const shouldScheduleAutoAi =
            initialStatus === 'draft' &&
            draftType !== 'ready' &&
            draftType !== 'pushed' &&
            (images.length > 0 || (rawName && !rawName.startsWith('[Link') && rawName !== 'Untitled Draft'))

        const insertRow: Record<string, any> = {
            raw_name: rawName,
            title: body.title || null,
            titles_per_store: body.titles_per_store || {},
            description: body.description || null,
            highlights: body.highlights || [],
            category_id: body.category_id || null,
            category_path: body.category_path || null,
            images,
            attributes: attributesPayload,
            target_stores: effectiveTargetStores,
            price: body.price || null,
            special_price: body.special_price || null,
            special_price_from: body.special_price_from || null,
            special_price_to: body.special_price_to || null,
            weight: body.weight !== undefined && body.weight !== null && body.weight !== '' ? Number(body.weight) : 0.2,
            pkg_length: body.pkg_length !== undefined && body.pkg_length !== null && body.pkg_length !== '' ? Number(body.pkg_length) : 10,
            pkg_width: body.pkg_width !== undefined && body.pkg_width !== null && body.pkg_width !== '' ? Number(body.pkg_width) : 10,
            pkg_height: body.pkg_height !== undefined && body.pkg_height !== null && body.pkg_height !== '' ? Number(body.pkg_height) : 10,
            supplier_id: body.supplier_id || null,
            wholesale_price: body.wholesale_price || null,
            status: initialStatus,
            auto_ai_scheduled_at: shouldScheduleAutoAi
                ? new Date(Date.now() + 5 * 60 * 1000).toISOString()
                : null,
        }

        if (campaignPrice !== null) {
            insertRow.campaign_price = campaignPrice
        }

        insertRow.created_by = scope.userId

        let { data, error } = await supabase
            .from('daraz_draft_listings')
            .insert(insertRow)
            .select('*')
            .single()

        if (error && (error.code === 'PGRST204' || error.message?.includes('created_by'))) {
            // created_by column not migrated yet - retry without it
            delete insertRow.created_by
            const retryCreator = await supabase.from('daraz_draft_listings').insert(insertRow).select('*').single()
            data = retryCreator.data
            error = retryCreator.error
        }

        if (error && (error.code === 'PGRST204' || error.message?.includes('campaign_price'))) {
            delete insertRow.campaign_price
            const retry = await supabase.from('daraz_draft_listings').insert(insertRow).select('*').single()
            data = retry.data
            error = retry.error
        }

        if (error) throw error
        invalidateMemoryCachePrefix('daraz_drafts:')

        const normalizedData = data ? {
            ...data,
            product_link: data.attributes?.product_link || null,
            draft_type: data.attributes?.draft_type || null,
            mrp_price: data.attributes?.mrp_price !== undefined && data.attributes?.mrp_price !== null
                ? Number(data.attributes.mrp_price)
                : (data.mrp_price !== undefined && data.mrp_price !== null ? Number(data.mrp_price) : null),
            campaign_price: data.campaign_price !== undefined && data.campaign_price !== null
                ? Number(data.campaign_price)
                : (data.attributes?.campaign_price !== undefined && data.attributes?.campaign_price !== null ? Number(data.attributes.campaign_price) : null),
            mega_campaign_price: data.mega_campaign_price !== undefined && data.mega_campaign_price !== null
                ? Number(data.mega_campaign_price)
                : (data.attributes?.mega_campaign_price !== undefined && data.attributes?.mega_campaign_price !== null ? Number(data.attributes.mega_campaign_price) : null)
        } : data

        return NextResponse.json({ success: true, data: normalizedData })
    } catch (err: any) {
        return NextResponse.json({ error: err.message }, { status: 500 })
    }
}

// Valid columns on the daraz_draft_listings table to prevent PGRST204 errors
const VALID_DRAFT_COLUMNS = new Set([
    'raw_name',
    'title',
    'titles_per_store',
    'description',
    'highlights',
    'category_id',
    'category_path',
    'images',
    'attributes',
    'target_stores',
    'price',
    'special_price',
    'special_price_from',
    'special_price_to',
    'weight',
    'pkg_length',
    'pkg_width',
    'pkg_height',
    'status',
    'error',
    'supplier_id',
    'auto_ai_scheduled_at',
    'auto_ai_attempts',
    'wholesale_price',
    'updated_at'
])

// PATCH /api/daraz/drafts — update a draft by id (bulk-compatible)
// Body: { id, ...fields }
export async function PATCH(req: NextRequest) {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) return unauthorized()
        if (!scope.canEdit) return readOnly()

        const supabase = await createAdminClient()
        const body = await req.json()
        const { id, ...fields } = body

        if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 })

        // Get existing draft to recompute draft_type if relevant fields changed
        const { data: existing } = await supabase
            .from('daraz_draft_listings')
            .select('*')
            .eq('id', id)
            .single()

        if (!existing || !isDraftVisible(scope, existing)) {
            return NextResponse.json({ error: 'Draft not found' }, { status: 404 })
        }

        if (scope.restricted && Array.isArray(fields.target_stores)) {
            const allowedSet = new Set(scope.allowedStoreIds)
            const existingTargets: string[] = Array.isArray(existing.target_stores) ? existing.target_stores : []
            const newlyAdded = fields.target_stores.filter((sid: string) => !existingTargets.includes(sid))
            if (newlyAdded.some((sid: string) => !allowedSet.has(sid))) {
                return NextResponse.json({ error: 'You do not have permission for one of the selected seller accounts' }, { status: 403 })
            }
            fields.target_stores = mergeTargetStoresForScope(scope, existingTargets, fields.target_stores)
        }

        const mergedAttributes = {
            ...(existing.attributes || {}),
            ...(fields.attributes || {})
        }

        // Permanently delete explicitly removed attribute keys from JSONB (fixes stuck AI-invented specs)
        if (Array.isArray(fields.deleted_attribute_keys)) {
            for (const delKey of fields.deleted_attribute_keys) {
                if (typeof delKey === 'string' && delKey.trim()) {
                    delete mergedAttributes[delKey]
                }
            }
        }

        // Also delete non-internal spec keys explicitly set to null
        const NULLABLE_INTERNAL_KEYS = new Set([
            'product_link', 'draft_type', 'campaign_price', 'mega_campaign_price', 'mrp_price',
            'qc_passed', 'qc_passed_at', 'flagged', 'flag_reason', 'flag_reason_code', 'flagged_at',
            'stock', '_images_meta', '_deleted_image_ids', '_connector_idempotency', '_activity_log'
        ])
        if (fields.attributes && typeof fields.attributes === 'object') {
            for (const [k, v] of Object.entries(fields.attributes)) {
                if (v === null && !NULLABLE_INTERNAL_KEYS.has(k)) {
                    delete mergedAttributes[k]
                }
            }
        }

        if (fields.product_link !== undefined) {
            mergedAttributes.product_link = fields.product_link
        }

        if (fields.campaign_price !== undefined) {
            mergedAttributes.campaign_price = fields.campaign_price !== null && fields.campaign_price !== '' ? Number(fields.campaign_price) : null
        }

        if (fields.mega_campaign_price !== undefined) {
            mergedAttributes.mega_campaign_price = fields.mega_campaign_price !== null && fields.mega_campaign_price !== '' ? Number(fields.mega_campaign_price) : null
        }

        if (fields.mrp_price !== undefined) {
            mergedAttributes.mrp_price = fields.mrp_price !== null && fields.mrp_price !== '' ? Number(fields.mrp_price) : null
        }

        // If category_path changed without a new category_id, resolve matching Daraz leaf category_id so stale IDs never persist
        if (fields.category_path !== undefined && fields.category_id === undefined) {
            const nextPath = typeof fields.category_path === 'string' ? fields.category_path.trim() : ''
            if (!nextPath) {
                fields.category_id = null
            } else if ((existing.category_path || '').trim().toLowerCase() !== nextPath.toLowerCase()) {
                const resolved = await resolveDarazCategoryByPath(nextPath).catch(() => null)
                if (resolved?.matched) {
                    fields.category_id = resolved.matched.id
                    fields.category_path = resolved.matched.path
                } else {
                    fields.category_id = null
                }
            }
        }

        const productLink = mergedAttributes.product_link || null
        const images = fields.images !== undefined ? fields.images : existing.images

        // Keep _images_meta and _deleted_image_ids in sync when images are edited/deleted in ERP UI (including role=original)
        if (fields.images !== undefined && Array.isArray(fields.images)) {
            const prevNormalized = normalizeDraftImages(existing)
            const nextUrls: string[] = fields.images.filter((u: unknown): u is string => typeof u === 'string' && u.trim().length > 0)
            const nextUrlSet = new Set(nextUrls)
            const prevByUrl = new Map(prevNormalized.map((img) => [img.url, img]))
            const removedIds = prevNormalized
                .filter((img) => !nextUrlSet.has(img.url))
                .map((img) => img.id)

            if (removedIds.length > 0 || Array.isArray(mergedAttributes._images_meta)) {
                mergedAttributes._images_meta = nextUrls.map((url: string) => {
                    const existingMeta = prevByUrl.get(url)
                    if (existingMeta) {
                        return {
                            id: existingMeta.id,
                            url: existingMeta.url,
                            role: existingMeta.role,
                            width: existingMeta.width,
                            height: existingMeta.height,
                        }
                    }
                    return {
                        id: deterministicImageId(url),
                        url,
                        role: 'other' as const,
                        width: null,
                        height: null,
                    }
                })
            }

            if (removedIds.length > 0) {
                const prevDeletedIds: string[] = Array.isArray(mergedAttributes._deleted_image_ids)
                    ? mergedAttributes._deleted_image_ids.filter((v: unknown): v is string => typeof v === 'string')
                    : []
                mergedAttributes._deleted_image_ids = Array.from(new Set([...prevDeletedIds, ...removedIds])).slice(-30)
            }
        }
        const rawName = fields.raw_name !== undefined ? fields.raw_name : existing.raw_name
        const title = fields.title !== undefined ? fields.title : existing.title
        const description = fields.description !== undefined ? fields.description : existing.description
        const highlights = fields.highlights !== undefined ? fields.highlights : existing.highlights
        const categoryId = fields.category_id !== undefined ? fields.category_id : existing.category_id
        const status = fields.status !== undefined ? fields.status : existing.status

        const draftType = fields.draft_type || computeDraftType({
            status,
            raw_name: rawName,
            images,
            product_link: productLink,
            title,
            description,
            highlights,
            category_id: categoryId
        })

        mergedAttributes.draft_type = draftType

        const updateData: Record<string, any> = {
            ...fields,
            attributes: mergedAttributes,
            updated_at: new Date().toISOString()
        }

        // Auto update status to 'generated' if ready
        if (draftType === 'ready' && updateData.status === 'draft') {
            updateData.status = 'generated'
        }

        // Filter updateData to only valid table columns to avoid PGRST204 errors
        // (fields like product_link, draft_type, campaign_price live inside attributes JSONB)
        const filteredUpdateData: Record<string, any> = {
            attributes: mergedAttributes,
            updated_at: updateData.updated_at
        }

        for (const [key, val] of Object.entries(updateData)) {
            if (VALID_DRAFT_COLUMNS.has(key)) {
                filteredUpdateData[key] = val
            }
        }

        const { data, error } = await supabase
            .from('daraz_draft_listings')
            .update(filteredUpdateData)
            .eq('id', id)
            .select('*')
            .single()

        if (error) throw error

        // Auto-cleanup any removed Supabase `mobile-captures` images (e.g. replaced, deleted, or swapped to Daraz CDN)
        if (data) {
            const prevUrls = collectMobileCaptureUrlsFromDraft(existing)
            if (prevUrls.length > 0) {
                const nextUrlSet = new Set(collectMobileCaptureUrlsFromDraft(data))
                const removedUrls = prevUrls.filter(u => !nextUrlSet.has(u))
                if (removedUrls.length > 0) {
                    await deleteUnusedMobileCaptureUrls(supabase, removedUrls).catch(() => {})
                }
            }
        }

        const normalizedData = data ? {
            ...data,
            product_link: data.attributes?.product_link || null,
            draft_type: data.attributes?.draft_type || null,
            mrp_price: data.attributes?.mrp_price !== undefined && data.attributes?.mrp_price !== null
                ? Number(data.attributes.mrp_price)
                : (data.mrp_price !== undefined && data.mrp_price !== null ? Number(data.mrp_price) : null),
            campaign_price: data.campaign_price !== undefined && data.campaign_price !== null
                ? Number(data.campaign_price)
                : (data.attributes?.campaign_price !== undefined && data.attributes?.campaign_price !== null ? Number(data.attributes.campaign_price) : null),
            mega_campaign_price: data.mega_campaign_price !== undefined && data.mega_campaign_price !== null
                ? Number(data.mega_campaign_price)
                : (data.attributes?.mega_campaign_price !== undefined && data.attributes?.mega_campaign_price !== null ? Number(data.attributes.mega_campaign_price) : null)
        } : data

        invalidateMemoryCachePrefix('daraz_drafts:')
        return NextResponse.json({ success: true, data: normalizedData })
    } catch (err: any) {
        return NextResponse.json({ error: err.message }, { status: 500 })
    }
}

// DELETE /api/daraz/drafts?id=xxx — delete a draft
export async function DELETE(req: NextRequest) {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) return unauthorized()
        if (!scope.canEdit) return readOnly()

        const supabase = await createAdminClient()
        const { searchParams } = new URL(req.url)
        const id = searchParams.get('id')

        if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 })

        const { data: existing } = await supabase
            .from('daraz_draft_listings')
            .select('*')
            .eq('id', id)
            .maybeSingle()

        if (scope.restricted && (!existing || !isDraftVisible(scope, existing))) {
            return NextResponse.json({ error: 'Draft not found' }, { status: 404 })
        }

        const draftImageUrls = existing ? collectMobileCaptureUrlsFromDraft(existing) : []

        const { error } = await supabase
            .from('daraz_draft_listings')
            .delete()
            .eq('id', id)

        if (error) throw error

        if (draftImageUrls.length > 0) {
            await deleteUnusedMobileCaptureUrls(supabase, draftImageUrls, { ignoreDraftId: id }).catch(() => {})
        }

        invalidateMemoryCachePrefix('daraz_drafts:')
        return NextResponse.json({ success: true })
    } catch (err: any) {
        return NextResponse.json({ error: err.message }, { status: 500 })
    }
}
