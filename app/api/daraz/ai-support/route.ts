import { randomBytes } from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getRequestListingScope } from '@/lib/daraz/listing-access'
import {
    buildPriceAction,
    buildStockAction,
    executeSupportAction,
    getProductSnapshot,
    getSupportHistory,
    handleSupportMessage,
    saveSupportHistory,
    searchSupportProducts,
    SUPPORT_COMMANDS,
    type SupportChatMessage,
} from '@/lib/daraz/ai-support-service'
import {
    findLossOrderAlert,
    getLossOrderAlertsState,
    resolveLossOrderAlert,
    runLossOrderMonitor,
} from '@/lib/daraz/loss-order-monitor-service'
import { getTelegramBotSettings } from '@/lib/daraz/telegram-bot-service'
import { withMemoryCache, invalidateMemoryCachePrefix } from '@/lib/cache/memory-cache'

export const maxDuration = 120

async function getActorName(supabase: any, userId: string): Promise<string> {
    try {
        const { data } = await supabase
            .from('user_profiles')
            .select('full_name, email')
            .eq('id', userId)
            .maybeSingle()
        if (data?.full_name) return String(data.full_name)
        if (data?.email) return String(data.email)
    } catch {
        // ignore
    }
    return 'ERP Staff'
}

// GET /api/daraz/ai-support?q=<search>  (live @ autocomplete)
// GET /api/daraz/ai-support             (load history + commands + telegram status)
export async function GET(req: NextRequest) {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) {
            return NextResponse.json({ success: false, error: 'Not authenticated' }, { status: 401 })
        }
        const supabase = await createAdminClient()
        const q = req.nextUrl.searchParams.get('q')

        if (q !== null) {
            const products = await searchSupportProducts(supabase, q, 12)
            return NextResponse.json({ success: true, products })
        }

        const userId = scope.userId
        const payload = await withMemoryCache(`ai_support:init:${userId}`, 5_000, async () => {
            const [history, tg, lossState] = await Promise.all([
                getSupportHistory(supabase, userId),
                getTelegramBotSettings(supabase),
                getLossOrderAlertsState(supabase),
            ])

            return {
                messages: history,
                commands: SUPPORT_COMMANDS,
                loss_alerts: {
                    last_checked_at: lossState.last_checked_at,
                    alerts: lossState.alerts.slice(0, 50),
                },
                telegram: {
                    enabled: tg.enabled,
                    connected: Boolean(tg.bot_token && tg.bot_username),
                    bot_username: tg.bot_username,
                    allowed_chat_ids: tg.allowed_chat_ids,
                    webhook_url: tg.webhook_url,
                    connected_at: tg.connected_at,
                    supports_inline_queries: Boolean(tg.supports_inline_queries),
                    masked_token: tg.bot_token
                        ? `${tg.bot_token.slice(0, 6)}•••${tg.bot_token.slice(-4)}`
                        : '',
                },
            }
        })

        return NextResponse.json({
            success: true,
            data: payload,
        })
    } catch (err: any) {
        console.error('[API GET /api/daraz/ai-support] Error:', err)
        return NextResponse.json({ success: false, error: err?.message || 'Failed to load AI Support' }, { status: 500 })
    }
}

