import {
    getDarazAvgPrices,
    type DarazAvgPriceItem,
} from '@/features/sales/actions/avg-price-actions'
import { getDarazOtherFees } from '@/features/sales/actions/daraz-commission-actions'
import {
    calculateExactBreakevenPrice,
    calculateExactProductProfit,
    DEFAULT_OTHER_FEES,
    type OtherFeeItem,
} from '@/features/sales/utils/daraz-fee-calculator'
import { REGULAR_PRICE_MARKUP } from '@/lib/daraz/pricing-constants'
import { syncDarazListingsAction } from '@/features/inventory/actions/daraz-listings-sync'
import {
    buildDailyAnalysisReport,
    getNepalDateStr,
    resolveScheduledStoreForDate,
} from '@/lib/daraz/daily-analysis-service'
import { extractMissingSpecLabelsFromPushError } from '@/lib/daraz/listings-service'
import { resolveGeminiApiKeys } from '@/lib/daraz/ai-generate-service'
import type { ListingScope } from '@/lib/daraz/listing-access'

// ── Types ───────────────────────────────────────────────────────────────────

export interface AiAnalysisSettings {
    model: string // '' = use ERP AI Integration default
    variance_threshold: number
    low_stock_threshold: number
    auto_sync: boolean
}

export const DEFAULT_AI_ANALYSIS_SETTINGS: AiAnalysisSettings = {
    model: '',
    variance_threshold: 5,
    low_stock_threshold: 15,
    auto_sync: true,
}

