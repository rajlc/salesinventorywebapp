import { NextRequest, NextResponse, after } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { syncDarazReviews } from '@/features/reviews/actions/review-actions'
import { enrichStoresWithSyncModes } from '@/lib/daraz/store-sync-config'
import { resolveStoreRecord } from '@/lib/daraz/daraz-live-updater'
import {
    authorizeCronRequest,
    checkRunningCronGuard,
    createCronRunId,
    formatNepalTimestamp,
    recordCronRun,
    shouldRunCronAsync,
} from '@/lib/cron/cron-helpers'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const JOB_KEY = 'sync-reviews'

async function executeReviewsSync(params: {
    runId: string
    startedAtIso: string
    startedAtNpt: string
    startedMs: number
    daysLookback: number
    storeFilter?: string
    groupFilter?: string
}) {
    const { runId, startedAtIso, startedAtNpt, startedMs, daysLookback, storeFilter, groupFilter } = params
    const supabase = await createAdminClient()

    try {
        console.log(`[Cron-Reviews] Starting automatic reviews sync (days=${daysLookback}, store=${storeFilter || 'all'}, group=${groupFilter || 'all'})...`)

        let stores: Array<{ id: string; seller_account: string }> = []

        if (storeFilter) {
            const resolved = await resolveStoreRecord(supabase, storeFilter)
            if (!resolved) {
                throw new Error(`Store "${storeFilter}" not found`)
            }
            stores = [{ id: resolved.id, seller_account: resolved.seller_account }]
        } else {
            const { data: rawStores, error } = await supabase
                .from('online_stores')
                .select('id, seller_account')
                .eq('is_active', true)
                .order('seller_account', { ascending: true })

            if (error) {
                throw new Error(`Failed to fetch stores: ${error.message}`)
            }

            const enrichedStores = await enrichStoresWithSyncModes((rawStores || []) as any[], supabase)
            stores = enrichedStores
                .filter((s) => s.chat_review_enabled !== false)
                .map((s) => ({ id: String(s.id), seller_account: String(s.seller_account || '') }))

            // Optional group splitting if desired: group=1 (Bagmati Traders), group=2 (other 4 stores)
            if (groupFilter === '1') {
                stores = stores.filter((s) => s.seller_account.toLowerCase().includes('bagmati'))
            } else if (groupFilter === '2') {
                stores = stores.filter((s) => !s.seller_account.toLowerCase().includes('bagmati'))
            }
        }

        console.log(`[Cron-Reviews] Processing ${stores.length} store(s)...`)

        const results: Array<{
            store_id: string
            seller_account: string
            status: 'success' | 'failed'
            count: number
            elapsed_ms: number
            error: string | null
        }> = []

        for (const store of stores) {
            const storeStart = Date.now()
            try {
                console.log(`[Cron-Reviews] Syncing reviews for ${store.seller_account} (${store.id})...`)
                const res = await syncDarazReviews(store.id, daysLookback, {
                    batchSize: 5,
                    delayMs: 450,
                })
                results.push({
                    store_id: store.id,
                    seller_account: store.seller_account,
                    status: res.success ? 'success' : 'failed',
                    count: res.success ? (res.count ?? 0) : 0,
                    elapsed_ms: Date.now() - storeStart,
                    error: res.success ? null : (res.error || 'Unknown error'),
                })
            } catch (storeError: any) {
                console.error(`[Cron-Reviews] Error syncing store ${store.seller_account}:`, storeError?.message)
                results.push({
                    store_id: store.id,
                    seller_account: store.seller_account,
                    status: 'failed',
                    count: 0,
                    elapsed_ms: Date.now() - storeStart,
                    error: storeError?.message || 'Store review sync failed',
                })
            }
        }

        const succeeded = results.filter((r) => r.status === 'success').length
        const failed = results.length - succeeded
        const totalReviews = results.reduce((sum, r) => sum + r.count, 0)
        const elapsedMs = Date.now() - startedMs
        const finishedAtIso = new Date().toISOString()
        const finishedAtNpt = formatNepalTimestamp()

        const status =
            failed === 0 ? 'success' : succeeded > 0 ? 'partial' : 'failed'
        const summary = `Synced ${totalReviews} review(s) across ${succeeded}/${results.length} stores (${daysLookback}d window) in ${(elapsedMs / 1000).toFixed(1)}s`

        await recordCronRun(JOB_KEY, {
            run_id: runId,
            job: JOB_KEY,
            status,
            started_at: startedAtIso,
            started_at_npt: startedAtNpt,
            finished_at: finishedAtIso,
            finished_at_npt: finishedAtNpt,
            elapsed_ms: elapsedMs,
            summary,
            details: { days_lookback: daysLookback, stores: results },
            error: failed > 0 ? results.filter((r) => r.status === 'failed').map((r) => `${r.seller_account}: ${r.error}`).join('; ') : null,
        })

        return {
            success: failed < results.length || results.length === 0,
            status,
            run_id: runId,
            days_lookback: daysLookback,
            processed_stores: results.length,
            succeeded_stores: succeeded,
            failed_stores: failed,
            total_reviews: totalReviews,
            summary,
            details: results,
            elapsed_ms: elapsedMs,
            triggered_at: startedAtIso,
            finished_at: finishedAtIso,
        }
    } catch (err: any) {
        const elapsedMs = Date.now() - startedMs
        const finishedAtIso = new Date().toISOString()
        const msg = err?.message || 'Reviews sync failed'
        console.error('[Cron-Reviews] Critical error:', msg)

        await recordCronRun(JOB_KEY, {
            run_id: runId,
            job: JOB_KEY,
            status: 'failed',
            started_at: startedAtIso,
            started_at_npt: startedAtNpt,
            finished_at: finishedAtIso,
            finished_at_npt: formatNepalTimestamp(),
            elapsed_ms: elapsedMs,
            summary: `Failed: ${msg}`,
            error: msg,
        })

        return {
            success: false,
            status: 'failed',
            run_id: runId,
            error: msg,
            elapsed_ms: elapsedMs,
        }
    }
}

