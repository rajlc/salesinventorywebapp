import { randomBytes } from 'crypto'
import { calculateOrderProfitsForOrders, type ItemProfitDetail, type OrderProfitInfo } from '@/features/sales/utils/daraz-order-profit'
import { getDarazOtherFees } from '@/features/sales/actions/daraz-commission-actions'
import {
    calculateExactBreakevenPrice,
    DEFAULT_OTHER_FEES,
    type OtherFeeItem,
} from '@/features/sales/utils/daraz-fee-calculator'
import { REGULAR_PRICE_MARKUP } from '@/lib/daraz/pricing-constants'

const LOSS_ALERTS_KEY = 'daraz_loss_order_alerts'
const TELEGRAM_SETTINGS_KEY = 'daraz_telegram_bot_settings'
const MAX_STORED_ALERTS = 300

export type LossAlertStatus = 'pending_alert' | 'alerted' | 'stock_out' | 'price_updated' | 'skipped'

export interface LossOrderItemSummary {
    product_id: string | null
    product_name: string
    seller_sku: string
    quantity: number
    unit_amount: number
    total_sales: number
    purchasing_price: number
    total_cost: number
    commission_rate: number | null
    total_deductions: number
    net_payout: number
    profit: number
    status: 'profit' | 'loss' | 'receivable' | 'invalid'
    recommended_20_price: number | null
}

export interface LossOrderAlertRecord {
    short_id: string
    order_id: string
    order_number: string
    order_status: string
    order_date: string | null
    seller_account: string
    customer_name: string | null
    total_sales: number
    profit_amount: number
    primary_product_id: string | null
    primary_product_name: string
    primary_seller_sku: string
    recommended_20_price: number | null
    items: LossOrderItemSummary[]
    status: LossAlertStatus
    first_detected_at: string
    last_seen_at: string
    alerted_at?: string | null
    resolved_at?: string | null
    resolved_by?: string | null
    resolution_note?: string | null
    telegram_chat_id?: string | null
    telegram_message_id?: number | null
}

interface StoredAlertsPayload {
    last_checked_at: string | null
    alerts: Record<string, LossOrderAlertRecord> // keyed by order_id
}

export interface LossOrderMonitorResult {
    checked_at: string
    checked_active_orders: number
    active_loss_orders_count: number
    unresolved_loss_count: number
    newly_detected_count: number
    telegram_sent_count: number
    telegram_errors: string[]
    active_loss_orders: LossOrderAlertRecord[]
    recent_resolved: LossOrderAlertRecord[]
}

const ACTIVE_MONITOR_STATUSES = new Set(['pending', 'packed', 'ready to ship'])

function escHtml(s: any): string {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
}

async function loadStoredAlerts(supabase: any): Promise<StoredAlertsPayload> {
    const { data } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', LOSS_ALERTS_KEY)
        .maybeSingle()
    const val = data?.value || {}
    return {
        last_checked_at: typeof val.last_checked_at === 'string' ? val.last_checked_at : null,
        alerts: val.alerts && typeof val.alerts === 'object' ? { ...val.alerts } : {},
    }
}

