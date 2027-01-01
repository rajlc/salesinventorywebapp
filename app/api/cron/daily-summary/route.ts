import { NextRequest, NextResponse, after } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    addDaysYmd,
    finalizeAndSaveDailySummary,
    getNepalTodayStr,
    sendDailySummaryToErpSupportTelegram,
} from '@/lib/daraz/daily-business-summary-service'
import { syncDailyOrdersProfitFees } from '@/features/sales/actions/report-actions'
import {
    authorizeCronRequest,
    createCronRunId,
    formatNepalTimestamp,
    recordCronRun,
    shouldRunCronAsync,
} from '@/lib/cron/cron-helpers'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const JOB_KEY = 'daily-business-summary'

async function executeDailySummaryCron(params: {
    runId: string
    startedAtIso: string
    startedAtNpt: string
    startedMs: number
    mode: 'telegram' | 'finalize' | 'both'
    targetDate: string
    syncFeesFirst: boolean
    forceResend: boolean
}) {
    const { runId, startedAtIso, startedAtNpt, startedMs, mode, targetDate, syncFeesFirst, forceResend } = params
    const supabase = await createAdminClient()

    try {
        let feeSyncInfo: any = null
        if (syncFeesFirst) {
            try {
                console.log(`[Cron-DailySummary] Syncing delivered profit fees for ${targetDate} before summary...`)
                const fr = await syncDailyOrdersProfitFees({
                    targetDate,
                    includeYesterday: false,
                    concurrency: 8,
                })
                feeSyncInfo = {
                    syncedCount: fr.syncedCount ?? 0,
                    failedCount: fr.failedCount ?? 0,
                }
            } catch (feeErr: any) {
                console.warn('[Cron-DailySummary] Pre-summary fee sync warning:', feeErr?.message)
                feeSyncInfo = { error: feeErr?.message || 'Fee sync warning' }
            }
        }

        if (mode === 'finalize') {
            const row = await finalizeAndSaveDailySummary(supabase, targetDate)
            const elapsedMs = Date.now() - startedMs
            const finishedAtIso = new Date().toISOString()
            const summaryText = `Finalized ${targetDate}: ${row.total_daraz_orders} orders (Rs. ${Math.round(row.total_daraz_sales)}), ${row.total_new_listings} new listings, ${row.total_delivered_qty} delivered (profit Rs. ${Math.round(row.total_delivered_profit)}) in ${(elapsedMs / 1000).toFixed(1)}s`

            await recordCronRun(JOB_KEY, {
                run_id: runId,
                job: JOB_KEY,
                status: 'success',
                started_at: startedAtIso,
                started_at_npt: startedAtNpt,
                finished_at: finishedAtIso,
                finished_at_npt: formatNepalTimestamp(),
                elapsed_ms: elapsedMs,
                summary: summaryText,
                details: { mode, date: targetDate, fee_sync: feeSyncInfo },
            })

            return {
                success: true,
                mode,
                date: targetDate,
                run_id: runId,
                summary_text: summaryText,
                fee_sync: feeSyncInfo,
                data: row,
                elapsed_ms: elapsedMs,
            }
        }

        // mode === 'telegram' or 'both'
        const tgRes = await sendDailySummaryToErpSupportTelegram(supabase, {
            targetDate,
            finalize: mode === 'both',
            forceResend,
        })

        const elapsedMs = Date.now() - startedMs
        const finishedAtIso = new Date().toISOString()
        const status = tgRes.success ? 'success' : 'failed'
        const summaryText = tgRes.skipped
            ? `Skipped Telegram (${targetDate}): ${tgRes.reason}`
            : tgRes.success
                ? `Sent ${targetDate} Daily Business Report to ERP Support Telegram (${tgRes.sent_count} group) in ${(elapsedMs / 1000).toFixed(1)}s`
                : `Failed sending ${targetDate} Telegram report: ${tgRes.error}`

        await recordCronRun(JOB_KEY, {
            run_id: runId,
            job: JOB_KEY,
            status,
            started_at: startedAtIso,
            started_at_npt: startedAtNpt,
            finished_at: finishedAtIso,
            finished_at_npt: formatNepalTimestamp(),
            elapsed_ms: elapsedMs,
            summary: summaryText,
            details: {
                mode,
                date: targetDate,
                sent_count: tgRes.sent_count,
                skipped: Boolean(tgRes.skipped),
                chat_ids: tgRes.chat_ids,
                message_ids: tgRes.message_ids,
                fee_sync: feeSyncInfo,
            },
            error: tgRes.error || null,
        })

        return {
            ...tgRes,
            mode,
            run_id: runId,
            fee_sync: feeSyncInfo,
            elapsed_ms: elapsedMs,
        }
    } catch (err: any) {
        const elapsedMs = Date.now() - startedMs
        const msg = err?.message || 'Daily business summary cron failed'
        console.error('[Cron-DailySummary] Error:', msg)

        await recordCronRun(JOB_KEY, {
            run_id: runId,
            job: JOB_KEY,
            status: 'failed',
            started_at: startedAtIso,
            started_at_npt: startedAtNpt,
            finished_at: new Date().toISOString(),
            finished_at_npt: formatNepalTimestamp(),
            elapsed_ms: elapsedMs,
            summary: `Failed (${mode}): ${msg}`,
            error: msg,
        })

        return {
            success: false,
            mode,
            date: targetDate,
            run_id: runId,
            error: msg,
            elapsed_ms: elapsedMs,
        }
    }
}

