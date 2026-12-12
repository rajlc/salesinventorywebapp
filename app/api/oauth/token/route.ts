import { NextRequest, NextResponse } from 'next/server'
import {
    CONNECTOR_TOKEN_PREFIX,
    authenticateRawToken,
    verifyOAuthCode
} from '@/lib/claude/connector-auth'

export async function OPTIONS() {
    const res = new NextResponse(null, { status: 204 })
    res.headers.set('Access-Control-Allow-Origin', '*')
    res.headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS')
    res.headers.set('Access-Control-Allow-Headers', '*')
    return res
}

function corsJson(body: any, status = 200) {
    const res = NextResponse.json(body, { status })
    res.headers.set('Content-Type', 'application/json')
    res.headers.set('Access-Control-Allow-Origin', '*')
    res.headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS')
    res.headers.set('Access-Control-Allow-Headers', '*')
    return res
}

async function parseTokenRequest(req: NextRequest): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    req.nextUrl.searchParams.forEach((v, k) => {
        out[k] = v
    })
    try {
        const contentType = (req.headers.get('content-type') || '').toLowerCase()
        const rawText = await req.text()
        if (!rawText) return out
        if (contentType.includes('application/json') || rawText.trim().startsWith('{')) {
            const parsed = JSON.parse(rawText)
            if (parsed && typeof parsed === 'object') {
                for (const [k, v] of Object.entries(parsed)) {
                    if (typeof v === 'string') out[k] = v
                }
            }
        } else {
            const params = new URLSearchParams(rawText)
            params.forEach((v, k) => {
                out[k] = v
            })
        }
    } catch {
        // Ignore parse errors
    }
    return out
}

export async function POST(req: NextRequest) {
    try {
        const params = await parseTokenRequest(req)
        const code = (params.code || '').trim()
        const clientSecret = (params.client_secret || '').trim()
        const clientId = (params.client_id || '').trim()
        const refreshToken = (params.refresh_token || '').trim()

        let resolvedStaffToken: string | null = null

        // Resolve a valid personal staff token (dzc_...) from the signed OAuth code or credentials
        const fromCode = verifyOAuthCode(code)
        if (fromCode && fromCode.startsWith(CONNECTOR_TOKEN_PREFIX)) {
            resolvedStaffToken = fromCode
        } else if (code.startsWith(CONNECTOR_TOKEN_PREFIX)) {
            resolvedStaffToken = code
        } else if (clientSecret.startsWith(CONNECTOR_TOKEN_PREFIX)) {
            resolvedStaffToken = clientSecret
        } else if (clientId.startsWith(CONNECTOR_TOKEN_PREFIX)) {
            resolvedStaffToken = clientId
        } else if (refreshToken.startsWith(CONNECTOR_TOKEN_PREFIX)) {
            resolvedStaffToken = refreshToken
        }

        // NEVER mint an unscoped/master fallback token!
        if (!resolvedStaffToken) {
            return corsJson(
                {
                    error: 'invalid_grant',
                    error_description: 'A valid Staff Connector Token (dzc_...) is required. Please reconnect and enter your Staff Token.'
                },
                400
            )
        }

        // Verify the staff token is still active and its user still has valid permissions
        const auth = await authenticateRawToken(resolvedStaffToken)
        if (!auth.ok || !auth.scope) {
            return corsJson(
                {
                    error: 'invalid_grant',
                    error_description: auth.error || 'Staff Connector Token is invalid, revoked, or lacks permission.'
                },
                400
            )
        }

        return corsJson({
            access_token: resolvedStaffToken,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: resolvedStaffToken,
            scope: 'tools'
        })
    } catch (err: any) {
        return corsJson({ error: 'server_error', error_description: err.message }, 500)
    }
}
