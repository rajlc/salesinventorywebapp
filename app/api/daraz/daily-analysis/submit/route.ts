import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getRequestListingScope } from '@/lib/daraz/listing-access'
import {
    executeDailyAnalysisSubmission,
    type DailyAnalysisSubmitRow,
} from '@/lib/daraz/daily-analysis-service'

export const maxDuration = 300

// POST /api/daraz/daily-analysis/submit
// Body: { reportId, rows: DailyAnalysisSubmitRow[] }
export async function POST(req: NextRequest) {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) {
            return NextResponse.json({ success: false, error: 'Not authenticated' }, { status: 401 })
        }
        if (!scope.canEdit) {
            return NextResponse.json({ success: false, error: 'You have view-only permission' }, { status: 403 })
        }

        const body = await req.json().catch(() => null)
        if (!body || !Array.isArray(body.rows) || body.rows.length === 0) {
            return NextResponse.json({ success: false, error: 'rows array is required' }, { status: 400 })
        }

        const supabase = await createAdminClient()
        let actorName = 'ERP Staff'
        try {
            const { data: profile } = await supabase
                .from('user_profiles')
                .select('full_name, email')
                .eq('id', scope.userId)
                .maybeSingle()
            if (profile?.full_name) actorName = String(profile.full_name)
            else if (profile?.email) actorName = String(profile.email)
        } catch {
            // fallback label
        }

        const result = await executeDailyAnalysisSubmission(supabase, {
            reportId: String(body.reportId || 'manual'),
            rows: body.rows as DailyAnalysisSubmitRow[],
            actorId: scope.userId,
            actorName,
            source: 'erp_ui',
            scope,
            batchIdempotencyKey: typeof body.idempotency_key === 'string' ? body.idempotency_key : null,
        })

        return NextResponse.json({ success: true, data: result })
    } catch (err: any) {
        console.error('[API POST /api/daraz/daily-analysis/submit] Error:', err)
        return NextResponse.json({ success: false, error: err?.message || 'Submission failed' }, { status: 500 })
    }
}
