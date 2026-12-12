import axios from 'axios'
import { createAdminClient } from '@/lib/supabase/server'
import { getValidAccessToken, buildSignedParams, API_URL } from '@/lib/daraz/client'
import { migrateImagesToDaraz } from '@/lib/daraz/image-migrate'
import { buildProductCreateXml, DarazProductPayload, DarazSkuVariant } from '@/lib/daraz/xml-builder'
import { generateDarazListingContent, AiGenerationError } from '@/lib/daraz/ai-generate-service'
import { storesAllowed, type ListingScope } from '@/lib/daraz/listing-access'
import { formatDescriptionHtml, formatHighlightsHtml } from '@/lib/daraz/listings'
import { assertCanEdit, assertCanRead, ListingError, saveListingDraft } from '@/lib/daraz/listings-service'
import { countInventorySlots, linkPushedSkusToExistingInventory, type PushedStoreSku } from '@/lib/daraz/inventory-linker'

const MAX_ATTEMPTS = 5
const BACKOFF_MINUTES = [2, 5, 10, 20, 30]
const COOLDOWN_MS = 4500

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

function stripHtml(raw: string | null | undefined): string {
    return (raw || '')
        .replace(/<li[^>]*>/gi, '\n• ')
        .replace(/<\/(p|div|br|li|h[1-6])>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripSourceStoreName(text: string, storeName: string | null | undefined): string {
    if (!text || !storeName || !storeName.trim()) return text
    const re = new RegExp(`\\b${escapeRegExp(storeName.trim())}\\b`, 'gi')
    return text.replace(re, '').replace(/\s{2,}/g, ' ').replace(/^[\s|\-,]+|[\s|\-,]+$/g, '').trim()
}

function mapPerStoreFields(
    data: {
        titles?: Record<string, string>
        descriptions?: Record<string, string>
        highlights_per_store?: Record<string, string[]>
        description?: string
        highlights?: string[]
    },
    targetStoreIds: string[],
    storeMap: Map<string, string>,
    fallbackName: string
) {
    const newTitles: Record<string, string> = {}
    const newDescriptions: Record<string, string> = {}
    const newHighlights: Record<string, string[]> = {}

    const titleValues = Object.values(data.titles || {}).filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    const descValues = Object.values(data.descriptions || {}).filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    const hlValues = Object.values(data.highlights_per_store || {}).filter((v): v is string[] => Array.isArray(v) && v.length > 0)

    targetStoreIds.forEach((storeId, idx) => {
        const storeName = storeMap.get(storeId) || storeId

        const exactTitle = data.titles?.[storeName]
        const ciTitleKey = !exactTitle && data.titles
            ? Object.keys(data.titles).find(k => k.toLowerCase() === storeName.toLowerCase())
            : undefined
        newTitles[storeId] = exactTitle || (ciTitleKey ? data.titles![ciTitleKey] : '') || titleValues[idx] || titleValues[0] || fallbackName

        const exactDesc = data.descriptions?.[storeName]
        const ciDescKey = !exactDesc && data.descriptions
            ? Object.keys(data.descriptions).find(k => k.toLowerCase() === storeName.toLowerCase())
            : undefined
        newDescriptions[storeId] = exactDesc || (ciDescKey ? data.descriptions![ciDescKey] : '') || descValues[idx] || data.description || ''

        const exactHl = data.highlights_per_store?.[storeName]
        const ciHlKey = !exactHl && data.highlights_per_store
            ? Object.keys(data.highlights_per_store).find(k => k.toLowerCase() === storeName.toLowerCase())
            : undefined
        newHighlights[storeId] = exactHl || (ciHlKey ? data.highlights_per_store![ciHlKey] : undefined) || hlValues[idx] || data.highlights || []
    })

    return { newTitles, newDescriptions, newHighlights }
}

/** Resolve primary_category_id from Daraz live API when missing on a listing/cross-list draft. */
async function resolveCategoryFromDaraz(
    supabase: any,
    sourceStoreId: string | null,
    darazItemId: string | null
): Promise<{ categoryId: string | null; categoryPath: string | null }> {
    if (!sourceStoreId || !darazItemId) return { categoryId: null, categoryPath: null }
    try {
        const accessToken = await getValidAccessToken(sourceStoreId, 'order')
        const p = buildSignedParams('/product/item/get', accessToken, { item_id: String(darazItemId) })
        const r = await axios.get(`${API_URL}/product/item/get`, { params: p })
        if (r.data?.code === '0' || r.data?.code === 0) {
            const catId = r.data?.data?.primary_category ? String(r.data.data.primary_category) : null
            if (catId) {
                return { categoryId: catId, categoryPath: null }
            }
        }
    } catch (e: any) {
        console.warn('[CrossList] Failed to resolve primary_category via /product/item/get:', e.message)
    }
    return { categoryId: null, categoryPath: null }
}

// ── 1. Queue Cross-List ("Add to Store") Jobs ────────────────────────────────

export async function queueCrossListJobs(
    scope: ListingScope,
    input: { listingIds: string[]; targetStoreIds: string[] }
) {
    assertCanEdit(scope)
    const listingIds = Array.from(new Set((input.listingIds || []).filter(Boolean)))
    const targetStoreIds = Array.from(new Set((input.targetStoreIds || []).filter(Boolean)))

    if (listingIds.length === 0) throw new ListingError('Select at least one product listing')
    if (targetStoreIds.length === 0) throw new ListingError('Select at least one target seller account')
    if (!storesAllowed(scope, targetStoreIds)) {
        throw new ListingError('You do not have permission for one of the selected seller accounts', 403)
    }

    const supabase = await createAdminClient()

    const { data: listings, error: lErr } = await supabase
        .from('daraz_listings')
        .select('*')
        .in('id', listingIds)

    if (lErr) throw new ListingError(lErr.message, 500)
    if (!listings || listings.length === 0) throw new ListingError('Selected listings not found', 404)

    if (scope.restricted) {
        const allowed = new Set(scope.allowedStoreIds)
        for (const l of listings) {
            if (l.store_id && !allowed.has(l.store_id)) {
                throw new ListingError('You do not have permission to access one of the selected source listings', 403)
            }
        }
    }

    const productIds = Array.from(new Set(listings.map((l: any) => l.product_id)))
    const { data: products } = await supabase
        .from('products')
        .select('id, product_name, image_url, regular_price, special_price, category_path, category_name')
        .in('id', productIds)
    const prodMap = new Map<string, any>((products || []).map((p: any) => [String(p.id), p]))

    const now = new Date().toISOString()
    const rowsToInsert = listings.map((l: any) => {
        const prod = prodMap.get(String(l.product_id))
        const images = Array.isArray(l.images) && l.images.length > 0
            ? l.images
            : (prod?.image_url ? [prod.image_url] : [])
        return {
            source_listing_id: l.id,
            source_product_id: String(l.product_id),
            source_seller_account: l.seller_account || null,
            source_seller_sku: l.seller_sku || null,
            source_daraz_item_id: l.daraz_item_id || null,
            source_store_id: l.store_id || null,
            product_name: prod?.product_name || stripSourceStoreName(l.title || '', l.seller_account) || l.seller_sku || 'Product',
            source_title: l.title || null,
            source_description: l.description || null,
            source_highlights: l.highlights || null,
            images,
            primary_category_id: l.primary_category_id || null,
            category_path: l.category_path || prod?.category_path || prod?.category_name || null,
            price: l.price ?? prod?.regular_price ?? null,
            special_price: l.special_price ?? prod?.special_price ?? null,
            target_stores: targetStoreIds,
            titles_per_store: {},
            descriptions_per_store: {},
            highlights_per_store: {},
            status: 'queued',
            attempts: 0,
            next_run_at: now,
            error: null,
            created_by: scope.userId,
            created_at: now,
            updated_at: now
        }
    })

    const { data: inserted, error: insErr } = await supabase
        .from('daraz_cross_list_drafts')
        .insert(rowsToInsert)
        .select('*')

    if (insErr) throw new ListingError(insErr.message, 500)
    return { queued: inserted || [], count: (inserted || []).length }
}

// ── 2. Background Worker for Cross-List Queue (PC-off safe) ──────────────────

export async function processCrossListQueue(opts?: {
    maxItems?: number
    timeBudgetMs?: number
    onlyIds?: string[]
}) {
    const startTime = Date.now()
    const maxItems = opts?.maxItems ?? 3
    const timeBudgetMs = opts?.timeBudgetMs ?? 42_000
    const supabase = await createAdminClient()

    // Recover stuck 'generating' rows older than 10 minutes
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    await supabase
        .from('daraz_cross_list_drafts')
        .update({ status: 'queued', next_run_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('status', 'generating')
        .lt('updated_at', tenMinAgo)

    const nowIso = new Date().toISOString()
    let query = supabase
        .from('daraz_cross_list_drafts')
        .select('*')
        .eq('status', 'queued')
        .order('next_run_at', { ascending: true })
        .limit(maxItems)

    if (opts?.onlyIds && opts.onlyIds.length > 0) {
        query = query.in('id', opts.onlyIds)
    } else {
        query = query.or(`next_run_at.is.null,next_run_at.lte.${nowIso}`)
    }

    const { data: dueRows, error } = await query
    if (error || !dueRows || dueRows.length === 0) {
        return { processed: 0, rescheduled: 0, failed: 0, rateLimited: false }
    }

    // Load active stores for name mapping
    const { data: stores } = await supabase.from('online_stores').select('id, seller_account')
    const storeMap = new Map<string, string>((stores || []).map((s: any) => [s.id, s.seller_account]))

    let processed = 0
    let rescheduled = 0
    let failed = 0
    let rateLimited = false

    for (let i = 0; i < dueRows.length; i++) {
        if (Date.now() - startTime > timeBudgetMs) break
        const row = dueRows[i]

        // Atomically claim
        const { data: claimed } = await supabase
            .from('daraz_cross_list_drafts')
            .update({ status: 'generating', updated_at: new Date().toISOString() })
            .eq('id', row.id)
            .eq('status', 'queued')
            .select('*')
            .maybeSingle()

        if (!claimed) continue

        try {
            // Ensure category ID if missing
            let categoryId: string | null = claimed.primary_category_id || null
            let categoryPath: string | null = claimed.category_path || null
            if (!categoryId && claimed.source_store_id && claimed.source_daraz_item_id) {
                const resolved = await resolveCategoryFromDaraz(supabase, claimed.source_store_id, claimed.source_daraz_item_id)
                if (resolved.categoryId) {
                    categoryId = resolved.categoryId
                    if (claimed.source_listing_id) {
                        await supabase
                            .from('daraz_listings')
                            .update({ primary_category_id: categoryId })
                            .eq('id', claimed.source_listing_id)
                    }
                }
            }

            // Collect existing sibling titles for this inventory product so AI avoids duplicate wording
            const { data: siblings } = await supabase
                .from('daraz_listings')
                .select('title, draft_title, seller_account')
                .eq('product_id', claimed.source_product_id)

            const existingTitles = Array.from(new Set(
                [
                    claimed.source_title,
                    ...(siblings || []).map((s: any) => s.title),
                    ...(siblings || []).map((s: any) => s.draft_title)
                ].filter(Boolean)
            ))

            const targetStoreIds: string[] = Array.isArray(claimed.target_stores) ? claimed.target_stores : []
            const targetStoreNames = targetStoreIds.map(id => storeMap.get(id) || id)

            const sourceHighlightsPlain = stripHtml(claimed.source_highlights).slice(0, 1500)
            const sourceDescPlain = stripHtml(claimed.source_description).slice(0, 2200)
            const cleanBaseName = stripSourceStoreName(claimed.product_name || claimed.source_title || '', claimed.source_seller_account)

            const forbiddenStoreNames = Array.from(new Set([
                claimed.source_seller_account,
                ...(siblings || []).map((s: any) => s.seller_account)
            ].filter(Boolean)))

            const extraContext = [
                'CROSS-LISTING REWRITE CONTEXT (VERY IMPORTANT):',
                'You are creating a BRAND-NEW listing for another Daraz seller store based on an existing product.',
                '1) FACTUAL ACCURACY: Carefully read the SOURCE PRODUCT DETAILS below (size, dimensions, color, material, wattage, capacity, USB/battery, piece count, compatibility, what is in the box) and keep ALL real technical specs and features accurate.',
                '2) 100% UNIQUE SEO REWRITE: Do NOT copy sentences verbatim from the source listing. Rewrite a fresh, high-converting SEO title, fresh bullet-point highlights, and a fresh structured HTML description using strong Nepal Daraz buyer keywords.',
                forbiddenStoreNames.length > 0
                    ? `3) NEVER INCLUDE STORE NAMES: Strictly DO NOT include "${forbiddenStoreNames.join('", "')}" or any shop name anywhere in the generated title, highlights, or description.`
                    : '3) NEVER INCLUDE STORE NAMES: Do not include any shop/seller name in the title, highlights, or description.',
                existingTitles.length > 0
                    ? `4) DO NOT DUPLICATE THESE EXISTING TITLES: ${existingTitles.join(' || ')}`
                    : '',
                '',
                'SOURCE PRODUCT DETAILS:',
                `Source Title: ${claimed.source_title || cleanBaseName}`,
                sourceHighlightsPlain ? `Source Highlights:\n${sourceHighlightsPlain}` : '',
                sourceDescPlain ? `Source Description:\n${sourceDescPlain}` : ''
            ].filter(Boolean).join('\n')

            const images: string[] = Array.isArray(claimed.images) ? claimed.images : []
            const aiResult = await generateDarazListingContent({
                productName: cleanBaseName || claimed.product_name,
                price: claimed.special_price || claimed.price || null,
                imageUrl: images[0] || null,
                storeNames: targetStoreNames.length > 0 ? targetStoreNames : ['Default Store'],
                categoryPath: categoryPath || 'General',
                skipCategoryResolution: Boolean(categoryId),
                extraContext
            })

            const { newTitles, newDescriptions, newHighlights } = mapPerStoreFields(
                aiResult,
                targetStoreIds,
                storeMap,
                cleanBaseName || claimed.product_name
            )

            // Extra safety strip of source store name from titles
            if (claimed.source_seller_account) {
                for (const sid of Object.keys(newTitles)) {
                    newTitles[sid] = stripSourceStoreName(newTitles[sid], claimed.source_seller_account) || newTitles[sid]
                }
            }

            const finalCategoryId = categoryId || (aiResult.category_id ? String(aiResult.category_id) : null)
            const finalCategoryPath = categoryPath || aiResult.category_suggestion || null

            await supabase
                .from('daraz_cross_list_drafts')
                .update({
                    primary_category_id: finalCategoryId,
                    category_path: finalCategoryPath,
                    titles_per_store: newTitles,
                    descriptions_per_store: newDescriptions,
                    highlights_per_store: newHighlights,
                    status: 'ready',
                    error: null,
                    used_provider: aiResult.usedProvider,
                    updated_at: new Date().toISOString()
                })
                .eq('id', claimed.id)

            processed++
        } catch (err: any) {
            const attempts = Number(claimed.attempts || 0) + 1
            const isRate = err instanceof AiGenerationError ? err.isRateLimited : /429|quota|rate|limit/i.test(err?.message || '')
            const errMsg = err?.message || 'AI generation failed'

            if (attempts < MAX_ATTEMPTS) {
                const backoffMin = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)]
                await supabase
                    .from('daraz_cross_list_drafts')
                    .update({
                        status: 'queued',
                        attempts,
                        next_run_at: new Date(Date.now() + backoffMin * 60 * 1000).toISOString(),
                        error: `Retry ${attempts}/${MAX_ATTEMPTS} in ${backoffMin}m: ${errMsg}`,
                        updated_at: new Date().toISOString()
                    })
                    .eq('id', claimed.id)
                rescheduled++
            } else {
                await supabase
                    .from('daraz_cross_list_drafts')
                    .update({
                        status: 'failed',
                        attempts,
                        error: `Failed after ${MAX_ATTEMPTS} attempts: ${errMsg}`,
                        updated_at: new Date().toISOString()
                    })
                    .eq('id', claimed.id)
                failed++
            }

            if (isRate) {
                rateLimited = true
                break
            }
        }

        if (i < dueRows.length - 1 && Date.now() - startTime < timeBudgetMs - COOLDOWN_MS) {
            await sleep(COOLDOWN_MS)
        }
    }

    return { processed, rescheduled, failed, rateLimited }
}

// ── 3. Background Worker for Existing Listing AI Rewrites (PC-off safe) ──────

export async function queueListingAiRewrites(scope: ListingScope, listingIds: string[]) {
    assertCanEdit(scope)
    const ids = Array.from(new Set((listingIds || []).filter(Boolean)))
    if (ids.length === 0) throw new ListingError('Select at least one listing')

    const supabase = await createAdminClient()
    const { data: rows, error } = await supabase
        .from('daraz_listings')
        .select('id, store_id')
        .in('id', ids)
    if (error) throw new ListingError(error.message, 500)
    if (!rows || rows.length === 0) throw new ListingError('Listings not found', 404)

    if (scope.restricted) {
        const allowed = new Set(scope.allowedStoreIds)
        for (const r of rows) {
            if (r.store_id && !allowed.has(r.store_id)) {
                throw new ListingError('You do not have permission for one of the selected seller accounts', 403)
            }
        }
    }

    const now = new Date().toISOString()
    const { error: upErr } = await supabase
        .from('daraz_listings')
        .update({
            ai_job_status: 'queued',
            ai_job_error: null,
            ai_job_attempts: 0,
            ai_job_next_at: now,
            ai_job_requested_by: scope.userId,
            updated_at: now
        })
        .in('id', ids)
    if (upErr) throw new ListingError(upErr.message, 500)

    return { queuedCount: rows.length, ids }
}

export async function processListingAiQueue(opts?: {
    maxGroups?: number
    timeBudgetMs?: number
    onlyIds?: string[]
}) {
    const startTime = Date.now()
    const maxGroups = opts?.maxGroups ?? 3
    const timeBudgetMs = opts?.timeBudgetMs ?? 38_000
    const supabase = await createAdminClient()

    // Recover stuck 'generating' listings older than 10 min
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    await supabase
        .from('daraz_listings')
        .update({ ai_job_status: 'queued', ai_job_next_at: new Date().toISOString() })
        .eq('ai_job_status', 'generating')
        .lt('updated_at', tenMinAgo)

    const nowIso = new Date().toISOString()
    let query = supabase
        .from('daraz_listings')
        .select('*')
        .eq('ai_job_status', 'queued')
        .order('ai_job_next_at', { ascending: true })
        .limit(20)

    if (opts?.onlyIds && opts.onlyIds.length > 0) {
        query = query.in('id', opts.onlyIds)
    } else {
        query = query.or(`ai_job_next_at.is.null,ai_job_next_at.lte.${nowIso}`)
    }

    const { data: dueRows, error } = await query
    if (error || !dueRows || dueRows.length === 0) {
        return { processed: 0, rescheduled: 0, failed: 0, rateLimited: false }
    }

    // Group by product_id so multiple SKUs of the same product get distinct wording in 1 AI call
    const groups = new Map<string, any[]>()
    for (const r of dueRows) {
        const list = groups.get(r.product_id) || []
        list.push(r)
        groups.set(r.product_id, list)
    }

    const entries = Array.from(groups.entries()).slice(0, maxGroups)
    let processed = 0
    let rescheduled = 0
    let failed = 0
    let rateLimited = false

    for (let gi = 0; gi < entries.length; gi++) {
        if (Date.now() - startTime > timeBudgetMs) break
        const [productId, group] = entries[gi]
        const groupIds = group.map(g => g.id)

        // Claim atomically
        const { data: claimed } = await supabase
            .from('daraz_listings')
            .update({ ai_job_status: 'generating', updated_at: new Date().toISOString() })
            .in('id', groupIds)
            .eq('ai_job_status', 'queued')
            .select('*')

        if (!claimed || claimed.length === 0) continue

        try {
            const { data: siblings } = await supabase
                .from('daraz_listings')
                .select('id, title, draft_title')
                .eq('product_id', productId)
                .not('id', 'in', `(${claimed.map((c: any) => c.id).join(',')})`)
            const siblingTitles = (siblings || []).map((s: any) => s.draft_title || s.title).filter(Boolean)

            const primary = claimed[0]
            const baseTitle = (primary.draft_title || primary.title || primary.seller_sku || '').trim()
            const sourceHighlightsPlain = stripHtml(primary.highlights).slice(0, 1200)
            const sourceDescPlain = stripHtml(primary.description).slice(0, 1800)

            const extraContext = [
                'EXISTING LISTING REFRESH CONTEXT:',
                'Keep all real technical product specs (size, color, material, quantity, compatibility) accurate while refreshing the title, highlights, and description with fresh SEO keywords.',
                siblingTitles.length > 0 ? `Other listings of this product already use these titles — do NOT reuse their wording: ${siblingTitles.join(' || ')}` : '',
                sourceHighlightsPlain ? `Current Highlights:\n${sourceHighlightsPlain}` : '',
                sourceDescPlain ? `Current Description:\n${sourceDescPlain}` : ''
            ].filter(Boolean).join('\n')

            const labels = claimed.map((l: any) => `${l.seller_account || 'Store'} | ${l.seller_sku}`)
            const result = await generateDarazListingContent({
                productName: baseTitle,
                price: primary.special_price || primary.price || null,
                imageUrl: Array.isArray(primary.images) ? primary.images[0] : null,
                storeNames: labels,
                categoryPath: primary.category_path || 'General',
                skipCategoryResolution: true,
                extraContext
            })

            const sysScope: ListingScope = {
                userId: primary.ai_job_requested_by || '__background__',
                kind: 'admin',
                restricted: false,
                canEdit: true,
                allowAllStores: true,
                allowedStoreIds: [],
                allowedStoreNames: []
            }

            for (let i = 0; i < claimed.length; i++) {
                const l = claimed[i]
                const label = labels[i]
                const title = (result.titles?.[label] || Object.values(result.titles || {})[i] || Object.values(result.titles || {})[0] || baseTitle).trim()
                const description = result.descriptions?.[label] || result.description || ''
                const hlArr = result.highlights_per_store?.[label] || result.highlights || []
                const highlights = hlArr
                    .map((h: any) => String(h).replace(/^[•\-\*\s]+/, '').trim())
                    .filter(Boolean)
                    .map((h: string) => `• ${h}`)
                    .join('\n')

                await saveListingDraft(sysScope, l.id, { title, description, highlights }, 'ai')
                await supabase
                    .from('daraz_listings')
                    .update({
                        ai_job_status: null,
                        ai_job_error: null,
                        ai_job_attempts: 0,
                        ai_job_next_at: null
                    })
                    .eq('id', l.id)
                processed++
            }
        } catch (err: any) {
            const attempts = Number(claimed[0].ai_job_attempts || 0) + 1
            const isRate = err instanceof AiGenerationError ? err.isRateLimited : /429|quota|rate|limit/i.test(err?.message || '')
            const errMsg = err?.message || 'AI generation failed'

            if (attempts < MAX_ATTEMPTS) {
                const backoffMin = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)]
                await supabase
                    .from('daraz_listings')
                    .update({
                        ai_job_status: 'queued',
                        ai_job_attempts: attempts,
                        ai_job_next_at: new Date(Date.now() + backoffMin * 60 * 1000).toISOString(),
                        ai_job_error: `Retry ${attempts}/${MAX_ATTEMPTS} in ${backoffMin}m: ${errMsg}`
                    })
                    .in('id', claimed.map((c: any) => c.id))
                rescheduled += claimed.length
            } else {
                await supabase
                    .from('daraz_listings')
                    .update({
                        ai_job_status: 'failed',
                        ai_job_attempts: attempts,
                        ai_job_error: errMsg
                    })
                    .in('id', claimed.map((c: any) => c.id))
                failed += claimed.length
            }

            if (isRate) {
                rateLimited = true
                break
            }
        }

        if (gi < entries.length - 1 && Date.now() - startTime < timeBudgetMs - COOLDOWN_MS) {
            await sleep(COOLDOWN_MS)
        }
    }

    return { processed, rescheduled, failed, rateLimited }
}