async function handleRequest(request: NextRequest) {
    const authorized = await authorizeCronRequest(request)
    if (!authorized) {
        return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
    }

    const sp = request.nextUrl.searchParams
    const rawDays = parseInt(sp.get('days') || '3', 10)
    const daysLookback = Number.isFinite(rawDays) ? Math.max(1, Math.min(rawDays, 30)) : 3
    const storeFilter = (sp.get('store') || '').trim() || undefined
    const groupFilter = (sp.get('group') || '').trim() || undefined
    const force = sp.get('force') === 'true'
    const runAsync = shouldRunCronAsync(request, true)

    if (!force && !storeFilter && !groupFilter) {
        const guard = await checkRunningCronGuard(JOB_KEY)
        if (guard.isRunning) {
            return NextResponse.json({
                success: true,
                skipped: true,
                reason: 'A reviews sync is already running.',
                active_run: guard.latest,
            })
        }
    }

    const runId = createCronRunId(JOB_KEY)
    const startedMs = Date.now()
    const startedAtIso = new Date(startedMs).toISOString()
    const startedAtNpt = formatNepalTimestamp(new Date(startedMs))

    await recordCronRun(JOB_KEY, {
        run_id: runId,
        job: JOB_KEY,
        status: 'running',
        started_at: startedAtIso,
        started_at_npt: startedAtNpt,
        summary: `Running reviews sync (${daysLookback}d window, scope=${storeFilter || (groupFilter ? `group-${groupFilter}` : 'all')})...`,
    })

    if (runAsync) {
        after(async () => {
            await executeReviewsSync({
                runId,
                startedAtIso,
                startedAtNpt,
                startedMs,
                daysLookback,
                storeFilter,
                groupFilter,
            })
        })

        return NextResponse.json({
            success: true,
            queued: true,
            mode: 'async',
            job: JOB_KEY,
            run_id: runId,
            days_lookback: daysLookback,
            scope: storeFilter || (groupFilter ? `group_${groupFilter}` : 'all_active_stores'),
            note: 'Reviews sync started sequentially in background. Check /api/cron/status for completion.',
            started_at: startedAtIso,
            started_at_npt: startedAtNpt,
        })
    }

    const result = await executeReviewsSync({
        runId,
        startedAtIso,
        startedAtNpt,
        startedMs,
        daysLookback,
        storeFilter,
        groupFilter,
    })

    return NextResponse.json(result, { status: 200 })
}

export async function GET(request: NextRequest) {
    return handleRequest(request)
}

export async function POST(request: NextRequest) {
    return handleRequest(request)
}
