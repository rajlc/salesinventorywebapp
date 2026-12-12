import { computeContentScore } from '@/lib/daraz/listings'

export interface PushedStoreSku {
    storeId: string
    sellerAccount: string
    sellerSku: string
    itemId?: string | number | null
    skuId?: string | number | null
    title?: string | null
    description?: string | null
    highlights?: string | null
    images?: string[]
    price?: number | null
    specialPrice?: number | null
    primaryCategoryId?: string | number | null
    categoryPath?: string | null
    pushedBy?: string | null
}

export interface LinkedSkuOutcome {
    storeId: string
    sellerAccount: string
    sellerSku: string
    linkedProductId: string
    linkedProductCode?: string | number | null
    linkedSlot: number
    createdCombo: boolean
    reusedOverflowCombo: boolean
}

function findEmptySlot(prod: any): number | null {
    for (let i = 1; i <= 4; i++) {
        if (!prod[`seller_sku${i}`] || !String(prod[`seller_sku${i}`]).trim()) {
            return i
        }
    }
    return null
}

function findMatchingSkuSlot(prod: any, sku: string): number | null {
    const norm = sku.trim().toLowerCase()
    for (let i = 1; i <= 4; i++) {
        if (String(prod[`seller_sku${i}`] || '').trim().toLowerCase() === norm) {
            return i
        }
    }
    return null
}

/**
 * Links newly pushed Daraz Seller SKU(s) to an existing Inventory product:
 *  1) Uses the next empty slot (seller_sku1..4) on the existing product (supports same-account extra SKUs too).
 *  2) If all 4 slots are full:
 *     - Reuses an existing overflow Combo product with the same name & component(s) if it has an empty slot.
 *     - Otherwise creates a new Combo product (same product_name & image) with product_combos pointing to:
 *       - the source product itself (quantity = 1) when source is a Single product, OR
 *       - the source product's underlying product_combos component(s) when source is already a Combo/Variation
 *         (so Stock Ledger's 1-level auto-adjust still deducts stock accurately from the base Single product).
 *  3) Immediately upserts the new row(s) into `daraz_listings` so they appear in Daraz Products right away.
 */