// POST /api/daraz/ai-support
// { action: 'chat', message, productId? }
// { action: 'confirm', actionId, updateErpCost?, selectedStoreIds?, overrides? }
// { action: 'cancel', actionId }
// { action: 'clear' }
export async function POST(req: NextRequest) {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) {
            return NextResponse.json({ success: false, error: 'Not authenticated' }, { status: 401 })
        }

        const body = await req.json().catch(() => ({}))
        const supabase = await createAdminClient()
        invalidateMemoryCachePrefix(`ai_support:init:${scope.userId}`)

        if (body.action === 'clear') {
            await saveSupportHistory(supabase, scope.userId, [])
            return NextResponse.json({ success: true, messages: [] })
        }

        if (body.action === 'check_loss_orders') {
            const monitor = await runLossOrderMonitor(supabase, {
                sendTelegram: Boolean(body.sendTelegram),
                forceResend: Boolean(body.forceResend),
            })
            const lossState = await getLossOrderAlertsState(supabase)
            return NextResponse.json({
                success: true,
                data: {
                    monitor,
                    loss_alerts: {
                        last_checked_at: lossState.last_checked_at,
                        alerts: lossState.alerts.slice(0, 50),
                    },
                },
            })
        }

        if (body.action === 'loss_alert_action') {
            if (!scope.canEdit) {
                return NextResponse.json({ success: false, error: 'You have view-only permission' }, { status: 403 })
            }
            const orderId = String(body.orderId || '').trim()
            const kind = String(body.kind || '').trim()
            if (!orderId || !['skip', 'stock_out', 'increase_price'].includes(kind)) {
                return NextResponse.json({ success: false, error: 'Invalid loss alert action' }, { status: 400 })
            }
            const alert = await findLossOrderAlert(supabase, orderId)
            if (!alert) {
                return NextResponse.json({ success: false, error: 'Loss alert not found' }, { status: 404 })
            }
            const actorName = await getActorName(supabase, scope.userId)
            if (kind === 'skip') {
                await resolveLossOrderAlert(supabase, alert.order_id, {
                    status: 'skipped',
                    actorName,
                    note: 'Skipped from AI Support UI',
                })
                const lossState = await getLossOrderAlertsState(supabase)
                return NextResponse.json({
                    success: true,
                    data: {
                        loss_alerts: {
                            last_checked_at: lossState.last_checked_at,
                            alerts: lossState.alerts.slice(0, 50),
                        },
                    },
                })
            }

            if (!alert.primary_product_id) {
                return NextResponse.json(
                    { success: false, error: 'This loss order item is not linked to an ERP inventory product yet.' },
                    { status: 422 }
                )
            }
            const snap = await getProductSnapshot(supabase, alert.primary_product_id, { includeLedgerAndSales: false })
            if (!snap || snap.slots.filter((s) => s.store_id).length === 0) {
                return NextResponse.json(
                    { success: false, error: 'No active Daraz store SKU linked for this product.' },
                    { status: 422 }
                )
            }

            // Loss Alert actions are strictly scoped to ONLY that loss order's exact SKU & Seller Account!
            const pendingAction =
                kind === 'stock_out'
                    ? await buildStockAction(supabase, snap, 0, alert.seller_account, alert.order_id, alert.primary_seller_sku)
                    : await buildPriceAction(supabase, snap, {
                          storeFilter: alert.seller_account,
                          skuFilter: alert.primary_seller_sku,
                          lossAlertId: alert.order_id,
                      })

            const absLoss = Math.abs(alert.profit_amount).toFixed(2).replace(/\.00$/, '')
            const history = await getSupportHistory(supabase, scope.userId)
            const replyMsg: SupportChatMessage = {
                id: randomBytes(6).toString('hex'),
                role: 'assistant',
                created_at: new Date().toISOString(),
                text:
                    kind === 'stock_out'
                        ? `⚠️ Loss Order **#${alert.order_number}** (-Rs. ${absLoss}): Ready to mark **${snap.product_name}** as **Out of Stock (0)** on Daraz. Review and tap **Confirm** below:`
                        : `📈 Loss Order **#${alert.order_number}** (-Rs. ${absLoss}): Ready to push 20% target price for **${snap.product_name}** on Daraz. Review/edit and tap **Confirm** below:`,
                pending_action: pendingAction,
            }
            const finalHistory = [...history, replyMsg]
            await saveSupportHistory(supabase, scope.userId, finalHistory)
            return NextResponse.json({
                success: true,
                data: {
                    reply: replyMsg,
                    messages: finalHistory.slice(-60),
                },
            })
        }

        if (body.action === 'confirm' || body.action === 'cancel') {
            if (!scope.canEdit) {
                return NextResponse.json({ success: false, error: 'You have view-only permission' }, { status: 403 })
            }
            const actionId = String(body.actionId || '').trim()
            if (!actionId) {
                return NextResponse.json({ success: false, error: 'actionId is required' }, { status: 400 })
            }

            const actorName = await getActorName(supabase, scope.userId)
            const exec = await executeSupportAction(supabase, actionId, {
                actorId: scope.userId,
                actorName,
                source: 'erp_ui',
                cancel: body.action === 'cancel',
                updateErpCost: Boolean(body.updateErpCost),
                selectedStoreIds: Array.isArray(body.selectedStoreIds) ? body.selectedStoreIds : undefined,
                overrides: body.overrides && typeof body.overrides === 'object' ? body.overrides : undefined,
            })

            const history = await getSupportHistory(supabase, scope.userId)
            const updatedHistory = history.map((m) =>
                m.pending_action?.id === actionId ? { ...m, pending_action: exec.action } : m
            )

            const replyMsg: SupportChatMessage = {
                id: randomBytes(6).toString('hex'),
                role: 'assistant',
                created_at: new Date().toISOString(),
                text:
                    body.action === 'cancel'
                        ? `Cancelled action for **${exec.action.product_name}** — no changes were made on Daraz.`
                        : `Action completed for **${exec.action.product_name}** — live Daraz verification results below:`,
                verification:
                    body.action === 'cancel'
                        ? null
                        : {
                              action_id: exec.action.id,
                              type: exec.action.type,
                              product_name: exec.action.product_name,
                              erp_cost_updated: exec.erp_cost_updated,
                              results: exec.results,
                          },
            }

            const finalHistory = [...updatedHistory, replyMsg]
            await saveSupportHistory(supabase, scope.userId, finalHistory)
            const lossState = await getLossOrderAlertsState(supabase)

            return NextResponse.json({
                success: true,
                data: {
                    action: exec.action,
                    reply: replyMsg,
                    messages: finalHistory.slice(-60),
                    loss_alerts: {
                        last_checked_at: lossState.last_checked_at,
                        alerts: lossState.alerts.slice(0, 50),
                    },
                },
            })
        }

        // Default: 'chat'
        const messageText = String(body.message || '').trim()
        if (!messageText) {
            return NextResponse.json({ success: false, error: 'message is required' }, { status: 400 })
        }

        const history = await getSupportHistory(supabase, scope.userId)
        const userMsg: SupportChatMessage = {
            id: randomBytes(6).toString('hex'),
            role: 'user',
            text: messageText,
            created_at: new Date().toISOString(),
        }

        const assistantMsg = await handleSupportMessage(supabase, {
            message: messageText,
            productId: typeof body.productId === 'string' ? body.productId : null,
            recentMessages: history.slice(-6).map((m) => ({ role: m.role, text: m.text })),
        })

        const nextHistory = [...history, userMsg, assistantMsg]
        await saveSupportHistory(supabase, scope.userId, nextHistory)

        return NextResponse.json({
            success: true,
            data: {
                user_message: userMsg,
                reply: assistantMsg,
                messages: nextHistory.slice(-60),
            },
        })
    } catch (err: any) {
        console.error('[API POST /api/daraz/ai-support] Error:', err)
        return NextResponse.json({ success: false, error: err?.message || 'AI Support error' }, { status: 500 })
    }
}
