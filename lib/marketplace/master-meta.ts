import { createHmac, randomBytes } from 'crypto'
import { createClient as createJSClient } from '@supabase/supabase-js'
import { invalidateMemoryCachePrefix } from '@/lib/cache/memory-cache'

const KEY_PERMS_SETTING = 'master_api_key_permissions'
const WEBSITE_RULE_SETTING = 'master_products_website_rule'
const WEBHOOKS_SETTING = 'master_products_webhooks'
const COST_LOG_SETTING = 'master_purchase_price_log'

// ── Per-API-Key Permissions (Include Purchase Price / Include Stock) ────────

export interface ApiKeyPermissions {
    include_purchase_price: boolean
    include_stock: boolean
}

export const DEFAULT_API_KEY_PERMS: ApiKeyPermissions = {
    include_purchase_price: false, // Secure default: external website keys do not expose supplier cost
    include_stock: true,
}

export async function getApiKeyPermissionsMap(supabase: any): Promise<Record<string, ApiKeyPermissions>> {
    const { data } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', KEY_PERMS_SETTING)
        .maybeSingle()
    const raw = data?.value && typeof data.value === 'object' ? data.value : {}
    const out: Record<string, ApiKeyPermissions> = {}
    for (const [k, v] of Object.entries(raw)) {
        const obj = v as any
        out[k] = {
            include_purchase_price: Boolean(obj?.include_purchase_price),
            include_stock: obj?.include_stock !== false,
        }
    }
    return out
}

export async function setApiKeyPermissions(
    supabase: any,
    keyId: string,
    perms: Partial<ApiKeyPermissions>
): Promise<ApiKeyPermissions> {
    const map = await getApiKeyPermissionsMap(supabase)
    const prev = map[keyId] || DEFAULT_API_KEY_PERMS
    const next: ApiKeyPermissions = {
        include_purchase_price:
            perms.include_purchase_price !== undefined
                ? Boolean(perms.include_purchase_price)
                : prev.include_purchase_price,
        include_stock:
            perms.include_stock !== undefined ? Boolean(perms.include_stock) : prev.include_stock,
    }
    map[keyId] = next
    await supabase.from('app_settings').upsert(
        { key: KEY_PERMS_SETTING, value: map, updated_at: new Date().toISOString() },
        { onConflict: 'key' }
    )
    return next
}

// ── Website Price Auto-Rule ─────────────────────────────────────────────────

export interface WebsiteAutoRule {
    enabled: boolean
    mode: 'daraz_discount' | 'cost_margin'
    percent: number
    round_step: number
}

export const DEFAULT_WEBSITE_RULE: WebsiteAutoRule = {
    enabled: true,
    mode: 'daraz_discount',
    percent: 5,
    round_step: 5,
}

export async function getWebsiteAutoRule(supabase: any): Promise<WebsiteAutoRule> {
    const { data } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', WEBSITE_RULE_SETTING)
        .maybeSingle()
    const v = (data?.value || {}) as Partial<WebsiteAutoRule>
    return {
        enabled: v.enabled !== false,
        mode: v.mode === 'cost_margin' ? 'cost_margin' : 'daraz_discount',
        percent: Number.isFinite(Number(v.percent)) ? Math.max(0, Math.min(300, Number(v.percent))) : 5,
        round_step: Math.max(1, Number(v.round_step) || 5),
    }
}

export async function saveWebsiteAutoRule(
    supabase: any,
    input: Partial<WebsiteAutoRule>
): Promise<WebsiteAutoRule> {
    const prev = await getWebsiteAutoRule(supabase)
    const next: WebsiteAutoRule = {
        enabled: input.enabled !== undefined ? Boolean(input.enabled) : prev.enabled,
        mode: input.mode === 'cost_margin' ? 'cost_margin' : input.mode === 'daraz_discount' ? 'daraz_discount' : prev.mode,
        percent:
            input.percent !== undefined && Number.isFinite(Number(input.percent))
                ? Math.max(0, Math.min(300, Number(input.percent)))
                : prev.percent,
        round_step:
            input.round_step !== undefined && Number.isFinite(Number(input.round_step))
                ? Math.max(1, Math.round(Number(input.round_step)))
                : prev.round_step,
    }
    await supabase.from('app_settings').upsert(
        { key: WEBSITE_RULE_SETTING, value: next, updated_at: new Date().toISOString() },
        { onConflict: 'key' }
    )
    return next
}