async function saveStoredAlerts(supabase: any, payload: StoredAlertsPayload) {
    const entries = Object.entries(payload.alerts)
        .sort((a, b) => (b[1].last_seen_at || b[1].first_detected_at || '').localeCompare(a[1].last_seen_at || a[1].first_detected_at || ''))
        .slice(0, MAX_STORED_ALERTS)
    await supabase.from('app_settings').upsert(
        {
            key: LOSS_ALERTS_KEY,
            value: {
                last_checked_at: payload.last_checked_at,
                alerts: Object.fromEntries(entries),
            },
            updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
    )
}

export async function getLossOrderAlertsState(supabase: any): Promise<{
    last_checked_at: string | null
    alerts: LossOrderAlertRecord[]
}> {
    const stored = await loadStoredAlerts(supabase)
    const alerts = Object.values(stored.alerts).sort((a, b) =>
        (b.first_detected_at || '').localeCompare(a.first_detected_at || '')
    )
    return { last_checked_at: stored.last_checked_at, alerts }
}

export async function findLossOrderAlert(
    supabase: any,
    idOrShortIdOrOrderNumber: string
): Promise<LossOrderAlertRecord | null> {
    const target = String(idOrShortIdOrOrderNumber || '').trim()
    if (!target) return null
    const stored = await loadStoredAlerts(supabase)
    if (stored.alerts[target]) return stored.alerts[target]
    for (const rec of Object.values(stored.alerts)) {
        if (rec.short_id === target || rec.order_number === target || rec.order_id === target) {
            return rec
        }
    }
    return null
}

export async function resolveLossOrderAlert(
    supabase: any,
    idOrShortId: string,
    opts: {
        status: 'skipped' | 'stock_out' | 'price_updated'
        actorName: string
        note?: string
    }
): Promise<LossOrderAlertRecord | null> {
    const stored = await loadStoredAlerts(supabase)
    let matchedKey: string | null = null
    if (stored.alerts[idOrShortId]) {
        matchedKey = idOrShortId
    } else {
        for (const [k, rec] of Object.entries(stored.alerts)) {
            if (rec.short_id === idOrShortId || rec.order_number === idOrShortId || rec.order_id === idOrShortId) {
                matchedKey = k
                break
            }
        }
    }
    if (!matchedKey) return null

    const rec = stored.alerts[matchedKey]
    rec.status = opts.status
    rec.resolved_at = new Date().toISOString()
    rec.resolved_by = opts.actorName
    if (opts.note) rec.resolution_note = opts.note
    stored.alerts[matchedKey] = rec
    await saveStoredAlerts(supabase, stored)
    return rec
}

export function formatLossOrderTelegramText(alert: LossOrderAlertRecord, resolvedLine?: string): string {
    const lines: string[] = [
        `🔴 <b>LOSS ORDER ALERT — ${escHtml(alert.seller_account || 'Daraz Store')}</b>`,
        `<b>Order #:</b> <code>${escHtml(alert.order_number)}</code> (${escHtml(alert.order_status)})`,
    ]
    if (alert.items.length === 1) {
        const it = alert.items[0]
        lines.push(`<b>Product:</b> ${escHtml(it.product_name)}${it.quantity > 1 ? ` × ${it.quantity}` : ''}`)
        if (it.seller_sku) lines.push(`<b>SKU:</b> <code>${escHtml(it.seller_sku)}</code>`)
        lines.push(
            `<b>Sales:</b> Rs. ${Math.round(it.total_sales).toLocaleString()} · <b>Cost:</b> Rs. ${Math.round(it.total_cost).toLocaleString()} · <b>Net Payout:</b> Rs. ${Math.round(it.net_payout).toLocaleString()}`
        )
    } else {
        lines.push(`<b>Total Sales:</b> Rs. ${Math.round(alert.total_sales).toLocaleString()}`)
        for (const it of alert.items.slice(0, 4)) {
            const pSign = it.profit < 0 ? `-Rs. ${Math.abs(Math.round(it.profit))}` : `+Rs. ${Math.round(it.profit)}`
            lines.push(
                `• ${escHtml(it.product_name.slice(0, 50))} (×${it.quantity}): Sales Rs. ${Math.round(it.total_sales)} | ${pSign}`
            )
        }
    }

    const absLoss = Math.abs(alert.profit_amount).toFixed(2).replace(/\.00$/, '')
    lines.push(
        `💸 <b>Loss:</b> <b>-Rs. ${absLoss}</b>` +
            (alert.recommended_20_price ? ` · <b>20% Target Price:</b> Rs. ${alert.recommended_20_price}` : '')
    )

    if (resolvedLine) {
        lines.push(`\n${resolvedLine}`)
    } else {
        lines.push(`\nChoose an action below:`)
    }
    return lines.join('\n')
}

export function formatLossOrderTelegramKeyboard(alert: LossOrderAlertRecord) {
    const rows: any[][] = []
    if (alert.primary_product_id) {
        rows.push([
            { text: '⚠️ Stock Out (0)', callback_data: `lo:so:${alert.short_id}` },
            {
                text: alert.recommended_20_price
                    ? `📈 Increase Price (Rs.${alert.recommended_20_price})`
                    : '📈 Increase Price',
                callback_data: `lo:pr:${alert.short_id}`,
            },
        ])
        rows.push([
            { text: '⏭️ Skip', callback_data: `lo:sk:${alert.short_id}` },
            { text: '🔍 Check Product', callback_data: `lo:cp:${alert.short_id}` },
        ])
    } else {
        rows.push([{ text: '⏭️ Skip', callback_data: `lo:sk:${alert.short_id}` }])
    }
    return { inline_keyboard: rows }
}

async function sendLossAlertToTelegram(
    supabase: any,
    alert: LossOrderAlertRecord
): Promise<{ sent: boolean; chat_id?: string; message_id?: number; error?: string }> {
    const { data } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', TELEGRAM_SETTINGS_KEY)
        .maybeSingle()
    const tg = data?.value || {}
    const token = typeof tg.bot_token === 'string' ? tg.bot_token.trim() : ''
    const enabled = Boolean(tg.enabled)
    const allowed: string[] = Array.isArray(tg.allowed_chat_ids)
        ? tg.allowed_chat_ids.map((x: any) => String(x).trim()).filter(Boolean)
        : []

    if (!enabled || !token || allowed.length === 0) {
        return { sent: false, error: 'Telegram bot is not enabled or no authorized chat ID is saved.' }
    }

    // Prefer team group chat IDs (negative IDs) so the whole team sees one alert without double-DM spam;
    // fall back to the first personal User ID if no group ID is configured.
    const groupIds = allowed.filter((id) => id.startsWith('-'))
    const targets = groupIds.length > 0 ? groupIds : [allowed[0]]

    const text = formatLossOrderTelegramText(alert)
    const reply_markup = formatLossOrderTelegramKeyboard(alert)

    let sentChatId: string | undefined
    let sentMsgId: number | undefined
    let lastError: string | undefined

    for (const chatId of targets) {
        try {
            const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chat_id: chatId,
                    text,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    reply_markup,
                }),
            })
            const json = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }))
            if (json.ok) {
                sentChatId = chatId
                sentMsgId = json.result?.message_id
            } else {
                lastError = json.description || `Telegram HTTP ${res.status}`
            }
        } catch (err: any) {
            lastError = err?.message || 'Telegram network error'
        }
    }

    return sentChatId
        ? { sent: true, chat_id: sentChatId, message_id: sentMsgId }
        : { sent: false, error: lastError || 'Failed to send Telegram alert' }
}

