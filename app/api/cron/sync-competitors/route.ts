import { NextRequest, NextResponse, after } from 'next/server'
import { syncAllCompetitorsCron } from '@/features/sales/actions/competitor-actions'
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

const JOB_KEY = 'sync-competitors'

async function executeCompetitorsSync(params: {
    runId: string
    startedAtIso: string
    startedAtNpt: string
    startedMs: number
}) {
    const { runId, startedAtIso, startedAtNpt, startedMs } = params

    try {
        console.log('[Cron-SyncCompetitors] Starting daily competitor price & sales sync...')
        const res = await syncAllCompetitorsCron({ useAdminClient: true })
        const elapsedMs = Date.now() - startedMs
        const finishedAtIso = new Date().toISOString()
        const finishedAtNpt = formatNepalTimestamp()

        const total = res.total ?? res.count ?? 0
        const updated = res.count ?? 0
        const failed = res.failed ?? 0
        const status = !res.success
            ? 'failed'
            : failed === 0
                ? 'success'
                : updated > 0
                    ? 'partial'
                    : 'failed'
        const summary = `Updated ${updated}/${total} competitor listings (${failed} failed) in ${(elapsedMs / 1000).toFixed(1)}s`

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
            details: { total, updated, failed },
            error: res.error || null,
        })

        return {
            success: res.success,
            status,
            run_id: runId,
            total,
            updated,
            failed,
            summary,
            elapsed_ms: elapsedMs,
            triggered_at: startedAtIso,
            finished_at: finishedAtIso,
            error: res.error || null,
        }
    } catch (err: any) {
        const elapsedMs = Date.now() - startedMs
        const finishedAtIso = new Date().toISOString()
        const msg = err?.message || 'Competitors sync failed'
        console.error('[Cron-SyncCompetitors] Error:', msg)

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

    const force = req.nextUrl.searchParams.get('force') === 'true'
    const runAsync = shouldRunCronAsync(req, true)

    if (!force) {
        const guard = await checkRunningCronGuard(JOB_KEY)
        if (guard.isRunning) {
            return NextResponse.json({
                success: true,
                skipped: true,
                reason: 'A competitors sync is already running.',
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
        summary: 'Syncing tracked Daraz competitor prices and sales counts...',
    })

    if (runAsync) {
        after(async () => {
            await executeCompetitorsSync({
                runId,
                startedAtIso,
                startedAtNpt,
                startedMs,
            })
        })

        return NextResponse.json({
            success: true,
            queued: true,
            mode: 'async',
            job: JOB_KEY,
            run_id: runId,
            note: 'Competitors sync started in background. Check /api/cron/status for completion.',
            started_at: startedAtIso,
            started_at_npt: startedAtNpt,
        })
    }

    const result = await executeCompetitorsSync({
        runId,
        startedAtIso,
        startedAtNpt,
        startedMs,
    })

    return NextResponse.json(result, { status: 200 })
}

export async function GET(req: NextRequest) {
    return handleRequest(req)
}

export async function POST(req: NextRequest) {
    return handleRequest(req)
}
