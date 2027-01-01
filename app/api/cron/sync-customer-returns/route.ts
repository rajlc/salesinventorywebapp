import { NextRequest, NextResponse, after } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { syncDarazCustomerReturns } from '@/lib/daraz/customer-return-sync-service'
import { RETURN_ALERT_BATCH_DELAY_MS, waitAndFlushReturnOrderAlerts } from '@/lib/daraz/return-order-alert-service'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function GET(request: NextRequest) {
    const cronSecret = process.env.CRON_SECRET
    if (cronSecret) {
        const authHeader = request.headers.get('x-cron-secret')
        const querySecret = request.nextUrl.searchParams.get('secret')
        if (authHeader !== cronSecret && querySecret !== cronSecret) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
        }
    }

    const daysParam = request.nextUrl.searchParams.get('days')
    const silentParam = request.nextUrl.searchParams.get('silent')
    const storeId = request.nextUrl.searchParams.get('storeId') || undefined
    const daysBack = daysParam ? parseInt(daysParam, 10) : 14
    const silent = silentParam === 'true' || silentParam === '1'

    try {
        const summary = await syncDarazCustomerReturns({
            daysBack: Number.isFinite(daysBack) ? daysBack : 14,
            silent,
            storeId,
        })

        if (summary.totalAlertsQueued > 0) {
            after(async () => {
                await waitAndFlushReturnOrderAlerts(createAdminClient, RETURN_ALERT_BATCH_DELAY_MS)
            })
        }

        return NextResponse.json(summary)
    } catch (err: any) {
        console.error('[Cron/sync-customer-returns] Error:', err?.message || err)
        return NextResponse.json(
            { success: false, error: err?.message || 'Customer return sync failed' },
            { status: 500 }
        )
    }
}

export async function POST(request: NextRequest) {
    return GET(request)
}