// ── 4. List, Update, Retry, Delete Cross-List Drafts ─────────────────────────

export async function listCrossListDrafts(scope: ListingScope, opts?: { status?: string; limit?: number }) {
    assertCanRead(scope)
    const supabase = await createAdminClient()

    const { data: rows, error } = await supabase
        .from('daraz_cross_list_drafts')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(opts?.limit || 150)

    if (error) throw new ListingError(error.message, 500)

    // Scope filter for restricted staff
    const allowedSet = new Set(scope.allowedStoreIds)
    const visible = (rows || []).filter((r: any) => {
        if (!scope.restricted) return true
        if (r.created_by && r.created_by === scope.userId) return true
        const targets: string[] = Array.isArray(r.target_stores) ? r.target_stores : []
        return targets.length > 0 && targets.some(id => allowedSet.has(id))
    })

    const counts = {
        all: visible.length,
        queued: 0,
        generating: 0,
        ready: 0,
        failed: 0,
        saved_to_new_listing: 0,
        pushed: 0,
        pendingActive: 0 // queued + generating + ready + failed
    }
    for (const r of visible) {
        if (r.status in counts) (counts as any)[r.status]++
        if (['queued', 'generating', 'ready', 'failed'].includes(r.status)) counts.pendingActive++
    }

    const filtered = opts?.status && opts.status !== 'all'
        ? visible.filter((r: any) => r.status === opts.status)
        : visible

    // Enrich with live inventory slot info so UI can warn when 4/4 slots are full (will auto-create linked Combo)
    const prodIds = Array.from(new Set(filtered.map((r: any) => r.source_product_id).filter(Boolean)))
    const prodMap = new Map<string, any>()
    if (prodIds.length > 0) {
        const { data: prods } = await supabase
            .from('products')
            .select('id, product_id, product_name, product_type, seller_sku1, seller_sku2, seller_sku3, seller_sku4, seller_account1, seller_account2, seller_account3, seller_account4')
            .in('id', prodIds)
        for (const p of prods || []) prodMap.set(String(p.id), p)
    }

    const items = filtered.map((r: any) => {
        const prod = prodMap.get(String(r.source_product_id))
        const slotInfo = countInventorySlots(prod)
        return {
            ...r,
            inventory_slots: slotInfo,
            inventory_product_code: prod?.product_id ?? null,
            inventory_product_type: prod?.product_type ?? 'single'
        }
    })

    return { items, counts }
}

