import crypto from 'crypto'
import axios from 'axios'
import { createAdminClient } from '@/lib/supabase/server'
import { enrichStoresWithSyncModes } from '@/lib/daraz/store-sync-config'
import { invalidateMemoryCachePrefix } from '@/lib/cache/memory-cache'
import {
    enqueueReturnOrderAlerts,
    flushDueReturnOrderAlerts,
    normalizeReturnAlertStatus,
    type EnqueueReturnAlertInput,
} from '@/lib/daraz/return-order-alert-service'

const LAST_SYNC_SETTING_KEY = 'daraz_customer_return_last_sync'

function signRequest(apiName: string, params: Record<string, any>, appSecret: string): string {
    const keys = Object.keys(params).sort()
    let str = apiName
    for (const k of keys) {
        str += k + params[k]
    }
    return crypto.createHmac('sha256', appSecret).update(str).digest('hex').toUpperCase()
}

function parseDarazTimestamp(raw?: unknown): string {
    if (!raw) return new Date().toISOString()
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        const ms = raw < 10_000_000_000 ? raw * 1000 : raw
        const d = new Date(ms)
        return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString()
    }
    const str = String(raw).trim()
    if (/^\d{10,13}$/.test(str)) {
        const n = Number(str)
        const d = new Date(n < 10_000_000_000 ? n * 1000 : n)
        return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString()
    }
    const d = new Date(str)
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString()
}

/**
 * Maps Daraz Reverse Order API `reverse_status` values to ERP status.
 * Returns null for pure pre-shipment cancellations (handled by normal order sync).
 */
export function mapReverseStatusToErp(
    reverseStatus?: string | null,
    requestType?: string | null
): 'Customer Return' | 'Customer Return Delivered' | null {
    const req = String(requestType || '').trim().toUpperCase()
    if (req === 'CANCEL' || req === 'CANCELLATION') return null

    const s = String(reverseStatus || '').trim().toUpperCase()
    if (!s) return 'Customer Return'

    // Pure cancellation or rejected/closed without return
    if (
        s.includes('CANCEL') ||
        s.includes('REJECT') ||
        s.includes('REFUSE') ||
        s === 'RETURN_CLOSED'
    ) {
        return null
    }

    // Return physically delivered back to seller
    if (
        s.includes('RETURN_DELIVERED') ||
        s.includes('RTM_DELIVERED') ||
        s.includes('SELLER_RECEIVE') ||
        s.includes('MERCHANT_RECEIVE') ||
        s === 'DELIVERED_TO_SELLER'
    ) {
        return 'Customer Return Delivered'
    }

    // Active / initiated / refunded customer return
    return 'Customer Return'
}

export interface StoreReturnSyncResult {
    storeId: string
    storeName: string
    mode: 'reverse_api' | 'orders_returned_fallback' | 'skipped' | 'error'
    fetched: number
    updated: number
    alertsQueued: number
    error?: string
}

export interface CustomerReturnSyncSummary {
    success: boolean
    daysBack: number
    silent: boolean
    totalFetched: number
    totalUpdated: number
    totalAlertsQueued: number
    stores: StoreReturnSyncResult[]
    elapsedMs: number
}

/**
 * Attempts Daraz's dedicated Reverse Order API (`/reverse/getreverseordersforseller`).
 * Returns `{ permitted: false }` when the Daraz App lacks Return & Refund permission,
 * allowing seamless fallback to `/orders/get?status=returned`.
 */
