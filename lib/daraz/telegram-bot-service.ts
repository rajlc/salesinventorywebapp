import { randomBytes } from 'crypto'
import {
    executeSupportAction,
    handleSupportMessage,
    searchSupportProducts,
    type PendingSupportAction,
    type ProductSnapshot,
    type SupportChatMessage,
} from '@/lib/daraz/ai-support-service'

const TELEGRAM_SETTINGS_KEY = 'daraz_telegram_bot_settings'

export interface TelegramBotSettings {
    enabled: boolean
    bot_token: string
    bot_username: string
    allowed_chat_ids: string[] // Telegram user/chat numeric IDs as strings
    webhook_secret: string
    webhook_url: string
    connected_at?: string | null
}

const DEFAULT_TELEGRAM_SETTINGS: TelegramBotSettings = {
    enabled: false,
    bot_token: '',
    bot_username: '',
    allowed_chat_ids: [],
    webhook_secret: '',
    webhook_url: '',
    connected_at: null,
}

export async function getTelegramBotSettings(supabase: any): Promise<TelegramBotSettings> {
    const { data } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', TELEGRAM_SETTINGS_KEY)
        .maybeSingle()
    const v = (data?.value || {}) as Partial<TelegramBotSettings>
    return {
        enabled: Boolean(v.enabled),
        bot_token: typeof v.bot_token === 'string' ? v.bot_token.trim() : '',
        bot_username: typeof v.bot_username === 'string' ? v.bot_username.trim() : '',
        allowed_chat_ids: Array.isArray(v.allowed_chat_ids)
            ? v.allowed_chat_ids.map((x) => String(x).trim()).filter(Boolean)
            : [],
        webhook_secret: typeof v.webhook_secret === 'string' ? v.webhook_secret.trim() : '',
        webhook_url: typeof v.webhook_url === 'string' ? v.webhook_url.trim() : '',
        connected_at: v.connected_at || null,
    }
}

export async function callTelegramApi(botToken: string, method: string, payload: Record<string, any> = {}) {
    const url = `https://api.telegram.org/bot${botToken}/${method}`
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    })
    const json = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }))
    if (!json.ok) {
        throw new Error(json.description || `Telegram API ${method} failed`)
    }
    return json.result
}

export const TELEGRAM_SLASH_COMMANDS = [
    { command: 'checkproduct', description: 'Check product price, stock, profit & Daraz links' },
    { command: 'checkstock', description: 'Check ERP Stock Ledger & Daraz live stock' },
    { command: 'stockout', description: 'Mark a product out of stock (0) on Daraz' },
    { command: 'restock', description: 'Set Daraz stock quantity (e.g. /restock flask 50)' },
    { command: 'priceincrease', description: 'Recalculate 20% price after cost increase & push' },
    { command: 'deadstock', description: 'Show top unsold dead stock items' },
    { command: 'summary', description: 'Show latest AI Product Analysis summary' },
    { command: 'myid', description: 'Show your Telegram User ID for ERP authorization' },
    { command: 'help', description: 'Show commands & @ autocomplete tips' },
]

export async function configureAndSaveTelegramBot(
    supabase: any,
    input: {
        bot_token?: string
        allowed_chat_ids?: string | string[]
        enabled?: boolean
        origin?: string
    }
): Promise<TelegramBotSettings> {
    const prev = await getTelegramBotSettings(supabase)
    const token = (input.bot_token !== undefined && input.bot_token.trim() !== '' && !input.bot_token.includes('•••'))
        ? input.bot_token.trim()
        : prev.bot_token

    if (!token) throw new Error('Telegram Bot Token (from @BotFather) is required')

    const parsedIds = Array.isArray(input.allowed_chat_ids)
        ? input.allowed_chat_ids.map((s) => String(s).trim()).filter(Boolean)
        : typeof input.allowed_chat_ids === 'string'
            ? input.allowed_chat_ids
                  .split(/[\s,;]+/)
                  .map((s) => s.trim())
                  .filter(Boolean)
            : prev.allowed_chat_ids

    const secret = prev.webhook_secret || randomBytes(20).toString('hex')
    const baseUrl = (
        input.origin ||
        process.env.NEXT_PUBLIC_APP_URL ||
        'https://www.daraz.sajhacart.com.np'
    ).replace(/\/$/, '')
    const webhookUrl = `${baseUrl}/api/telegram/webhook`
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : true

    // 1. Verify token with Telegram getMe
    const me = await callTelegramApi(token, 'getMe')
    const botUsername = String(me?.username || '')

    // 2. Register slash commands menu
    await callTelegramApi(token, 'setMyCommands', {
        commands: TELEGRAM_SLASH_COMMANDS,
    })

    // 3. Register or remove webhook (Telegram requires HTTPS for webhooks; skip setWebhook on localhost with note)
    if (enabled && /^https:\/\//i.test(webhookUrl)) {
        await callTelegramApi(token, 'setWebhook', {
            url: webhookUrl,
            secret_token: secret,
            allowed_updates: ['message', 'callback_query', 'inline_query'],
            drop_pending_updates: false,
        })
    } else if (!enabled) {
        await callTelegramApi(token, 'deleteWebhook', { drop_pending_updates: false }).catch(() => {})
    }

    const next: TelegramBotSettings = {
        enabled,
        bot_token: token,
        bot_username: botUsername,
        allowed_chat_ids: parsedIds,
        webhook_secret: secret,
        webhook_url: webhookUrl,
        connected_at: new Date().toISOString(),
    }

    await supabase.from('app_settings').upsert(
        {
            key: TELEGRAM_SETTINGS_KEY,
            value: next,
            updated_at: next.connected_at,
        },
        { onConflict: 'key' }
    )
    return next
}

