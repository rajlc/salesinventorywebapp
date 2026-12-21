import axios from 'axios'
import { getValidAccessToken, buildSignedParams, API_URL } from './client'
import { createAdminClient } from '@/lib/supabase/server'

export interface DarazCategoryLeaf {
    id: number
    name: string
    path: string
}

let cachedLeaves: DarazCategoryLeaf[] | null = null
let cacheExpiry = 0
const CACHE_DURATION_MS = 12 * 60 * 60 * 1000 // 12 hours

/**
 * Fetch and flatten the full Daraz Category Tree for Nepal into leaf nodes.
 */
export async function getDarazLeafCategories(): Promise<DarazCategoryLeaf[]> {
    const now = Date.now()
    if (cachedLeaves && now < cacheExpiry) {
        return cachedLeaves
    }

    try {
        const supabase = await createAdminClient()
        const { data: stores } = await supabase
            .from('online_stores')
            .select('id')
            .eq('is_active', true)
            .limit(1)

        if (!stores || stores.length === 0) {
            return cachedLeaves || []
        }

        const accessToken = await getValidAccessToken(stores[0].id, 'order')
        const params = buildSignedParams('/category/tree/get', accessToken)

        const response = await axios.get(`${API_URL}/category/tree/get`, {
            params,
            timeout: 20000
        })

        if (response.data?.code === '0' || response.data?.code === 0) {
            const rawTree = response.data?.data || []
            const leaves: DarazCategoryLeaf[] = []

            function traverse(nodes: any[], parentPath = '') {
                for (const node of nodes) {
                    const currentPath = parentPath ? `${parentPath} > ${node.name}` : node.name
                    if (node.children && Array.isArray(node.children) && node.children.length > 0) {
                        traverse(node.children, currentPath)
                    } else if (node.leaf) {
                        leaves.push({
                            id: Number(node.category_id),
                            name: node.name,
                            path: currentPath
                        })
                    }
                }
            }

            traverse(rawTree)
            if (leaves.length > 0) {
                cachedLeaves = leaves
                cacheExpiry = now + CACHE_DURATION_MS
                return leaves
            }
        }
    } catch (err: any) {
        console.warn('[CategoryService] Failed to load category tree from Daraz API:', err.message)
    }

    return cachedLeaves || []
}

function normalizeStem(word: string): string {
    if (!word) return ''
    let w = word.toLowerCase().trim()
    if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y'
    if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3)
    if (w.endsWith('ers') && w.length > 5) return w.slice(0, -3)
    if (w.endsWith('er') && w.length > 4) return w.slice(0, -2)
    if (w.endsWith('al') && w.length > 4) return w.slice(0, -2)
    if (w.endsWith('es') && w.length > 4) return w.slice(0, -2)
    if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2)
    if (w.endsWith('s') && w.length > 3 && !w.endsWith('ss')) return w.slice(0, -1)
    return w
}

const GENERIC_MODIFIERS = new Set([
    'electric', 'automatic', 'manual', 'mini', 'small', 'large', 
    'device', 'set', 'charging', 'portable', 'universal', 'new', 
    'multi', 'pro', 'implement', 'pack', 'theme', 'red', 'black', 'white'
])

/**
 * Search official Daraz leaf categories by keyword, category path, or product title.
 */