export function computeWebsiteSuggestedPrice(
    rule: WebsiteAutoRule,
    darazPrice: number | null,
    purchasePrice: number | null
): number | null {
    const step = Math.max(1, rule.round_step || 5)
    if (rule.mode === 'cost_margin') {
        const c = Number(purchasePrice)
        if (!c || c <= 0) return null
        const raw = c * (1 + (Number(rule.percent) || 0) / 100)
        return Math.max(step, Math.ceil(raw / step) * step)
    }
    const d = Number(darazPrice)
    if (!d || d <= 0) return null
    const pct = Math.min(95, Math.max(0, Number(rule.percent) || 0))
    const raw = d * (1 - pct / 100)
    return Math.max(step, Math.round(raw / step) * step)
}

// ── Outbound Webhooks (HMAC-SHA256 signed real-time push to website/channels) ─

export type MasterWebhookEvent =
    | 'price.updated'
    | 'purchase_price.changed'
    | 'product.updated'
    | 'product.created'

export const ALL_MASTER_WEBHOOK_EVENTS: MasterWebhookEvent[] = [
    'price.updated',
    'purchase_price.changed',
    'product.updated',
    'product.created',
]

export interface MasterWebhookConfig {
    id: string
    name: string
    url: string
    secret: string
    events: MasterWebhookEvent[]
    enabled: boolean
    created_at: string
    last_triggered_at?: string | null
    last_status?: number | null
    last_error?: string | null
}

export async function listMasterWebhooks(supabase: any): Promise<MasterWebhookConfig[]> {
    const { data } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', WEBHOOKS_SETTING)
        .maybeSingle()
    return Array.isArray(data?.value?.webhooks) ? data.value.webhooks : []
}

async function saveMasterWebhooks(supabase: any, webhooks: MasterWebhookConfig[]) {
    await supabase.from('app_settings').upsert(
        {
            key: WEBHOOKS_SETTING,
            value: { webhooks },
            updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
    )
}

export async function createMasterWebhook(
    supabase: any,
    input: { name?: string; url: string; events?: MasterWebhookEvent[] }
): Promise<MasterWebhookConfig> {
    const url = String(input.url || '').trim()
    if (!/^https?:\/\//i.test(url)) {
        throw new Error('Webhook URL must start with http:// or https://')
    }
    const events: MasterWebhookEvent[] =
        Array.isArray(input.events) && input.events.length > 0
            ? input.events.filter((e): e is MasterWebhookEvent => ALL_MASTER_WEBHOOK_EVENTS.includes(e))
            : [...ALL_MASTER_WEBHOOK_EVENTS]
    const list = await listMasterWebhooks(supabase)
    const created: MasterWebhookConfig = {
        id: `wh_${randomBytes(6).toString('hex')}`,
        name: String(input.name || 'My Website Webhook').trim().slice(0, 80),
        url,
        secret: `whsec_${randomBytes(20).toString('hex')}`,
        events,
        enabled: true,
        created_at: new Date().toISOString(),
        last_triggered_at: null,
        last_status: null,
        last_error: null,
    }
    await saveMasterWebhooks(supabase, [created, ...list].slice(0, 20))
    return created
}

export async function toggleMasterWebhook(supabase: any, id: string, enabled: boolean) {
    const list = await listMasterWebhooks(supabase)
    const next = list.map((w) => (w.id === id ? { ...w, enabled: Boolean(enabled) } : w))
    await saveMasterWebhooks(supabase, next)
    return next
}

export async function deleteMasterWebhook(supabase: any, id: string) {
    const list = await listMasterWebhooks(supabase)
    const next = list.filter((w) => w.id !== id)
    await saveMasterWebhooks(supabase, next)
    return next
}

async function deliverSingleWebhook(
    wh: MasterWebhookConfig,
    event: MasterWebhookEvent | 'webhook.test',
    payload: Record<string, any>
): Promise<{ ok: boolean; status: number | null; error: string | null }> {
    const timestamp = new Date().toISOString()
    const bodyStr = JSON.stringify({ event, timestamp, data: payload })
    const sig = createHmac('sha256', wh.secret).update(bodyStr).digest('hex')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
        const res = await fetch(wh.url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Webhook-Event': event,
                'X-Webhook-Timestamp': timestamp,
                'X-Webhook-Signature': `sha256=${sig}`,
            },
            body: bodyStr,
            signal: controller.signal,
        })
        clearTimeout(timer)
        return {
            ok: res.ok,
            status: res.status,
            error: res.ok ? null : `HTTP ${res.status}`,
        }
    } catch (err: any) {
        clearTimeout(timer)
        return { ok: false, status: null, error: err?.message || 'Network/timeout error' }
    }
}