export const AI_ANALYSIS_MODEL_OPTIONS = [
    { value: '', label: 'ERP Default (AI Integration)' },
    { value: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash (Fast)' },
    { value: 'gemini-3.7-flash', label: 'Gemini 3.7 Flash (Smarter)' },
    { value: 'gpt-4o-mini', label: 'GPT-4o Mini (Cost Efficient)' },
    { value: 'gpt-4o', label: 'GPT-4o (Most Capable)' },
]

const SETTINGS_KEY = 'daraz_ai_analysis_settings'
const ROW_CAP = 1500

export type AiSeverity = 'high' | 'medium' | 'low' | 'good'

export interface AiSummary {
    headline: string
    points: Array<{ tab: string; title: string; detail: string; severity: AiSeverity }>
    differences: string[]
    suggestions: Array<{ priority: 'high' | 'medium' | 'low'; tab: string; action: string }>
}

// ── Settings ────────────────────────────────────────────────────────────────

export async function getAiAnalysisSettings(supabase: any): Promise<AiAnalysisSettings> {
    const { data } = await supabase.from('app_settings').select('value').eq('key', SETTINGS_KEY).maybeSingle()
    const v = (data?.value || {}) as Partial<AiAnalysisSettings>
    return {
        model: typeof v.model === 'string' ? v.model : DEFAULT_AI_ANALYSIS_SETTINGS.model,
        variance_threshold: Number(v.variance_threshold) > 0 ? Number(v.variance_threshold) : 5,
        low_stock_threshold: Number(v.low_stock_threshold) > 0 ? Number(v.low_stock_threshold) : 15,
        auto_sync: v.auto_sync !== false,
    }
}

export async function saveAiAnalysisSettings(
    supabase: any,
    next: Partial<AiAnalysisSettings>
): Promise<AiAnalysisSettings> {
    const current = await getAiAnalysisSettings(supabase)
    const merged: AiAnalysisSettings = {
        model: typeof next.model === 'string' ? next.model : current.model,
        variance_threshold:
            Number(next.variance_threshold) > 0 ? Number(next.variance_threshold) : current.variance_threshold,
        low_stock_threshold:
            Number(next.low_stock_threshold) > 0 ? Number(next.low_stock_threshold) : current.low_stock_threshold,
        auto_sync: typeof next.auto_sync === 'boolean' ? next.auto_sync : current.auto_sync,
    }
    await supabase
        .from('app_settings')
        .upsert({ key: SETTINGS_KEY, value: merged, updated_at: new Date().toISOString() }, { onConflict: 'key' })
    return merged
}

// ── Dead stock / inventory analytics (ERP Stock Ledger x Average Sales Price) ─

const NON_SOLD_STATUSES = new Set([
    'returned delivered',
    'customer return delivered',
    'cancelled',
    'cancel',
    'unpaid',
])

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function loadLedgerStock(supabase: any): Promise<Map<string, { name: string; stock: number }>> {
    const out = new Map<string, { name: string; stock: number }>()
    const PAGE = 1000
    for (let from = 0; from < 20000; from += PAGE) {
        let rows: any[] | null = null
        let lastErr = ''
        for (let attempt = 0; attempt < 3; attempt++) {
            const { data, error } = await supabase
                .from('stock_ledger_view')
                .select('id, product_name, total_stock')
                .gt('total_stock', 0)
                .range(from, from + PAGE - 1)
            if (!error) {
                rows = data || []
                break
            }
            lastErr = error.message
            await sleep(2000 * (attempt + 1))
        }
        if (rows === null) throw new Error(`Stock ledger load failed: ${lastErr}`)
        if (rows.length === 0) break
        for (const r of rows) {
            out.set(String(r.id), { name: String(r.product_name || ''), stock: Number(r.total_stock || 0) })
        }
        if (rows.length < PAGE) break
    }
    return out
}

/**
 * Computes 30 / 60 / 90-day sold quantities per product in ONE single pass over daraz_orders
 * (instead of calling getDarazAvgPrices 3 separate times in parallel, which overloads Supabase IO).
 */
async function loadSoldQtyBuckets90d(
    supabase: any
): Promise<{ buckets: Map<string, { sold30: number; sold60: number; sold90: number }>; loaded: boolean; warning?: string }> {
    const buckets = new Map<string, { sold30: number; sold60: number; sold90: number }>()
    const now = new Date()
    const isoDaysAgo = (d: number) => {
        const dt = new Date(now)
        dt.setDate(dt.getDate() - d)
        return dt.toISOString().split('T')[0]
    }
    const cutoff30 = isoDaysAgo(30)
    const cutoff60 = isoDaysAgo(60)
    const cutoff90 = isoDaysAgo(90)

    const FETCH_SIZE = 1000
    const orderInfo = new Map<string, { status: string; date: string }>()

    for (let from = 0; from < 60000; from += FETCH_SIZE) {
        let orders: any[] | null = null
        let lastErr = ''
        for (let attempt = 0; attempt < 2; attempt++) {
            const { data, error } = await supabase
                .from('daraz_orders')
                .select('id, order_status, order_date')
                .eq('deleted', false)
                .gte('order_date', cutoff90)
                .order('order_date', { ascending: false })
                .range(from, from + FETCH_SIZE - 1)
            if (!error) {
                orders = data || []
                break
            }
            lastErr = error.message
            await sleep(1500)
        }
        if (orders === null) {
            return {
                buckets,
                loaded: false,
                warning: `90-day sales query timed out (${lastErr}); falling back to 60-day Average Sales data.`,
            }
        }
        if (orders.length === 0) break
        for (const o of orders) {
            orderInfo.set(String(o.id), {
                status: String(o.order_status || ''),
                date: String(o.order_date || '').slice(0, 10),
            })
        }
        if (orders.length < FETCH_SIZE) break
    }

    const orderIds = Array.from(orderInfo.keys())
    if (orderIds.length === 0) return { buckets, loaded: true }

    // Fetch daraz_order_items in gentle sequential batches of 2 chunks to stay well under Disk IO limits
    const CHUNK = 250
    const chunks: string[][] = []
    for (let i = 0; i < orderIds.length; i += CHUNK) chunks.push(orderIds.slice(i, i + CHUNK))

    const CONCURRENCY = 2
    for (let c = 0; c < chunks.length; c += CONCURRENCY) {
        const batch = chunks.slice(c, c + CONCURRENCY)
        const batchRows = await Promise.all(
            batch.map(async (ids) => {
                const collected: any[] = []
                for (let from = 0; from < 10000; from += FETCH_SIZE) {
                    const { data, error } = await supabase
                        .from('daraz_order_items')
                        .select('order_id, product_id, quantity, item_status')
                        .in('order_id', ids)
                        .not('product_id', 'is', null)
                        .range(from, from + FETCH_SIZE - 1)
                    if (error || !data || data.length === 0) break
                    collected.push(...data)
                    if (data.length < FETCH_SIZE) break
                }
                return collected
            })
        )

        for (const rows of batchRows) {
            for (const item of rows) {
                const info = orderInfo.get(String(item.order_id))
                if (!info) continue
                const status = String(item.item_status || info.status || '').trim().toLowerCase()
                if (NON_SOLD_STATUSES.has(status)) continue
                const pid = String(item.product_id || '')
                if (!pid) continue
                const qty = Number(item.quantity) || 1
                let b = buckets.get(pid)
                if (!b) {
                    b = { sold30: 0, sold60: 0, sold90: 0 }
                    buckets.set(pid, b)
                }
                b.sold90 += qty
                if (info.date >= cutoff60) b.sold60 += qty
                if (info.date >= cutoff30) b.sold30 += qty
            }
        }
    }

    return { buckets, loaded: true }
}

function suggestDeadStockAction(stock: number, sold90: number, sold60: number): string {
    if (sold90 === 0 && stock >= 20) return 'No sale in 90 days: clear with a deep discount, campaign, or bundle.'
    if (sold90 === 0) return 'No sale in 90 days: discount or list in a Daraz campaign.'
    if (sold60 === 0) return 'No sale in 60 days: refresh title/images and run a campaign price.'
    return 'No sale in 30 days: review price vs competitors and improve listing content.'
}

async function buildInventoryAnalytics(supabase: any, avgPrices: DarazAvgPriceItem[]) {
    const warnings: string[] = []
    const base = new Map<string, DarazAvgPriceItem>()
    for (const it of avgPrices || []) base.set(String(it.product_id), it)

    // Competitor undercut comes straight from the already-loaded avgPrices (0 extra DB queries!)
    const competitor_alerts: any[] = []
    for (const item of base.values()) {
        if (!item.has_price_alert) continue
        const sold60 = Number(item.sold_qty || 0)
        if (sold60 <= 0) continue
        const prices = (item.competitors || [])
            .map((c: any) => Number(c?.price || 0))
            .filter((p: number) => p > 0)
        competitor_alerts.push({
            product_id: item.product_id,
            product_name: item.product_name,
            image_url: item.image_url,
            sold_60: sold60,
            weekly_competitor_sold: Number(item.weekly_competitor_sold || 0),
            cheapest_competitor_price: prices.length ? Math.min(...prices) : null,
            regular_price: Number(item.regular_sales_price || 0),
            purchasing_price: Number(item.purchasing_price || 0),
            suggestion: 'A competitor is cheaper while this product sells: review price or run a campaign.',
        })
    }
    competitor_alerts.sort((a, b) => b.sold_60 - a.sold_60)

    // Step 1: Single lightweight 90-day sales pass (sequential — never competes with inventory_price_reports_view)
    const soldRes = await loadSoldQtyBuckets90d(supabase)
    if (soldRes.warning) warnings.push(soldRes.warning)

    // Verify we actually have sales data (either from 90d query or from avgPrices 60d) before flagging dead stock
    const hasBucketSales = soldRes.loaded && soldRes.buckets.size > 0
    const hasAvg60Sales = avgPrices.some((it) => Number(it.sold_qty || 0) > 0)

    // Step 2: Load ERP Stock Ledger positive stock AFTER sales pass finishes (never in parallel!)
    let ledger: Map<string, { name: string; stock: number }>
    try {
        ledger = await loadLedgerStock(supabase)
    } catch (err: any) {
        warnings.push(
            `Dead Stock skipped: ${err?.message || 'Stock Ledger timed out'}. Your database was busy — click AI Analysis again in a minute to populate Dead Stock.`
        )
        return {
            dead_stock: [] as any[],
            overstock: [] as any[],
            reorder_risk: [] as any[],
            competitor_alerts,
            ledger_products_with_stock: 0,
            warnings,
        }
    }

    if (!hasBucketSales && !hasAvg60Sales) {
        warnings.push(
            'Dead Stock skipped: sales history could not be loaded (database timeout). Nothing was falsely marked as dead stock.'
        )
        return {
            dead_stock: [] as any[],
            overstock: [] as any[],
            reorder_risk: [] as any[],
            competitor_alerts,
            ledger_products_with_stock: ledger.size,
            warnings,
        }
    }

    const dead_stock: any[] = []
    const overstock: any[] = []
    const reorder_risk: any[] = []

    const getSales = (productId: string) => {
        if (hasBucketSales) {
            const b = soldRes.buckets.get(productId)
            return { sold30: b?.sold30 || 0, sold60: b?.sold60 || 0, sold90: b?.sold90 || 0 }
        }
        const s60 = Number(base.get(productId)?.sold_qty || 0)
        return { sold30: s60, sold60: s60, sold90: s60 }
    }

    // Products with positive stock in ERP Stock Ledger
    for (const [productId, led] of ledger.entries()) {
        const item = base.get(productId)
        const { sold30, sold60, sold90 } = getSales(productId)
        const stock = led.stock
        const purchasing = Number(item?.purchasing_price || 0)
        const name = item?.product_name || led.name
        const image = item?.image_url || null

        if (stock > 0 && sold30 === 0) {
            dead_stock.push({
                product_id: productId,
                product_name: name,
                image_url: image,
                stock,
                purchasing_price: purchasing,
                stock_value: Math.round(stock * purchasing),
                sold_30: sold30,
                sold_60: sold60,
                sold_90: sold90,
                tier: sold60 === 0 ? 'dead_60' : 'slow_30',
                suggestion: suggestDeadStockAction(stock, sold90, sold60),
            })
        }

        if (stock > 0 && sold30 > 0) {
            const dailyRate = sold30 / 30
            const daysLeft = Math.round(stock / dailyRate)
            if (daysLeft > 120) {
                overstock.push({
                    product_id: productId,
                    product_name: name,
                    image_url: image,
                    stock,
                    sold_30: sold30,
                    sold_60: sold60,
                    days_of_stock: daysLeft,
                    stock_value: Math.round(stock * purchasing),
                    suggestion: 'Stock covers 4+ months of sales: slow purchasing and use a campaign to free cash.',
                })
            } else if (daysLeft < 10) {
                reorder_risk.push({
                    product_id: productId,
                    product_name: name,
                    image_url: image,
                    stock,
                    sold_30: sold30,
                    sold_60: sold60,
                    days_of_stock: daysLeft,
                    suggestion: `Only ~${daysLeft} day(s) of stock left at the current sales rate: reorder soon.`,
                })
            }
        }
    }

    // Products selling fast (>=3 in 30d) whose ERP stock is <= 0 (not in positive-stock ledger map)
    for (const [productId, item] of base.entries()) {
        if (ledger.has(productId)) continue
        const { sold30, sold60 } = getSales(productId)
        if (sold30 >= 3) {
            reorder_risk.push({
                product_id: productId,
                product_name: item.product_name,
                image_url: item.image_url || null,
                stock: 0,
                sold_30: sold30,
                sold_60: sold60,
                days_of_stock: 0,
                suggestion: 'Selling well but ERP stock is zero or negative: purchase immediately / verify stock.',
            })
        }
    }

    dead_stock.sort((a, b) => {
        if (a.tier !== b.tier) return a.tier === 'dead_60' ? -1 : 1
        return b.stock - a.stock
    })
    overstock.sort((a, b) => b.stock_value - a.stock_value)
    reorder_risk.sort((a, b) => a.days_of_stock - b.days_of_stock)

    return {
        dead_stock,
        overstock,
        reorder_risk,
        competitor_alerts,
        ledger_products_with_stock: ledger.size,
        warnings,
    }
}

// ── AI summary ──────────────────────────────────────────────────────────────

async function callAiJson(supabase: any, prompt: string, preferredModel: string): Promise<{ json: any; model: string }> {
    const { data: row } = await supabase.from('app_settings').select('value').eq('key', 'daraz_ai_settings').maybeSingle()
    const aiSettings: Record<string, any> = row?.value || {}

    const wantsOpenAi = preferredModel
        ? !preferredModel.startsWith('gemini')
        : aiSettings.provider === 'openai' || (aiSettings.model && String(aiSettings.model).startsWith('gpt'))

    const system =
        'You are a senior Daraz Nepal e-commerce analyst. Respond ONLY with valid JSON. Be specific, short and practical. Use Nepali Rupees (Rs.).'

    if (!wantsOpenAi) {
        const keys = resolveGeminiApiKeys(aiSettings)
        if (keys.length === 0) throw new Error('Gemini API key not configured')
        const pref = preferredModel && preferredModel.startsWith('gemini') ? preferredModel : (aiSettings.model && String(aiSettings.model).startsWith('gemini') ? aiSettings.model : 'gemini-3.5-flash')
        const models = Array.from(new Set([pref, 'gemini-3.5-flash', 'gemini-2.5-flash-lite']))
        let lastErr = 'Gemini failed'
        for (const m of models) {
            for (const key of keys) {
                try {
                    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
                        body: JSON.stringify({
                            contents: [{ role: 'user', parts: [{ text: prompt }] }],
                            systemInstruction: { parts: [{ text: system }] },
                            generationConfig: { temperature: 0.3, responseMimeType: 'application/json' },
                        }),
                    })
                    if (res.ok) {
                        const d = await res.json()
                        const text = d.candidates?.[0]?.content?.parts?.[0]?.text || '{}'
                        return { json: JSON.parse(text), model: m }
                    }
                    const e = await res.json().catch(() => ({}))
                    lastErr = e?.error?.message || `Gemini error ${res.status}`
                    if (res.status === 404) break
                } catch (err: any) {
                    lastErr = err?.message || lastErr
                }
            }
        }
        throw new Error(lastErr)
    }

    const apiKey = String(aiSettings.openaiApiKey || aiSettings.apiKey || process.env.OPENAI_API_KEY || '').trim()
    if (!apiKey) throw new Error('OpenAI API key not configured')
    const model = preferredModel && !preferredModel.startsWith('gemini') ? preferredModel : (aiSettings.model && !String(aiSettings.model).startsWith('gemini') ? aiSettings.model : 'gpt-4o-mini')
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
            model,
            temperature: 0.3,
            response_format: { type: 'json_object' },
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: prompt },
            ],
        }),
    })
    if (!res.ok) {
        const e = await res.json().catch(() => ({}))
        throw new Error(e?.error?.message || `OpenAI error ${res.status}`)
    }
    const d = await res.json()
    return { json: JSON.parse(d.choices?.[0]?.message?.content || '{}'), model }
}