// ── HTML Helpers for Telegram ───────────────────────────────────────────────

function escHtml(s: any): string {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
}

function mdToTelegramHtml(text: string): string {
    let out = escHtml(text)
    out = out.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    out = out.replace(/`([^`]+)`/g, '<code>$1</code>')
    out = out.replace(/_([^_]+)_/g, '<i>$1</i>')
    return out
}

const QUICK_REPLY_KEYBOARD = {
    keyboard: [
        [{ text: '/checkproduct ' }, { text: '/checkstock ' }],
        [{ text: '/stockout ' }, { text: '/priceincrease ' }],
        [{ text: '/deadstock' }, { text: '/summary' }],
    ],
    resize_keyboard: true,
    is_persistent: true,
}

function formatSnapshotInlineKeyboard(snap: ProductSnapshot, botUsername?: string) {
    const rows: any[][] = [
        [
            { text: '⚠️ Stock Out (0)', callback_data: `act:so:${snap.product_id}` },
            { text: '📦 Restock 50', callback_data: `act:rs50:${snap.product_id}` },
        ],
        [
            { text: '📈 20% Price Push', callback_data: `act:pr:${snap.product_id}` },
            ...(botUsername
                ? [{ text: '🔍 Search Another (@)', switch_inline_query_current_chat: '' }]
                : []),
        ],
    ]
    const urlButtons = snap.slots
        .filter((s) => s.daraz_url)
        .slice(0, 4)
        .map((s) => ({ text: `🔗 ${s.store_name}`, url: s.daraz_url! }))
    if (urlButtons.length > 0) {
        rows.push(urlButtons.slice(0, 2))
        if (urlButtons.length > 2) rows.push(urlButtons.slice(2, 4))
    }
    return { inline_keyboard: rows }
}

function formatActionConfirmText(action: PendingSupportAction): string {
    const lines: string[] = []
    if (action.type === 'price_update') {
        lines.push(`💰 <b>Confirm Daraz Price Update</b>`)
        lines.push(`<b>${escHtml(action.product_name)}</b>`)
        if (action.new_cost) {
            lines.push(
                `Cost: Rs. ${action.current_cost ?? 0} → <b>Rs. ${action.new_cost}</b> | New Breakeven: Rs. ${action.new_breakeven ?? '-'}`
            )
        }
        for (const t of action.targets) {
            lines.push(
                `• <b>${escHtml(t.store_name)}</b> (<code>${escHtml(t.seller_sku)}</code>): Rs. ${t.current_price ?? '-'} → <b>Rs. ${t.new_price}</b>` +
                    (t.new_profit_rs != null ? ` (Profit: ${t.new_profit_rs >= 0 ? '+' : ''}Rs. ${t.new_profit_rs} / ${t.new_profit_pct}%)` : '')
            )
        }
    } else {
        const label = action.type === 'stock_out' ? '⚠️ Confirm Stock Out (0)' : '📦 Confirm Restock'
        lines.push(`<b>${label}</b>`)
        lines.push(`<b>${escHtml(action.product_name)}</b>`)
        for (const t of action.targets) {
            lines.push(
                `• <b>${escHtml(t.store_name)}</b> (<code>${escHtml(t.seller_sku)}</code>): Stock ${t.current_stock ?? '-'} → <b>${t.new_stock}</b>`
            )
        }
    }
    return lines.join('\n')
}

function formatActionInlineKeyboard(action: PendingSupportAction) {
    const rows: any[][] = []
    if (action.type === 'price_update' && action.new_cost && action.new_cost > 0) {
        rows.push([{ text: '✅ Update Daraz Price Only', callback_data: `cf:${action.id}:daraz` }])
        rows.push([{ text: '✅ Update ERP Cost + Daraz Price', callback_data: `cf:${action.id}:both` }])
    } else if (action.type === 'stock_out') {
        rows.push([{ text: '✅ Confirm Stock Out (0) on Daraz', callback_data: `cf:${action.id}:daraz` }])
    } else {
        rows.push([{ text: '✅ Confirm & Push to Daraz', callback_data: `cf:${action.id}:daraz` }])
    }
    rows.push([{ text: '❌ Cancel', callback_data: `cx:${action.id}` }])
    return { inline_keyboard: rows }
}

async function sendSupportReplyToTelegram(
    botToken: string,
    botUsername: string,
    chatId: string | number,
    res: SupportChatMessage,
    isGroup = false
) {
    if (res.pending_action) {
        const html = formatActionConfirmText(res.pending_action)
        await callTelegramApi(botToken, 'sendMessage', {
            chat_id: chatId,
            text: html,
            parse_mode: 'HTML',
            reply_markup: formatActionInlineKeyboard(res.pending_action),
        })
        return
    }

    if (res.product_choices && res.product_choices.items.length > 0) {
        const cmdCode =
            res.product_choices.command === '/stockout'
                ? 'so'
                : res.product_choices.command === '/restock'
                    ? 'rs'
                    : res.product_choices.command === '/priceincrease'
                        ? 'pr'
                        : res.product_choices.command === '/checkstock'
                            ? 'cs'
                            : 'cp'
        const extra = (res.product_choices.extra_arg || '').slice(0, 12)
        const buttons = res.product_choices.items.slice(0, 6).map((item) => [
            {
                text: `${item.product_name.slice(0, 48)}${item.skus[0]?.live_price ? ` (Rs.${item.skus[0].live_price})` : ''}`,
                callback_data: `pk:${cmdCode}:${item.product_id}${extra ? `:${extra}` : ''}`.slice(0, 64),
            },
        ])
        await callTelegramApi(botToken, 'sendMessage', {
            chat_id: chatId,
            text: mdToTelegramHtml(res.text),
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: buttons },
        })
        return
    }

    if (res.product_snapshot) {
        await callTelegramApi(botToken, 'sendMessage', {
            chat_id: chatId,
            text: mdToTelegramHtml(res.text),
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: formatSnapshotInlineKeyboard(res.product_snapshot, botUsername),
        })
        return
    }

    await callTelegramApi(botToken, 'sendMessage', {
        chat_id: chatId,
        text: mdToTelegramHtml(res.text),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(isGroup ? {} : { reply_markup: QUICK_REPLY_KEYBOARD }),
    })
}

// ── Main Telegram Update Processor ──────────────────────────────────────────

export async function processTelegramUpdate(supabase: any, update: any, settings: TelegramBotSettings) {
    const token = settings.bot_token
    if (!token || !settings.enabled) return

    const isAllowed = (id?: string | number | null): boolean => {
        if (!id) return false
        if (settings.allowed_chat_ids.length === 0) return false
        return settings.allowed_chat_ids.includes(String(id))
    }

    // 1. LIVE INLINE AUTOCOMPLETE: "@YourBotName p" -> "@YourBotName pa"
    if (update.inline_query) {
        const iq = update.inline_query
        const fromId = iq.from?.id
        if (!isAllowed(fromId)) {
            await callTelegramApi(token, 'answerInlineQuery', {
                inline_query_id: iq.id,
                results: [],
                cache_time: 5,
            }).catch(() => {})
            return
        }

        const query = String(iq.query || '').trim()
        const hits = await searchSupportProducts(supabase, query, 15)
        const results = hits.map((h) => {
            const first = h.skus[0]
            const desc = h.skus.length > 0
                ? h.skus
                      .slice(0, 2)
                      .map((s) => `${s.store_name}: ${s.live_price ? `Rs.${s.live_price}` : '-'} (Qty:${s.live_stock ?? '-'})`)
                      .join(' · ')
                : 'No Daraz SKU linked'
            return {
                type: 'article',
                id: h.product_id,
                title: h.product_name.slice(0, 100),
                description: desc.slice(0, 140),
                ...(h.image_url && /^https?:\/\//i.test(h.image_url) ? { thumbnail_url: h.image_url } : {}),
                input_message_content: {
                    message_text: `/checkproduct ${h.product_name.slice(0, 60)} #${h.product_id}`,
                },
                reply_markup: first?.daraz_url
                    ? {
                          inline_keyboard: [[{ text: '🔗 Open on Daraz', url: first.daraz_url }]],
                      }
                    : undefined,
            }
        })

        await callTelegramApi(token, 'answerInlineQuery', {
            inline_query_id: iq.id,
            results,
            cache_time: 10,
            is_personal: true,
        })
        return
    }

    // 2. INLINE BUTTON CALLBACKS (Confirm / Cancel / Quick Actions / Product Picker)
    if (update.callback_query) {
        const cq = update.callback_query
        const chatId = cq.message?.chat?.id || cq.from?.id
        const fromId = cq.from?.id
        const data = String(cq.data || '')

        if (!isAllowed(fromId) && !isAllowed(chatId)) {
            await callTelegramApi(token, 'answerCallbackQuery', {
                callback_query_id: cq.id,
                text: 'Unauthorized Telegram user.',
                show_alert: true,
            }).catch(() => {})
            return
        }

        await callTelegramApi(token, 'answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {})
        const actorName = [cq.from?.first_name, cq.from?.last_name].filter(Boolean).join(' ') || cq.from?.username || 'Telegram User'

        // Confirm action: cf:<actionId>:daraz | cf:<actionId>:both
        if (data.startsWith('cf:')) {
            const [, actionId, mode] = data.split(':')
            try {
                const exec = await executeSupportAction(supabase, actionId, {
                    actorId: `telegram:${fromId}`,
                    actorName: `${actorName} (Telegram)`,
                    source: 'api',
                    updateErpCost: mode === 'both',
                })
                const lines = [
                    `✅ <b>${exec.action.type === 'stock_out' ? 'Stock Out' : exec.action.type === 'restock' ? 'Restock' : 'Price Update'} Complete</b>`,
                    `<b>${escHtml(exec.action.product_name)}</b>`,
                ]
                if (exec.erp_cost_updated) {
                    lines.push(`🧾 ERP Purchase/Est. Cost updated to <b>Rs. ${exec.erp_cost_updated}</b>`)
                }
                const urlButtons: any[] = []
                for (const r of exec.results) {
                    if (r.success) {
                        lines.push(
                            `• ✅ <b>${escHtml(r.store_name)}</b> (<code>${escHtml(r.seller_sku)}</code>): ${escHtml(r.note || 'Verified Live on Daraz')}`
                        )
                    } else {
                        lines.push(
                            `• ❌ <b>${escHtml(r.store_name)}</b> (<code>${escHtml(r.seller_sku)}</code>): ${escHtml(r.error || 'Failed')}`
                        )
                    }
                    if (r.daraz_url) {
                        urlButtons.push({ text: `🔗 Verify ${r.store_name} on Daraz`, url: r.daraz_url })
                    }
                }
                await callTelegramApi(token, 'sendMessage', {
                    chat_id: chatId,
                    text: lines.join('\n'),
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    reply_markup: urlButtons.length > 0 ? { inline_keyboard: [urlButtons.slice(0, 2)] } : undefined,
                })
            } catch (err: any) {
                await callTelegramApi(token, 'sendMessage', {
                    chat_id: chatId,
                    text: `❌ Action failed: ${escHtml(err?.message || 'Unknown error')}`,
                    parse_mode: 'HTML',
                })
            }
            return
        }

        // Cancel action: cx:<actionId>
        if (data.startsWith('cx:')) {
            const actionId = data.slice(3)
            await executeSupportAction(supabase, actionId, {
                actorId: `telegram:${fromId}`,
                actorName: `${actorName} (Telegram)`,
                source: 'api',
                cancel: true,
            }).catch(() => {})
            await callTelegramApi(token, 'sendMessage', {
                chat_id: chatId,
                text: '❌ Cancelled — no changes were made on Daraz.',
            })
            return
        }

        const cqIsGroup = cq.message?.chat?.type === 'group' || cq.message?.chat?.type === 'supergroup'

        // Product card quick buttons: act:so:<pid> | act:rs50:<pid> | act:pr:<pid>
        if (data.startsWith('act:')) {
            const [, kind, pid] = data.split(':')
            const syntheticMsg =
                kind === 'so'
                    ? `/stockout #${pid}`
                    : kind === 'rs50'
                        ? `/restock 50 #${pid}`
                        : `/priceincrease #${pid}`
            const replyMsg = await handleSupportMessage(supabase, { message: syntheticMsg, productId: pid })
            await sendSupportReplyToTelegram(token, settings.bot_username, chatId, replyMsg, cqIsGroup)
            return
        }

        // Product picker selection: pk:<cmdCode>:<pid>[:extra]
        if (data.startsWith('pk:')) {
            const parts = data.split(':')
            const cmdCode = parts[1]
            const pid = parts[2]
            const extra = parts[3] || ''
            const cmdMap: Record<string, string> = {
                so: '/stockout',
                rs: '/restock',
                pr: '/priceincrease',
                cs: '/checkstock',
                cp: '/checkproduct',
            }
            const cmd = cmdMap[cmdCode] || '/checkproduct'
            const replyMsg = await handleSupportMessage(supabase, {
                message: `${cmd} ${extra} #${pid}`.trim(),
                productId: pid,
            })
            await sendSupportReplyToTelegram(token, settings.bot_username, chatId, replyMsg, cqIsGroup)
            return
        }
        return
    }

    // 3. STANDARD TEXT MESSAGE (Private DM or Team Group)
    const msg = update.message
    if (!msg || !msg.text) return
    const chatId = msg.chat?.id
    const fromId = msg.from?.id
    const chatType = String(msg.chat?.type || 'private')
    const isGroup = chatType === 'group' || chatType === 'supergroup'
    const rawText = String(msg.text || '').trim()
    const botUserLower = (settings.bot_username || '').toLowerCase()

    // Always allow /myid so admin & teammates can see both their User ID and Group Chat ID during setup!
    if (/^\/myid(?:@\S+)?\b/i.test(rawText)) {
        const lines = [`🪪 <b>Your User ID:</b> <code>${escHtml(fromId)}</code>`]
        if (isGroup) {
            lines.push(`👥 <b>This Group Chat ID:</b> <code>${escHtml(chatId)}</code>`)
            lines.push(
                `\nTip: Add each teammate's <b>User ID</b> in ERP so they can also use <code>@${escHtml(settings.bot_username || 'YourBot')}</code> live search, or add the <b>Group Chat ID</b> to authorize the whole group.`
            )
        } else {
            lines.push(
                `Paste this into <b>ERP → Daraz Analysis → AI Support → Telegram Bot Settings</b> to authorize yourself.`
            )
        }
        await callTelegramApi(token, 'sendMessage', {
            chat_id: chatId,
            text: lines.join('\n'),
            parse_mode: 'HTML',
        })
        return
    }

    // In team groups, stay silent on normal teammate conversation — only respond when directly addressed
    let text = rawText
    if (isGroup) {
        const startsWithSlash = rawText.startsWith('/')
        const mentionsBot = botUserLower ? rawText.toLowerCase().includes(`@${botUserLower}`) : false
        const isReplyToBot = Boolean(
            msg.reply_to_message?.from?.is_bot &&
                (!botUserLower || String(msg.reply_to_message?.from?.username || '').toLowerCase() === botUserLower)
        )
        const sentViaBot = Boolean(
            msg.via_bot && (!botUserLower || String(msg.via_bot?.username || '').toLowerCase() === botUserLower)
        )
        if (!startsWithSlash && !mentionsBot && !isReplyToBot && !sentViaBot) {
            return
        }
        if (mentionsBot && botUserLower) {
            text = rawText.replace(new RegExp(`@${botUserLower}\\b`, 'ig'), '').trim()
        }
    }

    if (!isAllowed(fromId) && !isAllowed(chatId)) {
        // In groups, only show unauthorized warning if someone explicitly invoked a slash command
        if (!isGroup || rawText.startsWith('/')) {
            await callTelegramApi(token, 'sendMessage', {
                chat_id: chatId,
                text: `🔒 Unauthorized.\nAsk the ERP admin to add User ID <code>${escHtml(fromId)}</code>${isGroup ? ` (or Group ID <code>${escHtml(chatId)}</code>)` : ''} in <b>Daraz Analysis → AI Support → Telegram Settings</b>.`,
                parse_mode: 'HTML',
            })
        }
        return
    }

    const replyMsg = await handleSupportMessage(supabase, { message: text })
    await sendSupportReplyToTelegram(token, settings.bot_username, chatId, replyMsg, isGroup)
}
