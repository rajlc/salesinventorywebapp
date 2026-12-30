import { randomUUID } from 'crypto'
import axios from 'axios'
import { createAdminClient } from '@/lib/supabase/server'
import { getValidAccessToken, buildSignedParams, API_URL } from '@/lib/daraz/client'
import { revalidateDarazAvgPricesCache } from '@/features/sales/actions/avg-price-actions'

const AUDIT_LOG_SETTINGS_KEY = 'daraz_daily_audit_log'
const ACTION_IDEMPOTENCY_SETTINGS_KEY = 'daraz_daily_action_idempotency'

export interface DailyAuditEntry {
    id: string
    at: string
    actor_id: string
    actor_name: string
    source: 'erp_ui' | 'api' | 'cron'
    action: 'price_update' | 'stock_update' | 'seo_fix_queued' | 'seo_preview_submitted' | 'seo_push' | 'create_inventory' | 'link_sku' | 'ignore'
    store_id: string
    store_name: string
    seller_sku: string
    product_id?: string | null
    listing_id?: string | null
    before?: Record<string, unknown> | null
    after?: Record<string, unknown> | null
    verified?: boolean | null
    verification_note?: string | null
    success: boolean
    error?: string | null
    report_id?: string | null
}

export async function getDailyAuditLog(
    supabase: any,
    opts?: { storeId?: string; limit?: number }
): Promise<DailyAuditEntry[]> {
    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', AUDIT_LOG_SETTINGS_KEY)
            .maybeSingle()
        let entries: DailyAuditEntry[] = Array.isArray(data?.value?.entries) ? data.value.entries : []
        if (opts?.storeId) {
            entries = entries.filter((e) => e.store_id === opts.storeId)
        }
        entries.sort((a, b) => (b.at || '').localeCompare(a.at || ''))
        return entries.slice(0, opts?.limit || 150)
    } catch {
        return []
    }
}

export async function appendDailyAuditEntry(
    supabase: any,
    entry: Omit<DailyAuditEntry, 'id' | 'at'>
): Promise<DailyAuditEntry> {
    const fullEntry: DailyAuditEntry = {
        id: randomUUID(),
        at: new Date().toISOString(),
        ...entry,
    }
    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', AUDIT_LOG_SETTINGS_KEY)
            .maybeSingle()
        const prev: DailyAuditEntry[] = Array.isArray(data?.value?.entries) ? data.value.entries : []
        const next = [...prev, fullEntry].slice(-500)
        await supabase.from('app_settings').upsert(
            {
                key: AUDIT_LOG_SETTINGS_KEY,
                value: { entries: next },
                updated_at: fullEntry.at,
            },
            { onConflict: 'key' }
        )
    } catch (err: any) {
        console.warn('[DailyAudit] Failed to append audit entry:', err?.message)
    }
    return fullEntry
}

async function checkActionIdempotency(supabase: any, key?: string | null): Promise<any | null> {
    if (!key || !key.trim()) return null
    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', ACTION_IDEMPOTENCY_SETTINGS_KEY)
            .maybeSingle()
        const entries: any[] = Array.isArray(data?.value?.entries) ? data.value.entries : []
        const hit = entries.find((e) => e && e.key === key.trim())
        return hit ? hit.result : null
    } catch {
        return null
    }
}

async function saveActionIdempotency(supabase: any, key: string | null | undefined, result: any): Promise<void> {
    if (!key || !key.trim()) return
    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', ACTION_IDEMPOTENCY_SETTINGS_KEY)
            .maybeSingle()
        const entries: any[] = Array.isArray(data?.value?.entries) ? data.value.entries : []
        const filtered = entries.filter((e) => e && e.key !== key.trim())
        filtered.push({ key: key.trim(), result, at: new Date().toISOString() })
        await supabase.from('app_settings').upsert(
            {
                key: ACTION_IDEMPOTENCY_SETTINGS_KEY,
                value: { entries: filtered.slice(-300) },
                updated_at: new Date().toISOString(),
            },
            { onConflict: 'key' }
        )
    } catch {
        // ignore
    }
}

export interface DarazSkuReadBack {
    found: boolean
    item_id: string | null
    sku_id: string | null
    seller_sku: string
    price: number | null
    special_price: number | null
    effective_price: number | null
    quantity: number | null
    sellable_quantity: number | null
    occupy_quantity: number | null
    warehouse_code: string | null
    status: string | null
    raw_error?: string | null
}

