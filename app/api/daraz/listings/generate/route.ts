import { NextRequest, after } from 'next/server'
import { withScope } from '@/lib/daraz/listings-route'
import { generateListingContent } from '@/lib/daraz/listings-service'
import { queueListingAiRewrites, processListingAiQueue } from '@/lib/daraz/cross-list-service'

export const maxDuration = 120

// POST { ids: string[], save?: boolean, background?: boolean }
// When background: true, queues in DB and runs via after() + /api/cron/auto-generate-drafts
// so closing the tab or turning off the PC never interrupts AI generation.
export async function POST(request: NextRequest) {
    const body = await request.json()
    return withScope(async scope => {
        const ids: string[] = Array.isArray(body.ids) ? body.ids : []
        if (body.background) {
            const queued = await queueListingAiRewrites(scope, ids)
            after(async () => {
                try {
                    await processListingAiQueue({ maxGroups: 5, timeBudgetMs: 100_000, onlyIds: queued.ids })
                } catch (err: any) {
                    console.error('[DarazListingsGenerate after()] error:', err?.message)
                }
            })
            return { background: true, queuedCount: queued.queuedCount }
        }
        const results = await generateListingContent(scope, ids, { save: body.save !== false, source: 'ai' })
        return { results }
    })
}