async function tryFetchViaReverseOrdersApi(opts: {
    apiUrl: string
    appKey: string
    appSecret: string
    accessToken: string
    sinceMs: number
    nowMs: number
}): Promise<{
    permitted: boolean
    records: Array<{
        orderId: string
        orderNumber: string
        targetStatus: 'Customer Return' | 'Customer Return Delivered'
        eventTimeIso: string
        price: number
        reason?: string
        rawStatus: string
    }>
}> {
    const apiPath = '/reverse/getreverseordersforseller'
    const records: Array<{
        orderId: string
        orderNumber: string
        targetStatus: 'Customer Return' | 'Customer Return Delivered'
        eventTimeIso: string
        price: number
        reason?: string
        rawStatus: string
    }> = []

    const maxPages = 5
    const pageSize = 50

    for (let pageNo = 1; pageNo <= maxPages; pageNo++) {
        const params: Record<string, any> = {
            app_key: opts.appKey,
            access_token: opts.accessToken,
            timestamp: String(Date.now()),
            sign_method: 'sha256',
            page_size: String(pageSize),
            page_no: String(pageNo),
            ReverseOrderLineModifiedTimeRangeStart: String(opts.sinceMs),
            ReverseOrderLineModifiedTimeRangeEnd: String(opts.nowMs),
        }
        params.sign = signRequest(apiPath, params, opts.appSecret)

        const res = await axios.get(`${opts.apiUrl}${apiPath}`, { params, timeout: 12_000 })
        const json = res.data || {}

        if (json.code === 'InsufficientPermission' || String(json.message || '').toLowerCase().includes('permission')) {
            return { permitted: false, records: [] }
        }

        if (json.code !== '0' && json.code !== 0) {
            throw new Error(`Reverse API error: ${json.message || json.msg || json.code}`)
        }

        const items = json.result?.items || json.data?.items || []
        for (const it of items) {
            const tradeOrderId = String(it.trade_order_id || '').trim()
            if (!tradeOrderId) continue
            const reqType = String(it.request_type || '')
            const lines = Array.isArray(it.reverse_order_lines)
                ? it.reverse_order_lines
                : Array.isArray(it.reverseOrderLineDTOList)
                    ? it.reverseOrderLineDTOList
                    : []

            // Fetch detail if lines weren't embedded in list item
            let line0 = lines[0] || null
            if (!line0 && it.reverse_order_id) {
                try {
                    const detailPath = '/order/reverse/return/detail/list'
                    const dp: Record<string, any> = {
                        app_key: opts.appKey,
                        access_token: opts.accessToken,
                        timestamp: String(Date.now()),
                        sign_method: 'sha256',
                        reverse_order_id: String(it.reverse_order_id),
                    }
                    dp.sign = signRequest(detailPath, dp, opts.appSecret)
                    const dRes = await axios.get(`${opts.apiUrl}${detailPath}`, { params: dp, timeout: 8_000 })
                    const dLines = dRes.data?.data?.reverseOrderLineDTOList || []
                    line0 = dLines[0] || null
                } catch {
                    // non-fatal
                }
            }

            const rawRevStatus = String(line0?.reverse_status || it.reverse_status || 'REQUEST_INITIATE')
            const targetStatus = mapReverseStatusToErp(rawRevStatus, reqType)
            if (!targetStatus) continue

            const eventTimeIso = parseDarazTimestamp(
                line0?.return_order_line_gmt_modified ||
                    line0?.return_order_line_gmt_create ||
                    it.gmt_modified ||
                    Date.now()
            )
            const refundAmt = Number(String(line0?.refund_amount || line0?.item_unit_price || '0').replace(/,/g, '')) || 0

            records.push({
                orderId: tradeOrderId,
                orderNumber: tradeOrderId,
                targetStatus,
                eventTimeIso,
                price: refundAmt,
                reason: line0?.reason_text ? String(line0.reason_text) : undefined,
                rawStatus: rawRevStatus,
            })
        }

        if (items.length < pageSize) break
    }

    return { permitted: true, records }
}

/**
 * Fetches buyer-returned orders using standard Order API (`GET /orders/get?status=returned&update_after=...`).
 * Works immediately on every Order-enabled Daraz App without requiring Reverse Order API approval.
 */
async function fetchViaOrdersReturnedApi(opts: {
    apiUrl: string
    appKey: string
    appSecret: string
    accessToken: string
    updateAfterIso: string
    maxOrders?: number
}): Promise<
    Array<{
        orderId: string
        orderNumber: string
        targetStatus: 'Customer Return'
        eventTimeIso: string
        price: number
        rawStatus: string
    }>