async function loadCrossListRow(supabase: any, scope: ListingScope, id: string) {
    const { data, error } = await supabase
        .from('daraz_cross_list_drafts')
        .select('*')
        .eq('id', id)
        .maybeSingle()
    if (error) throw new ListingError(error.message, 500)
    if (!data) throw new ListingError('Cross-list draft not found', 404)
    const targets: string[] = Array.isArray(data.target_stores) ? data.target_stores : []
    if (scope.restricted && targets.length > 0 && !storesAllowed(scope, targets)) {
        throw new ListingError('You do not have permission for one of the target seller accounts', 403)
    }
    return data
}

export async function updateCrossListDraft(
    scope: ListingScope,
    id: string,
    updates: {
        titles_per_store?: Record<string, string>
        descriptions_per_store?: Record<string, string>
        highlights_per_store?: Record<string, string[]>
        target_stores?: string[]
    }
) {
    assertCanEdit(scope)
    const supabase = await createAdminClient()
    await loadCrossListRow(supabase, scope, id)

    if (updates.target_stores && !storesAllowed(scope, updates.target_stores)) {
        throw new ListingError('You do not have permission for one of the selected seller accounts', 403)
    }

    const patch: Record<string, any> = { updated_at: new Date().toISOString() }
    if (updates.titles_per_store) patch.titles_per_store = updates.titles_per_store
    if (updates.descriptions_per_store) patch.descriptions_per_store = updates.descriptions_per_store
    if (updates.highlights_per_store) patch.highlights_per_store = updates.highlights_per_store
    if (updates.target_stores) patch.target_stores = updates.target_stores

    const { data, error } = await supabase
        .from('daraz_cross_list_drafts')
        .update(patch)
        .eq('id', id)
        .select('*')
        .single()
    if (error) throw new ListingError(error.message, 500)
    return { item: data }
}

