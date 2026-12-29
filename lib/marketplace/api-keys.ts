import { createHash, randomBytes, timingSafeEqual } from 'crypto'
import { createAdminClient } from '@/lib/supabase/server'
import { MarketplaceError, getVisibleProducts } from '@/lib/marketplace/service'
import { withMemoryCache } from '@/lib/cache/memory-cache'
import {
    DEFAULT_API_KEY_PERMS,
    getApiKeyPermissionsMap,
    setApiKeyPermissions,
    type ApiKeyPermissions,
} from '@/lib/marketplace/master-meta'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

export interface AuthenticatedApiKey {
    id: string
    platform: string
    include_purchase_price: boolean
    include_stock: boolean
}

export async function listApiKeys(platform: string) {
    const supabase = await createAdminClient()
    const [{ data, error }, permsMap] = await Promise.all([
        supabase
            .from('marketplace_api_keys')
            .select('id, name, api_key, created_at, last_used_at, revoked_at')
            .eq('platform', platform)
            .order('created_at', { ascending: false }),
        getApiKeyPermissionsMap(supabase),
    ])
    if (error) throw new MarketplaceError(error.message, 500)
    const keys = (data || []).map((k: any) => {
        const p = permsMap[k.id] || DEFAULT_API_KEY_PERMS
        return {
            ...k,
            include_purchase_price: p.include_purchase_price,
            include_stock: p.include_stock,
        }
    })
    return { keys }
}

export async function createApiKey(
    platform: string,
    name: string,
    userId: string | null,
    perms?: Partial<ApiKeyPermissions>
) {
    const supabase = await createAdminClient()
    const apiKey = `mpk_${randomBytes(12).toString('hex')}`
    const secret = `mps_${randomBytes(24).toString('hex')}`
    const { data, error } = await supabase
        .from('marketplace_api_keys')
        .insert({
            platform,
            name: (name || 'Untitled').slice(0, 80),
            api_key: apiKey,
            secret_hash: sha(secret),
            created_by: userId,
        })
        .select('id')
        .single()
    if (error) throw new MarketplaceError(error.message, 500)
    const savedPerms = await setApiKeyPermissions(supabase, data.id, {
        include_purchase_price: Boolean(perms?.include_purchase_price),
        include_stock: perms?.include_stock !== false,
    })
    return { id: data.id, api_key: apiKey, secret, ...savedPerms }
}

export async function updateApiKeyPerms(
    platform: string,
    id: string,
    perms: Partial<ApiKeyPermissions>
) {
    const supabase = await createAdminClient()
    const { data } = await supabase
        .from('marketplace_api_keys')
        .select('id')
        .eq('id', id)
        .eq('platform', platform)
        .maybeSingle()
    if (!data) throw new MarketplaceError('API key not found', 404)
    const next = await setApiKeyPermissions(supabase, id, perms)
    return { ok: true, id, ...next }
}

export async function revokeApiKey(platform: string, id: string) {
    const supabase = await createAdminClient()
    const { error } = await supabase
        .from('marketplace_api_keys')
        .update({ revoked_at: new Date().toISOString() })
        .eq('id', id)
        .eq('platform', platform)
    if (error) throw new MarketplaceError(error.message, 500)
    return { ok: true }
}

/** Returns authenticated key context + permissions, or null. */
export async function authenticateApiKey(
    apiKey: string,
    secret: string
): Promise<AuthenticatedApiKey | null> {
    if (!apiKey || !secret || apiKey.length > 100 || secret.length > 200) return null
    const supabase = await createAdminClient()
    const { data } = await supabase
        .from('marketplace_api_keys')
        .select('id, platform, secret_hash, revoked_at')
        .eq('api_key', apiKey)
        .maybeSingle()
    if (!data || data.revoked_at) return null
    const a = Buffer.from(sha(secret)),
        b = Buffer.from(String(data.secret_hash))
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null
    supabase
        .from('marketplace_api_keys')
        .update({ last_used_at: new Date().toISOString() })
        .eq('id', data.id)
        .then(
            () => {},
            () => {}
        )
    const permsMap = await getApiKeyPermissionsMap(supabase)
    const perms = permsMap[data.id] || DEFAULT_API_KEY_PERMS
    return {
        id: String(data.id),
        platform: String(data.platform),
        include_purchase_price: perms.include_purchase_price,
        include_stock: perms.include_stock,
    }
}

