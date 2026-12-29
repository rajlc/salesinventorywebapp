import { NextRequest, NextResponse } from 'next/server'
import { authenticateApiKey, publicProducts } from '@/lib/marketplace/api-keys'

export const dynamic = 'force-dynamic'

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'X-API-Key, X-API-Secret, Authorization, Content-Type',
}
const json = (body: any, status = 200) => NextResponse.json(body, { status, headers: CORS })

export async function OPTIONS() {
    return new NextResponse(null, { status: 204, headers: CORS })
}

// GET /api/public/marketplace/products?limit=50&offset=0&product_id=&updated_since=&scope=complete|all|qc_pass
// Headers: X-API-Key, X-API-Secret (or Authorization: Bearer <secret> + X-API-Key)
export async function GET(request: NextRequest) {
    try {
        const apiKey = request.headers.get('x-api-key') || ''
        let secret = request.headers.get('x-api-secret') || ''
        const authHeader = request.headers.get('authorization') || ''
        if (!secret && /^bearer /i.test(authHeader)) secret = authHeader.slice(7).trim()

        const auth = await authenticateApiKey(apiKey.trim(), secret.trim())
        if (!auth) return json({ success: false, error: 'Invalid or revoked API key / secret' }, 401)

        const sp = request.nextUrl.searchParams
        const limit = Math.min(Math.max(parseInt(sp.get('limit') || '50') || 50, 1), 100)
        const offset = Math.max(parseInt(sp.get('offset') || '0') || 0, 0)
        const rawScope = (sp.get('scope') || '').toLowerCase()
        const scope: 'complete' | 'all' | 'qc_pass' =
            rawScope === 'all' || sp.get('include_incomplete') === 'true'
                ? 'all'
                : rawScope === 'qc_pass'
                    ? 'qc_pass'
                    : 'complete'

        const rawProductIds = sp.get('product_ids') || ''
        const productIds = rawProductIds
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)

        const data = await publicProducts(auth, {
            offset,
            limit,
            productId: sp.get('product_id') || undefined,
            productIds: productIds.length > 0 ? productIds : undefined,
            updatedSince: sp.get('updated_since') || undefined,
            scope,
        })
        return json({ success: true, platform: auth.platform, ...data })
    } catch (err: any) {
        console.error('[MasterProductsPublicApi]', err?.message)
        return json({ success: false, error: 'Server error' }, 500)
    }
}