export async function retryCrossListDraft(scope: ListingScope, id: string) {
    assertCanEdit(scope)
    const supabase = await createAdminClient()
    await loadCrossListRow(supabase, scope, id)

    const now = new Date().toISOString()
    const { data, error } = await supabase
        .from('daraz_cross_list_drafts')
        .update({ status: 'queued', attempts: 0, next_run_at: now, error: null, updated_at: now })
        .eq('id', id)
        .select('*')
        .single()
    if (error) throw new ListingError(error.message, 500)
    return { item: data }
}

export async function deleteCrossListDraft(scope: ListingScope, id: string) {
    assertCanEdit(scope)
    const supabase = await createAdminClient()
    await loadCrossListRow(supabase, scope, id)
    const { error } = await supabase.from('daraz_cross_list_drafts').delete().eq('id', id)
    if (error) throw new ListingError(error.message, 500)
    return { deleted: id }
}

// ── 5. Save Cross-List Draft -> "New Listing" (daraz_draft_listings) ─────────

export async function saveCrossListToNewListing(scope: ListingScope, id: string) {
    assertCanEdit(scope)
    const supabase = await createAdminClient()
    const item = await loadCrossListRow(supabase, scope, id)

    const targetStores: string[] = Array.isArray(item.target_stores) ? item.target_stores : []
    if (targetStores.length === 0) throw new ListingError('No target seller accounts selected')

    const titlesPerStore: Record<string, string> = item.titles_per_store || {}
    const descriptionsPerStore: Record<string, string> = item.descriptions_per_store || {}
    const highlightsPerStore: Record<string, string[]> = item.highlights_per_store || {}

    const firstStoreId = targetStores[0]
    const primaryTitle = titlesPerStore[firstStoreId] || Object.values(titlesPerStore)[0] || item.product_name
    const primaryDescription = descriptionsPerStore[firstStoreId] || Object.values(descriptionsPerStore)[0] || ''
    const primaryHighlights = highlightsPerStore[firstStoreId] || Object.values(highlightsPerStore)[0] || []

    const categoryIdNum = item.primary_category_id ? Number(item.primary_category_id) : null
    const isReady = Boolean(primaryTitle && primaryDescription && primaryHighlights.length > 0 && categoryIdNum)

    const insertRow: Record<string, any> = {
        raw_name: item.product_name,
        title: primaryTitle,
        titles_per_store: titlesPerStore,
        description: primaryDescription,
        highlights: primaryHighlights,
        category_id: Number.isFinite(categoryIdNum) ? categoryIdNum : null,
        category_path: item.category_path || null,
        images: Array.isArray(item.images) ? item.images : [],
        attributes: {
            brand: 'No Brand',
            warranty_type: 'No Warranty',
            descriptions_per_store: descriptionsPerStore,
            highlights_per_store: highlightsPerStore,
            draft_type: isReady ? 'ready' : 'pending',
            created_by: scope.userId,
            source_product_id: item.source_product_id,
            source_listing_id: item.source_listing_id,
            cross_list_draft_id: item.id
        },
        target_stores: targetStores,
        price: item.price ? Number(item.price) : null,
        special_price: item.special_price ? Number(item.special_price) : null,
        weight: 0.1,
        pkg_length: 10,
        pkg_width: 10,
        pkg_height: 5,
        status: isReady ? 'generated' : 'draft',
        auto_ai_scheduled_at: null,
        created_by: scope.userId
    }

    let { data: created, error: insErr } = await supabase
        .from('daraz_draft_listings')
        .insert(insertRow)
        .select('id')
        .single()

    if (insErr && (insErr.code === 'PGRST204' || insErr.message?.includes('created_by'))) {
        delete insertRow.created_by
        const retry = await supabase.from('daraz_draft_listings').insert(insertRow).select('id').single()
        created = retry.data
        insErr = retry.error
    }

    if (insErr || !created) {
        throw new ListingError(insErr?.message || 'Failed to save draft to New Listing', 500)
    }

    await supabase
        .from('daraz_cross_list_drafts')
        .update({
            status: 'saved_to_new_listing',
            new_listing_draft_id: created.id,
            error: null,
            updated_at: new Date().toISOString()
        })
        .eq('id', item.id)

    return { id: item.id, new_listing_draft_id: created.id }
}