/**
 * Public Master Products feed (100% backward-compatible).
 * - scope=complete (default): only products with completed Facebook Marketplace AI fields & image (legacy behavior)
 * - scope=all: ALL Master Products (active Daraz listings + QC Pass drafts), ideal for your own website!
 * - scope=qc_pass: only QC Pass drafts
 */
export async function publicProducts(
    auth: AuthenticatedApiKey,
    opts: {
        offset: number
        limit: number
        productId?: string
        productIds?: string[]
        updatedSince?: string
        scope?: 'complete' | 'all' | 'qc_pass'
    }
) {
    const scope = opts.scope || 'complete'
    const allItems = await withMemoryCache(`mp_public:${auth.platform}`, 30_000, async () => {
        const { items } = await getVisibleProducts(auth.platform)
        return items
    })

    let list = allItems
    if (scope === 'complete') {
        list = list.filter(
            (i) => i.complete && i.images.length > 0 && i.title && i.mp_description && i.category && Number(i.price) > 0
        )
    } else if (scope === 'qc_pass') {
        list = list.filter((i) => i.source === 'qc_pass')
    }

    if (opts.productId) {
        const needle = opts.productId.trim()
        list = list.filter((i) => i.code === needle || i.productId === needle)
    }
    if (opts.productIds && opts.productIds.length > 0) {
        const needles = new Set(opts.productIds.map((s) => s.trim()).filter(Boolean))
        list = list.filter((i) => needles.has(i.code) || needles.has(i.productId))
    }
    if (opts.updatedSince) {
        const t = Date.parse(opts.updatedSince)
        if (!isNaN(t)) {
            list = list.filter((i) => {
                const stamp = i.updated_at || i.ai_done_at
                return stamp && Date.parse(stamp) >= t
            })
        }
    }

    const page = list.slice(opts.offset, opts.offset + opts.limit)
    return {
        total: list.length,
        offset: opts.offset,
        limit: opts.limit,
        scope,
        permissions: {
            include_purchase_price: auth.include_purchase_price,
            include_stock: auth.include_stock,
        },
        products: page.map((i) => {
            const payload: Record<string, any> = {
                // Legacy / top-level fields (100% backward-compatible)
                product_id: i.code,
                inventory_uuid: i.productId,
                source: i.source,
                name: i.name,
                title: i.title || i.daraz_title || i.name,
                description: i.mp_description || i.description,
                category: i.category || null,
                price: i.fmarket_price ?? i.website_price ?? i.daraz_price ?? null,
                currency: 'NPR',
                images: i.images,
                skus: i.skus,
                updated_at: i.updated_at || i.ai_done_at,

                // Rich HTML content for Website (Daraz source)
                daraz: {
                    title: i.daraz_title,
                    highlights_html: i.daraz_highlights_html,
                    highlights_text: i.highlights,
                    description_html: i.daraz_description_html,
                    description_text: i.description,
                    price: i.daraz_price,
                    accounts: i.accounts,
                },

                // Website channel payload (rich HTML + Website Price)
                website: {
                    title: i.daraz_title || i.title || i.name,
                    highlights_html: i.daraz_highlights_html,
                    description_html: i.daraz_description_html || i.description,
                    category: i.category || null,
                    price: i.website_price,
                    suggested_price: i.website_suggested_price,
                    is_price_locked: i.is_price_locked,
                },

                // Facebook Marketplace channel payload (plain text + F.Market Price)
                facebook_marketplace: {
                    ready: Boolean(i.complete),
                    title: i.title || null,
                    description: i.mp_description || null,
                    category: i.category || null,
                    price: i.fmarket_price,
                },

                // Unified pricing block
                pricing: {
                    daraz_price: i.daraz_price,
                    website_price: i.website_price,
                    fmarket_price: i.fmarket_price,
                    ...(auth.include_purchase_price
                        ? {
                              purchase_price: i.purchase_price,
                              purchase_price_source: i.purchase_price_source,
                          }
                        : {}),
                },
            }

            if (auth.include_stock) {
                payload.stock = {
                    qty: i.stock.qty,
                    in_stock: i.stock.in_stock,
                    is_shared_pool: i.stock.is_shared_pool,
                    source: i.stock.source,
                    base_product_name: i.stock.base_product_name,
                    daraz_live_stock: i.stock.daraz_live_stock,
                }
            }

            if (auth.include_purchase_price) {
                payload.purchase_price = i.purchase_price
                payload.last_purchase_price_change = i.last_purchase_change
                payload.purchase_price_history = i.purchase_price_history
            }

            return payload
        }),
    }
}