function sanitizeSummary(raw: any, fallback: AiSummary): AiSummary {
    const sev = (s: any): AiSeverity => (['high', 'medium', 'low', 'good'].includes(s) ? s : 'medium')
    const pri = (s: any): 'high' | 'medium' | 'low' => (['high', 'medium', 'low'].includes(s) ? s : 'medium')
    const points = Array.isArray(raw?.points)
        ? raw.points
              .filter((p: any) => p && (p.title || p.detail))
              .slice(0, 12)
              .map((p: any) => ({
                  tab: String(p.tab || 'general'),
                  title: String(p.title || ''),
                  detail: String(p.detail || ''),
                  severity: sev(p.severity),
              }))
        : []
    const suggestions = Array.isArray(raw?.suggestions)
        ? raw.suggestions
              .filter((s: any) => s && s.action)
              .slice(0, 10)
              .map((s: any) => ({ priority: pri(s.priority), tab: String(s.tab || 'general'), action: String(s.action) }))
        : []
    const differences = Array.isArray(raw?.differences) ? raw.differences.slice(0, 10).map((d: any) => String(d)) : []
    if (points.length === 0 && suggestions.length === 0) return fallback
    return {
        headline: String(raw?.headline || fallback.headline),
        points,
        differences: differences.length ? differences : fallback.differences,
        suggestions: suggestions.length ? suggestions : fallback.suggestions,
    }
}

