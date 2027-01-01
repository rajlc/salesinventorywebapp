import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient, createClient } from '@/lib/supabase/server'
import {
    buildDailySummaryDashboard,
    finalizeAndSaveDailySummary,
    getNepalTodayStr,
    sendDailySummaryToErpSupportTelegram,
} from '@/lib/daraz/daily-business-summary-service'
import { syncDailyOrdersProfitFees } from '@/features/sales/actions/report-actions'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

async function requireAuthenticatedUser() {
    const supabase = await createClient()
    const {
        data: { user },
        error,
    } = await supabase.auth.getUser()
    if (error || !user) return null
    return user
}

// GET /api/daraz/daily-summary?preset=today|yesterday|last7|last30|custom&start=YYYY-MM-DD&end=YYYY-MM-DD&refresh=true
export async function GET(req: NextRequest) {
    try {
        const user = await requireAuthenticatedUser()
        if (!user) {
            return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
        }

        const sp = req.nextUrl.searchParams
        const preset = sp.get('preset')
        const start = sp.get('start')
        const end = sp.get('end')
        const forceRefresh = sp.get('refresh') === 'true' || sp.get('refresh') === '1'

        const adminSupabase = await createAdminClient()
        const payload = await buildDailySummaryDashboard(adminSupabase, {
            preset,
            start,
            end,
            forceRefresh,
        })

        return NextResponse.json({ success: true, data: payload })
    } catch (err: any) {
        console.error('[API GET /api/daraz/daily-summary] Error:', err)
        return NextResponse.json(
            { success: false, error: err?.message || 'Failed to load daily business summary' },
            { status: 500 }
        )
    }
}

// POST /api/daraz/daily-summary { action: 'send_telegram' | 'finalize' | 'sync_today_fees', date?: 'YYYY-MM-DD', force?: boolean }
export async function POST(req: NextRequest) {
    try {
        const user = await requireAuthenticatedUser()
        if (!user) {
            return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
        }

        const body = await req.json().catch(() => ({}))
        const action = String(body?.action || '').trim().toLowerCase()
        const targetDate = typeof body?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date.trim())
            ? body.date.trim()
            : getNepalTodayStr()

        const adminSupabase = await createAdminClient()

        if (action === 'send_telegram') {
            const result = await sendDailySummaryToErpSupportTelegram(adminSupabase, {
                targetDate,
                finalize: Boolean(body?.finalize),
                forceResend: body?.force !== false, // Manual send from UI always sends
            })
            return NextResponse.json(result, { status: result.success ? 200 : 400 })
        }

        if (action === 'finalize') {
            const row = await finalizeAndSaveDailySummary(adminSupabase, targetDate)
            return NextResponse.json({
                success: true,
                date: targetDate,
                summary: row,
                message: `Daily summary for ${targetDate} saved and finalized in database.`,
            })
        }

        if (action === 'sync_today_fees') {
            const feeRes = await syncDailyOrdersProfitFees({
                targetDate,
                includeYesterday: false,
                concurrency: 8,
            })
            // Recompute summary right after fees sync
            const payload = await buildDailySummaryDashboard(adminSupabase, {
                preset: targetDate === getNepalTodayStr() ? 'today' : 'custom',
                start: targetDate,
                end: targetDate,
                forceRefresh: true,
            })
            return NextResponse.json({
                success: true,
                fee_sync: {
                    syncedCount: feeRes.syncedCount ?? 0,
                    failedCount: feeRes.failedCount ?? 0,
                    totalDarazFeesCalculated: (feeRes as any).totalDarazFeesCalculated ?? 0,
                },
                data: payload,
            })
        }

        return NextResponse.json(
            { success: false, error: 'Invalid action. Allowed: send_telegram, finalize, sync_today_fees.' },
            { status: 400 }
        )
    } catch (err: any) {
        console.error('[API POST /api/daraz/daily-summary] Error:', err)
        return NextResponse.json(
            { success: false, error: err?.message || 'Daily summary action failed' },
            { status: 500 }
        )
    }
}
