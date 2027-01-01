import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    authorizeCronRequest,
    formatNepalTimestamp,
    getAllCronHistory,
} from '@/lib/cron/cron-helpers'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
    const authorized = await authorizeCronRequest(req)
    if (!authorized) {
        return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
    }

    try {
        const supabase = await createAdminClient()
        const [history, syncStatusRes] = await Promise.all([
            getAllCronHistory(),
            supabase
                .from('app_settings')
                .select('value, updated_at')
                .eq('key', 'daraz_store_sync_status')
                .maybeSingle(),
        ])

        const jobFilter = (req.nextUrl.searchParams.get('job') || '').trim()
        const jobs = jobFilter
            ? { [jobFilter]: history[jobFilter] || { latest: null, recent: [] } }
            : history

        return NextResponse.json({
            success: true,
            checked_at: new Date().toISOString(),
            checked_at_npt: formatNepalTimestamp(),
            jobs,
            store_sync_status: syncStatusRes.data?.value || {},
            store_sync_updated_at: syncStatusRes.data?.updated_at || null,
        })
    } catch (err: any) {
        return NextResponse.json(
            { success: false, error: err?.message || 'Failed to read cron status' },
            { status: 500 }
        )
    }
}
