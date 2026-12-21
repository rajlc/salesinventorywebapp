import { revalidateDarazAvgPricesCache } from '@/features/sales/actions/avg-price-actions'

export interface PushedSkuSlot {
    slot: number
    sellerSku?: string | null
}

export interface SyncPushedAvgPricesParams {
    productId: string
    slots?: PushedSkuSlot[]
    marketPrice?: number | string | null
    campaignPrice?: number | string | null
    megaCampaignPrice?: number | string | null
}

function parsePositivePrice(val: unknown): number | null {
    if (val === undefined || val === null) return null
    const str = String(val).trim()
    if (!str) return null
    const num = Number(str)
    return Number.isFinite(num) && num > 0 ? num : null
}

/**
 * Syncs pushed product pricing (Sales Price -> market_price, Campaign Price -> campaign_price,
 * M Campaign Price -> mega_campaign_price) to both `daraz_avg_prices` and per-SKU `daraz_sku_prices`,
 * then clears the Average Sales Price cache so /dashboard/sales/daraz/average-sales-price updates immediately.
 */
export async function syncPushedPricesToAvgSalesPrice(
    supabase: any,
    params: SyncPushedAvgPricesParams
): Promise<void> {
    const productId = params.productId ? String(params.productId) : ''
    if (!productId) return

    const marketPriceNum = parsePositivePrice(params.marketPrice)
    const campaignPriceNum = parsePositivePrice(params.campaignPrice)
    const megaCampaignPriceNum = parsePositivePrice(params.megaCampaignPrice)

    if (marketPriceNum === null && campaignPriceNum === null && megaCampaignPriceNum === null) {
        await revalidateDarazAvgPricesCache().catch(() => {})
        return
    }

    const nowIso = new Date().toISOString()

    // 1. Upsert global product prices in `daraz_avg_prices` (only updates non-null provided fields)
    const avgPayload: Record<string, any> = {
        product_id: productId,
        updated_at: nowIso
    }
    if (marketPriceNum !== null) avgPayload.market_price = marketPriceNum
    if (campaignPriceNum !== null) avgPayload.campaign_price = campaignPriceNum
    if (megaCampaignPriceNum !== null) avgPayload.mega_campaign_price = megaCampaignPriceNum

    const { error: avgErr } = await supabase
        .from('daraz_avg_prices')
        .upsert(avgPayload, { onConflict: 'product_id' })

    if (avgErr) {
        console.error(`[SyncAvgPrices] Failed to upsert daraz_avg_prices for ${productId}:`, avgErr.message)
    }

    // 2. Upsert per-slot prices in `daraz_sku_prices` so Live 1-4 cards & SKU price modal show exact pushed prices
    const validSlots = (params.slots || []).filter(s => s.slot >= 1 && s.slot <= 4)
    if (validSlots.length > 0) {
        try {
            const dedupMap = new Map<number, PushedSkuSlot>()
            for (const s of validSlots) {
                dedupMap.set(s.slot, s)
            }
            const uniqueSlots = Array.from(dedupMap.values())

            const { data: existingRows } = await supabase
                .from('daraz_sku_prices')
                .select('slot, seller_sku, market_price, campaign_price, mega_campaign_price')
                .eq('product_id', productId)

            const existingBySlot = new Map<number, any>()
            for (const r of existingRows || []) {
                existingBySlot.set(Number(r.slot), r)
            }

            const skuRows = uniqueSlots.map(({ slot, sellerSku }) => {
                const prev = existingBySlot.get(slot)
                return {
                    product_id: productId,
                    slot,
                    seller_sku: (sellerSku && String(sellerSku).trim()) || prev?.seller_sku || null,
                    market_price: marketPriceNum ?? (prev?.market_price != null ? Number(prev.market_price) : null),
                    campaign_price: campaignPriceNum ?? (prev?.campaign_price != null ? Number(prev.campaign_price) : null),
                    mega_campaign_price: megaCampaignPriceNum ?? (prev?.mega_campaign_price != null ? Number(prev.mega_campaign_price) : null),
                    updated_at: nowIso
                }
            })

            const { error: skuErr } = await supabase
                .from('daraz_sku_prices')
                .upsert(skuRows, { onConflict: 'product_id,slot' })

            if (skuErr) {
                console.warn(`[SyncAvgPrices] daraz_sku_prices upsert warning for ${productId}:`, skuErr.message)
            }
        } catch (err: any) {
            console.warn(`[SyncAvgPrices] daraz_sku_prices sync skipped for ${productId}:`, err?.message || err)
        }
    }

    // 3. Revalidate Average Sales Price in-memory cache + Next.js route cache
    await revalidateDarazAvgPricesCache().catch(() => {})
}
