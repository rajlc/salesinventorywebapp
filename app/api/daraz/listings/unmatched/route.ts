import { NextRequest } from 'next/server'
import { withScope } from '@/lib/daraz/listings-route'
import { queryUnmatched } from '@/lib/daraz/listings-service'

// GET /api/daraz/listings/unmatched - Daraz SKUs that are not in the Inventory List
export async function GET(request: NextRequest) {
    const sp = request.nextUrl.searchParams
    return withScope(scope => queryUnmatched(scope, {
        storeId: sp.get('store_id') || undefined,
        search: sp.get('search') || '',
        offset: parseInt(sp.get('offset') || '0'),
        limit: parseInt(sp.get('limit') || '50')
    }))
}