/**
 * GET / POST /api/cron/daily-summary
 *
 * Query params:
 * - secret: CRON_SECRET (or Authorization: Bearer <CRON_SECRET>)
 * - mode (or action):
 *     - "telegram" (default): computes fresh Nepal-today summary, saves to DB, and sends formatted report to ERP Support Telegram group (schedule at 9:05 PM NPT).
 *     - "finalize": computes full day & permanently marks is_finalized=true in daily_business_summaries (schedule at 11:55 PM NPT, or 12:05 AM NPT with &date=yesterday).
 *     - "both": finalizes DB snapshot AND sends Telegram summary.
 * - date: YYYY-MM-DD | "today" | "yesterday" (default: today in Nepal Time Asia/Kathmandu)
 * - syncFeesFirst: "true" to sync delivered order fees right before summarizing (optional; default false unless specified)
 * - force: "true" to resend Telegram even if already sent today
 * - async: "true" (default for cron-job.org) returns instant 200 OK via Next.js after(); "false" waits for full response
 */
async function handleRequest(req: NextRequest) {
    const authorized = await authorizeCronRequest(req)
    if (!authorized) {
        return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
    }

    const sp = req.nextUrl.searchParams
    const rawMode = (sp.get('mode') || sp.get('action') || 'telegram').trim().toLowerCase()
    const mode: 'telegram' | 'finalize' | 'both' =
        rawMode === 'finalize' || rawMode === 'snapshot'
            ? 'finalize'
            : rawMode === 'both'
                ? 'both'
                : 'telegram'

    const todayNpt = getNepalTodayStr()
    const rawDate = (sp.get('date') || '').trim().toLowerCase()
    let targetDate = todayNpt
    if (rawDate === 'yesterday') {
        targetDate = addDaysYmd(todayNpt, -1)
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
        targetDate = rawDate
    }

    const syncFeesFirst = sp.get('syncFeesFirst') === 'true' || sp.get('sync_fees') === 'true'
    const forceResend = sp.get('force') === 'true'
    const runAsync = shouldRunCronAsync(req, true)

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
        summary: `Running ${mode} for ${targetDate}...`,
    })

    if (runAsync) {
        after(async () => {
            await executeDailySummaryCron({
                runId,
                startedAtIso,
                startedAtNpt,
                startedMs,
                mode,
                targetDate,
                syncFeesFirst,
                forceResend,
            })
        })

        return NextResponse.json({
            success: true,
            queued: true,
            mode,
            date: targetDate,
            run_id: runId,
            note: `Daily business summary (${mode}) started in background. Check /api/cron/status for completion.`,
            started_at: startedAtIso,
            started_at_npt: startedAtNpt,
        })
    }

    const result = await executeDailySummaryCron({
        runId,
        startedAtIso,
        startedAtNpt,
        startedMs,
        mode,
        targetDate,
        syncFeesFirst,
        forceResend,
    })

    return NextResponse.json(result, { status: 200 })
}

export async function GET(req: NextRequest) {
    return handleRequest(req)
}

export async function POST(req: NextRequest) {
    return handleRequest(req)
}
