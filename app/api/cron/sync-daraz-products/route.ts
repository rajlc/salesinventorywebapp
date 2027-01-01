import { NextRequest, NextResponse, after } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { syncDarazListingsAction } from '@/features/inventory/actions/daraz-listings-sync'
import { autoUpdateWebsitePrices } from '@/features/sales/actions/avg-price-actions'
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

const JOB_KEY = 'sync-daraz-products'

async function executeProductsSync(params: {
    runId: string
    startedAtIso: string
    startedAtNpt: string
    startedMs: number
    storeFilter?: string
    groupFilter?: string
    skipWebsitePush?: boolean
}) {
    const { runId, startedAtIso, startedAtNpt, startedMs, storeFilter, groupFilter, skipWebsitePush } = params
    const supabase = await createAdminClient()

    try {
        let storesToSync: Array<{ id: string; seller_account: string }> = []

        if (storeFilter) {
            const resolved = await resolveStoreRecord(supabase, storeFilter)
            if (!resolved) {
                throw new Error(`Store "${storeFilter}" not found`)
            }
            storesToSync = [{ id: resolved.id, seller_account: resolved.seller_account }]
        } else {
            const { data: activeStores, error } = await supabase
                .from('online_stores')
                .select('id, seller_account')
                .eq('is_active', true)
                .order('seller_account', { ascending: true })

            if (error) {
                throw new Error(`Failed to fetch active stores: ${error.message}`)
            }
            storesToSync = (activeStores || []).map((s: any) => ({
                id: String(s.id),
                seller_account: String(s.seller_account || ''),
            }))

            if (groupFilter === '1') {
                storesToSync = storesToSync.filter((s) => s.seller_account.toLowerCase().includes('bagmati'))
            } else if (groupFilter === '2') {
                storesToSync = storesToSync.filter((s) => !s.seller_account.toLowerCase().includes('bagmati'))
            }
        }

        const perStoreResults: Array<{
            store_id: string
            seller_account: string
            success: boolean
            fetched: number
            matched: number
            unmatched: number
            removed: number
            elapsed_ms: number
            error: string | null
        }> = []

        // Strictly sequential per store to keep Daraz API rate limits and Supabase DB load gentle
        for (const store of storesToSync) {
            const storeStart = Date.now()
            try {
                console.log(`[Cron-SyncDarazProducts] Syncing products + live prices/stock for ${store.seller_account}...`)
                const res = await syncDarazListingsAction({
                    storeId: store.id,
                    skipAuthCheck: true,
                })
                const sRow = res.stores?.[0]
                perStoreResults.push({
                    store_id: store.id,
                    seller_account: store.seller_account,
                    success: Boolean(res.success) && !sRow?.error,
                    fetched: sRow?.fetched ?? 0,
                    matched: res.totalMatched ?? 0,
                    unmatched: res.totalUnmatched ?? 0,
                    removed: res.totalRemoved ?? 0,
                    elapsed_ms: Date.now() - storeStart,
                    error: sRow?.error || null,
                })
            } catch (storeErr: any) {
                console.error(`[Cron-SyncDarazProducts] Error on ${store.seller_account}:`, storeErr?.message)
                perStoreResults.push({
                    store_id: store.id,
                    seller_account: store.seller_account,
                    success: false,
                    fetched: 0,
                    matched: 0,
                    unmatched: 0,
                    removed: 0,
                    elapsed_ms: Date.now() - storeStart,
                    error: storeErr?.message || 'Store sync failed',
                })
            }
        }

        const succeeded = perStoreResults.filter((r) => r.success).length
        const failed = perStoreResults.length - succeeded
        const totalMatched = perStoreResults.reduce((sum, r) => sum + r.matched, 0)
        const totalUnmatched = perStoreResults.reduce((sum, r) => sum + r.unmatched, 0)

        let websitePushCount: number | null = null
        if (!skipWebsitePush && succeeded > 0) {
            try {
                const webRes = await autoUpdateWebsitePrices({ useAdminClient: true })
                websitePushCount = webRes?.count ?? 0
            } catch (webErr: any) {
                console.warn('[Cron-SyncDarazProducts] Auto website price push warning:', webErr?.message)
            }
        }

        const elapsedMs = Date.now() - startedMs
        const finishedAtIso = new Date().toISOString()
        const finishedAtNpt = formatNepalTimestamp()

        const status =
            failed === 0 ? 'success' : succeeded > 0 ? 'partial' : 'failed'
        const summary = `Synced ${succeeded}/${perStoreResults.length} stores (${totalMatched} matched, ${totalUnmatched} unmatched) + Live Prices & Stock${websitePushCount !== null ? ` + ${websitePushCount} website prices` : ''} in ${(elapsedMs / 1000).toFixed(1)}s`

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
            details: { stores: perStoreResults, website_push_count: websitePushCount },
            error: failed > 0 ? perStoreResults.filter((r) => !r.success).map((r) => `${r.seller_account}: ${r.error}`).join('; ') : null,
        })

        return {
            success: failed < perStoreResults.length || perStoreResults.length === 0,
            status,
            run_id: runId,
            summary,
            processed_stores: perStoreResults.length,
            succeeded_stores: succeeded,
            failed_stores: failed,
            total_matched: totalMatched,
            total_unmatched: totalUnmatched,
            website_push_count: websitePushCount,
            stores: perStoreResults,
            elapsed_ms: elapsedMs,
            triggered_at: startedAtIso,
            finished_at: finishedAtIso,
        }
    } catch (err: any) {
        const elapsedMs = Date.now() - startedMs
        const finishedAtIso = new Date().toISOString()
        const msg = err?.message || 'Daraz products & live prices sync failed'
        console.error('[Cron-SyncDarazProducts] Critical error:', msg)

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

async function handleRequest(req: NextRequest) {
    const authorized = await authorizeCronRequest(req)
    if (!authorized) {
        return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
    }

    const sp = req.nextUrl.searchParams
    const storeFilter = (sp.get('store') || '').trim() || undefined
    const groupFilter = (sp.get('group') || '').trim() || undefined
    const skipWebsitePush = sp.get('skipWebsitePush') === 'true'
    const force = sp.get('force') === 'true'
    const runAsync = shouldRunCronAsync(req, true)

    if (!force && !storeFilter && !groupFilter) {
        const guard = await checkRunningCronGuard(JOB_KEY)
        if (guard.isRunning) {
            return NextResponse.json({
                success: true,
                skipped: true,
                reason: 'A Daraz products & live prices sync is already running.',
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
        summary: storeFilter
            ? `Running products + live prices sync for ${storeFilter}...`
            : groupFilter
                ? `Running products + live prices sync for store group ${groupFilter}...`
                : 'Running products + live prices & stock sync for all active stores...',
    })

    if (runAsync) {
        after(async () => {
            await executeProductsSync({
                runId,
                startedAtIso,
                startedAtNpt,
                startedMs,
                storeFilter,
                groupFilter,
                skipWebsitePush,
            })
        })

        return NextResponse.json({
            success: true,
            queued: true,
            mode: 'async',
            job: JOB_KEY,
            run_id: runId,
            scope: storeFilter || (groupFilter ? `group_${groupFilter}` : 'all_active_stores'),
            note: 'Syncing Daraz Products, Live Prices & Stock, and Master Products sequentially in background. Check /api/cron/status for completion.',
            started_at: startedAtIso,
            started_at_npt: startedAtNpt,
        })
    }

    const result = await executeProductsSync({
        runId,
        startedAtIso,
        startedAtNpt,
        startedMs,
        storeFilter,
        groupFilter,
        skipWebsitePush,
    })

    return NextResponse.json(result, { status: 200 })
}

export async function GET(req: NextRequest) {
    return handleRequest(req)
}

export async function POST(req: NextRequest) {
    return handleRequest(req)
}
