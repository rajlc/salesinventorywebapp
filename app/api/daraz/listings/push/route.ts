import { NextRequest } from 'next/server'
import { withScope } from '@/lib/daraz/listings-route'
import { pushListing } from '@/lib/daraz/listings-service'

export const maxDuration = 60

// POST { id, title?, description?, highlights? } -> pushes ONE listing (uses saved draft when text omitted)
export async function POST(request: NextRequest) {
    const body = await request.json()
    return withScope(async scope => {
        const res = await pushListing(scope, body.id, {
            title: body.title, description: body.description, highlights: body.highlights
        }, 'ui')
        return res
    })
}
