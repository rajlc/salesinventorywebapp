import { NextRequest, NextResponse, after } from 'next/server'
import { syncDailyOrdersProfitFees } from '@/features/sales/actions/report-actions'
import {
    authorizeCronRequest,
    checkRunningCronGuard,
    createCronRunId,
    formatNepalTimestamp,
    recordCronRun,
    shouldRunCronAsync,
} from '@/lib/cron/cron-helpers'

export const dynamic = 'force-dynamic'
export const maxDuration = 300 // Allow execution up to 300s if running on supported runtime

const JOB_KEY = 'sync-daily-profit-fees'

async function executeProfitFeesSync(params: {
    runId: string
    startedAtIso: string
    startedAtNpt: string
    startedMs: number
    customDate?: string
    includeYesterday: boolean
    sellerAccount?: string
    concurrency: number
}) {
    const { runId, startedAtIso, startedAtNpt, startedMs, customDate, includeYesterday, sellerAccount, concurrency } = params

    try {
        console.log(`[Cron-DailyProfitFees] Triggered bulk fees sync. Target Date: ${customDate || 'Today (Nepal Time)'}, Include Yesterday: ${includeYesterday}`)

        const result = await syncDailyOrdersProfitFees({
            targetDate: customDate,
            includeYesterday,
            sellerAccount,
            concurrency,
        })

        const elapsedMs = Date.now() - startedMs
        const finishedAtIso = new Date().toISOString()
        const finishedAtNpt = formatNepalTimestamp()
        const synced = result.syncedCount ?? 0
        const failed = result.failedCount ?? 0
        const total = (result as any).totalTargetOrders ?? (result as any).processedCount ?? 0
        const status = !result.success
            ? 'failed'
            : failed === 0
                ? 'success'
                : synced > 0
                    ? 'partial'
                    : 'failed'
        const summary = `Synced ${synced}/${total} delivered orders for ${result.targetDate} (${failed} failed) in ${(elapsedMs / 1000).toFixed(1)}s`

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
            details: {
                target_date: result.targetDate,
                total_target_orders: total,
                synced_count: synced,
                failed_count: failed,
                total_daraz_fees: (result as any).totalDarazFeesCalculated ?? 0,
            },
            error: failed > 0 ? `${failed} order(s) failed fee sync` : null,
        })

        return {
            ...result,
            run_id: runId,
            triggered_at: startedAtIso,
            finished_at: finishedAtIso,
        }
    } catch (err: any) {
        const elapsedMs = Date.now() - startedMs
        const finishedAtIso = new Date().toISOString()
        const msg = err?.message || 'Daily profit fees sync failed'
        console.error('[Cron-DailyProfitFees] Error in automated daily fees sync:', msg)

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
            run_id: runId,
            error: msg,
            elapsed_ms: elapsedMs,
        }
    }
}

async function handleSync(request: NextRequest) {
    const authorized = await authorizeCronRequest(request)
    if (!authorized) {
        console.warn('[Cron-DailyProfitFees] Unauthorized attempt to trigger daily profit sync')
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const searchParams = request.nextUrl.searchParams
    const customDate = searchParams.get('date') || undefined
    const includeYesterdayParam = searchParams.get('includeYesterday')
    const includeYesterday = includeYesterdayParam !== null ? includeYesterdayParam !== 'false' : true
    const sellerAccount = searchParams.get('store') || undefined
    const concurrencyParam = searchParams.get('concurrency')
    const concurrency = concurrencyParam ? parseInt(concurrencyParam, 10) : 8
    const force = searchParams.get('force') === 'true'

    // Automatically run async for cron-job.org (to avoid 30s timeout) or when ?async=true is passed;
    // keep synchronous default for Vercel Cron / direct inspection unless ?async=true is set.
    const runAsync = shouldRunCronAsync(request, false)

    if (!force && !customDate && !sellerAccount) {
        const guard = await checkRunningCronGuard(JOB_KEY)
        if (guard.isRunning) {
            return NextResponse.json({
                success: true,
                skipped: true,
                reason: 'A daily profit fees sync is already running.',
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
        summary: `Running daily profit fees sync for ${customDate || 'Today (NPT)'}...`,
    })

    if (runAsync) {
        after(async () => {
            await executeProfitFeesSync({
                runId,
                startedAtIso,
                startedAtNpt,
                startedMs,
                customDate,
                includeYesterday,
                sellerAccount,
                concurrency,
            })
        })

        return NextResponse.json({
            success: true,
            queued: true,
            mode: 'async',
            job: JOB_KEY,
            run_id: runId,
            note: 'Daily profit fees sync started in background. Check /api/cron/status for completion.',
            started_at: startedAtIso,
            started_at_npt: startedAtNpt,
        })
    }

    const result = await executeProfitFeesSync({
        runId,
        startedAtIso,
        startedAtNpt,
        startedMs,
        customDate,
        includeYesterday,
        sellerAccount,
        concurrency,
    })

    // Return 200 with error details so external cron services (e.g. cron-job.org) don't auto-disable the job
    return NextResponse.json(result, { status: 200 })
}

export async function GET(request: NextRequest) {
    return handleSync(request)
}

export async function POST(request: NextRequest) {
    return handleSync(request)
}
