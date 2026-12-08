import { NextRequest } from 'next/server'
import { withScope } from '@/lib/daraz/listings-route'
import { getListingHistory, revertListingToHistory } from '@/lib/daraz/listings-service'

export async function GET(request: NextRequest) {
    const id = request.nextUrl.searchParams.get('id') || ''
    return withScope(async scope => ({ history: await getListingHistory(scope, id) }))
}

// POST { id, historyId } -> restores the version BEFORE that change as a draft
export async function POST(request: NextRequest) {
    const body = await request.json()
    return withScope(scope => revertListingToHistory(scope, body.id, body.historyId))
}