export async function testMasterWebhook(supabase: any, id: string) {
    const list = await listMasterWebhooks(supabase)
    const wh = list.find((w) => w.id === id)
    if (!wh) throw new Error('Webhook not found')
    const delivery = await deliverSingleWebhook(wh, 'webhook.test', {
        message: 'Test event from Bagmati Traders ERP Master Products',
        sample_product_id: '1001',
    })
    const now = new Date().toISOString()
    const next = list.map((w) =>
        w.id === id
            ? { ...w, last_triggered_at: now, last_status: delivery.status, last_error: delivery.error }
            : w
    )
    await saveMasterWebhooks(supabase, next)
    return delivery
}

export async function dispatchMasterWebhook(
    supabase: any,
    event: MasterWebhookEvent,
    payload: Record<string, any>
): Promise<void> {
    try {
        const list = await listMasterWebhooks(supabase)
        const active = list.filter((w) => w.enabled && w.events.includes(event))
        if (active.length === 0) return

        const now = new Date().toISOString()
        const results = await Promise.all(
            active.map(async (wh) => ({
                id: wh.id,
                res: await deliverSingleWebhook(wh, event, payload),
            }))
        )
        const byId = new Map(results.map((r) => [r.id, r.res]))
        const updated = list.map((w) => {
            const r = byId.get(w.id)
            if (!r) return w
            return { ...w, last_triggered_at: now, last_status: r.status, last_error: r.error }
        })
        await saveMasterWebhooks(supabase, updated)
    } catch (err: any) {
        console.warn('[MasterWebhook] Dispatch warning:', err?.message)
    }
}

// ── Purchase Price Change Log ───────────────────────────────────────────────

export interface PurchasePriceLogEntry {
    old_price: number | null
    new_price: number
    diff_rs: number | null
    diff_pct: number | null
    source: string // 'purchase_entry' | 'est_price' | 'wholesale_price' | 'ai_support' | 'manual'
    changed_by?: string | null
    changed_at: string
}

export async function getManualPurchasePriceLogsMap(
    supabase: any
): Promise<Record<string, PurchasePriceLogEntry[]>> {
    const { data } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', COST_LOG_SETTING)
        .maybeSingle()
    const raw = data?.value?.by_product
    return raw && typeof raw === 'object' ? { ...raw } : {}
}

export async function recordPurchasePriceChange(
    supabase: any,
    input: {
        productId: string
        productName?: string | null
        oldPrice: number | null
        newPrice: number
        source: string
        changedBy?: string | null
    }
): Promise<void> {
    const newPrice = Number(input.newPrice)
    if (!input.productId || !Number.isFinite(newPrice) || newPrice <= 0) return
    const oldPrice = input.oldPrice != null && Number(input.oldPrice) > 0 ? Number(input.oldPrice) : null
    if (oldPrice !== null && Math.abs(oldPrice - newPrice) < 0.01) return

    const diff_rs = oldPrice !== null ? Number((newPrice - oldPrice).toFixed(2)) : null
    const diff_pct =
        oldPrice !== null && oldPrice > 0 ? Number((((newPrice - oldPrice) / oldPrice) * 100).toFixed(1)) : null
    const entry: PurchasePriceLogEntry = {
        old_price: oldPrice,
        new_price: newPrice,
        diff_rs,
        diff_pct,
        source: input.source,
        changed_by: input.changedBy || null,
        changed_at: new Date().toISOString(),
    }

    try {
        const map = await getManualPurchasePriceLogsMap(supabase)
        const prevList = Array.isArray(map[input.productId]) ? map[input.productId] : []
        map[input.productId] = [entry, ...prevList].slice(0, 15)

        // Cap total stored products to 1000 most recently updated so app_settings stays fast
        const entries = Object.entries(map)
            .sort((a, b) => (b[1][0]?.changed_at || '').localeCompare(a[1][0]?.changed_at || ''))
            .slice(0, 1000)

        await supabase.from('app_settings').upsert(
            {
                key: COST_LOG_SETTING,
                value: { by_product: Object.fromEntries(entries) },
                updated_at: new Date().toISOString(),
            },
            { onConflict: 'key' }
        )

        invalidateMemoryCachePrefix('mp_public:')
        await dispatchMasterWebhook(supabase, 'purchase_price.changed', {
            product_id: input.productId,
            product_name: input.productName || null,
            ...entry,
        })
    } catch (err: any) {
        console.warn('[MasterCostLog] Failed to record purchase price change:', err?.message)
    }
}

/**
 * Merges chronological diffs from the `purchases` table with manual cost-change logs
 * so every product immediately has full purchase price change history.
 */
