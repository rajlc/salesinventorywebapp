import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getRequestListingScope } from '@/lib/daraz/listing-access'
import { getSeoQueueMap } from '@/lib/daraz/daily-analysis-service'
import { getListingMissingSpecsLive } from '@/lib/daraz/listings-service'
import {
    AI_ANALYSIS_MODEL_OPTIONS,
    enrichAiReportLive,
    getAiAnalysisSettings,
    getAiReportById,
    getLatestAiReport,
    listAiAnalysisStores,
    listAiReports,
    runAiProductAnalysis,
    saveAiAnalysisSettings,
} from '@/lib/daraz/ai-product-analysis-service'

export const maxDuration = 300

async function actorNameFor(supabase: any, userId: string): Promise<string> {
    try {
        const { data: profile } = await supabase
            .from('user_profiles')
            .select('full_name, email')
            .eq('id', userId)
            .maybeSingle()
        if (profile?.full_name) return String(profile.full_name)
        if (profile?.email) return String(profile.email)
    } catch {
        // fallback label
    }
    return 'ERP Staff'
}

// GET /api/daraz/ai-analysis?store=<id|all>&reportId=<uuid>&listing=<listingId>
export async function GET(req: NextRequest) {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) {
            return NextResponse.json({ success: false, error: 'Not authenticated' }, { status: 401 })
        }
        const sp = req.nextUrl.searchParams
        const supabase = await createAdminClient()

        // Single listing detail (for the Preview / AI Generate modal)
        const listingId = sp.get('listing')
        if (listingId) {
            const { data: listing } = await supabase.from('daraz_listings').select('*').eq('id', listingId).maybeSingle()
            if (!listing) return NextResponse.json({ success: false, error: 'Listing not found' }, { status: 404 })
            if (scope.restricted && !scope.allowedStoreIds.includes(listing.store_id)) {
                return NextResponse.json({ success: false, error: 'No permission for this seller account' }, { status: 403 })
            }
            const [queue, specsCheck] = await Promise.all([
                getSeoQueueMap(supabase),
                getListingMissingSpecsLive(supabase, scope, listingId),
            ])
            const q = queue[listingId]
            return NextResponse.json({
                success: true,
                listing: {
                    id: listing.id,
                    seller_sku: listing.seller_sku,
                    store_id: listing.store_id,
                    store_name: listing.seller_account,
                    daraz_item_id: listing.daraz_item_id,
                    primary_category_id: specsCheck.category_id || listing.primary_category_id || null,
                    category_path: listing.category_path || null,
                    title: listing.title || '',
                    description: listing.description || '',
                    highlights: listing.highlights || '',
                    images: Array.isArray(listing.images) ? listing.images : [],
                    has_draft: Boolean(listing.has_draft),
                    draft_title: listing.draft_title || '',
                    draft_description: listing.draft_description || '',
                    draft_highlights: listing.draft_highlights || '',
                    preview_title: q?.preview_title || '',
                    preview_description: q?.preview_description || '',
                    preview_highlights: Array.isArray(q?.preview_highlights) ? q!.preview_highlights.join('\n') : '',
                    missing_required_specs: specsCheck.missing_specs,
                    last_push_error: listing.last_push_error || null,
                },
            })
        }

        const stores = await listAiAnalysisStores(supabase, scope)
        const settings = await getAiAnalysisSettings(supabase)

        let storeKey = (sp.get('store') || '').trim()
        if (!storeKey) storeKey = stores.length === 1 ? stores[0].id : 'all'
        if (scope.restricted && storeKey === 'all' && stores.length > 0) storeKey = stores[0].id
        if (scope.restricted && storeKey !== 'all' && !scope.allowedStoreIds.includes(storeKey)) {
            return NextResponse.json({ success: false, error: 'No permission for this seller account' }, { status: 403 })
        }

        const reportId = sp.get('reportId')
        const rawReport = reportId ? await getAiReportById(supabase, reportId) : await getLatestAiReport(supabase, storeKey)
        const { report, ai_bg_active_count } = rawReport
            ? await enrichAiReportLive(supabase, rawReport)
            : { report: null, ai_bg_active_count: 0 }
        const history = await listAiReports(supabase, storeKey, 30)

        return NextResponse.json({
            success: true,
            data: {
                store_key: storeKey,
                stores,
                settings,
                models: AI_ANALYSIS_MODEL_OPTIONS,
                report,
                ai_bg_active_count,
                history,
            },
        })
    } catch (err: any) {
        console.error('[API GET /api/daraz/ai-analysis] Error:', err)
        return NextResponse.json({ success: false, error: err?.message || 'Failed to load AI analysis' }, { status: 500 })
    }
}

// POST { action: 'run', store, model?, sync? } | { action: 'save_settings', settings }
export async function POST(req: NextRequest) {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) {
            return NextResponse.json({ success: false, error: 'Not authenticated' }, { status: 401 })
        }
        if (!scope.canEdit) {
            return NextResponse.json({ success: false, error: 'You have view-only permission' }, { status: 403 })
        }
        const body = await req.json().catch(() => ({}))
        const supabase = await createAdminClient()

        if (body.action === 'save_settings') {
            const settings = await saveAiAnalysisSettings(supabase, body.settings || {})
            return NextResponse.json({ success: true, settings })
        }

        if (body.action === 'run') {
            let store = String(body.store || 'all')
            if (scope.restricted) {
                if (store === 'all' || !scope.allowedStoreIds.includes(store)) {
                    return NextResponse.json(
                        { success: false, error: 'Please select one of your allowed seller accounts' },
                        { status: 403 }
                    )
                }
            }
            const actorName = await actorNameFor(supabase, scope.userId)
            const result = await runAiProductAnalysis(supabase, {
                store,
                scope,
                actorName,
                model: typeof body.model === 'string' ? body.model : undefined,
                sync: typeof body.sync === 'boolean' ? body.sync : undefined,
            })
            const enriched = await enrichAiReportLive(supabase, result.report)
            const history = await listAiReports(supabase, result.report.store_key, 30)
            return NextResponse.json({
                success: true,
                data: {
                    ...result,
                    report: enriched.report,
                    ai_bg_active_count: enriched.ai_bg_active_count,
                    history,
                },
            })
        }

        return NextResponse.json({ success: false, error: 'Unknown action' }, { status: 400 })
    } catch (err: any) {
        console.error('[API POST /api/daraz/ai-analysis] Error:', err)
        return NextResponse.json({ success: false, error: err?.message || 'AI analysis failed' }, { status: 500 })
    }
}
