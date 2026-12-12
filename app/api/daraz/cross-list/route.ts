import { NextRequest, after } from 'next/server'
import { withScope } from '@/lib/daraz/listings-route'
import {
    queueCrossListJobs,
    processCrossListQueue,
    listCrossListDrafts,
    updateCrossListDraft,
    deleteCrossListDraft
} from '@/lib/daraz/cross-list-service'

export const maxDuration = 120

// GET /api/daraz/cross-list?status=all&limit=150
export async function GET(request: NextRequest) {
    const sp = request.nextUrl.searchParams
    return withScope(scope => listCrossListDrafts(scope, {
        status: sp.get('status') || 'all',
        limit: parseInt(sp.get('limit') || '150')
    }))
}

// POST { listingIds: string[], targetStoreIds: string[] }
// Immediately saves queued jobs in DB and starts server-side AI generation via after().
// Remaining items (or retries) continue automatically via /api/cron/auto-generate-drafts even if PC is off.
export async function POST(request: NextRequest) {
    const body = await request.json()
    return withScope(async scope => {
        const res = await queueCrossListJobs(scope, {
            listingIds: body.listingIds || [],
            targetStoreIds: body.targetStoreIds || []
        })
        const onlyIds = (res.queued || []).map((r: any) => r.id)
        if (onlyIds.length > 0) {
            after(async () => {
                try {
                    await processCrossListQueue({ maxItems: 6, timeBudgetMs: 100_000, onlyIds })
                } catch (err: any) {
                    console.error('[CrossList after()] worker error:', err?.message)
                }
            })
        }
        return res
    })
}

// PATCH { id, titles_per_store?, descriptions_per_store?, highlights_per_store?, target_stores? }
export async function PATCH(request: NextRequest) {
    const body = await request.json()
    return withScope(scope => updateCrossListDraft(scope, body.id, {
        titles_per_store: body.titles_per_store,
        descriptions_per_store: body.descriptions_per_store,
        highlights_per_store: body.highlights_per_store,
        target_stores: body.target_stores
    }))
}

// DELETE /api/daraz/cross-list?id=... (or JSON body { id })
export async function DELETE(request: NextRequest) {
    const queryId = request.nextUrl.searchParams.get('id')
    const body = queryId ? { id: queryId } : await request.json().catch(() => ({}))
    return withScope(scope => deleteCrossListDraft(scope, body.id))
}
