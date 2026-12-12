import { NextRequest } from 'next/server'
import { withScope } from '@/lib/daraz/listings-route'
import { pushCrossListDraft } from '@/lib/daraz/cross-list-service'

export const maxDuration = 120

// POST { id } -> directly pushes the generated cross-list draft to target Daraz seller account(s)
// and links the newly generated Seller SKU(s) to the existing Inventory product (or auto-linked Combo if 4/4 full).
export async function POST(request: NextRequest) {
    const body = await request.json()
    return withScope(scope => pushCrossListDraft(scope, body.id))
}