export async function searchDarazCategories(
    query: string,
    limit: number = 6
): Promise<Array<DarazCategoryLeaf & { score: number }>> {
    if (!query || !query.trim()) return []

    const leaves = await getDarazLeafCategories()
    if (leaves.length === 0) return []

    const cleanQuery = query.toLowerCase().trim()
    const isPathQuery = cleanQuery.includes('>') || cleanQuery.includes('/')

    const querySegments = isPathQuery
        ? cleanQuery.split(/[>/]+/).map(s => s.trim().toLowerCase()).filter(Boolean)
        : []

    const rawTokens = cleanQuery
        .replace(/[>/&|,\-_()]/g, ' ')
        .split(/\s+/)
        .filter(t => t.length >= 2)
    const queryStems = Array.from(new Set(rawTokens.map(normalizeStem)))

    // Extract 2-word bigrams from the query for exact phrase bonus (e.g. "hair removal", "kids bag")
    const bigrams: string[] = []
    for (let i = 0; i < rawTokens.length - 1; i++) {
        bigrams.push(`${rawTokens[i]} ${rawTokens[i + 1]}`)
    }

    const scored: Array<DarazCategoryLeaf & { score: number }> = []

    for (const item of leaves) {
        const pathLower = item.path.toLowerCase()
        const nameLower = item.name.toLowerCase()

        let score = 0

        // ── 1. EXACT & HIERARCHY MATCHES ─────────────
        if (pathLower === cleanQuery || nameLower === cleanQuery) {
            score += 5000
        }

        if (isPathQuery && querySegments.length > 0) {
            const itemSegments = pathLower.split('>').map(s => s.trim())
            let segmentMatches = 0
            for (const qSeg of querySegments) {
                if (itemSegments.some(iSeg => iSeg === qSeg || iSeg.includes(qSeg))) {
                    segmentMatches++
                }
            }
            if (segmentMatches === querySegments.length) {
                score += 3000 + (itemSegments.length * 10)
            } else if (segmentMatches > 0) {
                score += segmentMatches * 600
            }
        } else {
            if (pathLower.endsWith(`> ${cleanQuery}`)) {
                score += 2500
            } else if (pathLower.includes(`> ${cleanQuery} >`) || pathLower.startsWith(`${cleanQuery} >`)) {
                score += 2000
            }
        }

        // ── 2. BIGRAM / PHRASE MATCHING ─────────────
        for (const bg of bigrams) {
            if (nameLower.includes(bg)) {
                score += 1200
            } else if (pathLower.includes(bg)) {
                score += 600
            }
        }

        // ── 3. KEYWORD / EXACT STEM MATCHING ─────────────
        const nameWords = item.name
            .toLowerCase()
            .replace(/[&|,\-_()]/g, ' ')
            .split(/\s+/)
            .filter(w => w.length >= 2)
        const nameStems = nameWords.map(normalizeStem)

        const pathWords = item.path
            .toLowerCase()
            .replace(/[&|,\-_()]/g, ' ')
            .split(/\s+/)
            .filter(w => w.length >= 2)
        const pathStems = pathWords.map(normalizeStem)

        let matchedNameCount = 0
        let matchedPathCount = 0

        for (const qStem of queryStems) {
            const isModifier = GENERIC_MODIFIERS.has(qStem)
            const tokenWeight = isModifier ? 25 : 200

            if (nameStems.includes(qStem)) {
                score += tokenWeight
                if (!isModifier) matchedNameCount++
            } else if (pathStems.includes(qStem)) {
                score += isModifier ? 10 : 50
                if (!isModifier) matchedPathCount++
            }
        }

        if (matchedNameCount > 1) {
            score += matchedNameCount * 450
        }
        if (matchedNameCount > 0 && matchedPathCount > 0) {
            score += 150
        }

        // ── 4. DOMAIN RULES & FALSE-FRIEND MOTIF GUARDS ──
        // (a) Solar lighting: solar/sun + light/lamp/warning -> Furniture & Decor > Lighting > Outdoor Lighting
        if ((cleanQuery.includes('solar') || cleanQuery.includes('sun')) && 
            (cleanQuery.includes('light') || cleanQuery.includes('lamp') || cleanQuery.includes('warning'))) {
            if (item.id === 10000647 || pathLower.includes('lighting > outdoor lighting')) {
                score += 3500
            }
        }

        // (b) Evil eye / motif design guard:
        // Do not match Health & Beauty > Makeup / Eyes if it's a design motif without beauty context
        if (cleanQuery.includes('evil eye') || (cleanQuery.includes('eye') && cleanQuery.includes('design'))) {
            const hasBeautyContext = /makeup|cosmetic|shadow|liner|mascara|primer|beauty|skin care|cream|serum/.test(cleanQuery)
            if (!hasBeautyContext && pathLower.startsWith('health & beauty')) {
                score -= 3000
            }
        }

        // (c) "Phone camera flash lights":
        // Only match if the query explicitly mentions "phone camera", "mobile flash", or "selfie light"
        if (item.id === 10002878 && !/phone|mobile|selfie|camera flash/.test(cleanQuery)) {
            score -= 2000
        }

        // (d) Kids backpacks: kids/child/school + bag/backpack
        if ((cleanQuery.includes('kid') || cleanQuery.includes('school') || cleanQuery.includes('child')) && 
            (cleanQuery.includes('bag') || cleanQuery.includes('backpack'))) {
            if (pathLower.includes('kids bags > backpacks') || item.id === 10001957) {
                score += 2500
            } else if (pathLower.includes('kids bags') || item.id === 10002765) {
                score += 1500
            }
        }

        if (score > 0) {
            scored.push({ ...item, score })
        }
    }

    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, limit)
}

