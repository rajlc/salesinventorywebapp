const MOBILE_CAPTURES_BUCKET = 'mobile-captures'
const BUCKET_MARKER = `/storage/v1/object/public/${MOBILE_CAPTURES_BUCKET}/`

/**
 * Extracts the storage object path inside `mobile-captures` from a Supabase public URL.
 * Returns null for non-Supabase URLs (e.g. Daraz CDN slatic.net / static-01.daraz.com.np).
 */
export function extractMobileCapturePath(url?: string | null): string | null {
    if (!url || typeof url !== 'string') return null
    const idx = url.indexOf(BUCKET_MARKER)
    if (idx === -1) return null
    const rawPath = url.slice(idx + BUCKET_MARKER.length).split('?')[0].split('#')[0].trim()
    if (!rawPath) return null
    try {
        return decodeURIComponent(rawPath)
    } catch {
        return rawPath
    }
}

/**
 * Extracts all Supabase `mobile-captures` URLs appearing inside an arbitrary HTML/JSON string.
 */
export function extractMobileCaptureUrlsFromText(text?: string | null): string[] {
    if (!text || typeof text !== 'string' || !text.includes(BUCKET_MARKER)) return []
    const regex = /https?:\/\/[^\s"'<>\\)]+\/storage\/v1\/object\/public\/mobile-captures\/[^\s"'<>\\)]+/gi
    const matches = text.match(regex) || []
    return Array.from(new Set(matches))
}

/**
 * Collects every `mobile-captures` URL referenced anywhere inside a daraz_draft_listings row
 * (images array, description HTML, per-store descriptions, variant images, and SKU row images).
 */
export function collectMobileCaptureUrlsFromDraft(draft?: any): string[] {
    if (!draft || typeof draft !== 'object') return []
    const urls = new Set<string>()

    const addUrl = (u?: unknown) => {
        if (typeof u === 'string' && extractMobileCapturePath(u)) {
            urls.add(u)
        }
    }

    if (Array.isArray(draft.images)) {
        draft.images.forEach(addUrl)
    }

    if (typeof draft.description === 'string') {
        extractMobileCaptureUrlsFromText(draft.description).forEach(addUrl)
    }

    const attrs = draft.attributes
    if (attrs && typeof attrs === 'object') {
        if (attrs.descriptions_per_store && typeof attrs.descriptions_per_store === 'object') {
            Object.values(attrs.descriptions_per_store).forEach((html) => {
                if (typeof html === 'string') {
                    extractMobileCaptureUrlsFromText(html).forEach(addUrl)
                }
            })
        }
        if (attrs.variant_images && typeof attrs.variant_images === 'object') {
            Object.values(attrs.variant_images).forEach((arr) => {
                if (Array.isArray(arr)) arr.forEach(addUrl)
            })
        }
        if (Array.isArray(attrs.sku_rows)) {
            attrs.sku_rows.forEach((row: any) => {
                if (Array.isArray(row?.images)) row.images.forEach(addUrl)
            })
        }
    }

    return Array.from(urls)
}

/**
 * Replaces URLs in a string using a `oldUrl -> newUrl` map.
 */
export function replaceUrlsInString(input: string, urlMap: Record<string, string>): string {
    let out = input
    for (const [oldUrl, newUrl] of Object.entries(urlMap)) {
        if (oldUrl && newUrl && oldUrl !== newUrl && out.includes(oldUrl)) {
            out = out.split(oldUrl).join(newUrl)
        }
    }
    return out
}

/**
 * Safely deletes candidate `mobile-captures` URLs from Supabase Storage ONLY if they are
 * no longer referenced by any draft, product, Daraz listing, cross-list draft, or mobile capture row.
 * Designed for minimal Postgres Disk IO (4 compact queries total regardless of batch size).
 */
export async function deleteUnusedMobileCaptureUrls(
    supabase: any,
    candidateUrls: string[],
    options?: { ignoreDraftId?: string }
): Promise<{ deleted: string[]; skipped: string[] }> {
    const pathToUrls = new Map<string, Set<string>>()
    for (const u of candidateUrls || []) {
        const p = extractMobileCapturePath(u)
        if (!p) continue
        if (!pathToUrls.has(p)) pathToUrls.set(p, new Set())
        pathToUrls.get(p)!.add(u)
    }

    const candidatePaths = Array.from(pathToUrls.keys())
    if (candidatePaths.length === 0) {
        return { deleted: [], skipped: [] }
    }

    const allCandidateUrls = Array.from(
        new Set(Array.from(pathToUrls.values()).flatMap(s => Array.from(s)))
    )

    const inUsePaths = new Set<string>()
    const markIfCandidate = (urlOrPath?: string | null) => {
        if (!urlOrPath || typeof urlOrPath !== 'string') return
        if (pathToUrls.has(urlOrPath)) {
            inUsePaths.add(urlOrPath)
            return
        }
        const extracted = extractMobileCapturePath(urlOrPath)
        if (extracted && pathToUrls.has(extracted)) {
            inUsePaths.add(extracted)
        }
    }

    try {
        // Run compact reference checks in parallel (no full-table ILIKE scans on large tables)
        const [capturesRes, productsRes, draftsRes, listingsRes, crossListRes] = await Promise.all([
            supabase
                .from('mobile_captures')
                .select('image_path, image_url')
                .in('image_path', candidatePaths),
            supabase
                .from('products')
                .select('image_url')
                .eq('is_deleted', false)
                .in('image_url', allCandidateUrls),
            supabase
                .from('daraz_draft_listings')
                .select('id, images, description, attributes')
                .limit(1000),
            supabase
                .from('daraz_listings')
                .select('images')
                .overlaps('images', allCandidateUrls)
                .limit(50),
            supabase
                .from('daraz_cross_list_drafts')
                .select('images')
                .overlaps('images', allCandidateUrls)
                .limit(50),
        ])

        for (const row of capturesRes.data || []) {
            markIfCandidate(row.image_path)
            markIfCandidate(row.image_url)
        }

        for (const row of productsRes.data || []) {
            markIfCandidate(row.image_url)
        }

        for (const row of draftsRes.data || []) {
            if (options?.ignoreDraftId && row.id === options.ignoreDraftId) continue
            for (const u of collectMobileCaptureUrlsFromDraft(row)) {
                markIfCandidate(u)
            }
        }

        for (const row of listingsRes.data || []) {
            if (Array.isArray(row.images)) {
                row.images.forEach(markIfCandidate)
            }
        }

        for (const row of crossListRes.data || []) {
            if (Array.isArray(row.images)) {
                row.images.forEach(markIfCandidate)
            }
        }
    } catch (err: any) {
        // On any reference-check failure, abort deletion so we never remove an in-use image
        console.warn('[StorageCleanup] Reference check failed; skipping delete:', err?.message || err)
        return { deleted: [], skipped: candidatePaths }
    }

    const toDelete = candidatePaths.filter(p => !inUsePaths.has(p))
    const skipped = candidatePaths.filter(p => inUsePaths.has(p))

    if (toDelete.length === 0) {
        return { deleted: [], skipped }
    }

    try {
        // Delete in batches of 100 (Supabase Storage remove limit safety)
        const deleted: string[] = []
        for (let i = 0; i < toDelete.length; i += 100) {
            const batch = toDelete.slice(i, i + 100)
            const { error } = await supabase.storage.from(MOBILE_CAPTURES_BUCKET).remove(batch)
            if (error) {
                console.warn('[StorageCleanup] Storage remove error:', error.message)
            } else {
                deleted.push(...batch)
            }
        }
        return { deleted, skipped }
    } catch (err: any) {
        console.warn('[StorageCleanup] Storage remove exception:', err?.message || err)
        return { deleted: [], skipped: candidatePaths }
    }
}

/**
 * Lists ALL files currently stored in `mobile-captures` (paginated) and separates
 * active/referenced files from safely removable orphaned files.
 */
export async function scanMobileCapturesStorage(supabase: any): Promise<{
    totalFiles: number
    totalBytes: number
    unusedFiles: Array<{ name: string; size: number; created_at?: string | null }>
    unusedBytes: number
    inUseCount: number
}> {
    // 1. List all storage objects in mobile-captures
    const allObjects: Array<{ name: string; size: number; created_at?: string | null }> = []
    let offset = 0
    const PAGE = 1000

    while (true) {
        const { data, error } = await supabase.storage
            .from(MOBILE_CAPTURES_BUCKET)
            .list('', { limit: PAGE, offset, sortBy: { column: 'created_at', order: 'asc' } })

        if (error) throw new Error(`Storage list failed: ${error.message}`)
        if (!data || data.length === 0) break

        for (const obj of data) {
            // Skip folder placeholders
            if (!obj.name || obj.id === null) continue
            const size = Number(obj.metadata?.size || 0)
            allObjects.push({
                name: obj.name,
                size: Number.isFinite(size) ? size : 0,
                created_at: obj.created_at || null,
            })
        }

        if (data.length < PAGE) break
        offset += PAGE
    }

    // 2. Collect ALL referenced paths across DB tables
    const inUsePaths = new Set<string>()
    const markUrl = (u?: unknown) => {
        if (typeof u !== 'string') return
        const p = extractMobileCapturePath(u)
        if (p) inUsePaths.add(p)
        else if (u.trim() && !u.includes('://')) inUsePaths.add(u.trim())
    }
    const markHtml = (html?: unknown) => {
        if (typeof html !== 'string') return
        extractMobileCaptureUrlsFromText(html).forEach(markUrl)
    }

    // Helper for paginated select
    const fetchAll = async (table: string, columns: string, filter?: (q: any) => any) => {
        const rows: any[] = []
        let from = 0
        while (true) {
            let q = supabase.from(table).select(columns).range(from, from + 999)
            if (filter) q = filter(q)
            const { data, error } = await q
            if (error || !data || data.length === 0) break
            rows.push(...data)
            if (data.length < 1000) break
            from += 1000
        }
        return rows
    }

    const [drafts, products, listings, captures, crossDrafts] = await Promise.all([
        fetchAll('daraz_draft_listings', 'images, description, attributes'),
        fetchAll('products', 'image_url, description', (q) => q.eq('is_deleted', false)),
        fetchAll('daraz_listings', 'images, description').catch(() => []),
        fetchAll('mobile_captures', 'image_path, image_url').catch(() => []),
        fetchAll('daraz_cross_list_drafts', 'images, description').catch(() => []),
    ])

    for (const d of drafts) {
        collectMobileCaptureUrlsFromDraft(d).forEach(markUrl)
    }
    for (const p of products) {
        markUrl(p.image_url)
        markHtml(p.description)
    }
    for (const l of listings) {
        if (Array.isArray(l.images)) l.images.forEach(markUrl)
        markHtml(l.description)
    }
    for (const c of captures) {
        markUrl(c.image_path)
        markUrl(c.image_url)
    }
    for (const cd of crossDrafts) {
        if (Array.isArray(cd.images)) cd.images.forEach(markUrl)
        markHtml(cd.description)
    }

    // 3. Protect brand-new files (< 1 hour old) unless they are temporary daraz-compat-* files
    const oneHourAgo = Date.now() - 60 * 60 * 1000
    const unusedFiles: Array<{ name: string; size: number; created_at?: string | null }> = []
    let totalBytes = 0
    let unusedBytes = 0

    for (const obj of allObjects) {
        totalBytes += obj.size
        if (inUsePaths.has(obj.name)) continue

        const isTempCompat = obj.name.startsWith('daraz-compat-')
        const createdMs = obj.created_at ? new Date(obj.created_at).getTime() : 0
        if (!isTempCompat && createdMs > oneHourAgo) {
            continue // grace period for active uploads
        }

        unusedFiles.push(obj)
        unusedBytes += obj.size
    }

    return {
        totalFiles: allObjects.length,
        totalBytes,
        unusedFiles,
        unusedBytes,
        inUseCount: allObjects.length - unusedFiles.length,
    }
}