function buildRuleSummary(metrics: Record<string, number>, deltas: Record<string, number> | null, hasPrevious: boolean): AiSummary {
    const m = metrics
    const points: AiSummary['points'] = []
    const suggestions: AiSummary['suggestions'] = []
    if (m.stock_out > 0) {
        points.push({ tab: 'stock', title: `${m.stock_out} products are out of stock on Daraz`, detail: 'Check if they are physically in stock and restock the quantity from the Stock Analysis tab.', severity: m.stock_out > 20 ? 'high' : 'medium' })
        suggestions.push({ priority: 'high', tab: 'stock', action: `Review ${m.stock_out} stock-out products and restock the ones you physically have.` })
    }
    if (m.content_issues > 0) {
        points.push({ tab: 'content', title: `${m.content_issues} listings need content work`, detail: `${m.content_low_images} have fewer than 3 images and ${m.content_outdated} are outdated (90+ days).`, severity: m.content_issues > 100 ? 'high' : 'medium' })
        suggestions.push({ priority: 'medium', tab: 'content', action: 'Run AI Generate on the highest-issue listings, preview and push to Daraz.' })
    }
    if (m.price_variance > 0) {
        points.push({ tab: 'price', title: `${m.price_variance} products differ more than the allowed % from Regular price`, detail: `${m.price_down} are priced below Regular (possible lost profit) and ${m.price_up} above.`, severity: m.price_down > 0 ? 'high' : 'medium' })
        suggestions.push({ priority: 'high', tab: 'price', action: 'Update Daraz prices where purchasing cost increased (see Price Variance tab).' })
    }
    if (m.below_breakeven > 0) {
        points.push({ tab: 'price', title: `${m.below_breakeven} products sell below breakeven`, detail: 'These lose money on every sale.', severity: 'high' })
        suggestions.push({ priority: 'high', tab: 'price', action: 'Fix loss-making prices first.' })
    }
    if (m.dead_stock > 0) {
        points.push({ tab: 'dead', title: `${m.dead_stock} products have stock but no sale in 30 days`, detail: `${m.dead_stock_units} units worth about Rs. ${Math.round(m.dead_stock_value).toLocaleString()} are idle.`, severity: m.dead_stock_value > 100000 ? 'high' : 'medium' })
        suggestions.push({ priority: 'medium', tab: 'dead', action: 'Clear dead stock with campaigns, discounts or bundles starting from the highest quantity.' })
    }
    if (points.length === 0) {
        points.push({ tab: 'general', title: 'No major issues found', detail: 'Everything looks healthy for this account.', severity: 'good' })
    }
    const differences: string[] = []
    if (hasPrevious && deltas) {
        const labels: Record<string, string> = {
            stock_out: 'Stock-out products',
            content_issues: 'Content issues',
            price_variance: 'Price variance items',
            below_breakeven: 'Below-breakeven items',
            dead_stock: 'Dead stock products',
        }
        for (const [k, label] of Object.entries(labels)) {
            const d = deltas[k]
            if (d === undefined || d === 0) continue
            differences.push(`${label}: ${d < 0 ? 'improved' : 'worse'} by ${Math.abs(d)} since the last report.`)
        }
        if (differences.length === 0) differences.push('No change since the last report.')
    } else {
        differences.push('This is the first report for this account. Run again later to see improvements.')
    }
    return {
        headline: `Health snapshot: ${m.stock_out} stock-out, ${m.content_issues} content issues, ${m.price_variance} price variances, ${m.dead_stock} dead-stock products.`,
        points,
        differences,
        suggestions,
    }
}