function extractDarazSkuInventory(sku: any): {
    total: number
    sellable: number | null
    occupy: number | null
    warehouseCode: string | null
} {
    if (Array.isArray(sku?.multiWarehouseInventories) && sku.multiWarehouseInventories.length > 0) {
        let totalSum = 0
        let sellableSum = 0
        let hasSellable = false
        let occupySum = 0
        let hasOccupy = false
        let warehouseCode: string | null = null

        for (const item of sku.multiWarehouseInventories) {
            if (!warehouseCode && item?.warehouseCode) {
                warehouseCode = String(item.warehouseCode)
            }
            const tq = parseInt(item.totalQuantity ?? item.quantity ?? item.sellableQuantity ?? item.multiWarehouseQuantity ?? 0, 10)
            if (!Number.isNaN(tq)) totalSum += tq

            if (item.sellableQuantity !== undefined && item.sellableQuantity !== null) {
                const sq = parseInt(String(item.sellableQuantity), 10)
                if (!Number.isNaN(sq)) {
                    sellableSum += sq
                    hasSellable = true
                }
            }
            if (item.occupyQuantity !== undefined && item.occupyQuantity !== null) {
                const oq = parseInt(String(item.occupyQuantity), 10)
                if (!Number.isNaN(oq)) {
                    occupySum += oq
                    hasOccupy = true
                }
            }
        }

        if (!hasOccupy && hasSellable && totalSum >= sellableSum) {
            occupySum = totalSum - sellableSum
            hasOccupy = true
        }
        return {
            total: totalSum,
            sellable: hasSellable ? sellableSum : null,
            occupy: hasOccupy ? occupySum : null,
            warehouseCode,
        }
    }

    let fallbackQty = 0
    let sellable: number | null = null
    if (sku?.Available !== undefined && sku?.Available !== null) {
        const n = parseInt(String(sku.Available), 10)
        if (!Number.isNaN(n)) {
            fallbackQty = n
            sellable = n
        }
    } else if (sku?.available !== undefined && sku?.available !== null) {
        const n = parseInt(String(sku.available), 10)
        if (!Number.isNaN(n)) {
            fallbackQty = n
            sellable = n
        }
    } else if (sku?.quantity !== undefined && sku?.quantity !== null) {
        const n = parseInt(String(sku.quantity), 10)
        if (!Number.isNaN(n)) fallbackQty = n
    }

    return { total: fallbackQty, sellable, occupy: null, warehouseCode: null }
}

/**
 * Live read-back from Daraz /products/get filtered to the exact SellerSku.
 */
export async function readBackDarazSku(
    accessToken: string,
    sellerSku: string
): Promise<DarazSkuReadBack> {
    try {
        const params = buildSignedParams('/products/get', accessToken, {
            filter: 'all',
            sku_seller_list: JSON.stringify([sellerSku]),
        })
        const res = await axios.get(`${API_URL}/products/get`, { params, timeout: 15_000 })
        if (String(res.data?.code) !== '0') {
            return {
                found: false,
                item_id: null,
                sku_id: null,
                seller_sku: sellerSku,
                price: null,
                special_price: null,
                effective_price: null,
                quantity: null,
                sellable_quantity: null,
                occupy_quantity: null,
                warehouse_code: null,
                status: null,
                raw_error: res.data?.message || `Daraz API code ${res.data?.code}`,
            }
        }
        const products: any[] = res.data?.data?.products || []
        const targetLower = sellerSku.trim().toLowerCase()
        for (const prod of products) {
            for (const sku of prod.skus || []) {
                if (String(sku.SellerSku || '').trim().toLowerCase() === targetLower) {
                    const regularPrice = sku.price != null ? parseFloat(String(sku.price)) : null
                    const specialPrice =
                        sku.special_price != null && parseFloat(String(sku.special_price)) > 0
                            ? parseFloat(String(sku.special_price))
                            : null
                    const inv = extractDarazSkuInventory(sku)
                    return {
                        found: true,
                        item_id: prod.item_id ? String(prod.item_id) : null,
                        sku_id: sku.SkuId ? String(sku.SkuId) : null,
                        seller_sku: String(sku.SellerSku || sellerSku),
                        price: Number.isFinite(regularPrice) ? regularPrice : null,
                        special_price: Number.isFinite(specialPrice) ? specialPrice : null,
                        effective_price: specialPrice ?? regularPrice,
                        quantity: inv.total,
                        sellable_quantity: inv.sellable,
                        occupy_quantity: inv.occupy,
                        warehouse_code: inv.warehouseCode,
                        status: String(sku.Status || sku.status || prod.status || 'active'),
                    }
                }
            }
        }
        return {
            found: false,
            item_id: null,
            sku_id: null,
            seller_sku: sellerSku,
            price: null,
            special_price: null,
            effective_price: null,
            quantity: null,
            sellable_quantity: null,
            occupy_quantity: null,
            warehouse_code: null,
            status: null,
            raw_error: 'SKU not returned by Daraz read-back',
        }
    } catch (err: any) {
        return {
            found: false,
            item_id: null,
            sku_id: null,
            seller_sku: sellerSku,
            price: null,
            special_price: null,
            effective_price: null,
            quantity: null,
            sellable_quantity: null,
            occupy_quantity: null,
            warehouse_code: null,
            status: null,
            raw_error: err?.response?.data?.message || err?.message || 'Read-back failed',
        }
    }
}

