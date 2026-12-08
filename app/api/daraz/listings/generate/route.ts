import { NextRequest } from 'next/server'
import { withScope } from '@/lib/daraz/listings-route'
import { generateListingContent } from '@/lib/daraz/listings-service'

export const maxDuration = 120

// POST { ids: string[] } (all listings of ONE inventory product) -> AI text saved as drafts
export async function POST(request: NextRequest) {
    const body = await request.json()
    return withScope(async scope => {
        const results = await generateListingContent(scope, body.ids || [], { save: body.save !== false, source: 'ai' })
        return { results }
    })
}
