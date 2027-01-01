import { randomBytes } from 'crypto'
import { getProductSnapshot } from '@/lib/daraz/ai-support-service'
import { getDarazOtherFees } from '@/features/sales/actions/daraz-commission-actions'
import {
    calculateExactBreakevenPrice,
    DEFAULT_OTHER_FEES,
    type OtherFeeItem,
} from '@/features/sales/utils/daraz-fee-calculator'
import { REGULAR_PRICE_MARKUP } from '@/lib/daraz/pricing-constants'

const PURCHASE_ALERTS_KEY = 'daraz_purchase_price_alerts'
const TELEGRAM_SETTINGS_KEY = 'daraz_telegram_bot_settings'
const MAX_STORED_ALERTS = 200

export const PURCHASE_ALERT_MIN_RS_INCREASE = 50
export const PURCHASE_ALERT_MIN_PCT_INCREASE = 5

export type PurchasePriceAlertStatus = 'alerted' | 'price_updated' | 'stock_out' | 'skipped'

export interface PurchasePriceAlertSlot {
    store_id: string | null
    store_name: string
    seller_sku: string
    live_price: number | null
    live_stock: number | null
}

export interface PurchasePriceAlertRecord {
    short_id: string
    purchase_id: string | null
    product_id: string
    product_name: string
    supplier_name: string | null
    previous_price: number
    new_price: number
    price_increase: number
    percent_increase: number
    recommended_20_price: number | null
    breakeven_price: number | null
    slots: PurchasePriceAlertSlot[]
    status: PurchasePriceAlertStatus
    created_at: string
    created_by: string | null
    resolved_at?: string | null
    resolved_by?: string | null
    resolution_note?: string | null
    telegram_chat_ids?: string[]
    telegram_message_ids?: string[]
}

interface StoredPurchaseAlertsPayload {
    alerts: Record<string, PurchasePriceAlertRecord> // keyed by short_id
}

function escHtml(s: unknown): string {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
}

function fmtRs(val: number): string {
    const n = Number(val) || 0
    const isWhole = Math.abs(n - Math.round(n)) < 0.005
    const formatted = Math.abs(n).toLocaleString('en-US', {
        minimumFractionDigits: isWhole ? 0 : 2,
        maximumFractionDigits: isWhole ? 0 : 2,
    })
    return n < 0 ? `-Rs. ${formatted}` : `Rs. ${formatted}`
}

/**
 * Rule: Trigger when new purchase price increased by >= Rs. 50 OR >= 5% (whichever comes first).
 */
export function shouldTriggerPurchasePriceIncreaseAlert(
    previousPrice: number | null | undefined,
    newPrice: number | null | undefined
): {
    triggered: boolean
    priceIncrease: number
    percentIncrease: number
    triggerReason: 'amount' | 'percent' | 'both' | null
} {
    const prev = Number(previousPrice)
    const next = Number(newPrice)
    if (!Number.isFinite(prev) || !Number.isFinite(next) || prev <= 0 || next <= 0) {
        return { triggered: false, priceIncrease: 0, percentIncrease: 0, triggerReason: null }
    }
    const priceIncrease = Math.round((next - prev) * 100) / 100
    if (priceIncrease <= 0) {
        return { triggered: false, priceIncrease, percentIncrease: 0, triggerReason: null }
    }
    const percentIncrease = Math.round(((priceIncrease / prev) * 100) * 100) / 100
    const hitRs = priceIncrease >= PURCHASE_ALERT_MIN_RS_INCREASE
    const hitPct = percentIncrease >= PURCHASE_ALERT_MIN_PCT_INCREASE
    if (!hitRs && !hitPct) {
        return { triggered: false, priceIncrease, percentIncrease, triggerReason: null }
    }
    return {
        triggered: true,
        priceIncrease,
        percentIncrease,
        triggerReason: hitRs && hitPct ? 'both' : hitRs ? 'amount' : 'percent',
    }
}