export async function resolveStoreRecord(
    supabase: any,
    storeIdOrName: string
): Promise<{ id: string; seller_account: string } | null> {
    const raw = (storeIdOrName || '').trim()
    if (!raw) return null
    const { data: stores } = await supabase
        .from('online_stores')
        .select('id, seller_account')
        .eq('is_active', true)
    const list = (stores || []) as Array<{ id: string; seller_account: string }>
    const byId = list.find((s) => s.id === raw)
    if (byId) return byId
    const lower = raw.toLowerCase()
    const exactName = list.find((s) => s.seller_account.trim().toLowerCase() === lower)
    if (exactName) return exactName
    const partial = list.find(
        (s) =>
            s.seller_account.trim().toLowerCase().includes(lower) ||
            lower.includes(s.seller_account.trim().toLowerCase())
    )
    return partial || null
}

function escapeXmlCdata(v: string): string {
    return v.replace(/]]>/g, ']]]]><![CDATA[>')
}

export interface UpdateDarazPriceInput {
    storeId: string
    storeName: string
    sellerSku: string
    approvedPrice: number
    campaignPrice?: number | null
    mCampaignPrice?: number | null
    productId?: string | null
    slot?: number | null
    actorId: string
    actorName: string
    source: 'erp_ui' | 'api' | 'cron'
    idempotencyKey?: string | null
    reportId?: string | null
}