/**
 * Auto-resolves the best matching leaf category for a product.
 * If a categoryHint (from user or AI) is provided, it prioritizes matching categories
 * within that path/name and refines them using the product's keywords.
 */
export async function resolveBestCategory(
    productName: string,
    categoryHint?: string
): Promise<{ id: number; path: string } | null> {
    if (productName && productName.trim()) {
        const segments = productName.split(/[|,\/]/).map(s => s.trim()).filter(s => s.length > 2)
        const queries = segments.length > 1 ? [productName, ...segments] : [productName]
        const results = await Promise.all(queries.map(q => searchDarazCategories(q, 6)))

        const candidateMap = new Map<number, { leaf: DarazCategoryLeaf; score: number }>()
        for (let qIdx = 0; qIdx < queries.length; qIdx++) {
            const list = results[qIdx]
            for (let rank = 0; rank < list.length; rank++) {
                const item = list[rank]
                const rankMultiplier = Math.max(0.4, 1 - rank * 0.15)
                const candidateScore = item.score * rankMultiplier
                const existing = candidateMap.get(item.id)
                if (!existing) {
                    candidateMap.set(item.id, { leaf: item, score: candidateScore })
                } else {
                    existing.score = Math.max(existing.score, candidateScore) + candidateScore * 0.35
                }
            }
        }
        const sorted = Array.from(candidateMap.values()).sort((a, b) => b.score - a.score)
        if (sorted.length > 0 && sorted[0].score > 100) {
            return { id: sorted[0].leaf.id, path: sorted[0].leaf.path }
        }
    }

    if (categoryHint && categoryHint.trim()) {
        const hintMatches = await searchDarazCategories(categoryHint, 5)
        if (hintMatches.length > 0) {
            return { id: hintMatches[0].id, path: hintMatches[0].path }
        }
    }

    return null
}

function normalizeCategoryPathStrict(path: string): string {
    return path
        .trim()
        .toLowerCase()
        .replace(/[›»]/g, '>')
        .replace(/\s*>\s*/g, ' > ')
        .replace(/\s+/g, ' ')
}

function normalizeCategoryPathLoose(path: string): string {
    return normalizeCategoryPathStrict(path)
        .replace(/\s*&\s*/g, ' and ')
        .replace(/[,\-_/]+/g, ' ')
        .replace(/\s*>\s*/g, ' > ')
        .replace(/\s+/g, ' ')
        .trim()
}

/**
 * Resolves a Daraz category_path string (e.g. copied from Daraz Seller Center)
 * to its exact official Daraz leaf category_id and canonical path.
 */
