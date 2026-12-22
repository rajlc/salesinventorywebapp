import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getRequestListingScope } from '@/lib/daraz/listing-access'
import {
    buildDailyAnalysisReport,
    saveDailyRotationConfig,
    type DailyRotationConfig,
} from '@/lib/daraz/daily-analysis-service'
import { syncLiveSellerPrices } from '@/features/sales/actions/avg-price-actions'
import { syncDarazListingsAction } from '@/features/inventory/actions/daraz-listings-sync'

export const maxDuration = 300

// GET /api/daraz/daily-analysis?date=YYYY-MM-DD&store=<id|all>&fresh=1
export async function GET(req: NextRequest) {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) {
            return NextResponse.json({ success: false, error: 'Not authenticated' }, { status: 401 })
        }

        const sp = req.nextUrl.searchParams
        const date = sp.get('date') || undefined
        const store = sp.get('store') || undefined
        const forceFresh = sp.get('fresh') === '1'

        const supabase = await createAdminClient()
        const report = await buildDailyAnalysisReport(supabase, {
            date,
            store,
            scope,
            forceFresh,
        })

        return NextResponse.json({ success: true, data: report })
    } catch (err: any) {
        console.error('[API GET /api/daraz/daily-analysis] Error:', err)
        return NextResponse.json({ success: false, error: err?.message || 'Failed to load daily analysis' }, { status: 500 })
    }
}

// POST /api/daraz/daily-analysis
// Supports:
//   { action: 'sync', storeId?: string, includeListings?: boolean }
//   { action: 'save_rotation', config: DailyRotationConfig }
export async function POST(req: NextRequest) {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) {
            return NextResponse.json({ success: false, error: 'Not authenticated' }, { status: 401 })
        }
        if (!scope.canEdit) {
            return NextResponse.json({ success: false, error: 'You have view-only permission' }, { status: 403 })
        }

        const body = await req.json().catch(() => ({}))
        const supabase = await createAdminClient()

        if (body.action === 'save_rotation' && body.config) {
            const saved = await saveDailyRotationConfig(supabase, body.config as DailyRotationConfig)
            return NextResponse.json({ success: true, config: saved })
        }

        if (body.action === 'sync') {
            const storeId = body.storeId && body.storeId !== 'all' ? String(body.storeId) : undefined
            if (scope.restricted && storeId && !scope.allowedStoreIds.includes(storeId)) {
                return NextResponse.json({ success: false, error: 'No permission for this store' }, { status: 403 })
            }

            const liveSync = await syncLiveSellerPrices({
                storeId,
                useAdminClient: true,
            })

            let listingsSync = null
            if (body.includeListings !== false) {
                listingsSync = await syncDarazListingsAction({
                    storeId,
                    skipAuthCheck: true,
                })
            }

            return NextResponse.json({
                success: true,
                live_sync: liveSync,
                listings_sync: listingsSync,
            })
        }

        return NextResponse.json({ success: false, error: 'Unknown action' }, { status: 400 })
    } catch (err: any) {
        console.error('[API POST /api/daraz/daily-analysis] Error:', err)
        return NextResponse.json({ success: false, error: err?.message || 'Action failed' }, { status: 500 })
    }
}
