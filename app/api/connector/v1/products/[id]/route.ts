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
    CONNECTOR_INTERNAL_ATTR_KEYS,
    fetchVisibleDraftById,
    loadLookups,
    matchSupplierByNameOrAlias,
    serializeProductDetail,
    toNumberOrNull,
} from '@/lib/connector-v1/serializer'
import { getDarazLeafCategories, resolveDarazCategoryByPath } from '@/lib/daraz/category-service'
import { mergeTargetStoresForScope } from '@/lib/daraz/listing-access'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/products/{id}
export async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const { id } = await context.params
        const supabase = await createAdminClient()

        const [draft, lookups] = await Promise.all([
            fetchVisibleDraftById(supabase, auth.ctx.scope, id),
            loadLookups(supabase, auth.ctx.scope),
        ])

        if (!draft) {
            return connectorError('NOT_FOUND', `Product "${id}" not found.`, 404)
        }

        const pricing = await computeProductPricingAndProfit(supabase, draft)
        return connectorOk(serializeProductDetail(draft, lookups, pricing))
    } catch (err: any) {
        console.error('[ConnectorV1 GET /products/:id] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to load product', 500)
    }
}

// PATCH /api/connector/v1/products/{id}
export async function PATCH(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const { id } = await context.params
        const body = await req.json().catch(() => null)
        if (!body || typeof body !== 'object') {
            return connectorError('VALIDATION', 'Invalid JSON request body.', 422)
        }

        const supabase = await createAdminClient()
        const [existing, lookups] = await Promise.all([
            fetchVisibleDraftById(supabase, auth.ctx.scope, id),
            loadLookups(supabase, auth.ctx.scope),
        ])

        if (!existing) {
            return connectorError('NOT_FOUND', `Product "${id}" not found.`, 404)
        }

        const idempotencyKey = extractIdempotencyKey(req, body)
        const replay = findProductIdempotentReplay(existing, 'PATCH /products/:id', idempotencyKey)
        if (replay) return replay

        const updateCols: Record<string, any> = {}
        const mergedAttributes: Record<string, any> = {
            ...(existing.attributes && typeof existing.attributes === 'object' ? existing.attributes : {}),
        }
        const changedFields: string[] = []

        // 1. Title & raw_name
        if (body.raw_name !== undefined) {
            if (body.raw_name !== null && typeof body.raw_name !== 'string') {
                return connectorError('VALIDATION', 'raw_name must be a string.', 422)
            }
            const nextRaw = (body.raw_name || '').trim()
            if (nextRaw) {
                updateCols.raw_name = nextRaw
                changedFields.push('raw_name')
            }
        }

        if (body.title !== undefined) {
            if (body.title !== null && typeof body.title !== 'string') {
                return connectorError('VALIDATION', 'title must be a string or null.', 422)
            }
            const nextTitle = body.title === null ? null : body.title.trim()
            updateCols.title = nextTitle
            const nextTitlesPerStore: Record<string, string> = {
                ...(existing.titles_per_store && typeof existing.titles_per_store === 'object'
                    ? existing.titles_per_store
                    : {}),
            }
            if (nextTitle) {
                nextTitlesPerStore.__manual__ = nextTitle
                const storeIdsForTitle = Array.isArray(body.store_ids)
                    ? body.store_ids
                    : (Array.isArray(existing.target_stores) ? existing.target_stores : [])
                for (const sid of storeIdsForTitle) {
                    nextTitlesPerStore[sid] = nextTitle
                }
            }
            updateCols.titles_per_store = nextTitlesPerStore
            changedFields.push('title')
        }

        // 2. Description & Highlights
        if (body.description !== undefined) {
            if (body.description !== null && typeof body.description !== 'string') {
                return connectorError('VALIDATION', 'description must be a string or null.', 422)
            }
            updateCols.description = body.description
            changedFields.push('description')
        }

        if (body.highlights !== undefined) {
            if (body.highlights !== null && !Array.isArray(body.highlights)) {
                return connectorError('VALIDATION', 'highlights must be an array of strings.', 422)
            }
            updateCols.highlights = Array.isArray(body.highlights)
                ? body.highlights.map((h: any) => String(h || '').trim()).filter(Boolean)
                : []
            changedFields.push('highlights')
        }

        // 3. Category ID & Category Path (always keep category_id and category_path strictly in sync!)
        if (body.category_id !== undefined) {
            if (body.category_id === null || body.category_id === '') {
                updateCols.category_id = null
                updateCols.category_path =
                    body.category_path !== undefined && body.category_path !== null
                        ? String(body.category_path).trim() || null
                        : null
                changedFields.push('category_id')
            } else {
                const catId = Number(body.category_id)
                if (!Number.isInteger(catId) || catId <= 0) {
                    return connectorError('VALIDATION', 'category_id must be a positive integer.', 422)
                }
                const leaves = await getDarazLeafCategories().catch(() => [])
                if (leaves.length > 0) {
                    const matchedCat = leaves.find((c) => c.id === catId)
                    if (!matchedCat) {
                        return connectorError(
                            'VALIDATION',
                            `category_id ${catId} does not exist as a leaf category in the Daraz category tree.`,
                            422,
                            { reason: 'invalid_category_id' }
                        )
                    }
                    updateCols.category_id = matchedCat.id
                    updateCols.category_path = matchedCat.path
                    changedFields.push('category_id', 'category_path')
                } else {
                    updateCols.category_id = catId
                    if (body.category_path !== undefined) {
                        updateCols.category_path = body.category_path ? String(body.category_path).trim() : null
                        changedFields.push('category_path')
                    }
                    changedFields.push('category_id')
                }
            }
        } else if (body.category_path !== undefined) {
            if (body.category_path !== null && typeof body.category_path !== 'string') {
                return connectorError('VALIDATION', 'category_path must be a string or null.', 422)
            }
            const trimmedPath = body.category_path ? body.category_path.trim() : ''
            if (!trimmedPath) {
                updateCols.category_id = null
                updateCols.category_path = null
                changedFields.push('category_id', 'category_path')
            } else {
                // Auto-resolve the matching Daraz leaf category_id from category_path so stale category_id never persists
                const resolved = await resolveDarazCategoryByPath(trimmedPath)
                if (resolved.matched) {
                    updateCols.category_id = resolved.matched.id
                    updateCols.category_path = resolved.matched.path
                    changedFields.push('category_id', 'category_path')
                } else if (resolved.treeLoaded) {
                    return connectorError(
                        'VALIDATION',
                        `Could not match category_path "${trimmedPath}" to an exact Daraz leaf category_id. Pass category_id directly or query GET /categories?search=...`,
                        422,
                        {
                            reason: 'category_not_found',
                            suggestions: resolved.suggestions.slice(0, 5).map((s) => ({
                                id: s.id,
                                name: s.name,
                                path: s.path,
                            })),
                        }
                    )
                } else {
                    // Daraz category tree temporarily unreachable — save path and clear stale old category_id if path changed
                    updateCols.category_path = trimmedPath
                    if ((existing.category_path || '').trim().toLowerCase() !== trimmedPath.toLowerCase()) {
                        updateCols.category_id = null
                        changedFields.push('category_id')
                    }
                    changedFields.push('category_path')
                }
            }
        }

        // 4. Attributes & attribute deletion
        if (body.brand !== undefined) {
            if (body.brand === null || String(body.brand).trim() === '') {
                delete mergedAttributes.brand
            } else {
                mergedAttributes.brand = String(body.brand).trim()
            }
            changedFields.push('brand')
        }

        if (body.attributes !== undefined) {
            if (body.attributes === null || typeof body.attributes !== 'object' || Array.isArray(body.attributes)) {
                return connectorError('VALIDATION', 'attributes must be a JSON object.', 422)
            }
            for (const [k, v] of Object.entries(body.attributes)) {
                const key = k.trim()
                if (!key || key.startsWith('_') || CONNECTOR_INTERNAL_ATTR_KEYS.has(key)) continue
                if (v === null || v === undefined || String(v).trim() === '') {
                    delete mergedAttributes[key]
                } else {
                    mergedAttributes[key] = String(v).trim()
                }
            }
            changedFields.push('attributes')
        }

        const keysToDelete: string[] = [
            ...(Array.isArray(body.delete_attribute_ids) ? body.delete_attribute_ids : []),
            ...(Array.isArray(body.deleted_attribute_keys) ? body.deleted_attribute_keys : []),
        ]
        if (keysToDelete.length > 0) {
            for (const delKey of keysToDelete) {
                const cleanKey = String(delKey || '').trim()
                if (!cleanKey || cleanKey.startsWith('_') || CONNECTOR_INTERNAL_ATTR_KEYS.has(cleanKey)) continue
                delete mergedAttributes[cleanKey]
            }
            changedFields.push('delete_attribute_ids')
        }

        // 5. Prices (all numbers in NPR)
        const parseMoneyField = (fieldName: string, rawVal: unknown): { ok: true; val: number | null } | { ok: false; err: string } => {
            if (rawVal === null || rawVal === '') return { ok: true, val: null }
            if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal < 0) {
                return { ok: false, err: `${fieldName} must be a non-negative number in NPR (or null).` }
            }
            return { ok: true, val: rawVal }
        }

        if (body.sales_price !== undefined) {
            const parsed = parseMoneyField('sales_price', body.sales_price)
            if (!parsed.ok) return connectorError('VALIDATION', parsed.err, 422)
            updateCols.special_price = parsed.val
            if (parsed.val !== null && body.listed_price === undefined) {
                const existingListed = toNumberOrNull(existing.price)
                if (!existingListed || existingListed < parsed.val) {
                    updateCols.price = Math.round(parsed.val * 1.25)
                }
            }
            changedFields.push('sales_price')
        }

        if (body.listed_price !== undefined) {
            const parsed = parseMoneyField('listed_price', body.listed_price)
            if (!parsed.ok) return connectorError('VALIDATION', parsed.err, 422)
            updateCols.price = parsed.val
            changedFields.push('listed_price')
        }

        if (body.campaign_price !== undefined) {
            const parsed = parseMoneyField('campaign_price', body.campaign_price)
            if (!parsed.ok) return connectorError('VALIDATION', parsed.err, 422)
            mergedAttributes.campaign_price = parsed.val
            changedFields.push('campaign_price')
        }

        if (body.m_campaign_price !== undefined) {
            const parsed = parseMoneyField('m_campaign_price', body.m_campaign_price)
            if (!parsed.ok) return connectorError('VALIDATION', parsed.err, 422)
            mergedAttributes.mega_campaign_price = parsed.val
            changedFields.push('m_campaign_price')
        }

        if (body.wholesale_price !== undefined) {
            const parsed = parseMoneyField('wholesale_price', body.wholesale_price)
            if (!parsed.ok) return connectorError('VALIDATION', parsed.err, 422)
            updateCols.wholesale_price = parsed.val
            changedFields.push('wholesale_price')
        }

        // 6. Supplier
        if (body.supplier_id !== undefined) {
            if (body.supplier_id === null || body.supplier_id === '') {
                updateCols.supplier_id = null
            } else {
                const sup = lookups.suppliersById.get(String(body.supplier_id).trim())
                if (!sup) {
                    return connectorError('VALIDATION', `Supplier ID "${body.supplier_id}" not found.`, 422, {
                        reason: 'supplier_not_found',
                    })
                }
                updateCols.supplier_id = sup.id
            }
            changedFields.push('supplier_id')
        } else if (body.supplier_name !== undefined) {
            if (body.supplier_name === null || String(body.supplier_name).trim() === '') {
                updateCols.supplier_id = null
            } else {
                const matched = matchSupplierByNameOrAlias(lookups.allSuppliers, String(body.supplier_name))
                if (!matched) {
                    return connectorError('VALIDATION', `Supplier "${body.supplier_name}" not found.`, 422, {
                        reason: 'supplier_not_found',
                    })
                }
                updateCols.supplier_id = matched.id
            }
            changedFields.push('supplier_id')
        }

        // 7. Stores
        if (body.store_ids !== undefined || body.store_names !== undefined) {
            let nextStoreIds: string[] = []
            if (Array.isArray(body.store_ids)) {
                for (const sid of body.store_ids) {
                    const cleanSid = String(sid).trim()
                    if (!lookups.storesById.has(cleanSid)) {
                        return connectorError('VALIDATION', `Store ID "${cleanSid}" not found or not permitted.`, 422, {
                            reason: 'store_not_found',
                        })
                    }
                    if (!nextStoreIds.includes(cleanSid)) nextStoreIds.push(cleanSid)
                }
            } else if (Array.isArray(body.store_names)) {
                for (const sName of body.store_names) {
                    const q = String(sName || '').trim().toLowerCase()
                    const found = lookups.allStores.find((s) => s.name.trim().toLowerCase() === q)
                    if (!found) {
                        return connectorError('VALIDATION', `Store "${sName}" not found or not permitted.`, 422, {
                            reason: 'store_not_found',
                        })
                    }
                    if (!nextStoreIds.includes(found.id)) nextStoreIds.push(found.id)
                }
            } else if (body.store_ids !== null && body.store_names !== null) {
                return connectorError('VALIDATION', 'store_ids / store_names must be an array.', 422)
            }

            if (auth.ctx.scope.restricted) {
                nextStoreIds = mergeTargetStoresForScope(auth.ctx.scope, existing.target_stores, nextStoreIds)
            }
            updateCols.target_stores = nextStoreIds
            changedFields.push('store_ids')
        }

        // 8. Stock, Weight, Dimensions
        if (body.stock !== undefined) {
            if (body.stock === null) {
                delete mergedAttributes.stock
            } else if (typeof body.stock !== 'number' || !Number.isFinite(body.stock) || body.stock < 0) {
                return connectorError('VALIDATION', 'stock must be a non-negative number or null.', 422)
            } else {
                mergedAttributes.stock = Math.floor(body.stock)
            }
            changedFields.push('stock')
        }

        if (body.weight_kg !== undefined) {
            if (body.weight_kg === null) {
                updateCols.weight = null
            } else if (typeof body.weight_kg !== 'number' || !Number.isFinite(body.weight_kg) || body.weight_kg < 0) {
                return connectorError('VALIDATION', 'weight_kg must be a non-negative number or null.', 422)
            } else {
                updateCols.weight = body.weight_kg
            }
            changedFields.push('weight_kg')
        }

        if (body.dimensions_cm !== undefined) {
            if (body.dimensions_cm === null) {
                updateCols.pkg_length = null
                updateCols.pkg_width = null
                updateCols.pkg_height = null
            } else if (typeof body.dimensions_cm === 'object' && !Array.isArray(body.dimensions_cm)) {
                const { length, width, height } = body.dimensions_cm
                if (length !== undefined) updateCols.pkg_length = toNumberOrNull(length)
                if (width !== undefined) updateCols.pkg_width = toNumberOrNull(width)
                if (height !== undefined) updateCols.pkg_height = toNumberOrNull(height)
            } else {
                return connectorError('VALIDATION', 'dimensions_cm must be an object { length, width, height } or null.', 422)
            }
            changedFields.push('dimensions_cm')
        }

        // Recompute draft_type & status
        const nextTitle = updateCols.title !== undefined ? updateCols.title : existing.title
        const nextDesc = updateCols.description !== undefined ? updateCols.description : existing.description
        const nextHighlights = updateCols.highlights !== undefined ? updateCols.highlights : existing.highlights
        const nextCatId = updateCols.category_id !== undefined ? updateCols.category_id : existing.category_id
        const nextRawName = updateCols.raw_name !== undefined ? updateCols.raw_name : existing.raw_name

        const nextDraftType = computeDraftTypeForDb({
            status: existing.status,
            raw_name: nextRawName,
            images: existing.images,
            product_link: mergedAttributes.product_link || null,
            title: nextTitle,
            description: nextDesc,
            highlights: nextHighlights,
            category_id: nextCatId,
        })
        mergedAttributes.draft_type = nextDraftType

        if (nextDraftType === 'ready' && existing.status === 'draft') {
            updateCols.status = 'generated'
        }

        // Append activity log
        const attrsWithActivity = appendDraftActivity(mergedAttributes, {
            actor_id: auth.ctx.userId,
            actor_name: auth.ctx.userName,
            source: 'api',
            action: 'update_product',
            summary:
                changedFields.length > 0
                    ? `Updated ${Array.from(new Set(changedFields)).join(', ')}`
                    : 'No-op update via Connector API',
            changes: { fields: Array.from(new Set(changedFields)) },
        })

        // Preview final draft so we can persist compact idempotent response in same update
        const previewDraft = {
            ...existing,
            ...updateCols,
            attributes: attrsWithActivity,
            updated_at: new Date().toISOString(),
        }
        const pricing = await computeProductPricingAndProfit(supabase, previewDraft)
        const payloadData = serializeProductDetail(previewDraft, lookups, pricing)
        const responseBody = { success: true, data: payloadData }

        const finalAttrs = recordProductIdempotentResponse(
            attrsWithActivity,
            'PATCH /products/:id',
            idempotencyKey,
            200,
            responseBody
        )

        const { data: updated, error } = await supabase
            .from('daraz_draft_listings')
            .update({
                ...updateCols,
                attributes: finalAttrs,
                updated_at: previewDraft.updated_at,
            })
            .eq('id', id)
            .select('*')
            .single()

        if (error || !updated) {
            throw error || new Error('Failed to save product update')
        }

        return connectorOk(serializeProductDetail(updated, lookups, pricing))
    } catch (err: any) {
        console.error('[ConnectorV1 PATCH /products/:id] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to update product', 500)
    }
}