// ── Health score ────────────────────────────────────────────────────────────

function computeHealthScore(m: Record<string, number>, ledgerWithStock: number): number {
    const active = Math.max(1, m.active_skus)
    const clamp = (n: number, max: number) => Math.min(max, n)
    const pStock = clamp((m.stock_out / active) * 100 * 0.8, 20)
    const pContent = clamp((m.content_issues / active) * 30, 30)
    const pPrice = clamp((m.price_variance / active) * 100 * 0.5, 20)
    const pLoss = clamp((m.below_breakeven / active) * 100, 10)
    const pDead = clamp((m.dead_stock / Math.max(1, ledgerWithStock)) * 20, 20)
    return Math.max(0, Math.round(100 - pStock - pContent - pPrice - pLoss - pDead))
}

// ── Main run ────────────────────────────────────────────────────────────────

const issueMap = (rows: any[], keyFn: (r: any) => string, labelFn: (r: any) => string) => {
    const out: Record<string, string> = {}
    for (const r of rows) out[keyFn(r)] = labelFn(r)
    return out
}

function diffKeys(cur: Record<string, string>, prev: Record<string, string> | undefined) {
    if (!prev) return { new_count: 0, resolved_count: 0, new_samples: [] as string[], resolved_samples: [] as string[] }
    const newKeys = Object.keys(cur).filter((k) => !(k in prev))
    const resolvedKeys = Object.keys(prev).filter((k) => !(k in cur))
    return {
        new_count: newKeys.length,
        resolved_count: resolvedKeys.length,
        new_samples: newKeys.slice(0, 5).map((k) => cur[k]),
        resolved_samples: resolvedKeys.slice(0, 5).map((k) => prev[k]),
    }
}

export async function getLatestAiReport(supabase: any, storeKey: string) {
    const { data } = await supabase
        .from('daraz_ai_analysis_reports')
        .select('*')
        .eq('store_key', storeKey)
        .order('run_at', { ascending: false })
        .limit(1)
        .maybeSingle()
    return data || null
}

export async function getAiReportById(supabase: any, id: string) {
    const { data } = await supabase.from('daraz_ai_analysis_reports').select('*').eq('id', id).maybeSingle()
    return data || null
}

export async function listAiReports(supabase: any, storeKey: string, limit = 30) {
    const { data } = await supabase
        .from('daraz_ai_analysis_reports')
        .select('id, store_key, store_name, run_at, created_by, ai_model, ai_status, health_score, metrics')
        .eq('store_key', storeKey)
        .order('run_at', { ascending: false })
        .limit(limit)
    return data || []
}

export async function listAiAnalysisStores(supabase: any, scope: ListingScope) {
    const info = await resolveScheduledStoreForDate(supabase, getNepalDateStr())
    const allowed = scope.restricted ? new Set(scope.allowedStoreIds) : null
    return (info.stores as Array<{ id: string; name: string }>).filter((s) => !allowed || allowed.has(s.id))
}

/**
 * Enriches a saved AI Analysis report with lightweight LIVE database state:
 * 1) Product Content rows: live draft status, background AI job status, push status & missing specs from `daraz_listings`.
 * 2) Price Variance / Below Breakeven rows: live purchasing price (latest purchase / est_price / wholesale)
 *    so any purchase cost update in Average Sales Price / Purchasing is reflected immediately.
 */