> {
    const apiPath = '/orders/get'
    const limit = 100
    const maxOrders = opts.maxOrders ?? 300
    let offset = 0
    const seen = new Set<string>()
    const records: Array<{
        orderId: string
        orderNumber: string
        targetStatus: 'Customer Return'
        eventTimeIso: string
        price: number
        rawStatus: string
    }> = []

    while (offset < maxOrders) {
        const params: Record<string, any> = {
            app_key: opts.appKey,
            access_token: opts.accessToken,
            timestamp: String(Date.now()),
            sign_method: 'sha256',
            status: 'returned',
            update_after: opts.updateAfterIso,
            sort_by: 'updated_at',
            sort_direction: 'DESC',
            limit: String(limit),
            offset: String(offset),
        }
        params.sign = signRequest(apiPath, params, opts.appSecret)

        const res = await axios.get(`${opts.apiUrl}${apiPath}`, { params, timeout: 15_000 })
        const json = res.data || {}
        if (json.code !== '0' && json.code !== 0) {
            throw new Error(`Orders API error: ${json.message || json.msg || json.code}`)
        }

        const batch = json.data?.orders || []
        for (const o of batch) {
            const oid = String(o.order_id || '').trim()
            const onum = String(o.order_number || oid).trim()
            if (!oid || seen.has(oid)) continue
            seen.add(oid)
            records.push({
                orderId: oid,
                orderNumber: onum,
                targetStatus: 'Customer Return',
                eventTimeIso: parseDarazTimestamp(o.updated_at || o.created_at),
                price: Number(String(o.price || '0').replace(/,/g, '')) || 0,
                rawStatus: 'returned',
            })
        }

        if (batch.length < limit) break
        offset += batch.length
    }

    return records
}

/**
 * Dual-mode Customer Return sync across all active Order-Sync stores:
 * 1. Tries `/reverse/getreverseordersforseller` (instant return requests + tracking + disputes)
 * 2. Gracefully falls back to `/orders/get?status=returned&update_after=...` when Reverse API
 *    permission is not yet enabled on the Daraz App.
 * 3. Updates matching orders in `daraz_orders` from `Delivered` -> `Customer Return`
 *    (NEVER downgrading orders already marked `Customer Return Delivered` by warehouse staff).
 * 4. Queues 1-minute batched ERP Support Telegram alerts for newly detected recent returns
 *    (unless `silent: true` for historical backfill).
 */
