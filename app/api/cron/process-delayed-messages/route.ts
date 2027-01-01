import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { processPendingDelayedMessagesAction } from '@/features/chat/actions/chat-actions'
import { flushDueReturnOrderAlerts } from '@/lib/daraz/return-order-alert-service'
import { maybeRunScheduledCustomerReturnSync } from '@/lib/daraz/customer-return-sync-service'

export const dynamic = 'force-dynamic'
export const maxDuration = 60 // Allow Vercel execution up to 60s

export async function GET(request: NextRequest) {
    const startTime = Date.now()

    // --- Authorization: require CRON_SECRET to prevent public abuse ---
    const cronSecret = process.env.CRON_SECRET
    if (cronSecret) {
        const authHeader = request.headers.get('x-cron-secret')
        const querySecret = request.nextUrl.searchParams.get('secret')
        if (authHeader !== cronSecret && querySecret !== cronSecret) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
        }
    }

    try {
        const searchParams = request.nextUrl.searchParams
        const limitParam = searchParams.get('limit')
        const limit = limitParam ? parseInt(limitParam, 10) : 10

        console.log(`[Cron] Checking for pending automated messages (limit: ${limit})...`)

        const res = await processPendingDelayedMessagesAction(limit)

        // Automatically poll Daraz Customer Returns every ~15 min (zero extra cron setup needed)
        // and flush any due batched Telegram Return Order Alerts (1-minute window safety net)
        let customerReturnsSynced = 0
        let returnAlertsFlushed = 0
        try {
            const adminSb = await createAdminClient()
            const retSync = await maybeRunScheduledCustomerReturnSync(adminSb, 15)
            if (retSync.ran && retSync.summary) {
                customerReturnsSynced = retSync.summary.totalUpdated || 0
            }
            const flushRes = await flushDueReturnOrderAlerts(adminSb)
            if (flushRes.sent) returnAlertsFlushed = flushRes.claimed
        } catch (retFlushErr: any) {
            console.warn('[Cron] Customer return sync / alert flush warning:', retFlushErr?.message)
        }

        // If Supabase is unreachable, return 200 so cron-job.org doesn't
        // count it as a failure and doesn't auto-disable the job
        if (!res.success && res.error) {
            console.warn('[Cron] Processor returned error (Supabase may be recovering):', res.error)
            return NextResponse.json({
                success: false,
                skipped: true,
                reason: 'Database temporarily unavailable — will retry next run',
                elapsed_ms: Date.now() - startTime
            }, { status: 200 }) // ← 200 so cron-job.org doesn't count as failure
        }

        // Trigger retention policy cleanup function in Supabase at most once per day (around 02:00 UTC)
        // Running this on every 1-5 min cron tick previously caused constant Disk IO & WAL churn on Free Tier
        const nowUtc = new Date()
        const shouldRunRetentionCleanup = nowUtc.getUTCHours() === 2 && nowUtc.getUTCMinutes() < 5
        if (shouldRunRetentionCleanup) {
            try {
                const supabase = await createAdminClient()
                const { error: cleanError } = await supabase.rpc('clean_daraz_chat_messages')
                if (cleanError) {
                    console.warn('[Cron] Cleanup function warning (non-critical):', cleanError.message)
                } else {
                    console.log('[Cron] ✅ Daily message retention cleanup completed.')
                }

                // Also delete sent/failed delayed messages older than 30 days (they are never needed after delivery)
                const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
                const { count: deletedDelayed, error: delayedCleanError } = await supabase
                    .from('daraz_delayed_messages')
                    .delete({ count: 'exact' })
                    .in('status', ['sent', 'failed'])
                    .lt('updated_at', cutoff)
                if (delayedCleanError) {
                    console.warn('[Cron] Delayed-message cleanup warning (non-critical):', delayedCleanError.message)
                } else {
                    console.log(`[Cron] ✅ Deleted ${deletedDelayed ?? 0} stale delayed messages (>30 days old).`)
                }

                // Also prune sent/failed return alerts older than 30 days
                await supabase
                    .from('daraz_return_alert_queue')
                    .delete()
                    .in('alert_status', ['sent', 'failed'])
                    .lt('updated_at', cutoff)
            } catch (cleanErr: any) {
                console.warn('[Cron] Cleanup skipped (non-critical):', cleanErr.message)
            }
        }

        return NextResponse.json({
            success: true,
            processed: res.processed || 0,
            customer_returns_synced: customerReturnsSynced,
            return_alerts_flushed: returnAlertsFlushed,
            elapsed_ms: Date.now() - startTime
        })

    } catch (err: any) {
        console.error('[Cron] Critical error in delayed processor:', err.message)

        // Return 200 with error detail instead of 500 to prevent cron-job.org
        // from disabling the job during transient Supabase outages
        const isSupabaseDown = err.message?.includes('522') ||
                               err.message?.includes('ECONNREFUSED') ||
                               err.message?.includes('fetch failed') ||
                               err.message?.includes('network')

        if (isSupabaseDown) {
            return NextResponse.json({
                success: false,
                skipped: true,
                reason: 'Database temporarily unavailable',
                elapsed_ms: Date.now() - startTime
            }, { status: 200 }) // ← 200 so cron-job.org doesn't disable
        }

        return NextResponse.json({
            success: false,
            error: err.message
        }, { status: 500 })
    }
}

export async function POST(request: NextRequest) {
    return GET(request)
}
