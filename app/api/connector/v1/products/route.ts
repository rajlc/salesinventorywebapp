import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    appendDraftActivity,
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    extractIdempotencyKey,
    findGlobalIdempotentReplay,
    requireConnectorAuth,
    saveGlobalIdempotentResponse,
} from '@/lib/connector-v1/auth-and-errors'
import {
    computeProductPricingAndProfit,
    fetchAllVisibleDrafts,
    getConnectorStatus,
    loadLookups,
    matchSupplierByNameOrAlias,
    serializeProductDetail,
    serializeProductListItem,
    toNumberOrNull,
    toStoredImagesMeta,
    type ConnectorProductStatus,
} from '@/lib/connector-v1/serializer'
import {
    downloadImageBufferFromUrl,
    processAndStoreConnectorImage,
} from '@/lib/connector-v1/images'

export const maxDuration = 60

const VALID_STATUS_FILTERS = new Set<string>([
    'all',
    'image_only',
    'pending',
    'flagged',
    'ready',
    'qc_pass',
    'pushed',
])

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/products?status=...&page=1&per_page=50&sort=oldest&search=...
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const params = req.nextUrl.searchParams
        const rawStatus = (params.get('status') || 'all').trim().toLowerCase()
        if (!VALID_STATUS_FILTERS.has(rawStatus)) {
            return connectorError(
                'VALIDATION',
                `Invalid status filter "${rawStatus}". Allowed: all, image_only, pending, flagged, ready, qc_pass, pushed.`,
                422
            )
        }

        const page = Math.max(1, parseInt(params.get('page') || '1', 10) || 1)
        const perPage = Math.min(200, Math.max(1, parseInt(params.get('per_page') || '50', 10) || 50))
        const sort = (params.get('sort') || 'newest').trim().toLowerCase()
        const search = (params.get('search') || '').trim().toLowerCase()
        const storeIdFilter = (params.get('store_id') || '').trim()

        const supabase = await createAdminClient()
        const [allDrafts, lookups] = await Promise.all([
            fetchAllVisibleDrafts(supabase, auth.ctx.scope),
            loadLookups(supabase, auth.ctx.scope),
        ])

        let filtered = allDrafts

        if (rawStatus !== 'all') {
            filtered = filtered.filter((d) => getConnectorStatus(d) === (rawStatus as ConnectorProductStatus))
        }

        if (storeIdFilter) {
            filtered = filtered.filter(
                (d) => Array.isArray(d.target_stores) && d.target_stores.includes(storeIdFilter)
            )
        }

        if (search) {
            filtered = filtered.filter((d) => {
                const rawName = String(d.raw_name || '').toLowerCase()
                const title = String(d.title || '').toLowerCase()
                const catPath = String(d.category_path || '').toLowerCase()
                return rawName.includes(search) || title.includes(search) || catPath.includes(search)
            })
        }

        filtered.sort((a, b) => {
            const ta = new Date(a.created_at || 0).getTime()
            const tb = new Date(b.created_at || 0).getTime()
            return sort === 'oldest' ? ta - tb : tb - ta
        })

        const total = filtered.length
        const startIdx = (page - 1) * perPage
        const pageItems = filtered
            .slice(startIdx, startIdx + perPage)
            .map((draft) => serializeProductListItem(draft, lookups))

        return connectorOk(pageItems, 200, {
            page,
            per_page: perPage,
            total,
        })
    } catch (err: any) {
        console.error('[ConnectorV1 GET /products] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to list products', 500)
    }
}