async function loadStoredPurchaseAlerts(supabase: any): Promise<StoredPurchaseAlertsPayload> {
    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', PURCHASE_ALERTS_KEY)
            .maybeSingle()
        const val = data?.value || {}
        return {
            alerts: val.alerts && typeof val.alerts === 'object' ? { ...val.alerts } : {},
        }
    } catch {
        return { alerts: {} }
    }
}

async function saveStoredPurchaseAlerts(supabase: any, payload: StoredPurchaseAlertsPayload): Promise<void> {
    const entries = Object.entries(payload.alerts)
        .sort((a, b) => (b[1].created_at || '').localeCompare(a[1].created_at || ''))
        .slice(0, MAX_STORED_ALERTS)

    await supabase.from('app_settings').upsert(
        {
            key: PURCHASE_ALERTS_KEY,
            value: { alerts: Object.fromEntries(entries) },
            updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
    )
}

export async function findPurchasePriceAlert(
    supabase: any,
    shortId: string
): Promise<PurchasePriceAlertRecord | null> {
    const key = String(shortId || '').trim()
    if (!key) return null
    const stored = await loadStoredPurchaseAlerts(supabase)
    return stored.alerts[key] || null
}

export async function resolvePurchasePriceAlert(
    supabase: any,
    shortId: string,
    opts: {
        status: 'price_updated' | 'stock_out' | 'skipped'
        actorName: string
        note?: string
    }
): Promise<PurchasePriceAlertRecord | null> {
    const key = String(shortId || '').trim()
    if (!key) return null
    const stored = await loadStoredPurchaseAlerts(supabase)
    const rec = stored.alerts[key]
    if (!rec) return null

    rec.status = opts.status
    rec.resolved_at = new Date().toISOString()
    rec.resolved_by = opts.actorName
    if (opts.note) rec.resolution_note = opts.note
    stored.alerts[key] = rec
    await saveStoredPurchaseAlerts(supabase, stored)
    return rec
}

export function formatPurchasePriceAlertTelegramText(
    alert: PurchasePriceAlertRecord,
    resolvedLine?: string
): string {
    const pctStr = `+${alert.percent_increase.toFixed(alert.percent_increase % 1 === 0 ? 0 : 1)}%`
    const lines: string[] = [
        '⚠️ <b>PURCHASE PRICE INCREASE ALERT</b>',
        'A new purchase has been recorded with a higher purchase price.',
        '',
        '📦 <b>Product Information</b>',
        `<b>Product:</b> ${escHtml(alert.product_name)}`,
    ]

    const validSlots = (alert.slots || []).filter((s) => s.seller_sku || s.store_name)
    if (validSlots.length === 1) {
        const s = validSlots[0]
        if (s.seller_sku) lines.push(`<b>SKU:</b> <code>${escHtml(s.seller_sku)}</code>`)
        lines.push(
            `🏪 <b>Store:</b> ${escHtml(s.store_name)}` +
                (s.live_price ? ` (Live: ${fmtRs(s.live_price)})` : '')
        )
    } else if (validSlots.length > 1) {
        lines.push('🏪 <b>Stores &amp; SKUs:</b>')
        for (const s of validSlots.slice(0, 4)) {
            const skuPart = s.seller_sku ? ` (<code>${escHtml(s.seller_sku)}</code>)` : ''
            const livePart = s.live_price ? ` · Live: ${fmtRs(s.live_price)}` : ''
            lines.push(`• ${escHtml(s.store_name)}${skuPart}${livePart}`)
        }
    }

    if (alert.supplier_name) {
        lines.push(`🧾 <b>Supplier:</b> ${escHtml(alert.supplier_name)}`)
    }

    lines.push(
        '',
        '💰 <b>Purchase Price Comparison</b>',
        `• Previous Purchase Price: <b>${fmtRs(alert.previous_price)}</b>`,
        `• New Purchase Price: <b>${fmtRs(alert.new_price)}</b>`,
        `• Price Increase: <b>+${fmtRs(alert.price_increase)}</b>`,
        `• Percentage Increase: <b>${pctStr}</b>`
    )

    if (alert.recommended_20_price && alert.recommended_20_price > 0) {
        const bePart = alert.breakeven_price ? ` · Breakeven: ${fmtRs(alert.breakeven_price)}` : ''
        lines.push(`🎯 <b>New 20% Target Price:</b> <b>${fmtRs(alert.recommended_20_price)}</b>${bePart}`)
    }

    if (resolvedLine) {
        lines.push('', resolvedLine)
    } else {
        lines.push(
            '',
            '⚠️ <b>Selling price review required</b>',
            'What would you like to do?',
            '',
            '📈 <b>Increase Selling Price</b>',
            'Review and update the current selling price according to the new purchase cost.',
            '',
            '⚠️ <b>Mark as Stock Out</b>',
            'Mark the product as unavailable until the selling price or stock situation is reviewed.'
        )
    }

    return lines.join('\n')
}

export function formatPurchasePriceAlertKeyboard(alert: PurchasePriceAlertRecord) {
    const hasDarazSlots = (alert.slots || []).some((s) => Boolean(s.store_id))
    const rows: any[][] = []

    if (hasDarazSlots) {
        rows.push([
            {
                text: alert.recommended_20_price
                    ? `📈 Increase Price (Rs. ${alert.recommended_20_price})`
                    : '📈 Increase Selling Price',
                callback_data: `pp:pr:${alert.short_id}`,
            },
            {
                text: '⚠️ Mark as Stock Out',
                callback_data: `pp:so:${alert.short_id}`,
            },
        ])
    }

    rows.push([
        { text: '🔍 Check Product', callback_data: `pp:cp:${alert.short_id}` },
        { text: '⏭️ Skip', callback_data: `pp:sk:${alert.short_id}` },
    ])

    return { inline_keyboard: rows }
}

/**
 * Checks whether a newly saved/updated Buy purchase meets the increase threshold
 * (>= Rs. 50 OR >= 5%, whichever comes first) and immediately sends an interactive
 * Telegram alert to the authorized ERP Support group(s).
 */
export async function maybeSendPurchasePriceIncreaseAlert(
    supabase: any,
    input: {
        purchaseId?: string | null
        productId: string
        productName?: string | null
        supplierName?: string | null
        previousPrice: number | null
        newPrice: number
        createdBy?: string | null
    }
): Promise<{
    triggered: boolean
    sent: boolean
    alert?: PurchasePriceAlertRecord
    reason?: string
}> {
    const check = shouldTriggerPurchasePriceIncreaseAlert(input.previousPrice, input.newPrice)
    if (!check.triggered) {
        return { triggered: false, sent: false, reason: 'Below threshold (< Rs. 50 and < 5%)' }
    }

    // Load product snapshot (Daraz stores, SKUs, live prices, commission)
    const snap = await getProductSnapshot(supabase, input.productId, {
        includeLedgerAndSales: false,
    }).catch(() => null)

    let resolvedProductName = snap?.product_name || input.productName || 'Product'
    if (!snap && !input.productName) {
        const { data: prodRow } = await supabase
            .from('products')
            .select('product_name')
            .eq('id', input.productId)
            .maybeSingle()
        if (prodRow?.product_name) resolvedProductName = String(prodRow.product_name)
    }

    // Compute fresh 20% net profit target price using the NEW purchase price
    let breakevenPrice: number | null = null
    let recommended20Price: number | null = null
    try {
        const otherFeesRaw = await getDarazOtherFees().catch(() => [])
        const otherFees: OtherFeeItem[] = otherFeesRaw && otherFeesRaw.length > 0 ? otherFeesRaw : DEFAULT_OTHER_FEES
        const commRate = snap?.commission_percent ?? 0
        if (input.newPrice > 0 && commRate > 0) {
            const be = calculateExactBreakevenPrice({
                purchasingPrice: input.newPrice,
                categoryCommissionRate: commRate,
                otherFees,
            })
            if (be > 0) {
                breakevenPrice = Math.round(be * 100) / 100
                recommended20Price = Math.ceil((be * REGULAR_PRICE_MARKUP) / 5) * 5
            }
        }
    } catch {
        // non-critical
    }

    const slots: PurchasePriceAlertSlot[] = (snap?.slots || []).map((s) => ({
        store_id: s.store_id,
        store_name: s.store_name,
        seller_sku: s.seller_sku,
        live_price: s.live_price,
        live_stock: s.live_stock,
    }))

    const shortId = randomBytes(4).toString('hex')
    const alert: PurchasePriceAlertRecord = {
        short_id: shortId,
        purchase_id: input.purchaseId || null,
        product_id: String(input.productId),
        product_name: resolvedProductName,
        supplier_name: input.supplierName || null,
        previous_price: Number(input.previousPrice),
        new_price: Number(input.newPrice),
        price_increase: check.priceIncrease,
        percent_increase: check.percentIncrease,
        recommended_20_price: recommended20Price,
        breakeven_price: breakevenPrice,
        slots,
        status: 'alerted',
        created_at: new Date().toISOString(),
        created_by: input.createdBy || null,
    }

    // Load ERP Support Telegram Bot config
    const { data: tgRow } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', TELEGRAM_SETTINGS_KEY)
        .maybeSingle()

    const tg = tgRow?.value || {}
    const botToken = typeof tg.bot_token === 'string' ? tg.bot_token.trim() : ''
    const enabled = Boolean(tg.enabled)
    const allowedIds: string[] = Array.isArray(tg.allowed_chat_ids)
        ? tg.allowed_chat_ids.map((x: unknown) => String(x).trim()).filter(Boolean)
        : []
    // Send ONLY to ERP Support group(s) (negative chat IDs)
    const groupIds = allowedIds.filter((id) => id.startsWith('-'))

    if (!enabled || !botToken || groupIds.length === 0) {
        const stored = await loadStoredPurchaseAlerts(supabase)
        stored.alerts[shortId] = alert
        await saveStoredPurchaseAlerts(supabase, stored)
        return {
            triggered: true,
            sent: false,
            alert,
            reason: 'Telegram Bot not enabled or no ERP Support group configured',
        }
    }

    // Persist alert BEFORE sending so inline callback buttons work immediately
    const stored = await loadStoredPurchaseAlerts(supabase)
    stored.alerts[shortId] = alert
    await saveStoredPurchaseAlerts(supabase, stored)

    const text = formatPurchasePriceAlertTelegramText(alert)
    const replyMarkup = formatPurchasePriceAlertKeyboard(alert)

    const sentChatIds: string[] = []
    const sentMsgIds: string[] = []

    for (const chatId of groupIds) {
        try {
            const controller = new AbortController()
            const timer = setTimeout(() => controller.abort(), 10_000)
            const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chat_id: chatId,
                    text,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    reply_markup: replyMarkup,
                }),
                signal: controller.signal,
            })
            clearTimeout(timer)
            const json = await res.json().catch(() => ({ ok: false }))
            if (json?.ok && json?.result?.message_id) {
                sentChatIds.push(chatId)
                sentMsgIds.push(String(json.result.message_id))
            } else {
                console.warn('[PurchasePriceAlert] Telegram send warning:', json?.description || res.status)
            }
        } catch (err: any) {
            console.warn('[PurchasePriceAlert] Telegram unreachable:', err?.message)
        }
    }

    if (sentMsgIds.length > 0) {
        alert.telegram_chat_ids = sentChatIds
        alert.telegram_message_ids = sentMsgIds
        const freshStored = await loadStoredPurchaseAlerts(supabase)
        freshStored.alerts[shortId] = alert
        await saveStoredPurchaseAlerts(supabase, freshStored)
    }

    return {
        triggered: true,
        sent: sentMsgIds.length > 0,
        alert,
    }
}
