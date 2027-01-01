const TELEGRAM_SETTINGS_KEY = 'daraz_telegram_bot_settings'
// 50s batch window fits safely inside Vercel's 60s maxDuration when waited inside Next.js after(),
// while still batching multi-order Daraz return bursts arriving ~1 minute apart (with cron fallback).
export const RETURN_ALERT_BATCH_DELAY_MS = 50_000
const STALE_SENDING_RECOVERY_MS = 3 * 60 * 1000
const MAX_RETRIES = 3

export type AlertableReturnStatus =
    | 'Returned Delivered'
    | 'Customer Return'
    | 'Customer Return Delivered'

export interface EnqueueReturnAlertInput {
    orderNumber: string
    orderId?: string | null
    storeId?: string | null
    sellerAccount?: string | null
    orderStatus: string
    orderAmount?: number | null
    productSummary?: string | null
}

export interface QueuedReturnAlertRow {
    id: string
    order_number: string
    order_id: string | null
    store_id: string | null
    seller_account: string
    order_status: string
    order_amount: number
    product_summary: string | null
    alert_status: string
    retry_count: number
    send_after: string
    created_at: string
}

export function normalizeReturnAlertStatus(rawStatus?: string | null): AlertableReturnStatus | null {
    const s = String(rawStatus || '').trim().toLowerCase()
    if (!s) return null
    if (s === 'returned delivered' || s === 'return delivered' || s === 'returned_delivered' || s === 'shipped_back_success') {
        return 'Returned Delivered'
    }
    if (s === 'customer return' || s === 'customer returned' || s === 'customer_return') {
        return 'Customer Return'
    }
    if (s === 'customer return delivered' || s === 'customer_return_delivered') {
        return 'Customer Return Delivered'
    }
    return null
}

export function isAlertableReturnStatus(rawStatus?: string | null): boolean {
    return normalizeReturnAlertStatus(rawStatus) !== null
}

function escHtml(s: unknown): string {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
}

function fmtRs(val: number): string {
    const n = Math.round(Number(val) || 0)
    return `Rs. ${n.toLocaleString('en-US')}`
}

function formatNptTimestamp(d: Date = new Date()): string {
    try {
        return new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Kathmandu',
            day: '2-digit',
            month: 'short',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: true,
        }).format(d)
    } catch {
        return d.toISOString()
    }
}

/**
 * Formats one or more batched return alerts into a clean, grouped Telegram HTML message:
 *   🚨 ALERT: RETURNED DELIVERED (or RETURN ORDERS if mixed)
 *   🏪 Seller Account
 *   • Status (N orders)
 *     1. `order_number` · Rs. 259
 *   📦 Total Returned: N orders · Rs. X
 */
