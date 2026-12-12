import { NextRequest, NextResponse } from 'next/server'
import {
    CONNECTOR_TOKEN_PREFIX,
    authenticateRawToken,
    createOAuthCodeForToken
} from '@/lib/claude/connector-auth'

function escapeHtml(s: string): string {
    return s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
}

function renderAuthorizeForm(params: {
    redirectUri: string
    state: string
    error?: string
    prefillToken?: string
}) {
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize AI Connector — Bagmati Traders ERP</title>
  <style>
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #f8fafc; padding: 20px; color: #0f172a; }
    .card { width: 100%; max-width: 440px; background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 28px; box-shadow: 0 10px 30px rgba(15,23,42,.06); }
    h1 { margin: 0 0 6px; font-size: 19px; font-weight: 700; }
    p { margin: 0 0 18px; font-size: 13px; color: #475569; line-height: 1.5; }
    label { display: block; font-size: 12px; font-weight: 600; margin-bottom: 6px; color: #334155; }
    input[type="text"] { width: 100%; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 13px; font-family: ui-monospace, monospace; }
    input[type="text"]:focus { outline: none; border-color: #f97316; box-shadow: 0 0 0 3px rgba(249,115,22,.15); }
    button { margin-top: 14px; width: 100%; padding: 11px 14px; background: #f97316; color: #fff; border: 0; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; }
    button:hover { background: #ea580c; }
    .err { background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c; padding: 10px 12px; border-radius: 8px; font-size: 12px; margin-bottom: 14px; }
    .hint { margin-top: 14px; font-size: 11.5px; color: #64748b; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; line-height: 1.45; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Connect AI Assistant</h1>
    <p>Enter your personal <b>Staff Connector Token</b> (<code>dzc_...</code>) from <b>Staff Management</b> or <b>My Profile</b> to grant scoped access for your permitted Daraz store(s).</p>
    ${params.error ? `<div class="err">${escapeHtml(params.error)}</div>` : ''}
    <form method="POST" action="/api/oauth/authorize">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <label for="token">Staff Connector Token</label>
      <input id="token" name="token" type="text" required autocomplete="off" placeholder="dzc_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" value="${escapeHtml(params.prefillToken || '')}" />
      <button type="submit">Authorize Connector</button>
    </form>
    <div class="hint">
      Access is strictly limited to the seller account(s) and View/Edit permissions assigned to this token. Revoking the token or disabling/deleting the staff user immediately stops access.
    </div>
  </div>
</body>
</html>`
    return new NextResponse(html, {
        status: params.error ? 400 : 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
    })
}

async function handleAuthorize(req: NextRequest, submitted?: { token?: string; redirectUri?: string; state?: string }) {
    const { searchParams } = new URL(req.url)
    const redirectUri = (submitted?.redirectUri || searchParams.get('redirect_uri') || 'https://claude.ai/api/auth/callback').trim()
    const state = (submitted?.state || searchParams.get('state') || '').trim()

    const explicitToken = (
        submitted?.token ||
        searchParams.get('token') ||
        searchParams.get('key') ||
        (searchParams.get('client_id')?.startsWith(CONNECTOR_TOKEN_PREFIX) ? searchParams.get('client_id') : '') ||
        ''
    ).trim()

    // No token provided yet -> show the Staff Token entry form (NEVER silently mint an Admin or unscoped token!)
    if (!explicitToken) {
        return renderAuthorizeForm({ redirectUri, state })
    }

    // Validate the token against live DB + permissions before issuing an OAuth authorization code
    const auth = await authenticateRawToken(explicitToken)
    if (!auth.ok || !auth.scope) {
        return renderAuthorizeForm({
            redirectUri,
            state,
            prefillToken: explicitToken,
            error: auth.error || 'Invalid or revoked Staff Connector Token.'
        })
    }

    const code = createOAuthCodeForToken(explicitToken)
    const targetUrl = new URL(redirectUri)
    targetUrl.searchParams.set('code', code)
    if (state) {
        targetUrl.searchParams.set('state', state)
    }

    // Use 303 See Other so POST form submissions redirect to the OAuth callback as GET (not 307 POST!)
    return NextResponse.redirect(targetUrl.toString(), 303)
}

export async function GET(req: NextRequest) {
    return handleAuthorize(req)
}

export async function POST(req: NextRequest) {
    let token = ''
    let redirectUri = ''
    let state = ''
    try {
        const ct = (req.headers.get('content-type') || '').toLowerCase()
        if (ct.includes('application/x-www-form-urlencoded') || ct.includes('multipart/form-data')) {
            const fd = await req.formData()
            token = String(fd.get('token') || '').trim()
            redirectUri = String(fd.get('redirect_uri') || '').trim()
            state = String(fd.get('state') || '').trim()
        } else {
            const body = await req.json().catch(() => ({}))
            token = String(body.token || body.key || '').trim()
            redirectUri = String(body.redirect_uri || '').trim()
            state = String(body.state || '').trim()
        }
    } catch {
        // fall back to query params
    }
    return handleAuthorize(req, { token, redirectUri, state })
}
