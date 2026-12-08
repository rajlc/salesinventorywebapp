'use server'

import { createAdminClient } from '@/lib/supabase/server'
import { signRequest } from '@/features/sales/actions/daraz-sync-order'
import axios from 'axios'
import { revalidatePath } from 'next/cache'
import { revalidateDarazAvgPricesCache } from '@/features/sales/actions/avg-price-actions'

/**
 * DEPRECATED: the old behaviour auto-added Daraz products into Inventory. It now only syncs
 * Daraz listings (title/description/highlights) into `daraz_listings` and never creates products.
 */
export async function syncAllDarazProductsAction() {
    const { syncDarazListingsAction } = await import("./daraz-listings-sync")
    return syncDarazListingsAction()
}

/**
 * Syncs Daraz data (images, description, highlights, price, URL) for a specific
 * set of already-existing inventory products identified by their internal DB IDs.
 *
 * Strategy: fetch ALL live products from Daraz (paginated, same as full sync),
 * build a SKU→productData map in memory, then look up each selected product's
 * SKU and update the matching DB record.
 *
 * This UPDATES existing records (does NOT insert new ones).
 */
export async function syncSelectedProductsFromDaraz(productIds: string[]): Promise<{
    success: boolean
    updated: number
    notFound: number
    errors: string[]
    message: string
}> {
    if (!productIds || productIds.length === 0) {
        return { success: true, updated: 0, notFound: 0, errors: [], message: 'No products selected.' }
    }

    const appKey = process.env.NEXT_PUBLIC_DARAZ_APP_KEY?.trim()
    const appSecret = process.env.DARAZ_APP_SECRET?.trim()
    const apiUrl = process.env.DARAZ_API_URL?.trim() || 'https://api.daraz.com.np/rest'

    if (!appKey || !appSecret) {
        throw new Error('Daraz API configuration missing')
    }

    const supabase = await createAdminClient()

    // 1. Fetch the selected products with their SKUs and seller accounts
    const { data: selectedProducts, error: fetchError } = await supabase
        .from('products')
        .select('id, seller_sku1, seller_sku2, seller_sku3, seller_sku4, seller_account1, seller_account2, seller_account3, seller_account4')
        .in('id', productIds)
        .eq('is_deleted', false)

    if (fetchError) throw new Error(`Failed to fetch selected products: ${fetchError.message}`)
    if (!selectedProducts || selectedProducts.length === 0) {
        return { success: true, updated: 0, notFound: productIds.length, errors: [], message: 'No matching products found in database.' }
    }

    // Collect all unique SKUs we need to find (lowercased for comparison)
    const neededSkus = new Set<string>()
    for (const p of selectedProducts) {
        if (p.seller_sku1) neededSkus.add(p.seller_sku1.toLowerCase().trim())
        if (p.seller_sku2) neededSkus.add(p.seller_sku2.toLowerCase().trim())
        if (p.seller_sku3) neededSkus.add(p.seller_sku3.toLowerCase().trim())
        if (p.seller_sku4) neededSkus.add(p.seller_sku4.toLowerCase().trim())
    }

    // 2. Fetch active stores and their tokens
    const { data: stores } = await supabase
        .from('online_stores')
        .select('id, seller_account')
        .eq('is_active', true)

    if (!stores || stores.length === 0) {
        throw new Error('No active Daraz stores configured.')
    }

    // 3. Fetch category mappings (website + marketplace)
    type CatMapping = { website_category: string | null; marketplace_category: string | null }
    const mappingMap = new Map<string, CatMapping>()
    try {
        const { data: mappingsData } = await supabase
            .from('daraz_website_category_mappings')
            .select('daraz_category, website_category, marketplace_category')
        if (mappingsData) {
            for (const m of mappingsData) {
                if (m.daraz_category) {
                    mappingMap.set(m.daraz_category.toLowerCase().trim(), {
                        website_category: m.website_category || null,
                        marketplace_category: m.marketplace_category || null,
                    })
                }
            }
        }
    } catch (_) {}

    // 4. For each store, fetch ALL pages from Daraz and build a SKU → enriched data map
    //    SKU key is lowercased for case-insensitive matching
    type DarazSkuData = {
        image_url: string | null
        other_images: string[]
        description: string | null
        highlights: string | null
        daraz_product_url: string | null
        regular_price: number | null
        special_price: number | null
        product_title: string | null
        category_name: string | null
        website_category: string | null
        marketplace_category: string | null
    }
    const skuDataMap = new Map<string, DarazSkuData>()

    for (const store of stores) {
        // Get token for this store
        const { data: tokenData } = await supabase
            .from('daraz_api_tokens')
            .select('access_token')
            .eq('store_id', store.id)
            .eq('app_type', 'order')
            .maybeSingle()

        if (!tokenData?.access_token) {
            console.log(`[SelectedSync] No token for store: ${store.seller_account}. Skipping.`)
            continue
        }

        const accessToken = tokenData.access_token

        // Build category map for this store (same as full sync)
        const categoryMap = new Map<string, string>()
        try {
            const catTimestamp = Date.now().toString()
            const catParams: Record<string, any> = {
                app_key: appKey,
                access_token: accessToken,
                timestamp: catTimestamp,
                sign_method: 'sha256',
            }
            catParams.sign = signRequest('/category/tree/get', catParams, appSecret)
            const catResponse = await axios.get(`${apiUrl}/category/tree/get`, { params: catParams })
            if (catResponse.data?.code === '0' || catResponse.data?.code === 0) {
                const buildCategoryMap = (list: any[]) => {
                    for (const cat of list) {
                        if (cat.name) categoryMap.set(String(cat.category_id), cat.name)
                        if (cat.children?.length) buildCategoryMap(cat.children)
                    }
                }
                buildCategoryMap(catResponse.data?.data || [])
            }
        } catch (catErr: any) {
            console.error(`[SelectedSync] Category fetch failed for ${store.seller_account}:`, catErr.message)
        }

        // Fetch pages from Daraz until we've seen all needed SKUs or exhausted results
        const limit = 50
        let pageIndex = 0
        const maxPages = 20 // up to 1000 products per store

        while (pageIndex < maxPages) {
            const offset = pageIndex * limit
            const timestamp = Date.now().toString()
            const params: Record<string, any> = {
                app_key: appKey,
                access_token: accessToken,
                timestamp,
                sign_method: 'sha256',
                filter: 'live',
                limit,
                offset,
            }
            params.sign = signRequest('/products/get', params, appSecret)

            try {
                const response = await axios.get(`${apiUrl}/products/get`, { params })

                if (response.data.code !== '0' && response.data.code !== 0) {
                    console.error(`[SelectedSync] Daraz API error page ${pageIndex} for ${store.seller_account}:`, response.data.message)
                    break
                }

                const productsList: any[] = response.data?.data?.products || []
                if (productsList.length === 0) break

                for (const item of productsList) {
                    const mainImage = item.images?.[0] || null
                    const description = item.attributes?.description || null
                    const highlights = item.attributes?.short_description || null
                    const productName = item.attributes?.name || null
                    const categoryIdStr = item.primary_category ? String(item.primary_category) : null
                    const categoryName = categoryIdStr ? (categoryMap.get(categoryIdStr) || null) : null

                    // Rule: if no Daraz category → no website or marketplace category
                    const catMapping = categoryName
                        ? (mappingMap.get(categoryName.toLowerCase().trim()) || null)
                        : null
                    const websiteCategory = categoryName ? (catMapping?.website_category || null) : null
                    const marketplaceCategory = categoryName ? (catMapping?.marketplace_category || null) : null

                    for (const sku of (item.skus || [])) {
                        const sellerSku = (sku.SellerSku || '').trim()
                        if (!sellerSku) continue

                        const skuKey = sellerSku.toLowerCase()
                        const skuImages = (sku.Images && sku.Images.length > 0)
                            ? sku.Images
                            : (item.images || [])
                        const skuImage = sku.Images?.[0] || mainImage || null
                        const otherImages = skuImages.slice(1)

                        skuDataMap.set(skuKey, {
                            image_url: skuImage,
                            other_images: otherImages,
                            description,
                            highlights,
                            daraz_product_url: sku.Url || null,
                            regular_price: sku.price ? parseFloat(sku.price) : null,
                            special_price: sku.special_price ? parseFloat(sku.special_price) : null,
                            product_title: productName,
                            category_name: categoryName,
                            website_category: websiteCategory,
                            marketplace_category: marketplaceCategory,
                        })
                    }
                }

                // Stop fetching more pages for this store if we found all needed SKUs
                const foundAll = [...neededSkus].every(s => skuDataMap.has(s))
                if (foundAll || productsList.length < limit) break

                pageIndex++
            } catch (err: any) {
                console.error(`[SelectedSync] Page ${pageIndex} fetch failed for ${store.seller_account}:`, err.message)
                break
            }
        }
    }

    // 5. Now match each selected product's SKUs against the map and update DB
    let updated = 0
    let notFound = 0
    const errors: string[] = []

    for (const product of selectedProducts) {
        const candidateSkus = [
            product.seller_sku1,
            product.seller_sku2,
            product.seller_sku3,
            product.seller_sku4,
        ].filter(Boolean) as string[]

        if (candidateSkus.length === 0) {
            notFound++
            continue
        }

        let darazData: DarazSkuData | undefined
        for (const sku of candidateSkus) {
            darazData = skuDataMap.get(sku.toLowerCase().trim())
            if (darazData) break
        }

        if (!darazData) {
            notFound++
            continue
        }

        // Build update payload.
        // Category fields are ALWAYS written (even null) to enforce the rule:
        // no Daraz category → clear website_category and marketplace_category.
        const updatePayload: Record<string, any> = {
            category_name: darazData.category_name,
            website_category: darazData.category_name ? darazData.website_category : null,
            marketplace_category: darazData.category_name ? darazData.marketplace_category : null,
        }
        if (darazData.image_url) updatePayload.image_url = darazData.image_url
        if (darazData.other_images.length > 0) updatePayload.other_images = darazData.other_images
        if (darazData.description) updatePayload.description = darazData.description
        if (darazData.highlights) updatePayload.highlights = darazData.highlights
        if (darazData.daraz_product_url) updatePayload.daraz_product_url = darazData.daraz_product_url
        if (darazData.regular_price !== null) updatePayload.regular_price = darazData.regular_price
        if (darazData.special_price !== null) updatePayload.special_price = darazData.special_price
        if (darazData.product_title) updatePayload.product_title = darazData.product_title

        if (Object.keys(updatePayload).length === 0) {
            notFound++
            continue
        }

        const { error: updateError } = await supabase
            .from('products')
            .update(updatePayload)
            .eq('id', product.id)

        if (updateError) {
            errors.push(`Product ${product.id}: ${updateError.message}`)
            notFound++
        } else {
            updated++
        }
    }

    revalidatePath('/dashboard/inventory/product-list')

    return {
        success: true,
        updated,
        notFound,
        errors,
        message: `Updated ${updated} products from Daraz.${notFound > 0 ? ` ${notFound} products had no Daraz match.` : ''}`
    }
}

