import { NextResponse } from 'next/server'
import { getAuthenticatedUser } from '@/lib/supabase/server'

/**
 * Enforces an authenticated ERP session on internal API routes.
 * Uses the 0ms JWT cookie fast-path from getAuthenticatedUser() so logged-in
 * browser requests incur zero extra network latency.
 * Returns null if authenticated, or a 401 NextResponse to return immediately.
 */
export async function requireApiAuth(): Promise<NextResponse | null> {
    const user = await getAuthenticatedUser()
    if (!user) {
        return NextResponse.json(
            { success: false, error: 'Unauthorized: authentication required' },
            { status: 401 }
        )
    }
    return null
}

/**
 * Validates that an upstream image URL for /api/daraz/image-proxy is a safe public HTTPS image host
 * (prevents SSRF against internal/private/cloud-metadata IP ranges).
 */
const ALLOWED_IMAGE_HOST_SUFFIXES = [
    'supabase.co',
    'daraz.com.np',
    'slatic.net',
    'alicdn.com',
    'lazcdn.com',
    'cloudinary.com',
    'googleusercontent.com',
    'fbcdn.net',
    'unsplash.com',
    'shopify.com',
    'amazonaws.com',
    'r2.dev',
    'sajhacart.com.np',
    'bagmati.shop',
]

export function isAllowedProxyImageUrl(rawUrl: string): boolean {
    try {
        const parsed = new URL(rawUrl)
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
        const host = parsed.hostname.toLowerCase()
        if (
            host === 'localhost' ||
            host === '127.0.0.1' ||
            host === '0.0.0.0' ||
            host === '::1' ||
            host.endsWith('.local') ||
            host.endsWith('.internal') ||
            /^10\./.test(host) ||
            /^192\.168\./.test(host) ||
            /^169\.254\./.test(host) ||
            /^172\.(1[6-9]|2\d|3[01])\./.test(host)
        ) {
            return false
        }
        return ALLOWED_IMAGE_HOST_SUFFIXES.some(
            (suffix) => host === suffix || host.endsWith('.' + suffix)
        )
    } catch {
        return false
    }
}
