import { createHash } from 'crypto'

/** Outdated threshold for Daraz listings (days since last push / Daraz update). */
export const DARAZ_OUTDATED_DAYS = 90

export type ContentScoreStatus = 'excellent' | 'to_be_improved' | 'incomplete'

export interface ContentScoreResult {
    status: ContentScoreStatus
    missing: string[]
}

export const normSku = (s: string | null | undefined) => (s || '').toLowerCase().trim()
export const normAccount = (s: string | null | undefined) => (s || '').toLowerCase().trim()

/**
 * Content score (same rules as the previous UI):
 *  - Excellent: 3+ images, bullet-point highlights, description containing an image
 *  - Incomplete: no images, no description, or (<3 images and missing highlights)
 *  - To be improved: everything else
 */
export function computeContentScore(input: {
    imagesCount: number
    highlights?: string | null
    description?: string | null
}): ContentScoreResult {
    const imagesCount = input.imagesCount || 0
    const shortDesc = (input.highlights || '').trim()
    const desc = (input.description || '').trim()

    const hasBulletPoints =
        shortDesc.includes('<li') ||
        shortDesc.includes('•') ||
        shortDesc.includes('* ') ||
        shortDesc.includes('- ') ||
        shortDesc.split('\n').filter(l => l.trim().length > 3).length >= 2

    const hasImageInDesc =
        desc.includes('<img') ||
        desc.includes('data:image') ||
        /https?:\/\/[^\s"']+\.(jpeg|jpg|png|webp|gif)/i.test(desc) ||
        desc.includes('slatic.net')

    const isShortDesc = desc.replace(/<[^>]*>/g, '').trim().length < 60

    if (imagesCount === 0 || !desc || (imagesCount < 3 && !shortDesc)) {
        const missing: string[] = []
        if (imagesCount === 0) missing.push('No product images')
        else if (imagesCount < 3) missing.push(`Only ${imagesCount} image(s) and missing highlights`)
        if (!desc) missing.push('Missing description')
        return { status: 'incomplete', missing }
    }

    if (imagesCount >= 3 && hasBulletPoints && hasImageInDesc) {
        return { status: 'excellent', missing: [] }
    }

    const missing: string[] = []
    if (imagesCount < 3) missing.push(`Only ${imagesCount} image(s) (needs 3+ for Excellent)`)
    if (!hasBulletPoints) missing.push('Missing bullet points in highlights')
    if (isShortDesc) missing.push('Short description (under 60 chars)')
    if (!hasImageInDesc) missing.push('No image in description')
    return { status: 'to_be_improved', missing }
}

/** Hash of the 3 editable fields; used to detect "changed on Daraz" after a draft was made. */
export function hashListingText(title?: string | null, description?: string | null, highlights?: string | null): string {
    return createHash('sha1')
        .update(`${(title || '').trim()}\u0001${(description || '').trim()}\u0001${(highlights || '').trim()}`)
        .digest('hex')
}

/** Most recent of last_pushed_at and Daraz's own updated time (ms), or null if never. */
export function lastUpdatedMs(row: { last_pushed_at?: string | null; daraz_updated_time?: string | null }): number | null {
    const a = row.last_pushed_at ? new Date(row.last_pushed_at).getTime() : 0
    const b = row.daraz_updated_time ? new Date(row.daraz_updated_time).getTime() : 0
    const m = Math.max(a, b)
    return m > 0 ? m : null
}

export function isOutdated(row: { last_pushed_at?: string | null; daraz_updated_time?: string | null }, days = DARAZ_OUTDATED_DAYS): boolean {
    const t = lastUpdatedMs(row)
    if (t === null) return true
    return Date.now() - t > days * 24 * 3600 * 1000
}

/** Convert a Daraz-style highlights string/list into valid <ul><li> HTML. */
export function formatHighlightsHtml(raw: string): string {
    const text = (raw || '').trim()
    if (!text) return ''
    if (text.includes('<ul') || text.includes('<li')) return text
    const items = text
        .split(/\n+/)
        .map(i => i.replace(/^[•\-\*\s]+/, '').trim())
        .filter(Boolean)
    return items.length > 0 ? `<ul>${items.map(i => `<li>${i}</li>`).join('')}</ul>` : ''
}

/** Wrap plain text description into <p> paragraphs; leave HTML untouched. */
export function formatDescriptionHtml(raw: string): string {
    const text = (raw || '').trim()
    if (!text) return ''
    if (/<[a-z][\s\S]*>/i.test(text)) return text
    const paragraphs = text.split(/\n{2,}/).map(p => p.trim()).filter(Boolean)
    return paragraphs.map(p => `<p>${p.replace(/\n/g, '<br/>')}</p>`).join('')
}
