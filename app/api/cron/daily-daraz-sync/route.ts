import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { syncLiveSellerPrices } from '@/features/sales/actions/avg-price-actions'
import { syncDarazListingsAction } from '@/features/inventory/actions/daraz-listings-sync'
import {
    buildDailyAnalysisReport,
    getNepalDateStr,
    resolveScheduledStoreForDate,
} from '@/lib/daraz/daily-analysis-service'
import { resolveStoreRecord } from '@/lib/daraz/daraz-live-updater'
import { authenticateConnectorRequest } from '@/lib/claude/connector-auth'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

async function authorizeCronOrConnector(req: NextRequest): Promise<boolean> {
    const cronSecret = process.env.CRON_SECRET
    if (cronSecret) {
        const authHeader = req.headers.get('x-cron-secret') || req.headers.get('authorization')
        const querySecret = req.nextUrl.searchParams.get('secret')
        if (
            authHeader === cronSecret ||
            authHeader === `Bearer ${cronSecret}` ||
            querySecret === cronSecret
        ) {
            return true
        }
    }
    // Also allow valid Connector Token
    const connAuth = await authenticateConnectorRequest(req)
    if (connAuth.ok) return true

    // If no CRON_SECRET configured in env, allow Vercel cron invocations
    if (!cronSecret) return true
    return false
}

async function handleDailySync(req: NextRequest) {
    const startedAt = Date.now()
    const authorized = await authorizeCronOrConnector(req)
    if (!authorized) {
        return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
    }

    try {
        const supabase = await createAdminClient()
        const sp = req.nextUrl.searchParams
        const dateStr = getNepalDateStr(sp.get('date'))
        const storeParam = (sp.get('store') || '').trim()
        const syncAll = sp.get('all') === 'true'
        const forceRun = sp.get('force') === 'true' || Boolean(storeParam) || syncAll

        const rotation = await resolveScheduledStoreForDate(supabase, dateStr)

        if (!forceRun && !rotation.should_run_today) {
            return NextResponse.json({
                success: true,
                skipped: true,
                reason: `Saturday rotation is disabled (${rotation.day_name}, ${dateStr}). Enable Saturday in Daily Analysis settings or pass ?force=true.`,
                date: dateStr,
                rotation,
            })
        }

        let targetStoreId: string | undefined = undefined
        let targetStoreName = 'All Stores'

        if (!syncAll) {
            if (storeParam) {
                const resolved = await resolveStoreRecord(supabase, storeParam)
                if (!resolved) {
                    return NextResponse.json(
                        { success: false, error: `Store "${storeParam}" not found` },
                        { status: 404 }
                    )
                }
                targetStoreId = resolved.id
                targetStoreName = resolved.seller_account
            } else if (rotation.scheduled_store) {
                targetStoreId = rotation.scheduled_store.id
                targetStoreName = rotation.scheduled_store.name
            }
        }

        // 1. Sync live prices & stock from Daraz API
        const liveSync = await syncLiveSellerPrices({
            storeId: targetStoreId,
            useAdminClient: true,
        })

        // 2. Sync Daraz listings (titles, descriptions, highlights, content scores, unmatched SKUs)
        const listingsSync = await syncDarazListingsAction({
            storeId: targetStoreId,
            skipAuthCheck: true,
        })

        // 3. Generate fresh Daily Analysis summary for WhatsApp/Telegram notification
        const report = await buildDailyAnalysisReport(supabase, {
            date: dateStr,
            store: targetStoreId || 'all',
            forceFresh: true,
        })

        return NextResponse.json({
            success: true,
            date: dateStr,
            day_name: rotation.day_name,
            store: report.store || { id: targetStoreId || 'all', name: targetStoreName },
            last_synced_at: report.last_synced_at,
            live_sync: {
                success: liveSync.success,
                count: liveSync.count ?? 0,
                message: liveSync.message,
            },
            listings_sync: {
                success: listingsSync.success,
                matched: listingsSync.totalMatched,
                unmatched: listingsSync.totalUnmatched,
                removed: listingsSync.totalRemoved,
                stores: listingsSync.stores,
            },
            report_id: report.id,
            report_url: report.report_url,
            summary: report.summary,
            summary_message: report.summary_message,
            elapsed_ms: Date.now() - startedAt,
            triggered_at: new Date().toISOString(),
        })
    } catch (err: any) {
        console.error('[Cron-DailyDarazSync] Error:', err)
        return NextResponse.json(
            {
                success: false,
                error: err?.message || 'Daily Daraz sync failed',
                elapsed_ms: Date.now() - startedAt,
            },
            { status: 500 }
        )
    }
}

export async function GET(req: NextRequest) {
    return handleDailySync(req)
}

export async function POST(req: NextRequest) {
    return handleDailySync(req)
}
