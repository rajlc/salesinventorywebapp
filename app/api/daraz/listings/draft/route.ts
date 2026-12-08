import { NextRequest } from 'next/server'
import { withScope } from '@/lib/daraz/listings-route'
import { saveListingDraft, discardListingDraft } from '@/lib/daraz/listings-service'

// POST { action: 'save' | 'discard', id, title, description, highlights }
export async function POST(request: NextRequest) {
    const body = await request.json()
    return withScope(async scope => {
        if (body.action === 'discard') return discardListingDraft(scope, body.id)
        return saveListingDraft(scope, body.id, {
            title: body.title, description: body.description, highlights: body.highlights
        }, 'ui')
    })
}
