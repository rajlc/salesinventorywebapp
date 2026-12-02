import { NextRequest, NextResponse } from 'next/server'
import { DEFAULT_CLOUDFLARE_IMAGE_MODEL } from '@/lib/daraz/image-studio-constants'

export async function POST(req: NextRequest) {
    try {
        const body = await req.json()
        const accountId = String(body.accountId || '').trim()
        const apiToken = String(body.apiToken || '').trim()
        const model = String(body.model || DEFAULT_CLOUDFLARE_IMAGE_MODEL).trim()

        if (!accountId) {
            return NextResponse.json({ success: false, error: 'Cloudflare Account ID is required' }, { status: 400 })
        }
        if (!apiToken) {
            return NextResponse.json({ success: false, error: 'Cloudflare API Token is required' }, { status: 400 })
        }

        // Verify token & account access via Workers AI models search (0 neurons consumed)
        const modelSlug = model.split('/').pop() || 'flux'
        const res = await fetch(
            `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/models/search?search=${encodeURIComponent(modelSlug)}`,
            {
                headers: {
                    Authorization: `Bearer ${apiToken}`,
                    'Content-Type': 'application/json',
                },
            }
        )

        const json = await res.json().catch(() => ({}))
        if (!res.ok || json.success === false) {
            const cfErr = json?.errors?.[0]?.message || `HTTP ${res.status}`
            return NextResponse.json(
                { success: false, error: `Cloudflare verification failed: ${cfErr}` },
                { status: res.status >= 400 ? res.status : 400 }
            )
        }

        const matchedModel = Array.isArray(json.result)
            ? json.result.find((m: any) => m.name === model)
            : null

        return NextResponse.json({
            success: true,
            modelFound: Boolean(matchedModel),
            message: matchedModel
                ? `Connected! Verified access to ${model}.`
                : `Connected to Cloudflare Workers AI account (${json.result?.length || 0} matching models found).`,
        })
    } catch (err: any) {
        return NextResponse.json(
            { success: false, error: err?.message || 'Cloudflare verification request failed' },
            { status: 500 }
        )
    }
}