export async function enrichAiReportLive(supabase: any, report: any) {
    if (!report || !report.findings) return { report, ai_bg_active_count: 0 }

    const findings = report.findings
    const contentRows: any[] = Array.isArray(findings?.content?.rows) ? findings.content.rows : []
    const varianceRows: any[] = Array.isArray(findings?.price?.variance) ? findings.price.variance : []
    const belowRows: any[] = Array.isArray(findings?.price?.below_breakeven) ? findings.price.below_breakeven : []

    let aiBgActiveCount = 0
    const runAtMs = report.run_at ? new Date(report.run_at).getTime() : 0

    // 1. Live enrich Product Content rows from daraz_listings (fast indexed .in('id', ...) chunks)
    const listingIds = Array.from(new Set(contentRows.map((r) => String(r.listing_id || '')).filter(Boolean)))
    if (listingIds.length > 0) {
        const liveById = new Map<string, any>()
        const CHUNK = 200
        for (let i = 0; i < listingIds.length; i += CHUNK) {
            const ids = listingIds.slice(i, i + CHUNK)
            const { data } = await supabase
                .from('daraz_listings')
                .select(
                    'id, title, has_draft, draft_title, draft_source, draft_saved_at, ai_job_status, ai_job_error, last_pushed_at, last_push_error, content_score, content_missing, images'
                )
                .in('id', ids)
            for (const row of data || []) liveById.set(String(row.id), row)
        }

        findings.content.rows = contentRows.map((r) => {
            const live = liveById.get(String(r.listing_id))
            if (!live) return r

            const aiStatus = live.ai_job_status || null
            if (aiStatus === 'queued' || aiStatus === 'generating') aiBgActiveCount++

            const storedSpecs = (Array.isArray(live.content_missing) ? live.content_missing : [])
                .filter((m: any) => typeof m === 'string' && m.startsWith('Missing spec:'))
                .map((m: string) => m.replace(/^Missing spec:\s*/i, '').trim())
                .filter(Boolean)
            const errSpecs = extractMissingSpecLabelsFromPushError(live.last_push_error)
            const specSet = new Map<string, string>()
            for (const s of [...storedSpecs, ...errSpecs]) {
                if (!specSet.has(s.toLowerCase())) specSet.set(s.toLowerCase(), s)
            }
            const missing_specs = Array.from(specSet.values())

            const pushedAtMs = live.last_pushed_at ? new Date(live.last_pushed_at).getTime() : 0
            const pushedAfterRun = Boolean(pushedAtMs && runAtMs && pushedAtMs >= runAtMs)
            const liveImgCount = Array.isArray(live.images) ? live.images.length : Number(r.image_count || 0)
            const isDone =
                pushedAfterRun ||
                r.seo_status === 'pushed' ||
                (live.content_score === 'excellent' && liveImgCount >= 3 && missing_specs.length === 0)

            return {
                ...r,
                title: live.title || r.title,
                image_count: liveImgCount,
                content_score: live.content_score || r.content_score,
                has_draft: Boolean(live.has_draft),
                draft_title: live.draft_title || null,
                draft_source: live.draft_source || null,
                draft_saved_at: live.draft_saved_at || null,
                ai_job_status: aiStatus,
                ai_job_error: live.ai_job_error || null,
                last_pushed_at: live.last_pushed_at || null,
                last_push_error: live.last_push_error || null,
                missing_specs,
                seo_status: pushedAfterRun ? 'pushed' : live.has_draft ? 'preview_ready' : r.seo_status,
                is_done: isDone,
            }
        })
    }

    // 2. Live enrich Purchase Cost for Price Variance & Below Breakeven rows
    const priceProductIds = Array.from(
        new Set(
            [...varianceRows, ...belowRows]
                .map((r) => String(r.product_id || ''))
                .filter(Boolean)
        )
    )
    if (priceProductIds.length > 0) {
        try {
            const latestPurchaseMap = new Map<string, number>()
            const estPriceMap = new Map<string, number>()
            const minWholesaleMap = new Map<string, number>()

            const CHUNK = 200
            for (let i = 0; i < priceProductIds.length; i += CHUNK) {
                const ids = priceProductIds.slice(i, i + CHUNK)
                const [purchRes, prodRes, wsRes] = await Promise.all([
                    supabase
                        .from('purchases')
                        .select('product_id, price, purchase_date, created_at')
                        .in('product_id', ids)
                        .order('purchase_date', { ascending: false })
                        .order('created_at', { ascending: false }),
                    supabase.from('products').select('id, est_price').in('id', ids),
                    supabase.from('product_wholesale_prices').select('product_id, wholesale_price').in('product_id', ids),
                ])

                for (const p of purchRes.data || []) {
                    const pid = String(p.product_id || '')
                    const price = Number(p.price || 0)
                    if (pid && price > 0 && !latestPurchaseMap.has(pid)) {
                        latestPurchaseMap.set(pid, price)
                    }
                }
                for (const pr of prodRes.data || []) {
                    const pid = String(pr.id || '')
                    const est = Number(pr.est_price || 0)
                    if (pid && est > 0) estPriceMap.set(pid, est)
                }
                for (const ws of wsRes.data || []) {
                    const pid = String(ws.product_id || '')
                    const w = Number(ws.wholesale_price || 0)
                    if (pid && w > 0) {
                        const prev = minWholesaleMap.get(pid)
                        if (prev === undefined || w < prev) minWholesaleMap.set(pid, w)
                    }
                }
            }

            const otherFeesRaw = await getDarazOtherFees().catch(() => [])
            const otherFees: OtherFeeItem[] =
                otherFeesRaw && otherFeesRaw.length > 0 ? otherFeesRaw : DEFAULT_OTHER_FEES

            const refreshPriceRow = (r: any) => {
                const pid = String(r.product_id || '')
                if (!pid) return r
                const livePurchase =
                    latestPurchaseMap.get(pid) ?? estPriceMap.get(pid) ?? minWholesaleMap.get(pid) ?? null
                if (livePurchase === null || livePurchase <= 0) return r
                if (Math.abs(livePurchase - Number(r.purchasing_price || 0)) < 0.01) return r

                const rawComm = Number(r.commission_percent ?? 12)
                const livePrice = Number(r.live_price || 0)
                const breakeven = calculateExactBreakevenPrice({
                    purchasingPrice: livePurchase,
                    categoryCommissionRate: rawComm,
                    otherFees,
                })
                const regular20 = breakeven > 0 ? Math.ceil((breakeven * REGULAR_PRICE_MARKUP) / 5) * 5 : 0
                const erpRegular =
                    r.comparison_base === 'saved_daraz_price' && r.saved_daraz_price
                        ? Number(r.saved_daraz_price)
                        : regular20
                const variancePct =
                    livePrice > 0 && erpRegular > 0
                        ? Number((((livePrice - erpRegular) / erpRegular) * 100).toFixed(2))
                        : r.variance_percent
                const profitRes =
                    livePrice > 0
                        ? calculateExactProductProfit({
                              sellingPrice: livePrice,
                              purchasingPrice: livePurchase,
                              categoryCommissionRate: rawComm,
                              otherFees,
                          })
                        : null
                const profitVal = profitRes?.profit ?? null
                const profitPct =
                    profitVal !== null && livePurchase > 0
                        ? Number(((profitVal / livePurchase) * 100).toFixed(1))
                        : r.profit_percent

                return {
                    ...r,
                    purchasing_price: livePurchase,
                    breakeven_price: breakeven,
                    regular_price: erpRegular || r.regular_price,
                    regular_15_price: regular20,
                    variance_percent: variancePct,
                    total_commission_percent:
                        profitRes?.breakdown?.totalEffectiveFeePercent ?? r.total_commission_percent,
                    profit_rs: profitVal !== null ? Number(profitVal.toFixed(2)) : r.profit_rs,
                    profit_percent: profitPct,
                    suggested_price:
                        r.comparison_base === 'saved_daraz_price' && r.saved_daraz_price
                            ? Number(r.saved_daraz_price)
                            : regular20 || r.suggested_price,
                }
            }

            findings.price.variance = varianceRows.map(refreshPriceRow)
            findings.price.below_breakeven = belowRows.map(refreshPriceRow)
        } catch (err: any) {
            console.warn('[AiProductAnalysis] Live purchase price enrich warning:', err?.message)
        }
    }

    return { report, ai_bg_active_count: aiBgActiveCount }
}

