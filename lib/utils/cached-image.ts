/**
 * Rewrites Supabase Storage public URLs to go through Next.js Image Optimization (`/_next/image`),
 * which converts images to WebP, resizes them to the requested width, and caches them on the server
 * (with `minimumCacheTTL: 2592000` in next.config.ts) so repeat views don't consume Supabase Storage Egress.
 *
 * Non-Supabase URLs (e.g. blob:, data:, Daraz CDN) are returned untouched.
 */
export function getCachedImageUrl(
    src: string | null | undefined,
    width: 128 | 256 | 384 | 640 | 1080 = 384,
    quality = 75
): string {
    if (!src) return ''
    if (src.startsWith('/') || src.startsWith('data:') || src.startsWith('blob:')) {
        return src
    }
    if (src.includes('.supabase.co/storage/v1/object/public/')) {
        return `/_next/image?url=${encodeURIComponent(src)}&w=${width}&q=${quality}`
    }
    return src
}