export async function linkPushedSkusToExistingInventory(
    supabase: any,
    sourceProductId: string,
    pushes: PushedStoreSku[]
): Promise<LinkedSkuOutcome[]> {
    const outcomes: LinkedSkuOutcome[] = []
    if (!sourceProductId || pushes.length === 0) return outcomes

    const { data: baseProd, error: baseErr } = await supabase
        .from('products')
        .select('*')
        .eq('id', sourceProductId)
        .eq('is_deleted', false)
        .maybeSingle()

    if (baseErr || !baseProd) {
        console.warn('[InventoryLinker] Base product not found:', sourceProductId, baseErr?.message)
        return outcomes
    }

    // Determine the 1-level underlying single component(s) for any overflow Combo
    let comboComponents: Array<{ child_product_id: string; quantity: number }> = [
        { child_product_id: String(baseProd.id), quantity: 1 }
    ]
    if (baseProd.product_type === 'combo') {
        const { data: existingComponents } = await supabase
            .from('product_combos')
            .select('child_product_id, quantity')
            .eq('parent_product_id', baseProd.id)
        if (existingComponents && existingComponents.length > 0) {
            comboComponents = existingComponents.map((c: any) => ({
                child_product_id: String(c.child_product_id),
                quantity: Number(c.quantity) || 1
            }))
        }
    }

    const componentSig = (rows: Array<{ child_product_id: string; quantity: number }>) =>
        rows
            .map(r => `${r.child_product_id}:${r.quantity}`)
            .sort()
            .join('|')
    const wantedSig = componentSig(comboComponents)

    // Preload any existing overflow combo products with the same name so we reuse their free slots before creating another
    const overflowCombos: any[] = []
    const { data: sameNameCombos } = await supabase
        .from('products')
        .select('*, product_combos!product_combos_parent_product_id_fkey(child_product_id, quantity)')
        .eq('product_name', baseProd.product_name)
        .eq('product_type', 'combo')
        .eq('is_deleted', false)
        .neq('id', baseProd.id)
        .order('created_at', { ascending: true })

    for (const c of sameNameCombos || []) {
        const cRows = Array.isArray(c.product_combos) ? c.product_combos : []
        if (cRows.length > 0 && componentSig(cRows) === wantedSig) {
            overflowCombos.push(c)
        }
    }

    const now = new Date().toISOString()

    for (const push of pushes) {
        const sku = (push.sellerSku || '').trim()
        if (!sku) continue

        let linkedProd: any = null
        let linkedSlot: number | null = null
        let createdCombo = false
        let reusedOverflowCombo = false

        // 1. Already present on baseProd?
        const existingSlot = findMatchingSkuSlot(baseProd, sku)
        if (existingSlot) {
            linkedProd = baseProd
            linkedSlot = existingSlot
        } else {
            // 2. Empty slot on baseProd?
            const freeSlot = findEmptySlot(baseProd)
            if (freeSlot) {
                const { error: upErr } = await supabase
                    .from('products')
                    .update({
                        [`seller_sku${freeSlot}`]: sku,
                        [`seller_account${freeSlot}`]: push.sellerAccount,
                        is_new_pushed: true,
                        pushed_at: now,
                        updated_at: now
                    })
                    .eq('id', baseProd.id)
                if (!upErr) {
                    baseProd[`seller_sku${freeSlot}`] = sku
                    baseProd[`seller_account${freeSlot}`] = push.sellerAccount
                    linkedProd = baseProd
                    linkedSlot = freeSlot
                } else {
                    console.error('[InventoryLinker] Failed to fill base product slot:', upErr.message)
                }
            }
        }

        // 3. Base product 4/4 full -> try existing overflow combo with a free slot
        if (!linkedProd) {
            for (const ov of overflowCombos) {
                const ovFree = findEmptySlot(ov)
                if (ovFree) {
                    const { error: upErr } = await supabase
                        .from('products')
                        .update({
                            [`seller_sku${ovFree}`]: sku,
                            [`seller_account${ovFree}`]: push.sellerAccount,
                            is_new_pushed: true,
                            pushed_at: now,
                            updated_at: now
                        })
                        .eq('id', ov.id)
                    if (!upErr) {
                        ov[`seller_sku${ovFree}`] = sku
                        ov[`seller_account${ovFree}`] = push.sellerAccount
                        linkedProd = ov
                        linkedSlot = ovFree
                        reusedOverflowCombo = true
                        break
                    }
                }
            }
        }

        // 4. Create a new overflow Combo product linked via product_combos
        if (!linkedProd) {
            const { data: newCombo, error: insErr } = await supabase
                .from('products')
                .insert({
                    product_name: baseProd.product_name,
                    image_url: baseProd.image_url || push.images?.[0] || null,
                    product_type: 'combo',
                    status: 'Active',
                    seller_sku1: sku,
                    seller_account1: push.sellerAccount,
                    import_flag: false,
                    is_deleted: false,
                    approval_status: 'Pending',
                    marketplace_sync_status: 'Done',
                    website_sync_status: 'Pending',
                    product_title: push.title || baseProd.product_title || baseProd.product_name,
                    description: push.description || baseProd.description || '',
                    highlights: push.highlights || baseProd.highlights || '',
                    category_name: baseProd.category_name || null,
                    website_category: baseProd.website_category || null,
                    marketplace_category: baseProd.marketplace_category || null,
                    regular_price: push.price ?? baseProd.regular_price ?? 0,
                    special_price: push.specialPrice ?? baseProd.special_price ?? null,
                    is_new_pushed: true,
                    pushed_at: now
                })
                .select('*')
                .single()

            if (insErr || !newCombo) {
                console.error('[InventoryLinker] Failed to create overflow combo:', insErr?.message)
                continue
            }

            const comboInserts = comboComponents.map(c => ({
                parent_product_id: newCombo.id,
                child_product_id: c.child_product_id,
                quantity: c.quantity
            }))
            const { error: comboErr } = await supabase.from('product_combos').insert(comboInserts)
            if (comboErr) {
                console.error('[InventoryLinker] Failed to insert product_combos, rolling back:', comboErr.message)
                await supabase.from('products').delete().eq('id', newCombo.id)
                continue
            }

            overflowCombos.push(newCombo)
            linkedProd = newCombo
            linkedSlot = 1
            createdCombo = true
        }

        if (linkedProd && linkedSlot) {
            outcomes.push({
                storeId: push.storeId,
                sellerAccount: push.sellerAccount,
                sellerSku: sku,
                linkedProductId: String(linkedProd.id),
                linkedProductCode: linkedProd.product_id ?? null,
                linkedSlot,
                createdCombo,
                reusedOverflowCombo
            })

            // Immediately register the new listing in daraz_listings so Daraz Products shows it right away
            const images = Array.isArray(push.images) ? push.images : []
            const score = computeContentScore({
                imagesCount: images.length,
                highlights: push.highlights || '',
                description: push.description || ''
            })
            try {
                await supabase.from('daraz_listings').upsert({
                    product_id: String(linkedProd.id),
                    slot: linkedSlot,
                    store_id: push.storeId,
                    seller_account: push.sellerAccount,
                    seller_sku: sku,
                    daraz_item_id: push.itemId ? String(push.itemId) : null,
                    daraz_sku_id: push.skuId ? String(push.skuId) : null,
                    title: push.title || baseProd.product_name,
                    description: push.description || '',
                    highlights: push.highlights || '',
                    status: 'Active',
                    images,
                    price: push.price ?? null,
                    special_price: push.specialPrice ?? null,
                    primary_category_id: push.primaryCategoryId ? String(push.primaryCategoryId) : null,
                    category_path: push.categoryPath || null,
                    last_synced_at: now,
                    last_pushed_at: now,
                    last_pushed_by: push.pushedBy || null,
                    removed_from_daraz: false,
                    shared_item: false,
                    shared_with: [],
                    content_score: score.status,
                    content_missing: score.missing,
                    updated_at: now
                }, { onConflict: 'product_id,slot' })
            } catch (e: any) {
                console.warn('[InventoryLinker] daraz_listings upsert warning:', e.message)
            }
        }
    }

    return outcomes
}

/** Counts used Seller SKU slots (1-4) on a products row. */
export function countInventorySlots(prod: any): { used: number; free: number; full: boolean } {
    let used = 0
    for (let i = 1; i <= 4; i++) {
        if (prod?.[`seller_sku${i}`] && String(prod[`seller_sku${i}`]).trim()) used++
    }
    return { used, free: 4 - used, full: used >= 4 }
}
