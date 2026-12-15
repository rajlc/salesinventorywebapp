export const PLATFORMS = [
    { key: 'facebook', label: 'Facebook Marketplace' }
] as const

export type PlatformKey = (typeof PLATFORMS)[number]['key']

export function isPlatform(v: string | null | undefined): v is PlatformKey {
    return !!v && PLATFORMS.some(p => p.key === v)
}

export interface MarketplaceSettings {
    platform: string
    categories: string[]
    discount_percent: number
    round_step: number
    ai_instruction: string
    description_end: string
}

export const DEFAULT_FACEBOOK_INSTRUCTION = `You write Facebook Marketplace listings for a Nepal-based seller. Follow Facebook Commerce Policies strictly.

TITLE
- 40-90 characters, plain natural language: product type + key feature + size/colour/quantity.
- No ALL CAPS words, no emojis, no repeated punctuation, no phone numbers, no prices, no "free delivery", no brand names that are not on the product.

DESCRIPTION
- Short clear paragraphs/bullets: what it is, material, size, colour, what is in the box, usage. Only facts supported by the source text.
- Never promise results. No medical, health, weight-loss, whitening, anti-aging, "cure/treat/heal" or before/after claims.
- No guarantees ("100% original", "best in Nepal"), no misleading urgency, no external links, no phone numbers or contact details (the seller adds them separately).

PROHIBITED / SENSITIVE ITEMS - avoid the wording and describe neutrally instead: medicines and supplements, medical devices, adult items, alcohol, tobacco/vaping, weapons, animals, counterfeit or replica goods, recalled items, hazardous goods.
For health & beauty products, describe only the physical product (type, size, ingredients as printed, how to use) and make no claims about effects on the body.`

export const DEFAULT_ROUND_STEP = 5

export const PROHIBITED_PATTERNS: Array<{ re: RegExp; label: string }> = [
    { re: /\b(cure[sd]?|curing|heal(s|ing|ed)?|treat(s|ment|ing)?)\b/i, label: 'medical claim (cure/heal/treat)' },
    { re: /\b(weight[\s-]?loss|lose weight|fat[\s-]?burn(er|ing)?|slimming)\b/i, label: 'weight-loss claim' },
    { re: /\b(whiten(ing|s)?|fairness|anti[\s-]?aging|anti[\s-]?wrinkle|hair[\s-]?growth)\b/i, label: 'beauty result claim' },
    { re: /\b(100%\s*(original|genuine|guarantee[d]?)|guaranteed results?)\b/i, label: 'guarantee claim' },
    { re: /\b(viagra|sex(ual)?\s*(enhancement|power|toy)|erection|penis|vibrator|condom)\b/i, label: 'adult product' },
    { re: /\b(cbd|steroids?|medicine|tablets?|capsules?|pills?)\b/i, label: 'medicine / supplement' },
    { re: /\b(replica|first copy|1st copy|duplicate brand|fake)\b/i, label: 'counterfeit wording' },
    { re: /\b(gun|pistol|airsoft|knife attack|ammunition)\b/i, label: 'weapon wording' },
    { re: /\b(cigarette|vape|tobacco|alcohol|whisky|beer)\b/i, label: 'tobacco / alcohol' },
    { re: /(https?:\/\/|www\.)\S+/i, label: 'external link' }
]

export function stripHtml(input: unknown): string {
    return String(input ?? '')
        .replace(/<\s*br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|ul|ol|h[1-6])>/gi, '\n')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n\s*\n+/g, '\n')
        .trim()
}

/** price after discount, rounded to the nearest `step` (default 5). */
export function computeMarketplacePrice(base: number | null | undefined, discountPercent: number, step = DEFAULT_ROUND_STEP): number | null {
    const b = Number(base)
    if (!b || b <= 0) return null
    const d = Math.min(Math.max(Number(discountPercent) || 0, 0), 95)
    const s = Math.max(Number(step) || 1, 1)
    const discounted = b * (1 - d / 100)
    const rounded = Math.round(discounted / s) * s
    return Math.max(rounded, s)
}

export function composeDescription(body: string, descriptionEnd: string): string {
    const b = (body || '').trim()
    const e = (descriptionEnd || '').trim()
    if (!e) return b
    if (b.includes(e)) return b
    return `${b}\n\n${e}`
}

export function findProhibited(text: string): string[] {
    const found: string[] = []
    for (const { re, label } of PROHIBITED_PATTERNS) {
        if (re.test(text || '')) found.push(label)
    }
    return found
}

export function normalizeName(s: string): string {
    return (s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim()
}

export function nameSimilarity(a: string, b: string): number {
    const ta = new Set(normalizeName(a).split(' ').filter(t => t.length > 1))
    const tb = new Set(normalizeName(b).split(' ').filter(t => t.length > 1))
    if (ta.size === 0 || tb.size === 0) return 0
    let inter = 0
    ta.forEach(t => { if (tb.has(t)) inter++ })
    return inter / (ta.size + tb.size - inter)
}

export const DUPLICATE_THRESHOLD = 0.8