/**
 * Scans Daraz Sales Entry orders currently in status:
 *   - Pending
 *   - Packed
 *   - Ready to Ship
 * Calculates exact profit/loss using the same engine as /dashboard/sales/daraz/sales-entry.
 * Alerts on any order/item with profit < 0 (loss below Rs. 0).
 */
export async function runLossOrderMonitor(
    supabase: any,
    opts?: {
        sendTelegram?: boolean
        forceResend?: boolean
        sellerAccount?: string | null
        onlyOrderNumber?: string | null
    }
): Promise<LossOrderMonitorResult> {
    const sendTelegram = opts?.sendTelegram !== false
    const forceResend = Boolean(opts?.forceResend)
    const sellerFilter = (opts?.sellerAccount || '').trim().toLowerCase()
    const onlyOrderNum = (opts?.onlyOrderNumber || '').trim()
    const nowIso = new Date().toISOString()

    // 1. Load disabled order-sync stores (matches Sales Entry page)
    const { data: disabledStores } = await supabase
        .from('online_stores')
        .select('seller_account')
        .eq('order_sync_enabled', false)
    const disabledSet = new Set<string>(
        (disabledStores || []).map((s: any) => String(s.seller_account || '').trim()).filter(Boolean)
    )

    // 2. Query active pre-dispatch orders: Pending, Packed, Ready to Ship ONLY
    const productJoin =
        'product:products(id, product_name, image_url, product_type, product_combos!product_combos_parent_product_id_fkey(id, quantity, child_product_id, child:products!product_combos_child_product_id_fkey(id, product_id, product_name, image_url)))'
    const itemJoinSelect = `daraz_order_items(id, order_id, item_status, quantity, product_id, product_name, seller_sku, amount, total_amount, seller_account, item_sequence, purchase_cost, ${productJoin})`

    let orderQuery = supabase
        .from('daraz_orders')
        .select(`*, online_stores(seller_account), ${itemJoinSelect}`)
        .not('deleted', 'is', true)
        .or('order_status.ilike.pending,order_status.ilike.packed,order_status.ilike."ready to ship"')

    if (onlyOrderNum) {
        orderQuery = orderQuery.eq('order_number', onlyOrderNum).limit(5)
    } else {
        orderQuery = orderQuery
            .order('daraz_created_at', { ascending: false, nullsFirst: false })
            .order('created_at', { ascending: false })
            .limit(500)
    }

    const { data: ordersRaw, error } = await orderQuery

    if (error) {
        throw new Error(`Failed to fetch active Daraz orders: ${error.message}`)
    }

    const allItems: any[] = []
    const rawOrders: any[] = []

    for (const order of ordersRaw || []) {
        if (order.deleted === true) continue
        const stNorm = String(order.order_status || '').trim().toLowerCase()
        if (!ACTIVE_MONITOR_STATUSES.has(stNorm)) continue

        const rawJoinedItems = Array.isArray((order as any).daraz_order_items)
            ? [...(order as any).daraz_order_items].sort(
                  (a: any, b: any) => (Number(a.item_sequence) || 0) - (Number(b.item_sequence) || 0)
              )
            : []
        const storeSellerAccount = (order as any).online_stores?.seller_account || null

        let orderItems = rawJoinedItems.map((i: any) => {
            const prod = Array.isArray(i.product) ? i.product[0] : i.product
            return {
                id: i.id,
                order_id: i.order_id || order.id,
                item_status: i.item_status,
                quantity: Number(i.quantity) || 1,
                product_id: i.product_id,
                product_name: i.product_name || prod?.product_name,
                image_url: prod?.image_url || null,
                product_type: prod?.product_type || null,
                combo_items: Array.isArray(prod?.product_combos) ? prod.product_combos : null,
                seller_sku: i.seller_sku,
                amount: Number(i.amount) || 0,
                total_amount: Number(i.total_amount) || (Number(i.quantity) || 1) * (Number(i.amount) || 0),
                seller_account: i.seller_account || storeSellerAccount,
                item_sequence: i.item_sequence,
                purchase_cost: i.purchase_cost,
            }
        })

        if (orderItems.length === 0 && Array.isArray(order.items_detail) && order.items_detail.length > 0) {
            orderItems = order.items_detail.map((i: any, idx: number) => ({
                id: String(i.order_item_id || i.id || ''),
                order_id: order.id,
                item_status: i.status || order.order_status,
                quantity: Number(i.quantity) || 1,
                product_id: null,
                product_name: i.name,
                seller_sku: i.sku || i.shop_sku,
                amount: Number(i.paid_price || i.item_price || 0),
                total_amount: Number(i.paid_price || i.item_price || 0),
                seller_account: i.seller_account || storeSellerAccount,
                item_sequence: idx + 1,
                purchase_cost: null,
            }))
        }

        const resolvedSellerAccount = orderItems[0]?.seller_account || storeSellerAccount || ''
        if (disabledSet.size > 0 && resolvedSellerAccount && disabledSet.has(resolvedSellerAccount)) continue
        if (sellerFilter && !resolvedSellerAccount.toLowerCase().includes(sellerFilter)) continue

        allItems.push(...orderItems)

        let totalQuantity = 0
        let grandTotal = 0
        let totalRevenue = 0
        for (const i of orderItems) {
            const qty = Number(i.quantity) || 1
            const amt = Number(i.amount) || 0
            const totAmt = Number(i.total_amount) || qty * amt
            totalQuantity += qty
            grandTotal += qty * amt
            totalRevenue += totAmt
        }

        const { daraz_order_items: _omitItems, online_stores: _omitStores, ...cleanOrder } = order as any
        rawOrders.push({
            ...cleanOrder,
            total_quantity: totalQuantity,
            grand_total: grandTotal || Number(order.price) || 0,
            item_count: orderItems.length,
            first_product_name: orderItems[0]?.product_name || null,
            seller_account: resolvedSellerAccount,
            total_revenue: totalRevenue || grandTotal || Number(order.price) || 0,
            items: orderItems,
        })
    }

    // 3. Calculate exact profit/loss using the Sales Entry engine
    const [enrichedOrders, otherFeesRaw, stored] = await Promise.all([
        rawOrders.length > 0 ? calculateOrderProfitsForOrders(rawOrders, allItems) : Promise.resolve([]),
        getDarazOtherFees().catch(() => []),
        loadStoredAlerts(supabase),
    ])

    const otherFees: OtherFeeItem[] = otherFeesRaw && otherFeesRaw.length > 0 ? otherFeesRaw : DEFAULT_OTHER_FEES

    // Helper to resolve missing product_id by seller_sku if needed
    const missingSkus = new Set<string>()
    for (const o of enrichedOrders) {
        const pi: OrderProfitInfo | undefined = o.profit_info
        if (!pi) continue
        for (const it of pi.items || []) {
            if (!it.productId && it.sellerSku) missingSkus.add(String(it.sellerSku).trim())
        }
    }
    const skuToProdId = new Map<string, string>()
    if (missingSkus.size > 0) {
        const skuArr = Array.from(missingSkus).slice(0, 100)
        const { data: matchedProds } = await supabase
            .from('products')
            .select('id, seller_sku1, seller_sku2, seller_sku3, seller_sku4')
            .eq('is_deleted', false)
            .or(
                skuArr
                    .map((s) => {
                        const clean = s.replace(/["(),]/g, '')
                        return `seller_sku1.eq."${clean}",seller_sku2.eq."${clean}",seller_sku3.eq."${clean}",seller_sku4.eq."${clean}"`
                    })
                    .slice(0, 40)
                    .join(',')
            )
            .limit(100)
        for (const p of matchedProds || []) {
            for (const col of ['seller_sku1', 'seller_sku2', 'seller_sku3', 'seller_sku4']) {
                const v = String(p[col] || '').trim().toLowerCase()
                if (v) skuToProdId.set(v, String(p.id))
            }
        }
    }

    const activeLossOrderIds = new Set<string>()
    const newlyDetected: LossOrderAlertRecord[] = []
    const toAlert: LossOrderAlertRecord[] = []

    for (const order of enrichedOrders) {
        const pi: OrderProfitInfo | undefined = order.profit_info
        if (!pi) continue

        const orderLoss = pi.status === 'loss' && pi.profitAmount !== null && pi.profitAmount < 0
        const lossItems: ItemProfitDetail[] = (pi.items || []).filter(
            (it) => it.status === 'loss' && it.profit !== null && it.profit < 0
        )

        // Trigger alert if overall order is in loss (< 0) OR any item inside the order is in loss (< 0)
        if (!orderLoss && lossItems.length === 0) continue

        const orderId = String(order.id)
        activeLossOrderIds.add(orderId)

        const mappedItems: LossOrderItemSummary[] = (pi.items || []).map((it) => {
            const pid = it.productId || (it.sellerSku ? skuToProdId.get(it.sellerSku.trim().toLowerCase()) || null : null)
            let rec20: number | null = null
            if (it.purchasingPrice > 0) {
                const be = calculateExactBreakevenPrice({
                    purchasingPrice: it.purchasingPrice,
                    categoryCommissionRate: it.commissionRate ?? 12,
                    otherFees,
                })
                if (be > 0) rec20 = Math.ceil((be * REGULAR_PRICE_MARKUP) / 5) * 5
            }
            return {
                product_id: pid,
                product_name: it.productName || order.first_product_name || 'Unknown Product',
                seller_sku: it.sellerSku || '',
                quantity: Number(it.quantity) || 1,
                unit_amount: Number(it.unitAmount) || 0,
                total_sales: Number(it.totalSales) || 0,
                purchasing_price: Number(it.purchasingPrice) || 0,
                total_cost: Number(it.totalCost) || 0,
                commission_rate: it.commissionRate ?? null,
                total_deductions: Number(it.totalDeductions) || 0,
                net_payout: Number(it.netPayout) || 0,
                profit: Number(it.profit ?? 0),
                status: it.status,
                recommended_20_price: rec20,
            }
        })

        // Pick the worst loss item as primary action target
        const worstItem =
            [...mappedItems].sort((a, b) => a.profit - b.profit)[0] || null
        const effectiveProfit =
            pi.profitAmount !== null && pi.profitAmount < 0
                ? Number(pi.profitAmount.toFixed(2))
                : Number((worstItem?.profit ?? 0).toFixed(2))

        const existing = stored.alerts[orderId]
        if (existing) {
            existing.order_status = String(order.order_status || existing.order_status)
            existing.total_sales = Number(order.total_revenue || order.grand_total || existing.total_sales)
            existing.profit_amount = effectiveProfit
            existing.items = mappedItems
            if (worstItem) {
                existing.primary_product_id = worstItem.product_id || existing.primary_product_id
                existing.primary_product_name = worstItem.product_name || existing.primary_product_name
                existing.primary_seller_sku = worstItem.seller_sku || existing.primary_seller_sku
                existing.recommended_20_price = worstItem.recommended_20_price ?? existing.recommended_20_price
            }
            existing.last_seen_at = nowIso
            stored.alerts[orderId] = existing

            if (existing.status === 'pending_alert' || (forceResend && existing.status === 'alerted')) {
                toAlert.push(existing)
            }
        } else {
            const rec: LossOrderAlertRecord = {
                short_id: randomBytes(4).toString('hex'),
                order_id: orderId,
                order_number: String(order.order_number || orderId),
                order_status: String(order.order_status || 'Pending'),
                order_date: order.order_date ? String(order.order_date) : null,
                seller_account: String(order.seller_account || 'Daraz Store'),
                customer_name: order.customer_name ? String(order.customer_name) : null,
                total_sales: Number(order.total_revenue || order.grand_total || 0),
                profit_amount: effectiveProfit,
                primary_product_id: worstItem?.product_id || null,
                primary_product_name: worstItem?.product_name || order.first_product_name || 'Unknown Product',
                primary_seller_sku: worstItem?.seller_sku || '',
                recommended_20_price: worstItem?.recommended_20_price ?? null,
                items: mappedItems,
                status: 'pending_alert',
                first_detected_at: nowIso,
                last_seen_at: nowIso,
            }
            stored.alerts[orderId] = rec
            newlyDetected.push(rec)
            toAlert.push(rec)
        }
    }

    // 4. Send Telegram interactive alerts for newly detected (or forced) loss orders
    let telegramSentCount = 0
    const telegramErrors: string[] = []
    if (sendTelegram && toAlert.length > 0) {
        // Cap burst per run to 15 messages so Telegram rate limits are never hit
        for (const alert of toAlert.slice(0, 15)) {
            const res = await sendLossAlertToTelegram(supabase, alert)
            if (res.sent) {
                alert.status = 'alerted'
                alert.alerted_at = new Date().toISOString()
                alert.telegram_chat_id = res.chat_id || null
                alert.telegram_message_id = res.message_id || null
                stored.alerts[alert.order_id] = alert
                telegramSentCount++
            } else if (res.error) {
                telegramErrors.push(`#${alert.order_number}: ${res.error}`)
            }
        }
    }

    stored.last_checked_at = nowIso
    await saveStoredAlerts(supabase, stored)

    const activeLossOrders = Array.from(activeLossOrderIds)
        .map((id) => stored.alerts[id])
        .filter(Boolean)
        .sort((a, b) => a.profit_amount - b.profit_amount)

    const recentResolved = Object.values(stored.alerts)
        .filter((r) => r.status === 'skipped' || r.status === 'stock_out' || r.status === 'price_updated')
        .sort((a, b) => (b.resolved_at || '').localeCompare(a.resolved_at || ''))
        .slice(0, 20)

    const unresolvedLossCount = activeLossOrders.filter(
        (r) => r.status === 'pending_alert' || r.status === 'alerted'
    ).length

    return {
        checked_at: nowIso,
        checked_active_orders: rawOrders.length,
        active_loss_orders_count: activeLossOrders.length,
        unresolved_loss_count: unresolvedLossCount,
        newly_detected_count: newlyDetected.length,
        telegram_sent_count: telegramSentCount,
        telegram_errors: telegramErrors,
        active_loss_orders: activeLossOrders,
        recent_resolved: recentResolved,
    }
}

/**
 * Instant real-time check for a single freshly synced Daraz order (triggered from Daraz order webhook).
 * Calculates exact profit/loss and sends an immediate Telegram Loss Alert with action buttons if profit < 0.
 * Built-in dedup via daraz_loss_order_alerts ensures each order alerts at most once.
 */
export async function checkAndAlertSingleLossOrder(
    supabase: any,
    orderNumber: string
): Promise<LossOrderMonitorResult | null> {
    const clean = String(orderNumber || '').trim()
    if (!clean) return null
    try {
        return await runLossOrderMonitor(supabase, {
            sendTelegram: true,
            forceResend: false,
            onlyOrderNumber: clean,
        })
    } catch (err: any) {
        console.error(`[LossOrderMonitor] Instant single-order check failed for #${clean}:`, err?.message || err)
        return null
    }
}
