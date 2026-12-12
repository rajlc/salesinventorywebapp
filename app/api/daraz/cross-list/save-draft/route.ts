import { NextRequest } from 'next/server'
import { withScope } from '@/lib/daraz/listings-route'
import { saveCrossListToNewListing } from '@/lib/daraz/cross-list-service'

// POST { id } or { ids: string[] } -> saves generated cross-list draft(s) into New Listing (daraz_draft_listings)
export async function POST(request: NextRequest) {
    const body = await request.json()
    return withScope(async scope => {
        const ids: string[] = Array.isArray(body.ids) ? body.ids : (body.id ? [body.id] : [])
        const results: Array<{ id: string; ok: boolean; new_listing_draft_id?: string; error?: string }> = []
        for (const id of ids) {
            try {
                const r = await saveCrossListToNewListing(scope, id)
                results.push({ id, ok: true, new_listing_draft_id: r.new_listing_draft_id })
            } catch (e: any) {
                results.push({ id, ok: false, error: e?.message || 'Failed to save draft' })
            }
        }
        const succeeded = results.filter(r => r.ok).length
        return { results, succeeded, failed: results.length - succeeded }
    })
}
