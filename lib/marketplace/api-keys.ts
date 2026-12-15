import { createHash, randomBytes, timingSafeEqual } from 'crypto'
import { createAdminClient } from '@/lib/supabase/server'
import { MarketplaceError, getVisibleProducts } from '@/lib/marketplace/service'
import { withMemoryCache } from '@/lib/cache/memory-cache'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

export async function listApiKeys(platform: string) {
    const supabase = await createAdminClient()
    const { data, error } = await supabase.from('marketplace_api_keys')
        .select('id, name, api_key, created_at, last_used_at, revoked_at').eq('platform', platform).order('created_at', { ascending: false })
    if (error) throw new MarketplaceError(error.message, 500)
    return { keys: data || [] }
}

export async function createApiKey(platform: string, name: string, userId: string | null) {
    const supabase = await createAdminClient()
    const apiKey = `mpk_${randomBytes(12).toString('hex')}`
    const secret = `mps_${randomBytes(24).toString('hex')}`
    const { error } = await supabase.from('marketplace_api_keys').insert({
        platform, name: (name || 'Untitled').slice(0, 80), api_key: apiKey, secret_hash: sha(secret), created_by: userId
    })
    if (error) throw new MarketplaceError(error.message, 500)
    return { api_key: apiKey, secret } // secret is returned only now
}

export async function revokeApiKey(platform: string, id: string) {
    const supabase = await createAdminClient()
    const { error } = await supabase.from('marketplace_api_keys')
        .update({ revoked_at: new Date().toISOString() }).eq('id', id).eq('platform', platform)
    if (error) throw new MarketplaceError(error.message, 500)
    return { ok: true }
}

/** Returns the platform the credentials are valid for, or null. */
export async function authenticateApiKey(apiKey: string, secret: string): Promise<string | null> {
    if (!apiKey || !secret || apiKey.length > 100 || secret.length > 200) return null
    const supabase = await createAdminClient()
    const { data } = await supabase.from('marketplace_api_keys')
        .select('id, platform, secret_hash, revoked_at').eq('api_key', apiKey).maybeSingle()
    if (!data || data.revoked_at) return null
    const a = Buffer.from(sha(secret)), b = Buffer.from(String(data.secret_hash))
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null
    supabase.from('marketplace_api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', data.id).then(() => { }, () => { })
    return data.platform
}

/** Only fully generated products (title, description, category, price all present). */
export async function publicProducts(platform: string, opts: { offset: number; limit: number; productId?: string; updatedSince?: string }) {
    const all = await withMemoryCache(`mp_public:${platform}`, 30_000, async () => {
        const { items } = await getVisibleProducts(platform)
        return items.filter(i => i.complete && i.images.length > 0 && i.title && i.mp_description && i.category && Number(i.price) > 0)
    })
    let list = all
    if (opts.productId) list = list.filter(i => i.code === opts.productId)
    if (opts.updatedSince) {
        const t = Date.parse(opts.updatedSince)
        if (!isNaN(t)) list = list.filter(i => i.ai_done_at && Date.parse(i.ai_done_at) >= t)
    }
    const page = list.slice(opts.offset, opts.offset + opts.limit)
    return {
        total: list.length,
        offset: opts.offset,
        limit: opts.limit,
        products: page.map(i => ({
            product_id: i.code,
            title: i.title,
            description: i.mp_description,
            category: i.category,
            price: Number(i.price),
            currency: 'NPR',
            images: i.images,
            updated_at: i.ai_done_at
        }))
    }
}
