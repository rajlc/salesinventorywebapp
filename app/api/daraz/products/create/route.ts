import { NextRequest, NextResponse } from 'next/server'
import axios from 'axios'
import { getValidAccessToken, buildSignedParams, API_URL } from '@/lib/daraz/client'
import { migrateImagesToDaraz } from '@/lib/daraz/image-migrate'
import { buildProductCreateXml, DarazProductPayload, DarazSkuVariant } from '@/lib/daraz/xml-builder'
import { createAdminClient } from '@/lib/supabase/server'
import { getRequestListingScope, storesAllowed } from '@/lib/daraz/listing-access'
import { linkPushedSkusToExistingInventory } from '@/lib/daraz/inventory-linker'

// POST /api/daraz/products/create
// Body: {
//   storeIds: string[],
//   primaryCategory: number,
//   name: string,
//   shortDescription: string, // highlights
//   description: string,
//   brand: string,
//   attributes: Record<string, string>,
//   skus: Array<{
//     sellerSku?: string,
//     price: number,
//     specialPrice?: number,
//     quantity: number,
//     packageWeight: number,
//     packageLength: number,
//     packageWidth: number,
//     packageHeight: number,
//     packageContent?: string,
//     images: string[] // Supabase URLs
//   }>,
//   images: string[] // Supabase URLs
// }