// POST /api/connector/v1/products — WhatsApp intake (photo + wholesale + supplier)
export async function POST(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const body = await req.json().catch(() => null)
        if (!body || typeof body !== 'object') {
            return connectorError('VALIDATION', 'Invalid JSON request body.', 422)
        }

        const supabase = await createAdminClient()
        const idempotencyKey = extractIdempotencyKey(req, body)
        const replay = await findGlobalIdempotentReplay(supabase, auth.ctx.userId, 'POST /products', idempotencyKey)
        if (replay) return replay

        const imageUrl = typeof body.image_url === 'string' ? body.image_url.trim() : ''
        if (!imageUrl) {
            return connectorError('VALIDATION', 'image_url is required to create a product.', 422, {
                reason: 'image_url_required',
            })
        }

        const wholesalePrice =
            body.wholesale_price !== undefined && body.wholesale_price !== null
                ? toNumberOrNull(body.wholesale_price)
                : null
        if (
            body.wholesale_price !== undefined &&
            body.wholesale_price !== null &&
            (wholesalePrice === null || wholesalePrice <= 0)
        ) {
            return connectorError('VALIDATION', 'wholesale_price must be a positive number in NPR.', 422, {
                reason: 'invalid_wholesale_price',
            })
        }

        const lookups = await loadLookups(supabase, auth.ctx.scope)

        // Resolve supplier strictly (do not silently create a wrong supplier)
        let resolvedSupplierId: string | null = null
        if (typeof body.supplier_id === 'string' && body.supplier_id.trim()) {
            const sup = lookups.suppliersById.get(body.supplier_id.trim())
            if (!sup) {
                return connectorError('VALIDATION', `Supplier ID "${body.supplier_id}" not found.`, 422, {
                    reason: 'supplier_not_found',
                })
            }
            resolvedSupplierId = sup.id
        } else if (typeof body.supplier_name === 'string' && body.supplier_name.trim()) {
            const matched = matchSupplierByNameOrAlias(lookups.allSuppliers, body.supplier_name)
            if (!matched) {
                return connectorError(
                    'VALIDATION',
                    `Supplier "${body.supplier_name.trim()}" not found. Query GET /suppliers?search=... to pick an existing supplier.`,
                    422,
                    { reason: 'supplier_not_found' }
                )
            }
            resolvedSupplierId = matched.id
        }

        // Resolve optional target stores (never auto-assign Cosmetic Shop when omitted)
        const resolvedStoreIds: string[] = []
        if (Array.isArray(body.store_ids) && body.store_ids.length > 0) {
            for (const sid of body.store_ids) {
                const store = lookups.storesById.get(String(sid).trim())
                if (!store) {
                    return connectorError('VALIDATION', `Store ID "${sid}" not found or not permitted.`, 422, {
                        reason: 'store_not_found',
                    })
                }
                if (!resolvedStoreIds.includes(store.id)) resolvedStoreIds.push(store.id)
            }
        } else if (Array.isArray(body.store_names) && body.store_names.length > 0) {
            for (const rawName of body.store_names) {
                const q = String(rawName || '').trim().toLowerCase()
                const store = lookups.allStores.find((s) => s.name.trim().toLowerCase() === q)
                if (!store) {
                    return connectorError('VALIDATION', `Store "${rawName}" not found or not permitted.`, 422, {
                        reason: 'store_not_found',
                    })
                }
                if (!resolvedStoreIds.includes(store.id)) resolvedStoreIds.push(store.id)
            }
        } else if (resolvedSupplierId) {
            // Optional per-supplier default store if explicitly configured and permitted
            const sup = lookups.suppliersById.get(resolvedSupplierId)
            if (sup?.default_store_id && lookups.storesById.has(sup.default_store_id)) {
                resolvedStoreIds.push(sup.default_store_id)
            }
        }

        if (resolvedStoreIds.length === 0 && auth.ctx.scope.restricted && auth.ctx.scope.allowedStoreIds.length === 1) {
            resolvedStoreIds.push(auth.ctx.scope.allowedStoreIds[0])
        }

        // Download and store original image permanently
        let ingestedImage
        try {
            const buf = await downloadImageBufferFromUrl(imageUrl)
            ingestedImage = await processAndStoreConnectorImage(supabase, buf, 'original')
        } catch (imgErr: any) {
            return connectorError(
                'VALIDATION',
                `Could not download or process image_url: ${imgErr?.message || 'Invalid image'}`,
                422,
                { reason: 'invalid_image_url' }
            )
        }

        const now = new Date()
        const titleHint = typeof body.title_hint === 'string' ? body.title_hint.trim() : ''
        const dateStamp = now.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
        const rawName = titleHint ? `[Image Only] ${titleHint}` : `[Image Only] ${dateStamp}`

        const imageMeta = toStoredImagesMeta([
            {
                id: ingestedImage.id,
                url: ingestedImage.url,
                is_main: true,
                role: 'original',
                width: ingestedImage.width,
                height: ingestedImage.height,
            },
        ])

        let attributes: Record<string, any> = {
            created_by: auth.ctx.userId,
            draft_type: 'image_only',
            brand: 'No Brand',
            stock: 100,
            _images_meta: imageMeta,
        }

        attributes = appendDraftActivity(attributes, {
            actor_id: auth.ctx.userId,
            actor_name: auth.ctx.userName,
            source: 'api',
            action: 'create_product',
            summary: `Created image_only draft via Connector API${titleHint ? ` (${titleHint})` : ''}`,
            changes: {
                wholesale_price: wholesalePrice,
                supplier_id: resolvedSupplierId,
                target_stores: resolvedStoreIds,
            },
        })

        const insertRow: Record<string, any> = {
            raw_name: rawName,
            title: null,
            titles_per_store: {},
            description: null,
            highlights: [],
            category_id: null,
            category_path: null,
            images: [ingestedImage.url],
            attributes,
            target_stores: resolvedStoreIds,
            price: null,
            special_price: null,
            weight: 0.2,
            pkg_length: 10,
            pkg_width: 10,
            pkg_height: 10,
            supplier_id: resolvedSupplierId,
            wholesale_price: wholesalePrice,
            status: 'draft',
            created_by: auth.ctx.userId,
            auto_ai_scheduled_at: null,
        }

        let { data: created, error } = await supabase
            .from('daraz_draft_listings')
            .insert(insertRow)
            .select('*')
            .single()

        if (error && (error.code === 'PGRST204' || error.message?.includes('created_by'))) {
            delete insertRow.created_by
            const retry = await supabase.from('daraz_draft_listings').insert(insertRow).select('*').single()
            created = retry.data
            error = retry.error
        }

        if (error || !created) {
            throw error || new Error('Failed to create product draft')
        }

        const pricing = await computeProductPricingAndProfit(supabase, created)
        const payloadData = serializeProductDetail(created, lookups, pricing)
        const responseBody = { success: true, data: payloadData }

        await saveGlobalIdempotentResponse(supabase, auth.ctx.userId, 'POST /products', idempotencyKey, 201, responseBody)

        return connectorOk(payloadData, 201)
    } catch (err: any) {
        console.error('[ConnectorV1 POST /products] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to create product', 500)
    }
}
