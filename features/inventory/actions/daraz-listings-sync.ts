'use server'

import { createAdminClient } from '@/lib/supabase/server'
import { signRequest } from '@/features/sales/actions/daraz-sync-order'
import { getRequestListingScope } from '@/lib/daraz/listing-access'
import { computeContentScore, normSku, normAccount } from '@/lib/daraz/listings'
import axios from 'axios'
import { revalidatePath } from 'next/cache'

export interface DarazListingsSyncStoreResult {
    storeId: string
    sellerAccount: string
    fetched: number
    matched: number
    unmatched: number
    removed: number
    error?: string
}

export interface DarazListingsSyncResult {
    success: boolean
    message: string
    totalMatched: number
    totalUnmatched: number
    totalRemoved: number
    stores: DarazListingsSyncStoreResult[]
}

type InventorySlot = { productId: string; slot: number; sku: string; account: string }

async function loadInventorySlots(supabase: any): Promise<{ byKey: Map<string, InventorySlot>; all: InventorySlot[] }> {
    const all: InventorySlot[] = []
    const pageSize = 1000
    for (let from = 0; ; from += pageSize) {
        const { data, error } = await supabase
            .from('products')
            .select('id, seller_sku1, seller_sku2, seller_sku3, seller_sku4, seller_account1, seller_account2, seller_account3, seller_account4')
            .eq('is_deleted', false)
            .order('id', { ascending: true })
            .range(from, from + pageSize - 1)
        if (error) throw new Error(`Failed to load inventory: ${error.message}`)
        for (const p of data || []) {
            for (let n = 1; n <= 4; n++) {
                const sku = (p[`seller_sku${n}`] || '').trim()
                if (!sku) continue
                all.push({ productId: String(p.id), slot: n, sku, account: (p[`seller_account${n}`] || '').trim() })
            }
        }
        if (!data || data.length < pageSize) break
    }
    const byKey = new Map<string, InventorySlot>()
    for (const s of all) {
        byKey.set(`${normAccount(s.account)}|${normSku(s.sku)}`, s)
    }
    return { byKey, all }
}

/**
 * Syncs Daraz listings (title, description, highlights, status, images, price, URL) into `daraz_listings`.
 *
 *  - NEVER inserts into `products` (no auto-add to Inventory).
 *  - One listing per inventory (product x seller SKU slot x seller account).
 *  - Daraz SKUs that are not in Inventory are stored in `daraz_unmatched_skus`.
 *  - Stock is NOT synced. Local drafts are never overwritten.
 */