export function formatReturnAlertTelegramMessage(rows: QueuedReturnAlertRow[]): string {
    const uniqueStatuses = Array.from(new Set(rows.map((r) => r.order_status)))
    const headerTitle =
        uniqueStatuses.length === 1
            ? `ALERT: ${uniqueStatuses[0].toUpperCase()}`
            : 'ALERT: RETURN ORDERS'

    // Group by seller_account -> order_status
    const byStore = new Map<string, Map<string, QueuedReturnAlertRow[]>>()
    for (const r of rows) {
        const store = (r.seller_account || 'Daraz Store').trim()
        const status = (r.order_status || 'Returned Delivered').trim()
        if (!byStore.has(store)) byStore.set(store, new Map())
        const stMap = byStore.get(store)!
        if (!stMap.has(status)) stMap.set(status, [])
        stMap.get(status)!.push(r)
    }

    const sortedStores = Array.from(byStore.keys()).sort((a, b) => a.localeCompare(b))
    const lines: string[] = [
        `🚨 <b>${escHtml(headerTitle)}</b>`,
        '━━━━━━━━━━━━━━━━━━',
    ]

    let grandTotalAmount = 0
    for (const store of sortedStores) {
        const stMap = byStore.get(store)!
        lines.push('', `🏪 <b>${escHtml(store)}</b>`)

        const sortedStatuses = Array.from(stMap.keys()).sort((a, b) => a.localeCompare(b))
        for (const status of sortedStatuses) {
            const list = stMap.get(status)!
            const countLabel = list.length === 1 ? '1 order' : `${list.length} orders`
            lines.push(`• <b>${escHtml(status)}</b> — <b>${countLabel}</b>`)

            list.forEach((item, idx) => {
                const amt = Number(item.order_amount) || 0
                grandTotalAmount += amt
                const amtPart = amt > 0 ? ` · ${fmtRs(amt)}` : ''
                lines.push(`  ${idx + 1}. <code>${escHtml(item.order_number)}</code>${amtPart}`)
            })
        }
    }

    const totalCountLabel = rows.length === 1 ? '1 order' : `${rows.length} orders`
    const totalAmtPart = grandTotalAmount > 0 ? ` · <b>${fmtRs(grandTotalAmount)}</b>` : ''

    lines.push(
        '',
        '━━━━━━━━━━━━━━━━━━',
        `📦 <b>Total Returned:</b> ${totalCountLabel}${totalAmtPart}`,
        `🕒 ${escHtml(formatNptTimestamp())} (NPT)`
    )

    const fullText = lines.join('\n')
    // Telegram hard limit is 4096 chars
    if (fullText.length <= 4000) return fullText
    return `${fullText.slice(0, 3940)}\n...\n📦 <b>Total Returned:</b> ${totalCountLabel}${totalAmtPart}`
}

/**
 * Enqueues one or more newly-returned orders into `daraz_return_alert_queue`.
 * - Deduplicates via unique index (order_number, order_status).
 * - If another pending batch is already counting down, joins that batch's `send_after`
 *   so bursts of Daraz returns arrive in a single grouped Telegram message after ~1 minute.
 * - Returns `isBatchLeader = true` ONLY when this call started a fresh batch countdown.
 */