export async function syncDarazCustomerReturns(opts?: {
    daysBack?: number
    silent?: boolean
    storeId?: string
    flushNowIfDue?: boolean
}): Promise<CustomerReturnSyncSummary> {
    const startTime = Date.now()
    const daysBack = Math.min(Math.max(1, opts?.daysBack ?? 7), 90)
    const silent = Boolean(opts?.silent)

    const appKey = process.env.NEXT_PUBLIC_DARAZ_APP_KEY?.trim()
    const appSecret = process.env.DARAZ_APP_SECRET?.trim()
    const apiUrl = process.env.DARAZ_API_URL?.trim() || 'https://api.daraz.com.np/rest'

    if (!appKey || !appSecret) {
        return {
            success: false,
            daysBack,
            silent,
            totalFetched: 0,
            totalUpdated: 0,
            totalAlertsQueued: 0,
            stores: [],
            elapsedMs: Date.now() - startTime,
        }
    }

    const supabase = await createAdminClient()

    const [{ data: rawStores }, { data: tokens }] = await Promise.all([
        supabase.from('online_stores').select('id, seller_account, is_active').eq('is_active', true),
        supabase.from('daraz_api_tokens').select('store_id, access_token, app_type').eq('app_type', 'order'),
    ])

    const enrichedStores = await enrichStoresWithSyncModes((rawStores || []) as any[], supabase)
    const enabledStores = enrichedStores.filter((s: any) => {
        if (s.order_sync_enabled === false) return false
        if (opts?.storeId && s.id !== opts.storeId) return false
        return true
    })

    const tokenByStore = new Map<string, string>()
    for (const t of tokens || []) {
        if (t.store_id && t.access_token) tokenByStore.set(String(t.store_id), String(t.access_token))
    }

    const nowMs = Date.now()
    const sinceMs = nowMs - daysBack * 24 * 60 * 60 * 1000
    const updateAfterIso = new Date(sinceMs).toISOString()
    // Only send Telegram alerts for returns whose Daraz update timestamp is within the last 36 hours
    // (prevents backfills from ever spamming old returns to Telegram)
    const recentAlertCutoffMs = nowMs - 36 * 60 * 60 * 1000

    const storeResults: StoreReturnSyncResult[] = []
    const alertsToQueue: EnqueueReturnAlertInput[] = []
    let totalFetched = 0
    let totalUpdated = 0

    // Remember whether Reverse API returned InsufficientPermission on the first store so we don't waste calls
    let reverseApiPermitted: boolean | null = null

    for (const store of enabledStores) {
        const accessToken = tokenByStore.get(String(store.id))
        const storeName = String(store.seller_account || 'Daraz Store')

        if (!accessToken) {
            storeResults.push({
                storeId: store.id,
                storeName,
                mode: 'skipped',
                fetched: 0,
                updated: 0,
                alertsQueued: 0,
                error: 'No order access token',
            })
            continue
        }

        try {
            let mode: 'reverse_api' | 'orders_returned_fallback' = 'orders_returned_fallback'
            let records: Array<{
                orderId: string
                orderNumber: string
                targetStatus: 'Customer Return' | 'Customer Return Delivered'
                eventTimeIso: string
                price: number
                reason?: string
                rawStatus: string
            }> = []

            if (reverseApiPermitted !== false) {
                try {
                    const revRes = await tryFetchViaReverseOrdersApi({
                        apiUrl,
                        appKey,
                        appSecret,
                        accessToken,
                        sinceMs,
                        nowMs,
                    })
                    if (revRes.permitted) {
                        reverseApiPermitted = true
                        mode = 'reverse_api'
                        records = revRes.records
                    } else {
                        reverseApiPermitted = false
                    }
                } catch (revErr: any) {
                    console.warn(`[CustomerReturnSync] Reverse API fallback for ${storeName}:`, revErr?.message)
                }
            }

            if (mode !== 'reverse_api') {
                records = await fetchViaOrdersReturnedApi({
                    apiUrl,
                    appKey,
                    appSecret,
                    accessToken,
                    updateAfterIso,
                })
            }

            totalFetched += records.length

            if (records.length === 0) {
                storeResults.push({
                    storeId: store.id,
                    storeName,
                    mode,
                    fetched: 0,
                    updated: 0,
                    alertsQueued: 0,
                })
                continue
            }

            // Look up existing matching orders in daraz_orders in batch
            const orderIds = Array.from(new Set(records.map((r) => r.orderId)))
            const orderNumbers = Array.from(new Set(records.map((r) => r.orderNumber)))

            const [byIdRes, byNumRes] = await Promise.all([
                supabase
                    .from('daraz_orders')
                    .select('id, order_id, order_number, order_status, statuses, price, customer_return_at, customer_return_delivered_at')
                    .eq('store_id', store.id)
                    .in('order_id', orderIds),
                supabase
                    .from('daraz_orders')
                    .select('id, order_id, order_number, order_status, statuses, price, customer_return_at, customer_return_delivered_at')
                    .eq('store_id', store.id)
                    .in('order_number', orderNumbers),
            ])

            const existingMap = new Map<string, any>()
            for (const row of [...(byIdRes.data || []), ...(byNumRes.data || [])]) {
                if (row.order_id) existingMap.set(String(row.order_id), row)
                if (row.order_number) existingMap.set(String(row.order_number), row)
            }

            let storeUpdated = 0
            let storeAlerts = 0
            const nowIso = new Date().toISOString()

            for (const rec of records) {
                const existing = existingMap.get(rec.orderId) || existingMap.get(rec.orderNumber)
                if (!existing) continue

                const prevStatus = String(existing.order_status || '').trim()
                const prevLower = prevStatus.toLowerCase()

                // NEVER downgrade an order that staff already marked as 'Customer Return Delivered'
                if (prevLower === 'customer return delivered' && rec.targetStatus === 'Customer Return') {
                    continue
                }

                // Skip if already in the target return status with timestamp recorded
                const alreadyHasTarget =
                    prevLower === rec.targetStatus.toLowerCase() &&
                    ((rec.targetStatus === 'Customer Return' && Boolean(existing.customer_return_at)) ||
                        (rec.targetStatus === 'Customer Return Delivered' && Boolean(existing.customer_return_delivered_at)))

                if (alreadyHasTarget) continue

                const existingStatuses: string[] = Array.isArray(existing.statuses) ? existing.statuses : []
                const mergedStatuses = Array.from(new Set([...existingStatuses, rec.rawStatus]))

                const updatePayload: Record<string, any> = {
                    order_status: rec.targetStatus,
                    statuses: mergedStatuses,
                    daraz_updated_at: rec.eventTimeIso,
                    synced_at: nowIso,
                    updated_at: nowIso,
                }

                if (rec.targetStatus === 'Customer Return') {
                    updatePayload.customer_return_at = existing.customer_return_at || rec.eventTimeIso
                    updatePayload.customer_return_by_name = 'Daraz sync'
                } else if (rec.targetStatus === 'Customer Return Delivered') {
                    updatePayload.customer_return_delivered_at = existing.customer_return_delivered_at || rec.eventTimeIso
                    updatePayload.customer_return_delivered_by_name = 'Daraz sync'
                }

                const { error: updErr } = await supabase
                    .from('daraz_orders')
                    .update(updatePayload)
                    .eq('id', existing.id)

                if (updErr) {
                    console.warn(`[CustomerReturnSync] Failed updating order #${rec.orderNumber}:`, updErr.message)
                    continue
                }

                storeUpdated++
                totalUpdated++

                // Enqueue Telegram alert only if not silent AND transition is genuinely new & recent
                const prevNorm = normalizeReturnAlertStatus(prevStatus)
                const nextNorm = normalizeReturnAlertStatus(rec.targetStatus)
                const eventMs = new Date(rec.eventTimeIso).getTime()
                if (!silent && nextNorm && nextNorm !== prevNorm && eventMs >= recentAlertCutoffMs) {
                    alertsToQueue.push({
                        orderNumber: String(existing.order_number || rec.orderNumber),
                        orderId: String(existing.order_id || rec.orderId),
                        storeId: store.id,
                        sellerAccount: storeName,
                        orderStatus: nextNorm,
                        orderAmount: Number(existing.price) || rec.price || 0,
                    })
                    storeAlerts++
                }
            }

            storeResults.push({
                storeId: store.id,
                storeName,
                mode,
                fetched: records.length,
                updated: storeUpdated,
                alertsQueued: storeAlerts,
            })
        } catch (err: any) {
            storeResults.push({
                storeId: store.id,
                storeName,
                mode: 'error',
                fetched: 0,
                updated: 0,
                alertsQueued: 0,
                error: err?.message || 'Sync error',
            })
        }
    }

    if (totalUpdated > 0) {
        invalidateMemoryCachePrefix('daraz_orders:')
    }

    let totalAlertsQueued = 0
    if (alertsToQueue.length > 0) {
        const enqueueRes = await enqueueReturnOrderAlerts(supabase, alertsToQueue)
        totalAlertsQueued = enqueueRes.queued
        if (opts?.flushNowIfDue && enqueueRes.queued > 0 && enqueueRes.waitMs <= 1000) {
            await flushDueReturnOrderAlerts(supabase)
        }
    }

    // Record last sync timestamp so periodic cron throttling knows when it last ran
    try {
        await supabase.from('app_settings').upsert(
            {
                key: LAST_SYNC_SETTING_KEY,
                value: {
                    last_synced_at: new Date().toISOString(),
                    total_fetched: totalFetched,
                    total_updated: totalUpdated,
                    alerts_queued: totalAlertsQueued,
                },
                updated_at: new Date().toISOString(),
            },
            { onConflict: 'key' }
        )
    } catch {
        // non-fatal
    }

    return {
        success: true,
        daysBack,
        silent,
        totalFetched,
        totalUpdated,
        totalAlertsQueued,
        stores: storeResults,
        elapsedMs: Date.now() - startTime,
    }
}

/**
 * Throttled helper called from `/api/cron/process-delayed-messages` so Customer Returns
 * sync automatically every ~15 minutes with zero extra cron-job.org setup needed.
 */
export async function maybeRunScheduledCustomerReturnSync(
    supabase: any,
    minIntervalMinutes: number = 15
): Promise<{ ran: boolean; summary?: CustomerReturnSyncSummary }> {
    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', LAST_SYNC_SETTING_KEY)
            .maybeSingle()

        const lastIso = data?.value?.last_synced_at
        if (lastIso) {
            const elapsedMs = Date.now() - new Date(lastIso).getTime()
            if (Number.isFinite(elapsedMs) && elapsedMs < minIntervalMinutes * 60 * 1000) {
                return { ran: false }
            }
        }

        const summary = await syncDarazCustomerReturns({ daysBack: 14, silent: false })
        return { ran: true, summary }
    } catch (err: any) {
        console.warn('[CustomerReturnSync] Scheduled run warning:', err?.message)
        return { ran: false }
    }
}
