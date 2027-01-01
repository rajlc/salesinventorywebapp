import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getRequestListingScope } from '@/lib/daraz/listing-access'
import { requireApiAuth } from '@/lib/auth/api-auth'
import { withMemoryCache, invalidateMemoryCachePrefix } from '@/lib/cache/memory-cache'

export interface ListingPriceSettings {
    salesProfitPercent: number
    campaignDiscountPercent: number
    megaCampaignDiscountPercent: number
}

export const DEFAULT_LISTING_PRICE_SETTINGS: ListingPriceSettings = {
    salesProfitPercent: 20,
    campaignDiscountPercent: 5,
    megaCampaignDiscountPercent: 5,
}

const SETTINGS_KEY = 'daraz_listing_price_settings'

function sanitizeSettings(raw: any): ListingPriceSettings {
    const parseNum = (val: unknown, fallback: number, min: number, max: number) => {
        const n = Number(val)
        if (!Number.isFinite(n)) return fallback
        return Math.min(max, Math.max(min, Number(n.toFixed(2))))
    }

    return {
        salesProfitPercent: parseNum(raw?.salesProfitPercent, DEFAULT_LISTING_PRICE_SETTINGS.salesProfitPercent, 0, 500),
        campaignDiscountPercent: parseNum(raw?.campaignDiscountPercent, DEFAULT_LISTING_PRICE_SETTINGS.campaignDiscountPercent, 0, 95),
        megaCampaignDiscountPercent: parseNum(raw?.megaCampaignDiscountPercent, DEFAULT_LISTING_PRICE_SETTINGS.megaCampaignDiscountPercent, 0, 95),
    }
}

// GET /api/daraz/listing-price-settings
export async function GET() {
    const authErr = await requireApiAuth()
    if (authErr) return authErr

    try {
        const settings = await withMemoryCache('daraz_listing_price_settings:v1', 60_000, async () => {
            const supabase = await createAdminClient()
            const { data } = await supabase
                .from('app_settings')
                .select('value')
                .eq('key', SETTINGS_KEY)
                .maybeSingle()

            return sanitizeSettings(data?.value)
        })
        return NextResponse.json({ success: true, settings })
    } catch (err: any) {
        console.warn('[ListingPriceSettings] GET fallback to defaults:', err?.message || err)
        return NextResponse.json({ success: true, settings: DEFAULT_LISTING_PRICE_SETTINGS })
    }
}

// POST /api/daraz/listing-price-settings
export async function POST(request: NextRequest) {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) {
            return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })
        }
        if (!scope.canEdit) {
            return NextResponse.json({ error: 'You have view-only access to Daraz Listing' }, { status: 403 })
        }

        const body = await request.json()
        const settings = sanitizeSettings(body)

        const supabase = await createAdminClient()
        const { error } = await supabase
            .from('app_settings')
            .upsert(
                {
                    key: SETTINGS_KEY,
                    value: settings,
                    updated_at: new Date().toISOString(),
                },
                { onConflict: 'key' }
            )

        if (error) throw error

        invalidateMemoryCachePrefix('daraz_listing_price_settings:')
        return NextResponse.json({ success: true, settings })
    } catch (err: any) {
        console.error('[ListingPriceSettings] POST error:', err?.message || err)
        return NextResponse.json({ error: err?.message || 'Failed to save price settings' }, { status: 500 })
    }
}