export async function runAiProductAnalysis(
    supabase: any,
    opts: { store: string; scope: ListingScope; actorName: string; model?: string | null; sync?: boolean }
) {
    const settings = await getAiAnalysisSettings(supabase)
    const model = (opts.model ?? settings.model) || ''
    const doSync = opts.sync ?? settings.auto_sync

    const storeArg = opts.store && opts.store !== 'all' ? opts.store : 'all'
    const syncWarnings: string[] = []
    let synced = false

    if (doSync) {
        const storeId = storeArg !== 'all' ? storeArg : undefined
        // syncDarazListingsAction updates BOTH daraz_listings AND daraz_live_prices (price, special_price, live stock)
        // in one Daraz pass without triggering autoUpdateWebsitePrices() mid-analysis.
        try {
            const syncRes: any = await syncDarazListingsAction({ storeId, skipAuthCheck: true })
            if (syncRes?.success === false) {
                syncWarnings.push(`Daraz sync: ${syncRes.error || syncRes.message || 'partial failure'}`)
            } else {
                synced = true
            }
        } catch (err: any) {
            syncWarnings.push(`Daraz sync: ${err?.message || 'failed'}`)
        }
    }

    // Sequential heavy-query pipeline to avoid hitting Supabase statement timeouts / Disk IO limits:
    // 1. Load Average Sales Price ONCE (reused by both Daily Analysis and Inventory Analytics)
    let avgPrices: DarazAvgPriceItem[] = []
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const loaded = (await getDarazAvgPrices(60, doSync && attempt === 0)) as DarazAvgPriceItem[]
            if (loaded && loaded.length > 0) {
                avgPrices = loaded
                break
            }
        } catch (err: any) {
            if (attempt === 1) {
                syncWarnings.push(`Average Sales Price load warning: ${err?.message || 'database timeout'}`)
            }
        }
        await sleep(2000)
    }
    if (avgPrices.length === 0) {
        syncWarnings.push(
            'Average Sales Price returned 0 rows (Supabase statement timeout on inventory_price_reports_view). Price/Stock metrics may be incomplete until DB load eases.'
        )
    }

    // 2. Build Daily Analysis report reusing preloaded avgPrices (0 duplicate view scans)
    const base = await buildDailyAnalysisReport(supabase, {
        store: storeArg,
        scope: opts.scope,
        preloadedAvgPrices: avgPrices,
        varianceThreshold: settings.variance_threshold,
        lowStockThreshold: settings.low_stock_threshold,
    })

    // 3. Build Dead Stock / Inventory Analytics AFTER step 2 finishes (sequentially)
    const inventory = await buildInventoryAnalytics(supabase, avgPrices)
    if (inventory.warnings.length > 0) {
        syncWarnings.push(...inventory.warnings)
    }

    const storeKey: string = base.store?.id || 'all'
    const storeName: string = base.store?.name || 'All Stores'

    const stripSeo = (r: any) => ({
        listing_id: r.listing_id,
        product_id: r.product_id,
        seller_sku: r.seller_sku,
        store_id: r.store_id,
        store_name: r.store_name,
        daraz_item_id: r.daraz_item_id,
        primary_category_id: r.primary_category_id || null,
        title: r.title,
        image_url: r.image_url,
        image_count: r.image_count,
        content_score: r.content_score,
        days_since_update: r.days_since_update,
        is_outdated: r.is_outdated,
        issues: r.issues,
        missing_specs: Array.isArray(r.missing_specs) ? r.missing_specs : [],
        last_push_error: r.last_push_error || null,
        has_draft: Boolean(r.has_draft),
        seo_status: r.seo_status,
    })

    const stockOut: any[] = (base.stock_out || []).filter((r: any) => !r.ignored)
    const lowStock: any[] = (base.low_stock || []).filter((r: any) => !r.ignored)
    const seo: any[] = (base.seo_issues || []).filter((r: any) => Array.isArray(r.issues) && r.issues.length > 0)
    const variance: any[] = (base.price_variance || []).filter((r: any) => !r.ignored)
    const belowBe: any[] = (base.below_breakeven || []).filter((r: any) => !r.ignored)
    const emptyPrices: any[] = (base.empty_prices || []).filter((r: any) => !r.ignored)

    const deadStockUnits = inventory.dead_stock.reduce((s, r) => s + r.stock, 0)
    const deadStockValue = inventory.dead_stock.reduce((s, r) => s + r.stock_value, 0)

    const metrics: Record<string, number> = {
        active_skus: Number(base.summary?.active_skus_checked || 0),
        stock_out: stockOut.length,
        low_stock: lowStock.length,
        content_issues: seo.length,
        content_low_images: seo.filter((r) => Number(r.image_count) < 3).length,
        content_outdated: seo.filter((r) => r.is_outdated).length,
        content_missing_specs: seo.filter((r) => Array.isArray(r.missing_specs) && r.missing_specs.length > 0).length,
        price_variance: variance.length,
        price_up: variance.filter((r) => r.variance_percent > 0).length,
        price_down: variance.filter((r) => r.variance_percent < 0).length,
        below_breakeven: belowBe.length,
        empty_prices: emptyPrices.length,
        dead_stock: inventory.dead_stock.length,
        dead_stock_60: inventory.dead_stock.filter((r) => r.tier === 'dead_60').length,
        dead_stock_units: deadStockUnits,
        dead_stock_value: deadStockValue,
        overstock: inventory.overstock.length,
        reorder_risk: inventory.reorder_risk.length,
        competitor_alerts: inventory.competitor_alerts.length,
    }

    const findings = {
        stock: {
            out: stockOut.slice(0, ROW_CAP),
            low: lowStock.slice(0, ROW_CAP),
        },
        content: { rows: seo.slice(0, ROW_CAP).map(stripSeo) },
        price: {
            variance: variance.slice(0, ROW_CAP),
            below_breakeven: belowBe.slice(0, ROW_CAP),
            empty_prices: emptyPrices.slice(0, ROW_CAP),
            competitor_alerts: inventory.competitor_alerts.slice(0, ROW_CAP),
        },
        dead: {
            dead_stock: inventory.dead_stock.slice(0, ROW_CAP),
            overstock: inventory.overstock.slice(0, ROW_CAP),
            reorder_risk: inventory.reorder_risk.slice(0, ROW_CAP),
        },
    }

    const k = (r: any) => `${r.store_id || ''}|${String(r.seller_sku || r.product_id || '').toLowerCase()}`
    const l = (r: any) => String(r.product_name || r.title || r.seller_sku || '')
    const issue_keys = {
        stock_out: issueMap(stockOut, k, l),
        content: issueMap(seo, (r) => r.listing_id, l),
        variance: issueMap(variance, k, l),
        below_breakeven: issueMap(belowBe, k, l),
        dead_stock: issueMap(inventory.dead_stock, (r) => r.product_id, l),
    }

    // Compare with previous report for the same account
    const previous = await getLatestAiReport(supabase, storeKey)
    let comparison: Record<string, any> = { has_previous: false }
    let deltas: Record<string, number> | null = null
    if (previous) {
        const pm = (previous.metrics || {}) as Record<string, number>
        deltas = {}
        for (const key of Object.keys(metrics)) deltas[key] = Number(metrics[key]) - Number(pm[key] || 0)
        const pk = (previous.issue_keys || {}) as Record<string, Record<string, string>>
        comparison = {
            has_previous: true,
            previous_report_id: previous.id,
            previous_run_at: previous.run_at,
            previous_health_score: previous.health_score,
            deltas,
            changes: {
                stock_out: diffKeys(issue_keys.stock_out, pk.stock_out),
                content: diffKeys(issue_keys.content, pk.content),
                variance: diffKeys(issue_keys.variance, pk.variance),
                below_breakeven: diffKeys(issue_keys.below_breakeven, pk.below_breakeven),
                dead_stock: diffKeys(issue_keys.dead_stock, pk.dead_stock),
            },
        }
    }

    const health_score = computeHealthScore(metrics, inventory.ledger_products_with_stock)
    if (previous && comparison.has_previous) {
        comparison.score_change = health_score - Number(previous.health_score ?? health_score)
    }

    // AI summary (fallback to rule-based when AI fails)
    const fallback = buildRuleSummary(metrics, deltas, Boolean(previous))
    let ai_summary: AiSummary = fallback
    let ai_status = 'fallback'
    let usedModel = model || 'rule-based'

    const sample = (rows: any[], f: (r: any) => string) => rows.slice(0, 6).map(f)
    const prompt = `Analyze this Daraz seller-account health report for "${storeName}" (today ${getNepalDateStr()}).
METRICS: ${JSON.stringify(metrics)}
HEALTH SCORE: ${health_score}/100${previous ? ` (previous ${previous.health_score}/100 on ${previous.run_at})` : ' (first report)'}
CHANGES VS PREVIOUS REPORT: ${previous ? JSON.stringify(comparison.changes) : 'none (first report)'}
DELTAS VS PREVIOUS: ${deltas ? JSON.stringify(deltas) : 'none'}
TOP EXAMPLES:
- Stock out: ${JSON.stringify(sample(stockOut, (r) => `${r.product_name} (sold60:${r.sold_60})`))}
- Content issues: ${JSON.stringify(sample(seo, (r) => `${r.title}: ${(r.issues || []).slice(0, 3).join(', ')}`))}
- Price variance: ${JSON.stringify(sample(variance, (r) => `${r.product_name} live Rs.${r.live_price} vs regular Rs.${r.regular_price} (${r.variance_percent}%)`))}
- Below breakeven: ${JSON.stringify(sample(belowBe, (r) => `${r.product_name} profit Rs.${r.profit_rs}`))}
- Dead stock (top by quantity): ${JSON.stringify(sample(inventory.dead_stock, (r) => `${r.product_name} qty ${r.stock}, value Rs.${r.stock_value}, tier ${r.tier}`))}
Regular price target is 20% over breakeven. Dead stock = ERP stock in the ledger with no Daraz sale in 30 days.
Return JSON exactly: {"headline": string, "points": [{"tab": "stock"|"content"|"price"|"dead"|"general", "title": string, "detail": string, "severity": "high"|"medium"|"low"|"good"}], "differences": [string], "suggestions": [{"priority": "high"|"medium"|"low", "tab": string, "action": string}]}.
"differences" must explain what improved or got worse versus the previous report (or say this is the first report). Give 4-8 points and 4-8 prioritized suggestions.`

    try {
        const { json, model: usedM } = await callAiJson(supabase, prompt, model)
        ai_summary = sanitizeSummary(json, fallback)
        ai_status = 'ok'
        usedModel = usedM
    } catch (err: any) {
        console.warn('[AiProductAnalysis] AI summary fallback:', err?.message)
        ai_status = 'fallback'
        ai_summary = {
            ...fallback,
            headline: `${fallback.headline} (AI unavailable: rule-based summary)`,
        }
    }

    const { data: saved, error: saveErr } = await supabase
        .from('daraz_ai_analysis_reports')
        .insert({
            store_key: storeKey,
            store_name: storeName,
            created_by: opts.actorName,
            ai_model: usedModel,
            ai_status,
            health_score,
            metrics,
            findings,
            ai_summary,
            comparison,
            issue_keys,
            previous_report_id: previous?.id || null,
            synced,
        })
        .select('*')
        .single()
    if (saveErr) throw new Error(`Failed to save report: ${saveErr.message}`)

    return { report: saved, sync_warnings: syncWarnings }
}
