import { NextRequest } from 'next/server'
import { withScope } from '@/lib/daraz/listings-route'
import { queryListings } from '@/lib/daraz/listings-service'

// GET /api/daraz/listings?tab=all&store_id=&search=&score=&sort=&offset=0&limit=50&counts=1
export async function GET(request: NextRequest) {
    const sp = request.nextUrl.searchParams
    return withScope(async scope => {
        const res = await queryListings(scope, {
            tab: sp.get('tab') || 'all',
            storeId: sp.get('store_id') || undefined,
            search: sp.get('search') || '',
            score: sp.get('score') || undefined,
            sort: sp.get('sort') || undefined,
            offset: parseInt(sp.get('offset') || '0'),
            limit: parseInt(sp.get('limit') || '50'),
            withCounts: sp.get('counts') === '1',
            matchMode: (sp.get('match_mode') === 'match' || sp.get('match_mode') === 'unmatch') ? (sp.get('match_mode') as 'match' | 'unmatch') : undefined,
            matchStoreIds: (sp.get('match_stores') || '').split(',').map(s => s.trim()).filter(Boolean)
        })
        return res
    })
}