export async function updateAndVerifyDarazPrice(input: UpdateDarazPriceInput) {
    const supabase = await createAdminClient()
    const idemKey = input.idempotencyKey
        ? `price:${input.storeId}:${input.sellerSku}:${input.idempotencyKey}`
        : null
    const cached = await checkActionIdempotency(supabase, idemKey)
    if (cached) return { ...cached, idempotent_replay: true }

    const targetPrice = Number(input.approvedPrice)
    if (!Number.isFinite(targetPrice) || targetPrice <= 0) {
        return {
            success: false,
            verified: false,
            error: 'approved_price must be a positive number',
        }
    }

    // Load current live price snapshot for before/after audit
    const { data: liveRow } = await supabase
        .from('daraz_live_prices')
        .select('price, special_price, sku_id, quantity')
        .eq('store_id', input.storeId)
        .ilike('seller_sku', input.sellerSku)
        .maybeSingle()

    const beforeSnapshot = {
        live_price: liveRow ? Number(liveRow.special_price || liveRow.price || 0) : null,
        live_mrp: liveRow?.price != null ? Number(liveRow.price) : null,
        special_price: liveRow?.special_price != null ? Number(liveRow.special_price) : null,
    }

    let accessToken: string
    try {
        accessToken = await getValidAccessToken(input.storeId, 'order')
    } catch (tokErr: any) {
        const msg = tokErr?.message || 'Store Daraz token unavailable'
        await appendDailyAuditEntry(supabase, {
            actor_id: input.actorId,
            actor_name: input.actorName,
            source: input.source,
            action: 'price_update',
            store_id: input.storeId,
            store_name: input.storeName,
            seller_sku: input.sellerSku,
            product_id: input.productId,
            before: beforeSnapshot,
            after: { approved_price: targetPrice, campaign_price: input.campaignPrice ?? null, m_campaign_price: input.mCampaignPrice ?? null },
            verified: false,
            success: false,
            error: msg,
            report_id: input.reportId,
        })
        return { success: false, verified: false, before: beforeSnapshot, error: msg }
    }

    // Regular MRP must always be >= SalePrice on Daraz
    const currentMrp = Number(liveRow?.price || 0)
    const regularPrice = currentMrp > targetPrice ? currentMrp : Math.ceil(targetPrice * 1.25)

    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const fmt = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const startDate = fmt(now)
    const endDate = fmt(new Date(now.getFullYear() + 4, now.getMonth(), now.getDate()))

    const identifierXml = liveRow?.sku_id
        ? `<SkuId>${liveRow.sku_id}</SkuId>`
        : `<SellerSku><![CDATA[${escapeXmlCdata(input.sellerSku)}]]></SellerSku>`

    const xmlPayload =
        `<Request><Product><Skus><Sku>` +
        `${identifierXml}` +
        `<Price>${regularPrice.toFixed(2)}</Price>` +
        `<SalePrice>${targetPrice.toFixed(2)}</SalePrice>` +
        `<SaleStartDate>${startDate}</SaleStartDate>` +
        `<SaleEndDate>${endDate}</SaleEndDate>` +
        `</Sku></Skus></Product></Request>`

    const params = buildSignedParams('/product/price_quantity/update', accessToken, {
        payload: xmlPayload,
    })

    let pushError: string | null = null
    try {
        const res = await axios.post(`${API_URL}/product/price_quantity/update`, null, {
            params,
            timeout: 20_000,
        })
        if (String(res.data?.code) !== '0') {
            const detail = res.data?.detail ? ` ${JSON.stringify(res.data.detail)}` : ''
            pushError = `${res.data?.message || 'Daraz API error ' + res.data?.code}${detail}`
        }
    } catch (err: any) {
        pushError = err?.response?.data?.message || err?.message || 'Daraz price push failed'
    }

    if (pushError) {
        const audit = await appendDailyAuditEntry(supabase, {
            actor_id: input.actorId,
            actor_name: input.actorName,
            source: input.source,
            action: 'price_update',
            store_id: input.storeId,
            store_name: input.storeName,
            seller_sku: input.sellerSku,
            product_id: input.productId,
            before: beforeSnapshot,
            after: { approved_price: targetPrice, campaign_price: input.campaignPrice ?? null, m_campaign_price: input.mCampaignPrice ?? null },
            verified: false,
            success: false,
            error: pushError,
            report_id: input.reportId,
        })
        return { success: false, verified: false, before: beforeSnapshot, error: pushError, audit_id: audit.id }
    }

    // Persist ERP prices into daraz_sku_prices and daraz_avg_prices
    const nowIso = new Date().toISOString()
    if (input.productId) {
        // Resolve slot if not provided
        let resolvedSlot = input.slot || null
        if (!resolvedSlot) {
            const { data: prod } = await supabase
                .from('products')
                .select('seller_sku1, seller_sku2, seller_sku3, seller_sku4')
                .eq('id', input.productId)
                .maybeSingle()
            if (prod) {
                for (let s = 1; s <= 4; s++) {
                    if (String((prod as any)[`seller_sku${s}`] || '').trim().toLowerCase() === input.sellerSku.trim().toLowerCase()) {
                        resolvedSlot = s
                        break
                    }
                }
            }
        }

        if (resolvedSlot && resolvedSlot >= 1 && resolvedSlot <= 4) {
            const { data: existingSlotRow } = await supabase
                .from('daraz_sku_prices')
                .select('*')
                .eq('product_id', String(input.productId))
                .eq('slot', resolvedSlot)
                .maybeSingle()

            await supabase.from('daraz_sku_prices').upsert(
                {
                    product_id: String(input.productId),
                    slot: resolvedSlot,
                    seller_sku: input.sellerSku,
                    market_price: targetPrice,
                    campaign_price:
                        input.campaignPrice !== undefined
                            ? input.campaignPrice
                            : (existingSlotRow?.campaign_price ?? null),
                    mega_campaign_price:
                        input.mCampaignPrice !== undefined
                            ? input.mCampaignPrice
                            : (existingSlotRow?.mega_campaign_price ?? null),
                    updated_at: nowIso,
                },
                { onConflict: 'product_id,slot' }
            )
        }

        const { data: existingAvgRow } = await supabase
            .from('daraz_avg_prices')
            .select('*')
            .eq('product_id', String(input.productId))
            .maybeSingle()

        await supabase.from('daraz_avg_prices').upsert(
            {
                product_id: String(input.productId),
                market_price: targetPrice,
                campaign_price:
                    input.campaignPrice !== undefined
                        ? input.campaignPrice
                        : (existingAvgRow?.campaign_price ?? null),
                mega_campaign_price:
                    input.mCampaignPrice !== undefined
                        ? input.mCampaignPrice
                        : (existingAvgRow?.mega_campaign_price ?? null),
                updated_at: nowIso,
            },
            { onConflict: 'product_id' }
        )
    }

    // Read-back verification from Daraz API
    const readBack = await readBackDarazSku(accessToken, input.sellerSku)
    const verified =
        readBack.found &&
        readBack.effective_price !== null &&
        Math.abs(readBack.effective_price - targetPrice) <= 1

    const verificationNote = verified
        ? `Verified live on Daraz: NPR ${readBack.effective_price} (MRP ${readBack.price})`
        : readBack.found
            ? `Daraz returned NPR ${readBack.effective_price} (expected ${targetPrice}; Daraz cache may take a few seconds)`
            : `Read-back skipped/unavailable: ${readBack.raw_error || 'not found'}`

    // Sync local daraz_live_prices cache immediately
    await supabase.from('daraz_live_prices').upsert(
        {
            store_id: input.storeId,
            store_name: input.storeName,
            seller_sku: input.sellerSku,
            sku_id: readBack.sku_id || liveRow?.sku_id || null,
            price: readBack.price ?? regularPrice,
            special_price: readBack.special_price ?? targetPrice,
            quantity: readBack.quantity ?? (liveRow?.quantity ?? 0),
            updated_at: nowIso,
        },
        { onConflict: 'store_id,seller_sku' }
    )

    // Also keep daraz_listings price fresh if present
    await supabase
        .from('daraz_listings')
        .update({
            price: readBack.price ?? regularPrice,
            special_price: readBack.special_price ?? targetPrice,
            last_synced_at: nowIso,
            updated_at: nowIso,
        })
        .eq('store_id', input.storeId)
        .ilike('seller_sku', input.sellerSku)

    await revalidateDarazAvgPricesCache()

    const afterSnapshot = {
        daraz_price: targetPrice,
        live_mrp: readBack.price ?? regularPrice,
        campaign_price: input.campaignPrice ?? null,
        m_campaign_price: input.mCampaignPrice ?? null,
        verified_live_price: readBack.effective_price,
    }

    const audit = await appendDailyAuditEntry(supabase, {
        actor_id: input.actorId,
        actor_name: input.actorName,
        source: input.source,
        action: 'price_update',
        store_id: input.storeId,
        store_name: input.storeName,
        seller_sku: input.sellerSku,
        product_id: input.productId,
        before: beforeSnapshot,
        after: afterSnapshot,
        verified,
        verification_note: verificationNote,
        success: true,
        report_id: input.reportId,
    })

    const result = {
        success: true,
        verified,
        verification_note: verificationNote,
        store_id: input.storeId,
        store_name: input.storeName,
        seller_sku: input.sellerSku,
        before: beforeSnapshot,
        after: afterSnapshot,
        read_back: readBack,
        audit_id: audit.id,
        updated_at: nowIso,
    }

    await saveActionIdempotency(supabase, idemKey, result)
    return result
}