// ── 6. Direct Push Cross-List Draft -> Target Daraz Store(s) + Inventory Link ─

export async function pushCrossListDraft(scope: ListingScope, id: string) {
    assertCanEdit(scope)
    const supabase = await createAdminClient()
    const item = await loadCrossListRow(supabase, scope, id)

    const targetStoreIds: string[] = Array.isArray(item.target_stores) ? item.target_stores : []
    if (targetStoreIds.length === 0) throw new ListingError('No target seller accounts selected')
    if (!storesAllowed(scope, targetStoreIds)) {
        throw new ListingError('You do not have permission for one of the target seller accounts', 403)
    }

    const images: string[] = Array.isArray(item.images) ? item.images : []
    if (images.length === 0) throw new ListingError('Source product has no images to push')

    // Ensure category ID exists
    let primaryCategoryId: string | null = item.primary_category_id || null
    if (!primaryCategoryId && item.source_store_id && item.source_daraz_item_id) {
        const resolved = await resolveCategoryFromDaraz(supabase, item.source_store_id, item.source_daraz_item_id)
        primaryCategoryId = resolved.categoryId
    }
    if (!primaryCategoryId) {
        throw new ListingError('Missing Daraz category for this product. Please sync or save to New Listing and pick a category.')
    }

    // Load store names + existing SKUs on source product to avoid SKU collisions
    const [{ data: stores }, { data: srcProd }] = await Promise.all([
        supabase.from('online_stores').select('id, seller_account').in('id', targetStoreIds),
        supabase.from('products').select('seller_sku1, seller_sku2, seller_sku3, seller_sku4').eq('id', item.source_product_id).maybeSingle()
    ])
    const storeMap = new Map<string, string>((stores || []).map((s: any) => [s.id, s.seller_account]))
    const takenSkus = new Set<string>(
        [srcProd?.seller_sku1, srcProd?.seller_sku2, srcProd?.seller_sku3, srcProd?.seller_sku4, item.source_seller_sku]
            .filter(Boolean)
            .map((s: any) => String(s).trim().toLowerCase())
    )

    const baseSlug = String(item.product_name || 'PROD')
        .replace(/[^a-zA-Z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .toUpperCase()
        .slice(0, 12) || 'PROD'

    const usedStoreCodes = new Set<string>()
    const getStoreCode = (accountName: string, idx: number): string => {
        const cleanAlphaNum = String(accountName || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase()
        let code = cleanAlphaNum.slice(0, 3) || `ST${idx + 1}`
        if (usedStoreCodes.has(code)) code = `${code}${idx + 1}`
        usedStoreCodes.add(code)
        return code
    }

    const titlesPerStore: Record<string, string> = item.titles_per_store || {}
    const descriptionsPerStore: Record<string, string> = item.descriptions_per_store || {}
    const highlightsPerStore: Record<string, string[]> = item.highlights_per_store || {}

    const basePrice = Number(item.price) > 0 ? Number(item.price) : (Number(item.special_price) > 0 ? Number(item.special_price) + 200 : 500)
    const baseSpecialPrice = Number(item.special_price) > 0 ? Number(item.special_price) : undefined
    const effectivePrice = baseSpecialPrice && basePrice <= baseSpecialPrice ? baseSpecialPrice + 200 : basePrice
    const today = new Date().toISOString().split('T')[0]
    const defaultSpecialTo = new Date(Date.now() + 5 * 365 * 24 * 3600 * 1000).toISOString().split('T')[0]

    const storeResults: any[] = []
    const successfulPushes: PushedStoreSku[] = []

    for (let idx = 0; idx < targetStoreIds.length; idx++) {
        const storeId = targetStoreIds[idx]
        const sellerAccount = storeMap.get(storeId) || storeId
        const storeCode = getStoreCode(sellerAccount, idx)

        const title = (titlesPerStore[storeId] || Object.values(titlesPerStore)[0] || '').trim()
        const rawDesc = (descriptionsPerStore[storeId] || Object.values(descriptionsPerStore)[0] || '').trim()
        const rawHlArr = highlightsPerStore[storeId] || Object.values(highlightsPerStore)[0] || []
        const rawHl = Array.isArray(rawHlArr) ? rawHlArr.filter(Boolean).join('\n') : String(rawHlArr || '')

        if (!title) {
            storeResults.push({ storeId, sellerAccount, success: false, error: 'Missing generated title for this store' })
            continue
        }

        try {
            const accessToken = await getValidAccessToken(storeId, 'order')
            const darazImages = await migrateImagesToDaraz(images, accessToken)

            let migratedDesc = rawDesc
            images.forEach((srcUrl, i) => {
                const targetUrl = darazImages[i]
                if (srcUrl && targetUrl) migratedDesc = migratedDesc.split(srcUrl).join(targetUrl)
            })

            const formattedShortDesc = formatHighlightsHtml(rawHl)
            const formattedDescription = formatDescriptionHtml(migratedDesc)

            // Generate a brand-new unique Seller SKU for this target store
            let newSellerSku = ''
            for (let attempt = 0; attempt < 20; attempt++) {
                const rand = Math.floor(100 + Math.random() * 900)
                const cand = `${storeCode}-${baseSlug}-${rand}`
                if (!takenSkus.has(cand.toLowerCase())) {
                    newSellerSku = cand
                    takenSkus.add(cand.toLowerCase())
                    break
                }
            }
            if (!newSellerSku) newSellerSku = `${storeCode}-${baseSlug}-${Date.now().toString().slice(-4)}`

            // Fetch category schema to fill mandatory attributes & check *_en support
            let filteredAttributes: Record<string, string> = {}
            let supportedAttrNames: Set<string> | null = null
            try {
                const attrParams = buildSignedParams('/category/attributes/get', accessToken, {
                    primary_category_id: String(primaryCategoryId),
                    language_code: 'en_US'
                })
                const attrRes = await axios.get(`${API_URL}/category/attributes/get`, { params: attrParams })
                if (attrRes.data?.code === '0' || attrRes.data?.code === 0) {
                    const allAttrs = attrRes.data?.data || []
                    supportedAttrNames = new Set(allAttrs.map((a: any) => a.name).filter(Boolean))
                    allAttrs.forEach((a: any) => {
                        if (a.is_mandatory === 1 || a.is_mandatory === '1') {
                            if (['name', 'short_description', 'description', 'brand', 'warranty_type'].includes(a.name)) return
                            const notSpecOpt = a.options?.find((o: any) =>
                                ['not specified', 'no', 'none'].includes(String(o.name || '').toLowerCase())
                            )
                            if (notSpecOpt) filteredAttributes[a.name] = notSpecOpt.name
                            else if (a.options?.length > 0) filteredAttributes[a.name] = a.options[0].name
                            else if (a.input_type === 'text') filteredAttributes[a.name] = 'Standard'
                        }
                    })
                }
            } catch (attrErr: any) {
                console.warn('[CrossListPush] Category attributes warning:', attrErr.message)
            }

            const englishAttrs: Record<string, string> = {}
            if (!supportedAttrNames || supportedAttrNames.has('name_en')) englishAttrs.name_en = title
            if (formattedShortDesc && (!supportedAttrNames || supportedAttrNames.has('short_description_en'))) {
                englishAttrs.short_description_en = formattedShortDesc
            }
            if (formattedDescription && (!supportedAttrNames || supportedAttrNames.has('description_en'))) {
                englishAttrs.description_en = formattedDescription
            }

            const skuEntry: DarazSkuVariant = {
                sellerSku: newSellerSku,
                price: effectivePrice,
                specialPrice: baseSpecialPrice,
                specialPriceFrom: baseSpecialPrice ? today : undefined,
                specialPriceTo: baseSpecialPrice ? defaultSpecialTo : undefined,
                quantity: 100,
                packageWeight: 0.1,
                packageLength: 10,
                packageWidth: 10,
                packageHeight: 5,
                packageContent: 'Standard Package',
                images: darazImages.length > 0 ? [darazImages[0]] : [],
                variantAttributes: { color_family: 'Not Specified' }
            }

            const postCreate = async (includeEnglish: boolean) => {
                const payload: DarazProductPayload = {
                    primaryCategory: primaryCategoryId!,
                    images: darazImages,
                    name: title,
                    shortDescription: formattedShortDesc,
                    description: formattedDescription,
                    brand: 'No Brand',
                    attributes: {
                        warranty_type: 'No Warranty',
                        ...filteredAttributes,
                        ...(includeEnglish ? englishAttrs : {})
                    },
                    skus: [skuEntry]
                }
                const xml = buildProductCreateXml(payload)
                const params = buildSignedParams('/product/create', accessToken, { payload: xml })
                const formBody = new URLSearchParams()
                for (const [k, v] of Object.entries(params)) {
                    if (v !== undefined && v !== null) formBody.append(k, String(v))
                }
                const res = await axios.post(`${API_URL}/product/create`, formBody.toString(), {
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
                })
                return res.data
            }

            let data = await postCreate(true)
            if (data?.code !== '0' && data?.code !== 0) {
                const rawErr = `${data?.message || data?.msg || ''} ${(data?.detail || []).map((d: any) => d.message).join(' ')}`
                if (Object.keys(englishAttrs).length > 0 && /_en|attribute/i.test(rawErr)) {
                    data = await postCreate(false)
                }
            }

            if (data?.code !== '0' && data?.code !== 0) {
                let errMsg = data?.message || data?.msg || 'Push failed'
                if (Array.isArray(data?.detail) && data.detail.length > 0) {
                    const details = data.detail.map((d: any) => d.message).filter(Boolean).join(' | ')
                    if (details) errMsg = `${errMsg}: ${details}`
                }
                throw new Error(errMsg)
            }

            const createdItemId = data?.data?.item_id ? String(data.data.item_id) : null
            const createdSkuObj = data?.data?.sku_list?.[0]
            const finalSku = createdSkuObj?.seller_sku || createdSkuObj?.sellerSku || newSellerSku
            const createdSkuId = createdSkuObj?.sku_id ? String(createdSkuObj.sku_id) : null

            successfulPushes.push({
                storeId,
                sellerAccount,
                sellerSku: finalSku,
                itemId: createdItemId,
                skuId: createdSkuId,
                title,
                description: formattedDescription,
                highlights: formattedShortDesc,
                images: darazImages,
                price: effectivePrice,
                specialPrice: baseSpecialPrice ?? null,
                primaryCategoryId,
                categoryPath: item.category_path || null,
                pushedBy: scope.userId
            })

            storeResults.push({
                storeId,
                sellerAccount,
                success: true,
                itemId: createdItemId,
                sellerSku: finalSku
            })
        } catch (err: any) {
            storeResults.push({
                storeId,
                sellerAccount,
                success: false,
                error: err.message || 'Push failed'
            })
        }
    }

    // Link all successfully pushed SKUs back into Inventory (same product slots 1-4, or linked Combo if 4/4 full!)
    const linkedOutcomes = successfulPushes.length > 0
        ? await linkPushedSkusToExistingInventory(supabase, item.source_product_id, successfulPushes)
        : []

    const outcomeByStore = new Map(linkedOutcomes.map(o => [`${o.storeId}|${o.sellerSku}`, o]))
    const enrichedResults = storeResults.map(r => {
        const link = r.success ? outcomeByStore.get(`${r.storeId}|${r.sellerSku}`) : undefined
        return {
            ...r,
            linkedProductId: link?.linkedProductId || null,
            linkedProductCode: link?.linkedProductCode || null,
            linkedSlot: link?.linkedSlot || null,
            createdCombo: link?.createdCombo || false,
            reusedOverflowCombo: link?.reusedOverflowCombo || false
        }
    })

    const allOk = storeResults.length > 0 && storeResults.every(r => r.success)
    const anyOk = successfulPushes.length > 0

    await supabase
        .from('daraz_cross_list_drafts')
        .update({
            status: allOk ? 'pushed' : (anyOk ? 'pushed' : 'ready'),
            push_results: enrichedResults,
            error: allOk ? null : storeResults.filter(r => !r.success).map(r => `${r.sellerAccount}: ${r.error}`).join('; '),
            updated_at: new Date().toISOString()
        })
        .eq('id', item.id)

    if (!anyOk) {
        const errMsg = storeResults.map(r => `${r.sellerAccount}: ${r.error}`).join('; ')
        throw new ListingError(errMsg || 'Direct push failed for all selected stores', 400)
    }

    return {
        id: item.id,
        partialFailure: !allOk,
        results: enrichedResults
    }
}
