import { NextRequest, NextResponse } from 'next/server'
import { authenticateApiKey, publicProducts } from '@/lib/marketplace/api-keys'

export const dynamic = 'force-dynamic'

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'X-API-Key, X-API-Secret, Authorization, Content-Type'
}
const json = (body: any, status = 200) => NextResponse.json(body, { status, headers: CORS })

export async function OPTIONS() {
    return new NextResponse(null, { status: 204, headers: CORS })
}

// GET /api/public/marketplace/products?limit=50&offset=0&product_id=&updated_since=
// Headers: X-API-Key, X-API-Secret
export async function GET(request: NextRequest) {
    try {
        const apiKey = request.headers.get('x-api-key') || ''
        let secret = request.headers.get('x-api-secret') || ''
        const auth = request.headers.get('authorization') || ''
        if (!secret && /^bearer /i.test(auth)) secret = auth.slice(7).trim()

        const platform = await authenticateApiKey(apiKey.trim(), secret.trim())
        if (!platform) return json({ success: false, error: 'Invalid or revoked API key / secret' }, 401)

        const sp = request.nextUrl.searchParams
        const limit = Math.min(Math.max(parseInt(sp.get('limit') || '50') || 50, 1), 100)
        const offset = Math.max(parseInt(sp.get('offset') || '0') || 0, 0)
        const data = await publicProducts(platform, {
            offset, limit,
            productId: sp.get('product_id') || undefined,
            updatedSince: sp.get('updated_since') || undefined
        })
        return json({ success: true, platform, ...data })
    } catch (err: any) {
        console.error('[MarketplacePublicApi]', err?.message)
        return json({ success: false, error: 'Server error' }, 500)
    }
}