export function buildMergedCostHistory(
    purchaseRowsAsc: Array<{ price: number; purchase_date?: string | null; created_at?: string | null }>,
    manualEntriesDesc: PurchasePriceLogEntry[]
): PurchasePriceLogEntry[] {
    const entries: PurchasePriceLogEntry[] = []

    // Derive real price changes from consecutive purchase invoices
    let prevPrice: number | null = null
    for (const r of purchaseRowsAsc) {
        const p = Number(r.price)
        if (!Number.isFinite(p) || p <= 0) continue
        if (prevPrice !== null && Math.abs(p - prevPrice) >= 0.01) {
            const diff_rs = Number((p - prevPrice).toFixed(2))
            const diff_pct = Number((((p - prevPrice) / prevPrice) * 100).toFixed(1))
            entries.push({
                old_price: prevPrice,
                new_price: p,
                diff_rs,
                diff_pct,
                source: 'purchase_entry',
                changed_by: null,
                changed_at: String(r.purchase_date || r.created_at || new Date().toISOString()),
            })
        }
        prevPrice = p
    }

    // Merge manual entries (avoid near-duplicates within same day & same old->new)
    const sigSet = new Set(
        entries.map((e) => `${e.changed_at.slice(0, 10)}|${e.old_price}|${e.new_price}`)
    )
    for (const m of manualEntriesDesc || []) {
        const sig = `${String(m.changed_at || '').slice(0, 10)}|${m.old_price}|${m.new_price}`
        if (!sigSet.has(sig)) {
            sigSet.add(sig)
            entries.push(m)
        }
    }

    // Newest first
    return entries.sort((a, b) => (b.changed_at || '').localeCompare(a.changed_at || '')).slice(0, 20)
}

// ── 2-Way Single-Source Price Updaters (Website Price & F.Market Price) ─────

export async function mirrorWebsitePriceToExternalEcommerce(
    productId: string,
    specialPrice: number | null,
    regularPrice?: number | null
): Promise<void> {
    if (!productId || productId.startsWith('draft:') || !specialPrice || specialPrice <= 0) return
    const url = process.env.NEXT_PUBLIC_ECOMMERCE_SUPABASE_URL
    const key = process.env.ECOMMERCE_SUPABASE_SERVICE_ROLE_KEY
    if (!url || !key) return
    try {
        const ecom = createJSClient(url, key)
        const mrp = regularPrice && regularPrice > specialPrice ? regularPrice : Math.round(specialPrice * 1.15)
        await ecom
            .from('ecommerce_products')
            .update({ regular_price: mrp, special_price: specialPrice })
            .eq('inventory_id', productId)
    } catch (err: any) {
        console.warn('[MasterWebsitePrice] External ecommerce mirror warning:', err?.message)
    }
}

export async function saveMasterChannelPrices(
    supabase: any,
    input: {
        productId: string
        fmarketPrice?: number | null
        websitePrice?: number | null
        websiteMrp?: number | null
        userId?: string | null
        skipExternalMirror?: boolean
    }
): Promise<void> {
    const now = new Date().toISOString()
    const changed: Record<string, any> = {}

    if (input.fmarketPrice !== undefined) {
        const val = input.fmarketPrice === null || Number(input.fmarketPrice) <= 0 ? null : Number(input.fmarketPrice)
        const { error } = await supabase.from('marketplace_products').upsert(
            {
                platform: 'facebook',
                product_id: input.productId,
                price: val,
                requested_by: input.userId || null,
                updated_at: now,
            },
            { onConflict: 'platform,product_id' }
        )
        if (error) throw new Error(error.message)
        changed.fmarket_price = val
    }

    if (input.websitePrice !== undefined) {
        const val = input.websitePrice === null || Number(input.websitePrice) <= 0 ? null : Number(input.websitePrice)
        const { error } = await supabase.from('marketplace_products').upsert(
            {
                platform: 'website',
                product_id: input.productId,
                price: val,
                requested_by: input.userId || null,
                updated_at: now,
            },
            { onConflict: 'platform,product_id' }
        )
        if (error) throw new Error(error.message)
        changed.website_price = val

        if (!input.skipExternalMirror && val !== null) {
            await mirrorWebsitePriceToExternalEcommerce(input.productId, val, input.websiteMrp)
        }
    }

    invalidateMemoryCachePrefix('mp_public:')
    invalidateMemoryCachePrefix('daraz_avg_prices:')

    if (Object.keys(changed).length > 0) {
        await dispatchMasterWebhook(supabase, 'price.updated', {
            product_id: input.productId,
            ...changed,
        })
    }
}
