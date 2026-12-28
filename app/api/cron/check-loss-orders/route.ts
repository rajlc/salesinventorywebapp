import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { runLossOrderMonitor } from '@/lib/daraz/loss-order-monitor-service'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

// GET or POST /api/cron/check-loss-orders
// Designed to be called every 30 min / 1 hr by cron-job.org, Vercel Cron, or an automation scheduler.
// Checks Pending / Packed / Ready to Ship orders in Daraz Sales Entry for profit < 0 and sends interactive Telegram alerts.
async function handleCheck(request: NextRequest) {
    const startTime = Date.now()

    const cronSecret = process.env.CRON_SECRET
    if (cronSecret) {
        const authHeader = request.headers.get('x-cron-secret') || request.headers.get('authorization')
        const querySecret = request.nextUrl.searchParams.get('secret')
        const isAuthorized =
            authHeader === cronSecret ||
            authHeader === `Bearer ${cronSecret}` ||
            querySecret === cronSecret
        if (!isAuthorized) {
            return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
        }
    }

    try {
        const supabase = await createAdminClient()
        const sp = request.nextUrl.searchParams
        const sendTelegram = sp.get('send_telegram') !== 'false'
        const forceResend = sp.get('force') === 'true'
        const store = sp.get('store') || null

        const result = await runLossOrderMonitor(supabase, {
            sendTelegram,
            forceResend,
            sellerAccount: store,
        })

        return NextResponse.json({
            success: true,
            elapsed_ms: Date.now() - startTime,
            ...result,
        })
    } catch (err: any) {
        console.error('[Cron check-loss-orders] Error:', err?.message || err)
        // Return 200 with error so external cron services don't auto-disable the job
        return NextResponse.json(
            {
                success: false,
                error: err?.message || 'Loss order check failed',
                elapsed_ms: Date.now() - startTime,
            },
            { status: 200 }
        )
    }
}

export async function GET(request: NextRequest) {
    return handleCheck(request)
}

export async function POST(request: NextRequest) {
    return handleCheck(request)
}