export interface UpdateDarazStockInput {
    storeId: string
    storeName: string
    sellerSku: string
    quantity: number
    isStockOut?: boolean
    reservedOrderQty?: number | null
    productId?: string | null
    actorId: string
    actorName: string
    source: 'erp_ui' | 'api' | 'cron'
    idempotencyKey?: string | null
    reportId?: string | null
}

async function tryDarazSellableStockUpdate(
    accessToken: string,
    opts: {
        itemId: string | null
        skuId: string | null
        sellerSku: string
        sellableQuantity: number
        warehouseCode?: string | null
    }
): Promise<{ ok: boolean; error?: string }> {
    try {
        const idParts: string[] = []
        if (opts.itemId) idParts.push(`<ItemId>${opts.itemId}</ItemId>`)
        if (opts.skuId) idParts.push(`<SkuId>${opts.skuId}</SkuId>`)
        idParts.push(`<SellerSku><![CDATA[${escapeXmlCdata(opts.sellerSku)}]]></SellerSku>`)

        const qtyXml = opts.warehouseCode
            ? `<MultiWarehouseInventories><MultiWarehouseInventory><WarehouseCode><![CDATA[${escapeXmlCdata(opts.warehouseCode)}]]></WarehouseCode><SellableQuantity>${opts.sellableQuantity}</SellableQuantity></MultiWarehouseInventory></MultiWarehouseInventories>`
            : `<SellableQuantity>${opts.sellableQuantity}</SellableQuantity>`

        const xmlPayload = `<Request><Product><Skus><Sku>${idParts.join('')}${qtyXml}</Sku></Skus></Product></Request>`
        const params = buildSignedParams('/product/stock/sellable/update', accessToken, {
            payload: xmlPayload,
        })
        const res = await axios.post(`${API_URL}/product/stock/sellable/update`, null, {
            params,
            timeout: 20_000,
        })
        if (String(res.data?.code) === '0') {
            return { ok: true }
        }
        const detail = res.data?.detail ? ` ${JSON.stringify(res.data.detail)}` : ''
        return {
            ok: false,
            error: `${res.data?.message || 'Daraz API error ' + res.data?.code}${detail}`,
        }
    } catch (err: any) {
        return {
            ok: false,
            error: err?.response?.data?.message || err?.message || 'Sellable stock update failed',
        }
    }
}

