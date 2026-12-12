import { NextRequest, after } from 'next/server'
import { withScope } from '@/lib/daraz/listings-route'
import { retryCrossListDraft, processCrossListQueue } from '@/lib/daraz/cross-list-service'

export const maxDuration = 120

// POST { id } -> re-queues a failed cross-list draft and kicks off background generation immediately
export async function POST(request: NextRequest) {
    const body = await request.json()
    return withScope(async scope => {
        const res = await retryCrossListDraft(scope, body.id)
        after(async () => {
            try {
                await processCrossListQueue({ maxItems: 2, timeBudgetMs: 90_000, onlyIds: [body.id] })
            } catch (err: any) {
                console.error('[CrossList retry after()] error:', err?.message)
            }
        })
        return res
    })
}