export async function enqueueReturnOrderAlerts(
    supabase: any,
    items: EnqueueReturnAlertInput[],
    opts?: { delayMs?: number }
): Promise<{
    queued: number
    isBatchLeader: boolean
    sendAfterIso: string | null
    waitMs: number
}> {
    const delayMs = opts?.delayMs ?? RETURN_ALERT_BATCH_DELAY_MS
    const normalized: Array<{
        order_number: string
        order_id: string | null
        store_id: string | null
        seller_account: string
        order_status: AlertableReturnStatus
        order_amount: number
        product_summary: string | null
    }> = []

    const missingStoreIds = new Set<string>()
    for (const raw of items) {
        const orderNum = String(raw.orderNumber || '').trim()
        const normStatus = normalizeReturnAlertStatus(raw.orderStatus)
        if (!orderNum || !normStatus) continue
        if ((!raw.sellerAccount || raw.sellerAccount === 'Unknown') && raw.storeId) {
            missingStoreIds.add(String(raw.storeId))
        }
        normalized.push({
            order_number: orderNum,
            order_id: raw.orderId ? String(raw.orderId) : null,
            store_id: raw.storeId ? String(raw.storeId) : null,
            seller_account: String(raw.sellerAccount || '').trim(),
            order_status: normStatus,
            order_amount: Math.round((Number(raw.orderAmount) || 0) * 100) / 100,
            product_summary: raw.productSummary ? String(raw.productSummary).slice(0, 120) : null,
        })
    }

    if (normalized.length === 0) {
        return { queued: 0, isBatchLeader: false, sendAfterIso: null, waitMs: 0 }
    }

    // Resolve seller_account from online_stores when only store_id was provided
    if (missingStoreIds.size > 0) {
        const { data: stores } = await supabase
            .from('online_stores')
            .select('id, seller_account')
            .in('id', Array.from(missingStoreIds))
        const storeNameMap = new Map<string, string>()
        for (const s of stores || []) {
            if (s.id && s.seller_account) storeNameMap.set(String(s.id), String(s.seller_account))
        }
        for (const row of normalized) {
            if ((!row.seller_account || row.seller_account === 'Unknown') && row.store_id) {
                row.seller_account = storeNameMap.get(row.store_id) || 'Daraz Store'
            }
        }
    }

    for (const row of normalized) {
        if (!row.seller_account || row.seller_account === 'Unknown') {
            row.seller_account = 'Daraz Store'
        }
    }

    // Check if an active pending batch already exists in the queue
    const nowMs = Date.now()
    const { data: activePending } = await supabase
        .from('daraz_return_alert_queue')
        .select('id, send_after')
        .eq('alert_status', 'pending')
        .order('send_after', { ascending: true })
        .limit(1)

    const existingBatch = activePending && activePending.length > 0 ? activePending[0] : null
    const existingSendAfterMs = existingBatch?.send_after ? new Date(existingBatch.send_after).getTime() : 0
    // If an active pending batch is already waiting in the future, join it; otherwise start a fresh ~1 min batch
    const joiningActiveBatch = Boolean(existingBatch && existingSendAfterMs > nowMs + 2_000)
    const targetSendAfterMs = joiningActiveBatch ? existingSendAfterMs : nowMs + delayMs
    const sendAfterIso = new Date(targetSendAfterMs).toISOString()

    const payload = normalized.map((r) => ({
        ...r,
        alert_status: 'pending',
        send_after: sendAfterIso,
        updated_at: new Date(nowMs).toISOString(),
    }))

    // Insert ignoring duplicates on (order_number, order_status)
    const { data: inserted, error } = await supabase
        .from('daraz_return_alert_queue')
        .upsert(payload, {
            onConflict: 'order_number,order_status',
            ignoreDuplicates: true,
        })
        .select('id')

    if (error) {
        console.warn('[ReturnAlert] Queue insert warning:', error.message)
        return { queued: 0, isBatchLeader: false, sendAfterIso: null, waitMs: 0 }
    }

    const queued = (inserted || []).length
    const isBatchLeader = queued > 0 && !joiningActiveBatch
    const waitMs = Math.max(0, targetSendAfterMs - Date.now())

    return {
        queued,
        isBatchLeader,
        sendAfterIso,
        waitMs,
    }
}

/**
 * Atomically claims all due pending return alerts (send_after <= NOW()) and delivers
 * a single grouped Telegram notification to the ERP Support group(s).
 * Safe to invoke concurrently from webhook after() and cron ticks.
 */