export async function updateAndVerifyDarazStock(input: UpdateDarazStockInput) {
    const supabase = await createAdminClient()
    const idemKey = input.idempotencyKey
        ? `stock:${input.storeId}:${input.sellerSku}:${input.idempotencyKey}`
        : null
    const cached = await checkActionIdempotency(supabase, idemKey)
    if (cached) return { ...cached, idempotent_replay: true }

    const requestedQty = Math.floor(Number(input.quantity))
    if (!Number.isFinite(requestedQty) || requestedQty < 0) {
        return {
            success: false,
            verified: false,
            error: 'quantity must be a non-negative integer',
        }
    }

    const isStockOut = Boolean(input.isStockOut) || requestedQty === 0

    const { data: liveRow } = await supabase
        .from('daraz_live_prices')
        .select('price, special_price, sku_id, quantity')
        .eq('store_id', input.storeId)
        .ilike('seller_sku', input.sellerSku)
        .maybeSingle()

    const beforeSnapshot = {
        quantity: liveRow?.quantity != null ? Number(liveRow.quantity) : null,
    }

    let accessToken: string
    try {
        accessToken = await getValidAccessToken(input.storeId, 'order')
    } catch (tokErr: any) {
        const msg = tokErr?.message || 'Store Daraz token unavailable'
        await appendDailyAuditEntry(supabase, {
            actor_id: input.actorId,
            actor_name: input.actorName,
            source: input.source,
            action: 'stock_update',
            store_id: input.storeId,
            store_name: input.storeName,
            seller_sku: input.sellerSku,
            product_id: input.productId,
            before: beforeSnapshot,
            after: { quantity: requestedQty },
            verified: false,
            success: false,
            error: msg,
            report_id: input.reportId,
        })
        return { success: false, verified: false, before: beforeSnapshot, error: msg }
    }

    // Read current live SKU state from Daraz BEFORE pushing so we always have:
    //   1) exact SkuId / ItemId / warehouseCode (even if daraz_live_prices cache is stale/empty)
    //   2) exact live occupy_quantity (Pending/Packed orders reserved on Daraz — Daraz rejects total Quantity < occupy!)
    const preRead = await readBackDarazSku(accessToken, input.sellerSku)
    const liveOccupy = preRead.found && preRead.occupy_quantity != null && preRead.occupy_quantity > 0
        ? preRead.occupy_quantity
        : 0
    const erpReserved = input.reservedOrderQty != null && input.reservedOrderQty > 0
        ? Math.floor(Number(input.reservedOrderQty))
        : 0
    const effectiveReserved = Math.max(liveOccupy, erpReserved)

    // When marking Out of Stock, total Quantity must equal reserved Pending/Packed orders so Sellable Stock becomes 0!
    const qty = isStockOut ? Math.max(requestedQty, effectiveReserved) : requestedQty
    const resolvedSkuId = preRead.sku_id || liveRow?.sku_id || null
    const resolvedItemId = preRead.item_id || null

    const identifierXml = resolvedSkuId
        ? `${resolvedItemId ? `<ItemId>${resolvedItemId}</ItemId>` : ''}<SkuId>${resolvedSkuId}</SkuId><SellerSku><![CDATA[${escapeXmlCdata(preRead.seller_sku || input.sellerSku)}]]></SellerSku>`
        : `<SellerSku><![CDATA[${escapeXmlCdata(input.sellerSku)}]]></SellerSku>`

    const pushPriceQuantity = async (targetTotalQty: number): Promise<string | null> => {
        const xmlPayload = `<Request><Product><Skus><Sku>${identifierXml}<Quantity>${targetTotalQty}</Quantity></Sku></Skus></Product></Request>`
        const params = buildSignedParams('/product/price_quantity/update', accessToken, {
            payload: xmlPayload,
        })
        try {
            const res = await axios.post(`${API_URL}/product/price_quantity/update`, null, {
                params,
                timeout: 20_000,
            })
            if (String(res.data?.code) !== '0') {
                const detail = res.data?.detail ? ` ${JSON.stringify(res.data.detail)}` : ''
                return `${res.data?.message || 'Daraz API error ' + res.data?.code}${detail}`
            }
            return null
        } catch (err: any) {
            return err?.response?.data?.message || err?.message || 'Daraz stock push failed'
        }
    }

    let pushError = await pushPriceQuantity(qty)
    let usedSellableApi = false

    // If /product/price_quantity/update failed (e.g. Daraz multi-warehouse or allocated stock constraint),
    // automatically try Daraz's dedicated /product/stock/sellable/update endpoint (SellableQuantity = 0 for Stock Out!)
    if (pushError) {
        const targetSellable = isStockOut ? 0 : Math.max(0, qty - effectiveReserved)
        const sellRes = await tryDarazSellableStockUpdate(accessToken, {
            itemId: resolvedItemId,
            skuId: resolvedSkuId,
            sellerSku: preRead.seller_sku || input.sellerSku,
            sellableQuantity: targetSellable,
            warehouseCode: preRead.warehouse_code,
        })
        if (sellRes.ok) {
            pushError = null
            usedSellableApi = true
        } else if (sellRes.error) {
            pushError = `${pushError} | Sellable fallback: ${sellRes.error}`
        }
    }

    if (pushError) {
        const audit = await appendDailyAuditEntry(supabase, {
            actor_id: input.actorId,
            actor_name: input.actorName,
            source: input.source,
            action: 'stock_update',
            store_id: input.storeId,
            store_name: input.storeName,
            seller_sku: input.sellerSku,
            product_id: input.productId,
            before: beforeSnapshot,
            after: { quantity: qty, reserved_order_qty: effectiveReserved },
            verified: false,
            success: false,
            error: pushError,
            report_id: input.reportId,
        })
        return { success: false, verified: false, before: beforeSnapshot, error: pushError, audit_id: audit.id }
    }

    // Brief pause for Daraz warehouse replication, then read-back verify
    await new Promise((r) => setTimeout(r, 700))
    let readBack = await readBackDarazSku(accessToken, input.sellerSku)

    const isReadBackVerified = (rb: DarazSkuReadBack): boolean => {
        if (!rb.found) return false
        if (isStockOut) {
            if (rb.sellable_quantity !== null) return rb.sellable_quantity === 0
            return rb.quantity === qty
        }
        return rb.quantity === qty || (rb.sellable_quantity !== null && rb.sellable_quantity === qty)
    }

    let verified = isReadBackVerified(readBack)

    // CRITICAL FIX: Sometimes Daraz returns code=0 on /product/price_quantity/update on multi-warehouse SKUs
    // WITHOUT actually changing sellable stock! If read-back shows it didn't change, immediately retry via /product/stock/sellable/update!
    if (!verified && !usedSellableApi && readBack.found) {
        const targetSellable = isStockOut ? 0 : Math.max(0, qty - (readBack.occupy_quantity ?? effectiveReserved))
        const sellRes = await tryDarazSellableStockUpdate(accessToken, {
            itemId: readBack.item_id || resolvedItemId,
            skuId: readBack.sku_id || resolvedSkuId,
            sellerSku: readBack.seller_sku || input.sellerSku,
            sellableQuantity: targetSellable,
            warehouseCode: readBack.warehouse_code || preRead.warehouse_code,
        })
        if (sellRes.ok) {
            usedSellableApi = true
            await new Promise((r) => setTimeout(r, 700))
            readBack = await readBackDarazSku(accessToken, input.sellerSku)
            verified = isReadBackVerified(readBack)
        }
    }

    // If Daraz read-back CONFIRMS stock is still NOT out of stock (e.g. still 79 sellable!), do NOT falsely report success!
    const actualStillNonZeroOnStockOut =
        isStockOut &&
        readBack.found &&
        !verified &&
        ((readBack.sellable_quantity !== null && readBack.sellable_quantity > 0) ||
            (readBack.sellable_quantity === null && readBack.quantity !== null && readBack.quantity > effectiveReserved))

    const finalQty = readBack.found && readBack.quantity !== null ? readBack.quantity : qty
    const finalSellable = readBack.found ? readBack.sellable_quantity : (isStockOut ? 0 : qty)
    const finalOccupy = readBack.found && readBack.occupy_quantity != null ? readBack.occupy_quantity : effectiveReserved

    const verificationNote = verified
        ? isStockOut && finalOccupy > 0
            ? `Verified live on Daraz: Sellable = 0 (Total = ${finalQty}, ${finalOccupy} Pending/Packed reserved)`
            : `Verified live on Daraz: stock = ${finalQty}`
        : actualStillNonZeroOnStockOut
            ? `Daraz did NOT stock out! Live stock is still ${finalQty}${finalSellable !== null ? ` (Sellable: ${finalSellable})` : ''}${finalOccupy > 0 ? `, Reserved: ${finalOccupy}` : ''}`
            : readBack.found
                ? `Daraz returned stock ${readBack.quantity} (expected ${qty}; warehouse cache may lag briefly)`
                : `Read-back unavailable: ${readBack.raw_error || 'not found'}`

    const nowIso = new Date().toISOString()
    await supabase.from('daraz_live_prices').upsert(
        {
            store_id: input.storeId,
            store_name: input.storeName,
            seller_sku: input.sellerSku,
            sku_id: readBack.sku_id || resolvedSkuId || null,
            price: readBack.price ?? liveRow?.price ?? null,
            special_price: readBack.special_price ?? liveRow?.special_price ?? null,
            quantity: finalQty,
            updated_at: nowIso,
        },
        { onConflict: 'store_id,seller_sku' }
    )

    await revalidateDarazAvgPricesCache()

    const succeeded = !actualStillNonZeroOnStockOut
    const afterSnapshot = {
        quantity: qty,
        reserved_order_qty: finalOccupy,
        verified_live_quantity: readBack.quantity,
        verified_sellable_quantity: readBack.sellable_quantity,
        used_sellable_api: usedSellableApi,
    }

    const audit = await appendDailyAuditEntry(supabase, {
        actor_id: input.actorId,
        actor_name: input.actorName,
        source: input.source,
        action: 'stock_update',
        store_id: input.storeId,
        store_name: input.storeName,
        seller_sku: input.sellerSku,
        product_id: input.productId,
        before: beforeSnapshot,
        after: afterSnapshot,
        verified,
        verification_note: verificationNote,
        success: succeeded,
        error: succeeded ? null : verificationNote,
        report_id: input.reportId,
    })

    const result = {
        success: succeeded,
        verified,
        verification_note: verificationNote,
        error: succeeded ? undefined : verificationNote,
        store_id: input.storeId,
        store_name: input.storeName,
        seller_sku: input.sellerSku,
        reserved_order_qty: finalOccupy,
        before: beforeSnapshot,
        after: afterSnapshot,
        read_back: readBack,
        audit_id: audit.id,
        updated_at: nowIso,
    }

    if (succeeded) await saveActionIdempotency(supabase, idemKey, result)
    return result
}