export async function syncDarazListingsAction(opts?: { storeId?: string; skipAuthCheck?: boolean }): Promise<DarazListingsSyncResult> {
    let scope = { restricted: false, allowedStoreIds: [] as string[], userId: '__cron__' as string | null, canEdit: true }
    if (!opts?.skipAuthCheck) {
        const reqScope = await getRequestListingScope()
        if (!reqScope.userId) throw new Error('Not authenticated')
        if (!reqScope.canEdit) throw new Error('You have view-only access to Daraz Listing')
        scope = reqScope
    }

    const appKey = process.env.NEXT_PUBLIC_DARAZ_APP_KEY?.trim()
    const appSecret = process.env.DARAZ_APP_SECRET?.trim()
    const apiUrl = process.env.DARAZ_API_URL?.trim() || 'https://api.daraz.com.np/rest'
    if (!appKey || !appSecret) throw new Error('Daraz API configuration missing')

    const supabase = await createAdminClient()

    let storeQuery = supabase.from('online_stores').select('id, seller_account').eq('is_active', true)
    if (opts?.storeId) storeQuery = storeQuery.eq('id', opts.storeId)
    const { data: allStores, error: storesError } = await storeQuery
    if (storesError) throw new Error(`Failed to fetch stores: ${storesError.message}`)

    let stores = allStores || []
    if (scope.restricted) {
        const allowed = new Set(scope.allowedStoreIds)
        stores = stores.filter((s: any) => allowed.has(s.id))
    }
    if (stores.length === 0) {
        return { success: true, message: 'No active stores found to sync.', totalMatched: 0, totalUnmatched: 0, totalRemoved: 0, stores: [] }
    }

    const { byKey, all: inventorySlots } = await loadInventorySlots(supabase)
    const wildcardKey = (sku: string) => `|${normSku(sku)}`
    // Slots with no seller account match any store by SKU
    const resolveSlot = (account: string, sku: string): InventorySlot | undefined =>
        byKey.get(`${normAccount(account)}|${normSku(sku)}`) || byKey.get(wildcardKey(sku))

    const results: DarazListingsSyncStoreResult[] = []
    const nowIso = new Date().toISOString()
    const categoryPathMap = new Map<string, string>()

    for (const store of stores) {
        const storeResult: DarazListingsSyncStoreResult = {
            storeId: store.id, sellerAccount: store.seller_account, fetched: 0, matched: 0, unmatched: 0, removed: 0
        }
        results.push(storeResult)

        const { data: tokenData } = await supabase
            .from('daraz_api_tokens')
            .select('access_token')
            .eq('store_id', store.id)
            .eq('app_type', 'order')
            .maybeSingle()

        if (!tokenData?.access_token) {
            storeResult.error = 'No Daraz token (reconnect this store)'
            continue
        }

        // Fetch Daraz category tree once per sync so we can store category_path alongside primary_category_id
        if (categoryPathMap.size === 0) {
            try {
                const catParams: Record<string, any> = {
                    app_key: appKey,
                    access_token: tokenData.access_token,
                    timestamp: Date.now().toString(),
                    sign_method: 'sha256'
                }
                catParams.sign = signRequest('/category/tree/get', catParams, appSecret)
                const catRes = await axios.get(`${apiUrl}/category/tree/get`, { params: catParams })
                if (catRes.data?.code === '0' || catRes.data?.code === 0) {
                    const walk = (list: any[], parentPath = '') => {
                        for (const c of list || []) {
                            const fullPath = parentPath ? `${parentPath} > ${c.name}` : (c.name || '')
                            if (c.category_id && fullPath) categoryPathMap.set(String(c.category_id), fullPath)
                            if (c.children?.length) walk(c.children, fullPath)
                        }
                    }
                    walk(catRes.data?.data || [])
                }
            } catch (catErr: any) {
                console.warn('[DarazListingsSync] Category tree fetch warning:', catErr.message)
            }
        }

        const matchedRows = new Map<string, any>()       // key product_id|slot
        const unmatchedRows = new Map<string, any>()     // key sku
        let fetchComplete = false

        try {
            const limit = 50
            for (let pageIndex = 0; pageIndex < 200; pageIndex++) {
                const params: Record<string, any> = {
                    app_key: appKey,
                    access_token: tokenData.access_token,
                    timestamp: Date.now().toString(),
                    sign_method: 'sha256',
                    filter: 'all',
                    limit,
                    offset: pageIndex * limit
                }
                params.sign = signRequest('/products/get', params, appSecret)
                const response = await axios.get(`${apiUrl}/products/get`, { params })

                if (response.data?.code !== '0' && response.data?.code !== 0) {
                    throw new Error(response.data?.message || response.data?.msg || 'Daraz API error')
                }

                const products: any[] = response.data?.data?.products || []
                if (products.length === 0) { fetchComplete = true; break }
                storeResult.fetched += products.length

                for (const item of products) {
                    const skus: any[] = item.skus || []
                    const itemSkuNames = skus.map(s => (s.SellerSku || '').trim()).filter(Boolean)
                    const isShared = itemSkuNames.length > 1
                    const itemTitle = item.attributes?.name_en || item.attributes?.name || null
                    const description = item.attributes?.description_en || item.attributes?.description || null
                    const highlights = item.attributes?.short_description_en || item.attributes?.short_description || null
                    const primaryCategoryId = item.primary_category ? String(item.primary_category) : null
                    const categoryPath = primaryCategoryId ? (categoryPathMap.get(primaryCategoryId) || null) : null
                    const updatedMs = item.updated_time ? parseInt(item.updated_time) : NaN

                    for (const sku of skus) {
                        const sellerSku = (sku.SellerSku || '').trim()
                        if (!sellerSku) continue
                        const images: string[] = (sku.Images && sku.Images.length > 0) ? sku.Images : (item.images || [])
                        const slot = resolveSlot(store.seller_account, sellerSku)

                        if (!slot) {
                            unmatchedRows.set(normSku(sellerSku), {
                                store_id: store.id,
                                seller_account: store.seller_account,
                                seller_sku: sellerSku,
                                daraz_item_id: item.item_id ? String(item.item_id) : null,
                                title: itemTitle,
                                status: item.status || null,
                                image_url: images[0] || null,
                                last_seen_at: nowIso
                            })
                            continue
                        }

                        const score = computeContentScore({ imagesCount: images.length, highlights, description })
                        matchedRows.set(`${slot.productId}|${slot.slot}`, {
                            product_id: slot.productId,
                            slot: slot.slot,
                            store_id: store.id,
                            seller_account: store.seller_account,
                            seller_sku: sellerSku,
                            daraz_item_id: item.item_id ? String(item.item_id) : null,
                            daraz_sku_id: sku.SkuId ? String(sku.SkuId) : null,
                            title: itemTitle,
                            description,
                            highlights,
                            status: item.status || null,
                            images,
                            price: sku.price ? parseFloat(sku.price) : null,
                            special_price: sku.special_price ? parseFloat(sku.special_price) : null,
                            primary_category_id: primaryCategoryId,
                            category_path: categoryPath,
                            daraz_url: sku.Url || null,
                            daraz_updated_time: Number.isFinite(updatedMs) ? new Date(updatedMs).toISOString() : null,
                            last_synced_at: nowIso,
                            removed_from_daraz: false,
                            shared_item: isShared,
                            shared_with: itemSkuNames.filter(n => normSku(n) !== normSku(sellerSku)),
                            content_score: score.status,
                            content_missing: score.missing,
                            updated_at: nowIso
                        })
                    }
                }

                if (products.length < limit) { fetchComplete = true; break }
            }
        } catch (err: any) {
            storeResult.error = err.message || 'Request failed'
            console.error(`[DarazListingsSync] ${store.seller_account}:`, err.message)
        }

        // Persist whatever we collected (batched upserts)
        const chunk = <T,>(arr: T[], n: number) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n))

        for (const part of chunk([...matchedRows.values()], 200)) {
            const { error } = await supabase.from('daraz_listings').upsert(part, { onConflict: 'product_id,slot' })
            if (error) {
                storeResult.error = `Save failed: ${error.message}`
                console.error('[DarazListingsSync] upsert error:', error.message)
            }
        }
        storeResult.matched = matchedRows.size

        for (const part of chunk([...unmatchedRows.values()], 200)) {
            const { error } = await supabase.from('daraz_unmatched_skus').upsert(part, { onConflict: 'store_id,seller_sku' })
            if (error) console.error('[DarazListingsSync] unmatched upsert error:', error.message)
        }
        storeResult.unmatched = unmatchedRows.size

        // Only clean up when we saw the COMPLETE store catalogue
        if (fetchComplete && !storeResult.error) {
            await supabase.from('daraz_unmatched_skus').delete().eq('store_id', store.id).lt('last_seen_at', nowIso)

            const { data: existing } = await supabase
                .from('daraz_listings')
                .select('id, product_id, slot')
                .eq('store_id', store.id)
                .eq('removed_from_daraz', false)
            const goneIds = (existing || [])
                .filter((r: any) => !matchedRows.has(`${r.product_id}|${r.slot}`))
                .map((r: any) => r.id)
            for (const part of chunk(goneIds, 200)) {
                await supabase.from('daraz_listings').update({ removed_from_daraz: true, updated_at: nowIso }).in('id', part)
            }
            storeResult.removed = goneIds.length
        }
    }

    // Inventory changed (SKU/account removed or re-assigned) -> drop listing rows that no longer map to an inventory slot
    try {
        const valid = new Set(inventorySlots.map(s => `${s.productId}|${s.slot}`))
        const { data: allListings } = await supabase.from('daraz_listings').select('id, product_id, slot, has_draft')
        const stale = (allListings || [])
            .filter((r: any) => !valid.has(`${r.product_id}|${r.slot}`) && !r.has_draft)
            .map((r: any) => r.id)
        for (let i = 0; i < stale.length; i += 200) {
            await supabase.from('daraz_listings').delete().in('id', stale.slice(i, i + 200))
        }
    } catch (e: any) {
        console.warn('[DarazListingsSync] stale cleanup warning:', e.message)
    }

    revalidatePath('/dashboard/inventory/daraz-product-management')

    const totalMatched = results.reduce((a, r) => a + r.matched, 0)
    const totalUnmatched = results.reduce((a, r) => a + r.unmatched, 0)
    const totalRemoved = results.reduce((a, r) => a + r.removed, 0)
    const failed = results.filter(r => r.error)

    let message = `Synced ${totalMatched} listings across ${results.length - failed.length}/${results.length} store(s). ${totalUnmatched} Daraz SKU(s) not in Inventory (see Unmatched).`
    if (totalRemoved > 0) message += ` ${totalRemoved} removed from Daraz.`
    if (failed.length > 0) message += ` Issues: ${failed.map(f => `${f.sellerAccount}: ${f.error}`).join('; ')}`

    return { success: failed.length < results.length, message, totalMatched, totalUnmatched, totalRemoved, stores: results }
}