export async function resolveDarazCategoryByPath(categoryPath: string): Promise<{
    matched: DarazCategoryLeaf | null
    treeLoaded: boolean
    suggestions: Array<DarazCategoryLeaf & { score: number }>
}> {
    const trimmed = (categoryPath || '').trim()
    if (!trimmed) {
        return { matched: null, treeLoaded: false, suggestions: [] }
    }

    const leaves = await getDarazLeafCategories()
    if (leaves.length === 0) {
        return { matched: null, treeLoaded: false, suggestions: [] }
    }

    const strictTarget = normalizeCategoryPathStrict(trimmed)
    const looseTarget = normalizeCategoryPathLoose(trimmed)

    // 1. Exact strict full path match
    const exactStrict = leaves.find((l) => normalizeCategoryPathStrict(l.path) === strictTarget)
    if (exactStrict) {
        return { matched: exactStrict, treeLoaded: true, suggestions: [{ ...exactStrict, score: 10000 }] }
    }

    // 2. Exact loose full path match (& <-> and, punctuation normalized)
    const exactLoose = leaves.find((l) => normalizeCategoryPathLoose(l.path) === looseTarget)
    if (exactLoose) {
        return { matched: exactLoose, treeLoaded: true, suggestions: [{ ...exactLoose, score: 9500 }] }
    }

    const inputSegments = strictTarget.split(' > ').map((s) => s.trim()).filter(Boolean)
    const inputLeaf = inputSegments[inputSegments.length - 1] || ''
    const inputLeafLoose = normalizeCategoryPathLoose(inputLeaf)

    // 3. Exact trailing segments match (handles Seller Center omitting a root segment or slight root rename)
    if (inputSegments.length >= 2) {
        const trailingSuffix = ` > ${inputSegments.slice(-2).join(' > ')}`
        const trailingMatches = leaves.filter((l) => {
            const norm = normalizeCategoryPathStrict(l.path)
            return norm.endsWith(trailingSuffix) || normalizeCategoryPathLoose(l.path).endsWith(
                ` > ${normalizeCategoryPathLoose(inputSegments.slice(-2).join(' > '))}`
            )
        })
        if (trailingMatches.length === 1) {
            return {
                matched: trailingMatches[0],
                treeLoaded: true,
                suggestions: [{ ...trailingMatches[0], score: 9000 }],
            }
        }
        if (trailingMatches.length > 1) {
            // Disambiguate using ancestor segments
            const parentSegs = inputSegments.slice(0, -2).map(normalizeCategoryPathLoose)
            const ranked = trailingMatches
                .map((m) => {
                    const mLoose = normalizeCategoryPathLoose(m.path)
                    const hits = parentSegs.filter((ps) => ps && mLoose.includes(ps)).length
                    return { ...m, score: 8000 + hits * 300 }
                })
                .sort((a, b) => b.score - a.score)
            if (ranked[0].score > ranked[1].score) {
                return { matched: ranked[0], treeLoaded: true, suggestions: ranked.slice(0, 5) }
            }
        }
    }

    // 4. Exact leaf name match (unique across tree, or clearly best ancestor overlap)
    if (inputLeaf) {
        const leafMatches = leaves.filter(
            (l) =>
                normalizeCategoryPathStrict(l.name) === inputLeaf ||
                normalizeCategoryPathLoose(l.name) === inputLeafLoose
        )
        if (leafMatches.length === 1) {
            return {
                matched: leafMatches[0],
                treeLoaded: true,
                suggestions: [{ ...leafMatches[0], score: 8500 }],
            }
        }
        if (leafMatches.length > 1 && inputSegments.length > 1) {
            const parentTokens = inputSegments
                .slice(0, -1)
                .join(' ')
                .replace(/[>&,\-_/()]/g, ' ')
                .split(/\s+/)
                .filter((t) => t.length >= 3)
            const ranked = leafMatches
                .map((m) => {
                    const mLoose = normalizeCategoryPathLoose(m.path)
                    const hits = parentTokens.filter((tok) => mLoose.includes(tok)).length
                    return { ...m, score: 7000 + hits * 200 }
                })
                .sort((a, b) => b.score - a.score)
            if (ranked[0].score > ranked[1].score && ranked[0].score > 7000) {
                return { matched: ranked[0], treeLoaded: true, suggestions: ranked.slice(0, 5) }
            }
            return { matched: null, treeLoaded: true, suggestions: ranked.slice(0, 5) }
        }
    }

    // Fallback: return top search suggestions so caller can pick an exact category_id
    const suggestions = await searchDarazCategories(trimmed, 5)
    return { matched: null, treeLoaded: true, suggestions }
}
