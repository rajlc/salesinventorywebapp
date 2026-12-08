import { getConnectorScope } from '@/lib/claude/connector-scope'
import { EMPTY_SCOPE, type ListingScope } from '@/lib/daraz/listing-access'
import { DARAZ_OUTDATED_DAYS } from '@/lib/daraz/listings'
import {
    ListingError,
    queryListings,
    saveListingDraft,
    pushListing
} from '@/lib/daraz/listings-service'

/**
 * Connector (ChatGPT / Claude) tools for editing the title, description and highlights of existing Daraz listings.
 * Permissions follow the caller's Daraz Listing scope: reading needs any access, saving drafts and pushing need
 * edit permission (view-only staff are rejected) and are limited to the staff member's permitted seller accounts.
 */
function scopeOrThrow(): ListingScope {
    const scope = getConnectorScope()
    if (!scope) throw new ListingError('Not authenticated', 401)
    return scope.userId ? scope : { ...EMPTY_SCOPE }
}

const toSkuList = (v: unknown): string[] => {
    if (Array.isArray(v)) return v.map(s => String(s).trim()).filter(Boolean)
    if (typeof v === 'string') return v.split(/[,\n;]+/).map(s => s.trim()).filter(Boolean)
    return []
}

/** Find listings by seller SKU(s) and/or search text, optionally only those not updated in N days. */
export async function listDarazListingsAction(args: {
    skus?: unknown
    search?: string
    store?: string
    stale_days?: number | string
    only_outdated?: boolean
    has_draft?: boolean
    limit?: number | string
}) {
    const scope = scopeOrThrow()
    const skus = toSkuList(args.skus)
    const staleDays = args.stale_days !== undefined && args.stale_days !== ''
        ? Number(args.stale_days)
        : (args.only_outdated ? DARAZ_OUTDATED_DAYS : undefined)

    // resolve store name -> id (permitted stores only)
    let storeId: string | undefined
    if (args.store) {
        const { createAdminClient } = await import('@/lib/supabase/server')
        const supabase = await createAdminClient()
        const { data } = await supabase.from('online_stores').select('id, seller_account').eq('is_active', true)
        const found = (data || []).find((s: any) => s.seller_account.toLowerCase().trim() === String(args.store).toLowerCase().trim() || s.id === args.store)
        if (!found) throw new ListingError(`Seller account "${args.store}" not found`)
        storeId = found.id
    }

    const { listings, total } = await queryListings(scope, {
        tab: args.has_draft ? 'draft_saved' : 'all',
        storeId,
        skus: skus.length > 0 ? skus : undefined,
        search: skus.length === 0 ? args.search : undefined,
        staleDays: staleDays && staleDays > 0 ? staleDays : undefined,
        limit: Math.min(Number(args.limit) || 50, 100)
    })

    // SKUs the caller asked for but that have no listing here
    const found = new Set(listings.map((l: any) => String(l.seller_sku).toLowerCase()))
    const missing = skus.filter(s => !found.has(s.toLowerCase()))

    return {
        total,
        outdated_threshold_days: DARAZ_OUTDATED_DAYS,
        missing_skus: missing,
        missing_note: missing.length > 0
            ? 'These SKUs have no listing: they are not in the Inventory List for a connected seller account, are filtered out (stale_days / permissions), or Sync Products from Daraz has not been run.'
            : undefined,
        listings: listings.map((l: any) => ({
            listing_id: l.id,
            seller_sku: l.seller_sku,
            seller_account: l.seller_account,
            product_name: l.product_name,
            daraz_item_id: l.daraz_item_id,
            status: l.status,
            title: l.title,
            highlights: l.highlights,
            description: l.description,
            has_draft: l.has_draft,
            draft: l.has_draft ? { title: l.draft_title, highlights: l.draft_highlights, description: l.draft_description, saved_at: l.draft_saved_at } : null,
            last_pushed_at: l.last_pushed_at,
            last_updated_at: l.last_updated_at,
            days_since_update: l.last_updated_at ? Math.floor((Date.now() - new Date(l.last_updated_at).getTime()) / 86400000) : null,
            outdated: l.outdated,
            content_score: l.content_score,
            shared_item: l.shared_item,
            shared_with: l.shared_with,
            warning: l.shared_item ? `Shared Daraz item with ${(l.shared_with || []).join(', ')}: changes apply to all these SKUs.` : undefined
        })),
        usage_note: 'To rewrite: follow get_product_list_instruction, give each listing (SKU + account) UNIQUE wording, then call save_daraz_listing_draft. Only push when the user asked you to.'
    }
}

/** Save a draft (title/description/highlights) for one listing; marks the card "Draft Saved". */
export async function saveDarazListingDraftAction(args: {
    listing_id?: string
    seller_sku?: string
    seller_account?: string
    title?: string
    description?: string
    highlights?: string | string[]
}) {
    const scope = scopeOrThrow()
    const id = await resolveListingId(scope, args)
    const highlights = Array.isArray(args.highlights)
        ? args.highlights.map(h => `• ${String(h).replace(/^[•\-\*\s]+/, '')}`).join('\n')
        : args.highlights
    const res = await saveListingDraft(scope, id, { title: args.title, description: args.description, highlights }, 'connector')
    return { saved: true, listing_id: id, draft_saved_at: res.draft_saved_at, note: 'Saved as draft. Not pushed to Daraz.' }
}

/** Push one listing's saved draft (or the provided text) to Daraz. Requires edit permission. */
export async function pushDarazListingAction(args: {
    listing_id?: string
    seller_sku?: string
    seller_account?: string
    title?: string
    description?: string
    highlights?: string | string[]
}) {
    const scope = scopeOrThrow()
    const id = await resolveListingId(scope, args)
    const highlights = Array.isArray(args.highlights)
        ? args.highlights.map(h => `• ${String(h).replace(/^[•\-\*\s]+/, '')}`).join('\n')
        : args.highlights
    const res = await pushListing(scope, id, { title: args.title, description: args.description, highlights }, 'connector')
    return {
        pushed: true,
        listing_id: id,
        last_pushed_at: res.last_pushed_at,
        warning: res.shared_item ? `Shared Daraz item with ${(res.shared_with || []).join(', ')}: text changed for all of them.` : undefined
    }
}

async function resolveListingId(scope: ListingScope, args: { listing_id?: string; seller_sku?: string; seller_account?: string }): Promise<string> {
    if (args.listing_id) return args.listing_id
    if (!args.seller_sku) throw new ListingError('listing_id or seller_sku is required')
    let storeId: string | undefined
    if (args.seller_account) {
        const { createAdminClient } = await import('@/lib/supabase/server')
        const supabase = await createAdminClient()
        const { data } = await supabase.from('online_stores').select('id, seller_account').eq('is_active', true)
        storeId = (data || []).find((s: any) => s.seller_account.toLowerCase().trim() === args.seller_account!.toLowerCase().trim())?.id
        if (!storeId) throw new ListingError(`Seller account "${args.seller_account}" not found`)
    }
    const { listings } = await queryListings(scope, { skus: [args.seller_sku], storeId, tab: 'all', limit: 5 })
    const exact = listings.filter((l: any) => String(l.seller_sku).toLowerCase() === args.seller_sku!.toLowerCase())
    if (exact.length === 0) throw new ListingError(`No Daraz listing found for SKU "${args.seller_sku}"`)
    if (exact.length > 1) {
        throw new ListingError(`SKU "${args.seller_sku}" exists in multiple seller accounts (${exact.map((l: any) => l.seller_account).join(', ')}). Pass seller_account or listing_id.`)
    }
    return exact[0].id
}