export async function POST(request: NextRequest) {
    try {
        const body = await request.json()
        let {
            storeIds,
            storeId,
            primaryCategory,
            primaryCategoryId,
            name,
            productName,
            rawName,
            shortDescription,
            description,
            brand,
            attributes,
            skus,
            images,
            supplier_id,
            supplierId,
            wholesale_price,
            wholesalePrice,
            sales_price,
            salesPrice,
            campaign_price,
            campaignPrice,
            mrp_price,
            mrpPrice
        } = body

        if (!storeIds && storeId) {
            storeIds = [storeId]
        } else if (typeof storeIds === 'string') {
            storeIds = [storeIds]
        }

        if (!storeIds || !Array.isArray(storeIds) || storeIds.length === 0) {
            return NextResponse.json({ error: 'At least one storeId is required' }, { status: 400 })
        }

        const scope = await getRequestListingScope()
        if (!scope.userId) {
            return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
        }
        if (!scope.canEdit) {
            return NextResponse.json({ error: 'You have view-only access to Daraz Listing' }, { status: 403 })
        }
        if (!storesAllowed(scope, storeIds)) {
            return NextResponse.json({ error: 'You do not have permission to push to one of the selected seller accounts' }, { status: 403 })
        }

        const effectiveCategory = primaryCategory || primaryCategoryId
        if (!effectiveCategory) {
            return NextResponse.json({ error: 'primaryCategory is required' }, { status: 400 })
        }
        primaryCategory = effectiveCategory

        const effectiveName = name || productName || rawName
        if (effectiveName) {
            name = effectiveName
        }

        if (!skus || !Array.isArray(skus) || skus.length === 0) {
            skus = [{
                price: body.price || 500,
                specialPrice: body.specialPrice || body.special_price,
                quantity: body.quantity || 100,
                packageWeight: body.packageWeight || body.weight || 0.1,
                packageLength: body.packageLength || body.pkg_length || 1,
                packageWidth: body.packageWidth || body.pkg_width || 1,
                packageHeight: body.packageHeight || body.pkg_height || 1,
                images: Array.isArray(images) && images.length > 0 ? images.slice(0, 1) : [],
                color_family: 'Not Specified'
            }]
        }

        const supabase = await createAdminClient()
        const results = []

        // Query the online_stores to get accounts info
        const { data: stores } = await supabase
            .from('online_stores')
            .select('id, seller_account')
            .in('id', storeIds)

        const storeMap = new Map(stores?.map(s => [s.id, s.seller_account]) || [])
        const titlesPerStore: Record<string, string> = body.titlesPerStore || body.titles_per_store || {}
        const descriptionsPerStore: Record<string, string> = body.descriptionsPerStore || body.descriptions_per_store || {}
        const highlightsPerStore: Record<string, string[] | string> = body.highlightsPerStore || body.highlights_per_store || {}

        const resolvePerStoreValue = <T>(map: Record<string, T>, storeId: string, sellerAccount: string): T | undefined => {
            if (map[storeId] !== undefined) return map[storeId]
            if (map[sellerAccount] !== undefined) return map[sellerAccount]
            const found = Object.entries(map).find(([k]) => k.toLowerCase() === sellerAccount.toLowerCase())
            return found ? found[1] : undefined
        }

        // Helper to generate a clean 3-letter store prefix (e.g. "Bagmati Traders" -> "BAG", "Balaju Shop" -> "BAL")
        const usedStoreCodes = new Set<string>()
        const getStoreCode = (accountName: string, idx: number): string => {
            const cleanAlphaNum = String(accountName || '')
                .replace(/[^a-zA-Z0-9]/g, '')
                .toUpperCase()
            let code = cleanAlphaNum.slice(0, 3) || `ST${idx + 1}`
            if (usedStoreCodes.has(code)) {
                code = `${code}${idx + 1}`
            }
            usedStoreCodes.add(code)
            return code
        }

        // Loop through each selected store to push
        for (let storeIdx = 0; storeIdx < storeIds.length; storeIdx++) {
            const storeId = storeIds[storeIdx]
            const sellerAccount = storeMap.get(storeId) || storeId
            const storeCode = getStoreCode(sellerAccount, storeIdx)
            const storeSpecificTitle = resolvePerStoreValue(titlesPerStore, storeId, sellerAccount) || name
            const storeSpecificRawDescription = resolvePerStoreValue(descriptionsPerStore, storeId, sellerAccount)
            const storeSpecificRawHighlights = resolvePerStoreValue(highlightsPerStore, storeId, sellerAccount)
            const effectiveRawDescription = (typeof storeSpecificRawDescription === 'string' && storeSpecificRawDescription.trim())
                ? storeSpecificRawDescription
                : (description || '')
            const effectiveRawShortDescription = Array.isArray(storeSpecificRawHighlights)
                ? storeSpecificRawHighlights.filter(Boolean).join('\n')
                : (typeof storeSpecificRawHighlights === 'string' && storeSpecificRawHighlights.trim()
                    ? storeSpecificRawHighlights
                    : (shortDescription || ''))
            try {
                // 1. Get valid access token
                const accessToken = await getValidAccessToken(storeId, 'order')

                // 2. Migrate main images to Daraz CDN using this store's token
                console.log(`[DarazCreate] Migrating main images for ${sellerAccount}...`)
                const darazMainImages = await migrateImagesToDaraz(images, accessToken)

                // Automatically replace Supabase image URLs inside the description with their migrated Daraz CDN counterparts
                let migratedDescription = effectiveRawDescription
                if (Array.isArray(images) && darazMainImages) {
                    (images as string[]).forEach((supabaseUrl: string, index: number) => {
                        const darazUrl = darazMainImages[index]
                        if (supabaseUrl && darazUrl) {
                            migratedDescription = migratedDescription.split(supabaseUrl).join(darazUrl)
                        }
                    })
                }

                // 3. Migrate variant-specific images & build store-unique Seller SKUs
                const enrichedSkus: DarazSkuVariant[] = []
                const baseSlug = String(rawName || name || 'PROD')
                    .replace(/[^a-zA-Z0-9]+/g, '-')
                    .replace(/(^-|-$)/g, '')
                    .toUpperCase()
                    .slice(0, 12) || 'PROD'

                for (let skuIdx = 0; skuIdx < skus.length; skuIdx++) {
                    const sku = skus[skuIdx]
                    let darazSkuImages: string[] = []
                    if (sku.images && sku.images.length > 0) {
                        console.log(`[DarazCreate] Migrating variant images for ${sellerAccount}...`)
                        darazSkuImages = await migrateImagesToDaraz(sku.images, accessToken)
                    }

                    // Map variant fields like color_family or size if they are inside attributes
                    // Daraz accepts variant fields as direct child nodes under <Sku>
                    const variantAttributes: Record<string, string> = {}
                    
                    // Default to 'Not Specified' to satisfy Daraz mandatory SKU attribute requirements
                    variantAttributes.color_family = 'Not Specified'
                    
                    if (attributes) {
                        if (attributes.color_family) variantAttributes.color_family = attributes.color_family
                        if (attributes.size) variantAttributes.size = attributes.size
                    }
                    // If user sent specific variant properties, add them
                    if (sku.color_family || sku.colorFamily) variantAttributes.color_family = sku.color_family || sku.colorFamily
                    if (sku.size) variantAttributes.size = sku.size

                    const today = new Date().toISOString().split('T')[0]
                    const defaultSpecialTo = new Date(Date.now() + 5 * 365 * 24 * 3600 * 1000).toISOString().split('T')[0]

                    let skuPrice = Number(sku.price) || 500
                    const skuSpecialPrice = (sku.specialPrice !== undefined && sku.specialPrice !== null && !isNaN(Number(sku.specialPrice)))
                        ? Number(sku.specialPrice)
                        : undefined

                    if (skuSpecialPrice && skuPrice <= skuSpecialPrice) {
                        skuPrice = skuSpecialPrice + 200
                    }

                    // Ensure each store gets a distinct Seller SKU (especially when pushing to multiple stores)
                    const rawSku = String(sku.sellerSku || '').trim()
                    const varTag = [
                        variantAttributes.color_family !== 'Not Specified' ? variantAttributes.color_family : '',
                        variantAttributes.size || ''
                    ].filter(Boolean).join('-').replace(/[^a-zA-Z0-9]+/g, '').toUpperCase().slice(0, 8)
                    const storeRand = Math.floor(100 + Math.random() * 900)

                    let storeUniqueSellerSku = rawSku
                    if (!rawSku) {
                        storeUniqueSellerSku = `${storeCode}-${baseSlug}${varTag ? `-${varTag}` : ''}-${storeRand}`
                    } else if (!rawSku.toUpperCase().startsWith(`${storeCode}-`)) {
                        // Prefix with storeCode so Bagmati Traders (BT-...) and Balaju Shop (BS-...) never share the same Seller SKU
                        storeUniqueSellerSku = `${storeCode}-${rawSku}`
                    }

                    enrichedSkus.push({
                        sellerSku: storeUniqueSellerSku,
                        price: skuPrice,
                        specialPrice: skuSpecialPrice,
                        specialPriceFrom: sku.specialPriceFrom || (skuSpecialPrice ? today : undefined),
                        specialPriceTo: sku.specialPriceTo || (skuSpecialPrice ? defaultSpecialTo : undefined),
                        quantity: sku.quantity !== undefined ? Number(sku.quantity) : 100,
                        packageWeight: sku.packageWeight !== undefined ? Number(sku.packageWeight) : 0.1,
                        packageLength: sku.packageLength !== undefined ? Number(sku.packageLength) : 10,
                        packageWidth: sku.packageWidth !== undefined ? Number(sku.packageWidth) : 10,
                        packageHeight: sku.packageHeight !== undefined ? Number(sku.packageHeight) : 5,
                        packageContent: sku.packageContent || 'Standard Package',
                        images: darazSkuImages.length > 0 ? darazSkuImages : [darazMainImages[0]],
                        variantAttributes
                    })
                }

                // Format shortDescription (highlights) to valid HTML ul/li if not already HTML
                let formattedShortDesc = effectiveRawShortDescription
                if (formattedShortDesc && !formattedShortDesc.includes('<ul') && !formattedShortDesc.includes('<li')) {
                    const items = formattedShortDesc
                        .split(/\n+/)
                        .map((item: string) => item.replace(/^[•\-\*\s]+/, '').trim())
                        .filter(Boolean)
                    if (items.length > 0) {
                        formattedShortDesc = `<ul>${items.map((i: string) => `<li>${i}</li>`).join('')}</ul>`
                    }
                }

                // Format description: if plain text (no HTML tags), wrap each paragraph in <p> tags
                // Daraz requires HTML in the description field for proper rendering
                let formattedDescription = migratedDescription
                if (formattedDescription && !/<[a-z][\s\S]*>/i.test(formattedDescription)) {
                    const paragraphs = formattedDescription
                        .split(/\n{2,}/)
                        .map((para: string) => para.trim())
                        .filter(Boolean)
                    if (paragraphs.length > 0) {
                        formattedDescription = paragraphs
                            .map((para: string) => {
                                // Handle single-line-break lines within a paragraph
                                const lines = para.split(/\n/).map((l: string) => l.trim()).filter(Boolean)
                                return `<p>${lines.join('<br/>')}</p>`
                            })
                            .join('')
                    } else {
                        formattedDescription = `<p>${formattedDescription}</p>`
                    }
                }

                // Fetch category schema and filter out non-required (optional) attributes
                let filteredAttributes: Record<string, string> = {}
                let supportedAttrNames: Set<string> | null = null
                try {
                    const attrParams = buildSignedParams('/category/attributes/get', accessToken, {
                        primary_category_id: String(primaryCategory),
                        language_code: 'en_US'
                    })
                    const attrRes = await axios.get(`${API_URL}/category/attributes/get`, { params: attrParams })
                    if (attrRes.data?.code === '0' || attrRes.data?.code === 0) {
                        const allAttrs = attrRes.data?.data || []
                        supportedAttrNames = new Set(allAttrs.map((a: any) => a.name).filter(Boolean))
                        const mandatoryKeys = new Set(
                            allAttrs
                                .filter((a: any) => a.is_mandatory === 1 || a.is_mandatory === '1')
                                .map((a: any) => a.name)
                        )
                        // Filter inputs: keep required ones, plus brand and warranty_type
                        Object.entries(attributes || {}).forEach(([key, val]) => {
                            if (mandatoryKeys.has(key) || key === 'brand' || key === 'warranty_type') {
                                filteredAttributes[key] = String(val)
                            }
                        })

                        // Auto-fill any mandatory category attributes that were not provided by the user
                        allAttrs.forEach((a: any) => {
                            if ((a.is_mandatory === 1 || a.is_mandatory === '1') && !filteredAttributes[a.name]) {
                                const notSpecOpt = a.options?.find((o: any) =>
                                    o.name?.toLowerCase() === 'not specified' ||
                                    o.name?.toLowerCase() === 'no' ||
                                    o.name?.toLowerCase() === 'none'
                                )
                                if (notSpecOpt) {
                                    filteredAttributes[a.name] = notSpecOpt.name
                                } else if (a.options && a.options.length > 0) {
                                    filteredAttributes[a.name] = a.options[0].name
                                } else if (a.input_type === 'text') {
                                    filteredAttributes[a.name] = 'Standard'
                                }
                            }
                        })
                    } else {
                        filteredAttributes = attributes || {}
                    }
                } catch (attrErr) {
                    console.warn('[DarazCreate] Failed to filter attributes schema, fallback to raw attributes:', attrErr)
                    filteredAttributes = attributes || {}
                }

                // Populate English multi-language attributes alongside the default (Nepali) fields
                const englishAttributes: Record<string, string> = {}
                if (!supportedAttrNames || supportedAttrNames.has('name_en')) {
                    englishAttributes.name_en = storeSpecificTitle
                }
                if (formattedShortDesc && (!supportedAttrNames || supportedAttrNames.has('short_description_en'))) {
                    englishAttributes.short_description_en = formattedShortDesc
                }
                if (formattedDescription && (!supportedAttrNames || supportedAttrNames.has('description_en'))) {
                    englishAttributes.description_en = formattedDescription
                }

                // 4. Build product payload
                const buildPayload = (includeEnglish: boolean): DarazProductPayload => ({
                    primaryCategory,
                    images: darazMainImages,
                    name: storeSpecificTitle,
                    shortDescription: formattedShortDesc,
                    description: formattedDescription,
                    brand: brand || 'Remark', // Default Brand if empty
                    attributes: {
                        warranty_type: 'No Warranty', // Default fallback
                        ...filteredAttributes,
                        ...(includeEnglish ? englishAttributes : {})
                    },
                    skus: enrichedSkus
                })

                // 5-6. Generate XML & Push to Daraz (form-urlencoded POST body to avoid HTTP 414 URI Too Long)
                const apiPath = '/product/create'
                const postCreate = async (includeEnglish: boolean) => {
                    const xmlPayload = buildProductCreateXml(buildPayload(includeEnglish))
                    const params = buildSignedParams(apiPath, accessToken, { payload: xmlPayload })
                    const formBody = new URLSearchParams()
                    for (const [k, v] of Object.entries(params)) {
                        if (v !== undefined && v !== null) formBody.append(k, String(v))
                    }
                    const response = await axios.post(`${API_URL}${apiPath}`, formBody.toString(), {
                        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
                    })
                    return response.data
                }

                console.log(`[DarazCreate] Posting XML payload to ${sellerAccount}...`)
                let data = await postCreate(true)

                if (data.code !== '0' && data.code !== 0) {
                    const rawErr = `${data.message || data.msg || ''} ${(data.detail || []).map((d: any) => d.message).join(' ')}`
                    if (Object.keys(englishAttributes).length > 0 && /_en|attribute/i.test(rawErr)) {
                        console.warn(`[DarazCreate] Retrying without *_en attributes for ${sellerAccount}:`, rawErr)
                        data = await postCreate(false)
                    }
                }

                if (data.code !== '0' && data.code !== 0) {
                    console.error('[DarazCreate] Full Error Response:', JSON.stringify(data, null, 2))
                    
                    let errMsg = data.message || data.msg || 'Push failed'
                    if (data.detail && Array.isArray(data.detail) && data.detail.length > 0) {
                        const detailedMsgs = data.detail
                            .map((d: any) => d.message)
                            .filter(Boolean)
                            .join(' | ')
                        if (detailedMsgs) {
                            errMsg = `${errMsg}: ${detailedMsgs}`
                        }
                    }
                    throw new Error(errMsg)
                }

                results.push({
                    storeId,
                    sellerAccount,
                    success: true,
                    itemId: data.data?.item_id,
                    skus: data.data?.sku_list || [],
                    pushedSellerSkus: enrichedSkus.map(s => s.sellerSku).filter(Boolean)
                })

            } catch (err: any) {
                console.error(`[DarazCreate] Failed for ${sellerAccount}:`, err.message)
                results.push({
                    storeId,
                    sellerAccount,
                    success: false,
                    error: err.message
                })
            }
        }

        // ── Auto-sync successful listing to main inventory list ──────────────────
        const successfulPushes = results.filter((r: any) => r.success)
        if (successfulPushes.length > 0) {
            try {
                const supabase = await createAdminClient()
                const rawProductName = (rawName || name || '').trim()
                const linkedSourceProductId = body.existingProductId || body.sourceProductId || attributes?.source_product_id || null

                // If pushed from a cross-listed New Listing draft (has source_product_id), use smart slot / linked Combo linking
                if (linkedSourceProductId) {
                    const effectiveSalesPrice = sales_price ?? salesPrice ?? skus[0]?.specialPrice ?? skus[0]?.special_price
                    await linkPushedSkusToExistingInventory(
                        supabase,
                        String(linkedSourceProductId),
                        successfulPushes.map((push: any) => {
                            const skuObj = push.skus?.[0]
                            const skuStr = skuObj?.seller_sku || skuObj?.sellerSku || push.pushedSellerSkus?.[0] || skus[0]?.sellerSku || ''
                            return {
                                storeId: push.storeId,
                                sellerAccount: push.sellerAccount,
                                sellerSku: skuStr,
                                itemId: push.itemId,
                                skuId: skuObj?.sku_id || null,
                                title: resolvePerStoreValue(titlesPerStore, push.storeId, push.sellerAccount) || name,
                                description: resolvePerStoreValue(descriptionsPerStore, push.storeId, push.sellerAccount) || description || '',
                                highlights: Array.isArray(resolvePerStoreValue(highlightsPerStore, push.storeId, push.sellerAccount))
                                    ? (resolvePerStoreValue(highlightsPerStore, push.storeId, push.sellerAccount) as string[]).join('\n')
                                    : (shortDescription || ''),
                                images: Array.isArray(images) ? images : [],
                                price: skus[0]?.price ? Number(skus[0].price) : null,
                                specialPrice: effectiveSalesPrice !== undefined && effectiveSalesPrice !== null ? Number(effectiveSalesPrice) : null,
                                primaryCategoryId: primaryCategory,
                                pushedBy: scope.userId
                            }
                        })
                    )
                } else if (rawProductName) {
                    // Check if product already exists in products table by raw name
                    const { data: existing } = await supabase
                        .from('products')
                        .select('*')
                        .eq('product_name', rawProductName)
                        .eq('is_deleted', false)
                        .maybeSingle()

                    // Build mapping for successful pushes (up to 4 seller accounts & SKUs)
                    const payload: Record<string, any> = {}
                    successfulPushes.slice(0, 4).forEach((push: any, idx: number) => {
                        const num = idx + 1
                        const skuObj = push.skus?.[0]
                        const skuStr = skuObj?.seller_sku || skuObj?.sellerSku || push.pushedSellerSkus?.[0] || skus[0]?.sellerSku || ''
                        payload[`seller_account${num}`] = push.sellerAccount
                        payload[`seller_sku${num}`] = skuStr
                    })

                    let targetProductId = existing?.id

                    if (existing) {
                        console.log(`[DarazCreate] Product already exists in inventory: "${rawProductName}". Merging new store accounts...`)
                        const updatePayload: Record<string, any> = {}

                        // Merge store accounts safely into empty slots
                        for (let i = 1; i <= 4; i++) {
                            const targetAccount = payload[`seller_account${i}`]
                            const targetSku = payload[`seller_sku${i}`]
                            if (!targetAccount) continue

                            // If this account is already listed in any slot, skip it
                            let alreadyExists = false
                            for (let j = 1; j <= 4; j++) {
                                if (existing[`seller_account${j}`] === targetAccount) {
                                    alreadyExists = true
                                    break
                                }
                            }
                            if (alreadyExists) continue

                            // Write to first available empty slot
                            for (let j = 1; j <= 4; j++) {
                                if (!existing[`seller_account${j}`]) {
                                    updatePayload[`seller_account${j}`] = targetAccount
                                    updatePayload[`seller_sku${j}`] = targetSku
                                    existing[`seller_account${j}`] = targetAccount // mark filled locally
                                    break
                                }
                            }
                        }

                        const effectiveSalesPrice = sales_price ?? salesPrice ?? skus[0]?.specialPrice ?? skus[0]?.special_price
                        const baseUpdate: Record<string, any> = {
                            updated_at: new Date().toISOString(),
                            is_new_pushed: true,
                            pushed_at: new Date().toISOString(),
                            approval_status: 'Pending'
                        }
                        if (effectiveSalesPrice !== undefined && effectiveSalesPrice !== null) {
                            baseUpdate.special_price = Number(effectiveSalesPrice)
                        }
                        if (skus[0]?.price) {
                            baseUpdate.regular_price = Number(skus[0].price)
                        }

                        if (Object.keys(updatePayload).length > 0) {
                            await supabase
                                .from('products')
                                .update({
                                    ...updatePayload,
                                    ...baseUpdate
                                })
                                .eq('id', existing.id)
                        } else {
                            await supabase
                                .from('products')
                                .update(baseUpdate)
                                .eq('id', existing.id)
                        }

                    } else {
                        const effectiveSalesPrice = sales_price ?? salesPrice ?? skus[0]?.specialPrice ?? skus[0]?.special_price
                        console.log(`[DarazCreate] Inserting new product into inventory: "${rawProductName}"...`)
                        const { data: newProd, error: insertErr } = await supabase
                            .from('products')
                            .insert({
                                product_name: rawProductName,
                                image_url: images[0] || null,
                                product_type: 'single',
                                status: 'Active',
                                seller_account1: payload.seller_account1 || null,
                                seller_sku1: payload.seller_sku1 || null,
                                seller_account2: payload.seller_account2 || null,
                                seller_sku2: payload.seller_sku2 || null,
                                seller_account3: payload.seller_account3 || null,
                                seller_sku3: payload.seller_sku3 || null,
                                seller_account4: payload.seller_account4 || null,
                                seller_sku4: payload.seller_sku4 || null,
                                import_flag: false,
                                is_deleted: false,
                                approval_status: 'Pending',
                                marketplace_sync_status: 'Done',
                                website_sync_status: 'Pending',
                                product_title: name,
                                description: description || '',
                                highlights: shortDescription || '',
                                regular_price: skus[0]?.price || 0,
                                special_price: effectiveSalesPrice !== undefined && effectiveSalesPrice !== null ? Number(effectiveSalesPrice) : (skus[0]?.specialPrice || null),
                                is_new_pushed: true,
                                pushed_at: new Date().toISOString()
                            })
                            .select('id')
                            .single()

                        if (newProd) {
                            targetProductId = newProd.id
                        }
                    }

                    // Auto-insert wholesale price & supplier into product_wholesale_prices if provided
                    const targetSupplierId = supplier_id || supplierId
                    const targetWholesalePrice = wholesale_price ?? wholesalePrice

                    if (targetProductId && targetSupplierId && targetWholesalePrice !== undefined && targetWholesalePrice !== null && Number(targetWholesalePrice) > 0) {
                        console.log(`[DarazCreate] Saving wholesale price NPR ${targetWholesalePrice} for supplier ${targetSupplierId}...`)
                        await supabase
                            .from('product_wholesale_prices')
                            .insert({
                                product_id: targetProductId,
                                supplier_id: targetSupplierId,
                                wholesale_price: Number(targetWholesalePrice)
                            })
                    }

                    // Auto-upsert sales price (market_price) & campaign price into daraz_avg_prices
                    const effectiveMarketPrice = sales_price ?? salesPrice ?? skus[0]?.specialPrice ?? skus[0]?.special_price
                    const effectiveCampPrice = campaign_price ?? campaignPrice

                    const marketPriceNum = (effectiveMarketPrice !== undefined && effectiveMarketPrice !== null && String(effectiveMarketPrice).trim() !== '' && !isNaN(Number(effectiveMarketPrice)))
                        ? Number(effectiveMarketPrice)
                        : null
                    const campaignPriceNum = (effectiveCampPrice !== undefined && effectiveCampPrice !== null && String(effectiveCampPrice).trim() !== '' && !isNaN(Number(effectiveCampPrice)))
                        ? Number(effectiveCampPrice)
                        : null

                    if (targetProductId && (marketPriceNum !== null || campaignPriceNum !== null)) {
                        console.log(`[DarazCreate] Syncing to daraz_avg_prices for ${targetProductId}: market_price=${marketPriceNum}, campaign_price=${campaignPriceNum}`)
                        const avgPayload: Record<string, any> = {
                            product_id: targetProductId,
                            updated_at: new Date().toISOString()
                        }
                        if (marketPriceNum !== null) avgPayload.market_price = marketPriceNum
                        if (campaignPriceNum !== null) avgPayload.campaign_price = campaignPriceNum

                        const { error: avgErr } = await supabase
                            .from('daraz_avg_prices')
                            .upsert(avgPayload, { onConflict: 'product_id' })

                        if (avgErr) {
                            console.error('[DarazCreate] Failed to upsert daraz_avg_prices:', avgErr.message)
                        }
                    }

                    // Auto-insert MRP price into mrp_prices if provided
                    const targetMrpPrice = mrp_price ?? mrpPrice ?? attributes?.mrp_price
                    if (targetMrpPrice !== undefined && targetMrpPrice !== null && String(targetMrpPrice).trim() !== '' && !isNaN(Number(targetMrpPrice)) && Number(targetMrpPrice) > 0) {
                        const mrpPriceNum = Number(targetMrpPrice)
                        const effectiveName = rawProductName || name || 'Product'
                        console.log(`[DarazCreate] Saving MRP price NPR ${mrpPriceNum} for "${effectiveName}" into mrp_prices...`)
                        const { error: mrpErr } = await supabase
                            .from('mrp_prices')
                            .insert({
                                product_name: effectiveName,
                                inventory_id: targetProductId || null,
                                mrp_price: mrpPriceNum,
                                applied_date: new Date().toISOString().split('T')[0]
                            })
                        if (mrpErr) {
                            console.error('[DarazCreate] Failed to insert into mrp_prices:', mrpErr.message)
                        }
                    }
                }
            } catch (dbErr: any) {
                console.error('[DarazCreate] Failed to sync product to inventory:', dbErr.message)
            }
        }

        // If all stores failed, return success: false and 400 status
        if (successfulPushes.length === 0) {
            const allErrors = results.map((r: any) => `${r.sellerAccount || 'Store'}: ${r.error}`).join('; ')
            return NextResponse.json({
                success: false,
                error: allErrors || 'Product creation failed for all selected stores',
                results
            }, { status: 400 })
        }

        const anyFailed = results.some((r: any) => !r.success)

        return NextResponse.json({
            success: true,
            partialFailure: anyFailed,
            results
        })

    } catch (error: any) {
        console.error('[DarazProductCreate] General error:', error.message)
        return NextResponse.json({ error: error.message }, { status: 500 })
    }
}