/**
 * Remaps/Syncs official Daraz categories ONLY from Daraz API.
 * Prioritizes: seller_sku1 -> seller_sku2 -> seller_sku3 -> seller_sku4.
 * Does NOT touch product titles, images, descriptions, prices, or stock locks.
 * If productIds is provided and non-empty, only those products are updated;
 * otherwise all active products with at least one seller SKU are updated.
 */
export async function syncDarazCategoriesOnly(productIds?: string[]) {
    const appKey = process.env.NEXT_PUBLIC_DARAZ_APP_KEY?.trim()
    const appSecret = process.env.DARAZ_APP_SECRET?.trim()
    const apiUrl = process.env.DARAZ_API_URL?.trim() || 'https://api.daraz.com.np/rest'

    if (!appKey || !appSecret) {
        throw new Error('Daraz API configuration missing (NEXT_PUBLIC_DARAZ_APP_KEY or DARAZ_APP_SECRET)')
    }

    const supabase = await createAdminClient()

    // 1. Fetch target products from DB
    let query = supabase
        .from('products')
        .select('id, seller_sku1, seller_sku2, seller_sku3, seller_sku4, category_name, category_path')
        .eq('is_deleted', false)

    if (productIds && productIds.length > 0) {
        query = query.in('id', productIds)
    }

    const { data: targetProducts, error: prodError } = await query
    if (prodError) throw new Error(`Failed to fetch products: ${prodError.message}`)

    if (!targetProducts || targetProducts.length === 0) {
        return { success: true, updated: 0, unchanged: 0, noMatch: 0, total: 0, message: 'No eligible products found.' }
    }

    // Filter to products that have at least one seller SKU
    const productsToProcess = targetProducts.filter(p =>
        (p.seller_sku1 && p.seller_sku1.trim()) ||
        (p.seller_sku2 && p.seller_sku2.trim()) ||
        (p.seller_sku3 && p.seller_sku3.trim()) ||
        (p.seller_sku4 && p.seller_sku4.trim())
    )

    if (productsToProcess.length === 0) {
        return {
            success: true,
            updated: 0,
            unchanged: 0,
            noMatch: targetProducts.length,
            total: targetProducts.length,
            message: 'None of the selected products have a valid Seller SKU.'
        }
    }

    // 2. Fetch active online stores
    const { data: stores, error: storesError } = await supabase
        .from('online_stores')
        .select('id, seller_account')
        .eq('is_active', true)

    if (storesError) throw new Error(`Failed to fetch stores: ${storesError.message}`)
    if (!stores || stores.length === 0) {
        throw new Error('No active Daraz stores found.')
    }

    // 3. For each active store, fetch category tree and product listings to build SKU -> Category Name map
    // Key: SKU (lowercased, trimmed) -> { leafName, fullPath }
    const skuCategoryMap = new Map<string, { leafName: string, fullPath: string }>()

    for (const store of stores) {
        const { data: tokenData } = await supabase
            .from('daraz_api_tokens')
            .select('access_token')
            .eq('store_id', store.id)
            .eq('app_type', 'order')
            .maybeSingle()

        if (!tokenData?.access_token) {
            console.log(`[DarazCatSync] No token for store: ${store.seller_account}. Skipping.`)
            continue
        }

        const accessToken = tokenData.access_token

        // Fetch category tree
        const categoryMap = new Map<string, { leafName: string, fullPath: string }>()
        try {
            const catTimestamp = Date.now().toString()
            const catParams: Record<string, any> = {
                app_key: appKey,
                access_token: accessToken,
                timestamp: catTimestamp,
                sign_method: 'sha256',
            }
            catParams.sign = signRequest('/category/tree/get', catParams, appSecret)
            const catResponse = await axios.get(`${apiUrl}/category/tree/get`, { params: catParams })
            if (catResponse.data?.code === '0' || catResponse.data?.code === 0) {
                const buildCategoryMap = (list: any[], parentPath = '') => {
                    for (const cat of list) {
                        const fullPath = parentPath ? `${parentPath} > ${cat.name}` : cat.name
                        if (cat.name) {
                            categoryMap.set(String(cat.category_id), { leafName: cat.name, fullPath })
                        }
                        if (cat.children?.length) {
                            buildCategoryMap(cat.children, fullPath)
                        }
                    }
                }
                buildCategoryMap(catResponse.data?.data || [])
            }
        } catch (catErr: any) {
            console.error(`[DarazCatSync] Category tree fetch failed for ${store.seller_account}:`, catErr.message)
        }

        // Fetch products from Daraz
        const limit = 50
        let pageIndex = 0
        const maxPages = 40 // up to 2000 items per store

        while (pageIndex < maxPages) {
            const offset = pageIndex * limit
            const timestamp = Date.now().toString()
            const params: Record<string, any> = {
                app_key: appKey,
                access_token: accessToken,
                timestamp: timestamp,
                sign_method: 'sha256',
                filter: 'all',
                limit,
                offset,
            }
            params.sign = signRequest('/products/get', params, appSecret)

            try {
                const response = await axios.get(`${apiUrl}/products/get`, { params })
                if (response.data?.code !== '0' && response.data?.code !== 0) {
                    console.error(`[DarazCatSync] /products/get error for ${store.seller_account}:`, response.data?.message)
                    break
                }

                const productsList = response.data?.data?.products || []
                if (productsList.length === 0) break

                for (const item of productsList) {
                    const categoryId = item.primary_category ? String(item.primary_category) : null
                    const catInfo = categoryId ? (categoryMap.get(categoryId) || null) : null
                    if (!catInfo) continue

                    const skus = item.skus || []
                    for (const s of skus) {
                        const sSku = (s.SellerSku || '').trim().toLowerCase()
                        if (sSku && !skuCategoryMap.has(sSku)) {
                            skuCategoryMap.set(sSku, catInfo)
                        }
                    }
                }

                if (productsList.length < limit) break
                pageIndex++
                await new Promise(r => setTimeout(r, 100))
            } catch (err: any) {
                console.error(`[DarazCatSync] Request error at offset ${offset}:`, err.message)
                break
            }
        }
    }

    // 4. Match target products by SKU priority (seller_sku1 -> seller_sku2 -> seller_sku3 -> seller_sku4)
    let updated = 0
    let unchanged = 0
    let noMatch = 0

    // Group updates by resolved category path to bulk-update efficiently
    const categoryGroups = new Map<string, { leafName: string, fullPath: string, ids: string[] }>()

    for (const prod of productsToProcess) {
        let matchedInfo: { leafName: string, fullPath: string } | null = null

        // Priority 1: seller_sku1
        if (prod.seller_sku1) {
            const k1 = prod.seller_sku1.trim().toLowerCase()
            if (skuCategoryMap.has(k1)) matchedInfo = skuCategoryMap.get(k1)!
        }
        // Priority 2: seller_sku2
        if (!matchedInfo && prod.seller_sku2) {
            const k2 = prod.seller_sku2.trim().toLowerCase()
            if (skuCategoryMap.has(k2)) matchedInfo = skuCategoryMap.get(k2)!
        }
        // Priority 3: seller_sku3
        if (!matchedInfo && prod.seller_sku3) {
            const k3 = prod.seller_sku3.trim().toLowerCase()
            if (skuCategoryMap.has(k3)) matchedInfo = skuCategoryMap.get(k3)!
        }
        // Priority 4: seller_sku4
        if (!matchedInfo && prod.seller_sku4) {
            const k4 = prod.seller_sku4.trim().toLowerCase()
            if (skuCategoryMap.has(k4)) matchedInfo = skuCategoryMap.get(k4)!
        }

        if (matchedInfo) {
            if (prod.category_name === matchedInfo.leafName && prod.category_path === matchedInfo.fullPath) {
                unchanged++
            } else {
                const groupKey = `${matchedInfo.leafName}:::${matchedInfo.fullPath}`
                if (!categoryGroups.has(groupKey)) {
                    categoryGroups.set(groupKey, { leafName: matchedInfo.leafName, fullPath: matchedInfo.fullPath, ids: [] })
                }
                categoryGroups.get(groupKey)!.ids.push(prod.id)
            }
        } else {
            noMatch++
        }
    }

    // 5. Bulk update products by category
    const CHUNK_SIZE = 100
    for (const group of categoryGroups.values()) {
        for (let i = 0; i < group.ids.length; i += CHUNK_SIZE) {
            const chunk = group.ids.slice(i, i + CHUNK_SIZE)
            const { error: upErr } = await supabase
                .from('products')
                .update({
                    category_name: group.leafName,
                    category_path: group.fullPath,
                    updated_at: new Date().toISOString()
                })
                .in('id', chunk)

            if (upErr) {
                console.error(`[DarazCatSync] Failed to update category "${group.fullPath}":`, upErr.message)
            } else {
                updated += chunk.length
            }
        }
    }

    revalidatePath('/dashboard/inventory/product-list')
    revalidatePath('/dashboard/sales/daraz/average-sales-price')
    revalidatePath('/dashboard/sales/daraz/profit-tracker')
    try {
        await revalidateDarazAvgPricesCache()
    } catch (e) {
        // ignore
    }

    return {
        success: true,
        updated,
        unchanged,
        noMatch,
        total: targetProducts.length,
        message: `Remapped Daraz categories: ${updated} updated, ${unchanged} already up-to-date, ${noMatch} not found on Daraz.`
    }
}