export async function flushDueReturnOrderAlerts(
    supabase: any,
    opts?: { forceAllPending?: boolean }
): Promise<{
    claimed: number
    sent: boolean
    telegramMessageIds: string[]
    skippedReason?: string
}> {
    const nowIso = new Date().toISOString()

    // 1. Recover any stale 'sending' rows (e.g. serverless crash mid-flight > 3 min ago)
    try {
        const staleCutoff = new Date(Date.now() - STALE_SENDING_RECOVERY_MS).toISOString()
        await supabase
            .from('daraz_return_alert_queue')
            .update({ alert_status: 'pending', updated_at: nowIso })
            .eq('alert_status', 'sending')
            .lt('updated_at', staleCutoff)
    } catch {
        // non-fatal
    }

    // 2. Atomically claim due pending rows
    let claimQuery = supabase
        .from('daraz_return_alert_queue')
        .update({ alert_status: 'sending', updated_at: nowIso })
        .eq('alert_status', 'pending')

    if (!opts?.forceAllPending) {
        claimQuery = claimQuery.lte('send_after', nowIso)
    }

    const { data: claimedRows, error: claimErr } = await claimQuery.select('*')

    if (claimErr) {
        console.warn('[ReturnAlert] Claim error:', claimErr.message)
        return { claimed: 0, sent: false, telegramMessageIds: [], skippedReason: claimErr.message }
    }

    const rows = (claimedRows || []) as QueuedReturnAlertRow[]
    if (rows.length === 0) {
        return { claimed: 0, sent: false, telegramMessageIds: [], skippedReason: 'No due return alerts' }
    }

    const rowIds = rows.map((r) => r.id)

    // 3. Load ERP Support Telegram bot settings (same config as AI Support / Loss Alerts / Purchase Price Alerts)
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
        await supabase
            .from('daraz_return_alert_queue')
            .update({
                alert_status: 'failed',
                last_error: 'Telegram Bot not enabled or no ERP Support group configured',
                updated_at: new Date().toISOString(),
            })
            .in('id', rowIds)
        return {
            claimed: rows.length,
            sent: false,
            telegramMessageIds: [],
            skippedReason: 'Telegram Bot not enabled or no ERP Support group configured',
        }
    }

    const messageText = formatReturnAlertTelegramMessage(rows)
    const sentMsgIds: string[] = []
    let lastError = ''

    for (const chatId of groupIds) {
        try {
            const controller = new AbortController()
            const timer = setTimeout(() => controller.abort(), 10_000)
            const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chat_id: chatId,
                    text: messageText,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                }),
                signal: controller.signal,
            })
            clearTimeout(timer)
            const json = await res.json().catch(() => ({ ok: false }))
            if (json?.ok && json?.result?.message_id) {
                sentMsgIds.push(String(json.result.message_id))
            } else {
                lastError = String(json?.description || `HTTP ${res.status}`)
                console.warn('[ReturnAlert] Telegram send failed:', lastError)
            }
        } catch (err: any) {
            lastError = String(err?.message || 'Telegram unreachable')
            console.warn('[ReturnAlert] Telegram request error:', lastError)
        }
    }

    const finishIso = new Date().toISOString()

    if (sentMsgIds.length > 0) {
        await supabase
            .from('daraz_return_alert_queue')
            .update({
                alert_status: 'sent',
                sent_at: finishIso,
                telegram_message_id: sentMsgIds.join(','),
                last_error: null,
                updated_at: finishIso,
            })
            .in('id', rowIds)

        console.log(`[ReturnAlert] ✅ Sent batched Telegram return alert for ${rows.length} order(s) (msg: ${sentMsgIds.join(',')})`)
        return { claimed: rows.length, sent: true, telegramMessageIds: sentMsgIds }
    }

    // Delivery failed — retry up to MAX_RETRIES on next cron tick
    for (const r of rows) {
        const nextRetry = (Number(r.retry_count) || 0) + 1
        const nextStatus = nextRetry >= MAX_RETRIES ? 'failed' : 'pending'
        const retryAt = new Date(Date.now() + 60_000).toISOString()
        await supabase
            .from('daraz_return_alert_queue')
            .update({
                alert_status: nextStatus,
                retry_count: nextRetry,
                send_after: nextStatus === 'pending' ? retryAt : r.send_after,
                last_error: lastError.slice(0, 300),
                updated_at: finishIso,
            })
            .eq('id', r.id)
    }

    return { claimed: rows.length, sent: false, telegramMessageIds: [], skippedReason: lastError }
}

/**
 * Waits for the batch countdown (~50s) inside a background callback (e.g. Next.js `after()`)
 * and then flushes due return alerts. Even if the serverless container exits early,
 * `/api/cron/process-delayed-messages` guarantees delivery on the next minute tick.
 */
export async function waitAndFlushReturnOrderAlerts(
    createSupabase: () => Promise<any>,
    waitMs: number
): Promise<void> {
    const safeWait = Math.min(Math.max(0, waitMs) + 500, 52_000)
    if (safeWait > 0) {
        await new Promise((resolve) => setTimeout(resolve, safeWait))
    }
    try {
        const sb = await createSupabase()
        await flushDueReturnOrderAlerts(sb)
    } catch (err: any) {
        console.warn('[ReturnAlert] Delayed flush error (cron will retry):', err?.message || err)
    }
}
