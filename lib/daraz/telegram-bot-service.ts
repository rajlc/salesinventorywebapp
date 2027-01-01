import { randomBytes } from 'crypto'
import {
    buildPriceAction,
    buildStockAction,
    executeSupportAction,
    getPendingAction,
    getProductSnapshot,
    getTargetKey,
    handleSupportMessage,
    searchSupportProducts,
    togglePendingActionTarget,
    type PendingSupportAction,
    type ProductSnapshot,
    type SupportChatMessage,
} from '@/lib/daraz/ai-support-service'
import {
    findLossOrderAlert,
    formatLossOrderTelegramText,
    resolveLossOrderAlert,
} from '@/lib/daraz/loss-order-monitor-service'
import {
    findPurchasePriceAlert,
    formatPurchasePriceAlertTelegramText,
    resolvePurchasePriceAlert,
} from '@/lib/daraz/purchase-price-alert-service'
import {
    appendTelegramCommandAudit,
    markTelegramUpdateAckedInternal,
    recordAndDedupeTelegramUpdate,
} from '@/lib/daraz/telegram-updates-store'

const TELEGRAM_SETTINGS_KEY = 'daraz_telegram_bot_settings'
const TELEGRAM_COMMANDS_VERSION = 3

export interface TelegramBotSettings {
    enabled: boolean
    bot_token: string
    bot_username: string
    allowed_chat_ids: string[] // Negative IDs = authorized ERP Support group(s); Positive IDs = allowlisted staff User IDs
    webhook_secret: string
    webhook_url: string
    connected_at?: string | null
    commands_version?: number
    supports_inline_queries?: boolean
    // Optional fast path: default OFF until Devid explicitly enables it.
    // When true AND sender === fast_path_admin_id AND exact 1 match, write actions execute without Confirm tap.
    fast_path_enabled?: boolean
    fast_path_admin_id?: string | null
}

const DEFAULT_TELEGRAM_SETTINGS: TelegramBotSettings = {
    enabled: false,
    bot_token: '',
    bot_username: '',
    allowed_chat_ids: [],
    webhook_secret: '',
    webhook_url: '',
    connected_at: null,
    commands_version: 0,
    supports_inline_queries: false,
    fast_path_enabled: false,
    fast_path_admin_id: null,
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
        commands_version: typeof v.commands_version === 'number' ? v.commands_version : 0,
        supports_inline_queries: Boolean(v.supports_inline_queries),
        fast_path_enabled: Boolean(v.fast_path_enabled),
        fast_path_admin_id: typeof v.fast_path_admin_id === 'string' && v.fast_path_admin_id.trim() ? v.fast_path_admin_id.trim() : null,
    }
}

export async function callTelegramApi(botToken: string, method: string, payload: Record<string, any> = {}) {
    const url = `https://api.telegram.org/bot${botToken}/${method}`
    let res: Response
    try {
        res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        })
    } catch (err: any) {
        const msg = err?.message || 'Network error'
        throw new Error(
            `Could not reach api.telegram.org (${msg}). If you are testing on localhost in Nepal where Telegram is ISP-blocked, click Save & Connect from your live site (https://www.daraz.sajhacart.com.np) or enable VPN.`
        )
    }
    const json = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }))
    if (!json.ok) {
        throw new Error(json.description || `Telegram API ${method} failed`)
    }
    return json.result
}

export const TELEGRAM_SLASH_COMMANDS = [
    { command: 'menu', description: 'Open grouped menu (Inventory, Stock, Pricing, Reports)' },
    { command: 'lossorders', description: 'Check Pending/Packed/RTS orders in loss (< Rs. 0)' },
    { command: 'stockout', description: 'Mark a product out of stock (0) on Daraz' },
    { command: 'stockin', description: 'Stock In / Restock a product on Daraz' },
    { command: 'checkproduct', description: 'Check product price, stock, profit & Daraz links' },
    { command: 'checkstock', description: 'Check ERP Stock Ledger & Daraz live stock' },
    { command: 'priceincrease', description: 'Recalculate 20% price after cost increase & push' },
    { command: 'setprice', description: 'Set a custom selling price on Daraz' },
    { command: 'lowstock', description: 'Show Out of Stock & Low Stock alerts' },
    { command: 'variance', description: 'Show >5% Price Variance & Loss alerts' },
    { command: 'deadstock', description: 'Show top unsold dead stock items' },
    { command: 'summary', description: 'Show latest AI Product Analysis summary' },
    { command: 'myid', description: 'Show your Telegram User ID & Group Chat ID' },
    { command: 'help', description: 'Show commands & live @ search tips' },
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
        ? input.allowed_chat_ids.map((s) => String(s).replace(/\s+/g, '').trim()).filter((s) => /^-?\d+$/.test(s))
        : typeof input.allowed_chat_ids === 'string'
            ? input.allowed_chat_ids
                .replace(/-\s+(\d+)/g, '-$1')
                .split(/[\s,;]+/)
                .map((s) => s.trim())
                .filter((s) => /^-?\d+$/.test(s))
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
        await callTelegramApi(token, 'deleteWebhook', { drop_pending_updates: false }).catch(() => { })
    }

    const next: TelegramBotSettings = {
        enabled,
        bot_token: token,
        bot_username: botUsername,
        allowed_chat_ids: parsedIds,
        webhook_secret: secret,
        webhook_url: webhookUrl,
        connected_at: new Date().toISOString(),
        commands_version: TELEGRAM_COMMANDS_VERSION,
        supports_inline_queries: Boolean(me?.supports_inline_queries),
        fast_path_enabled: Boolean(prev.fast_path_enabled),
        fast_path_admin_id: prev.fast_path_admin_id || null,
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
    return out
}

async function sendTelegramSafe(botToken: string, payload: Record<string, any>) {
    try {
        return await callTelegramApi(botToken, 'sendMessage', payload)
    } catch (err: any) {
        // If Telegram ever rejects HTML entities, fall back cleanly to plain text so the user ALWAYS gets a reply
        if (payload.parse_mode && /parse entities/i.test(String(err?.message || ''))) {
            const plain = { ...payload }
            delete plain.parse_mode
            plain.text = String(payload.text || '').replace(/<[^>]+>/g, '')
            return callTelegramApi(botToken, 'sendMessage', plain)
        }
        throw err
    }
}

const AWAITING_CMD_KEY = 'daraz_telegram_awaiting_cmd'

async function setAwaitingCommand(supabase: any, chatId: string | number, fromId: string | number, cmd: string) {
    try {
        const { data } = await supabase.from('app_settings').select('value').eq('key', AWAITING_CMD_KEY).maybeSingle()
        const map: Record<string, { cmd: string; at: number }> =
            data?.value && typeof data.value === 'object' ? { ...data.value } : {}
        const now = Date.now()
        // Prune entries older than 5 minutes
        for (const [k, v] of Object.entries(map)) {
            if (!v || now - Number(v.at || 0) > 5 * 60 * 1000) delete map[k]
        }
        map[`${chatId}:${fromId}`] = { cmd, at: now }
        await supabase
            .from('app_settings')
            .upsert({ key: AWAITING_CMD_KEY, value: map, updated_at: new Date().toISOString() }, { onConflict: 'key' })
    } catch {
        // non-fatal
    }
}

async function consumeAwaitingCommand(
    supabase: any,
    chatId: string | number,
    fromId: string | number
): Promise<string | null> {
    try {
        const { data } = await supabase.from('app_settings').select('value').eq('key', AWAITING_CMD_KEY).maybeSingle()
        const map: Record<string, { cmd: string; at: number }> =
            data?.value && typeof data.value === 'object' ? { ...data.value } : {}
        const key = `${chatId}:${fromId}`
        const entry = map[key]
        if (!entry) return null
        delete map[key]
        await supabase
            .from('app_settings')
            .upsert({ key: AWAITING_CMD_KEY, value: map, updated_at: new Date().toISOString() }, { onConflict: 'key' })
        if (Date.now() - Number(entry.at || 0) > 5 * 60 * 1000) return null
        return entry.cmd
    } catch {
        return null
    }
}

const QUICK_REPLY_KEYBOARD = {
    keyboard: [
        [{ text: '/menu' }, { text: '/summary' }],
        [{ text: '/stockout' }, { text: '/stockin' }],
        [{ text: '/priceincrease' }, { text: '/deadstock' }],
    ],
    resize_keyboard: true,
    is_persistent: true,
}

// ── Grouped Category Menu (/menu) ───────────────────────────────────────────

type MenuGroupId = 'main' | 'inv' | 'stk' | 'prc' | 'rep'

function buildMenuPayload(group: MenuGroupId, botUsername?: string): { text: string; reply_markup: any } {
    const botTag = botUsername ? `@${escHtml(botUsername)}` : '@Bot'
    if (group === 'inv') {
        return {
            text: [
                '📦 <b>Inventory</b>',
                'Tap any action below — product actions auto-type live search in your message box:',
            ].join('\n'),
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: '🔍 Check Product', switch_inline_query_current_chat: 'check ' },
                        { text: '📋 Check Stock', switch_inline_query_current_chat: 'checkstock ' },
                    ],
                    [
                        { text: '💀 Dead Stock', callback_data: 'run:deadstock' },
                        { text: '📊 Inventory Summary', callback_data: 'run:summary' },
                    ],
                    [{ text: '⬅️ Back to Menu', callback_data: 'mn:main' }],
                ],
            },
        }
    }
    if (group === 'stk') {
        return {
            text: [
                '📊 <b>Stock Management</b>',
                'Tap an action to auto-type live product search & update Daraz stock with confirmation:',
            ].join('\n'),
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: '⚠️ Stock Out (0)', switch_inline_query_current_chat: 'stockout ' },
                        { text: '📥 Stock In / Restock', switch_inline_query_current_chat: 'stockin ' },
                    ],
                    [
                        { text: '📋 Check Stock', switch_inline_query_current_chat: 'checkstock ' },
                        { text: '🔴 Out & Low Stock', callback_data: 'run:lowstock' },
                    ],
                    [{ text: '⬅️ Back to Menu', callback_data: 'mn:main' }],
                ],
            },
        }
    }
    if (group === 'prc') {
        return {
            text: [
                '💰 <b>Pricing (20% Net Profit Engine)</b>',
                'Tap an action to pick a product live and recalculate or update Daraz price:',
            ].join('\n'),
            reply_markup: {
                inline_keyboard: [
                    [{ text: '📈 Price Increase (20% Calc)', switch_inline_query_current_chat: 'price ' }],
                    [{ text: '🏷️ Set Daraz Price', switch_inline_query_current_chat: 'setprice ' }],
                    [{ text: '📉 Price Variance & Loss Alerts', callback_data: 'run:variance' }],
                    [{ text: '⬅️ Back to Menu', callback_data: 'mn:main' }],
                ],
            },
        }
    }
    if (group === 'rep') {
        return {
            text: [
                '📈 <b>Reports & AI Insights</b>',
                '1-tap live summaries from Sales Entry & your latest AI Product Analysis report:',
            ].join('\n'),
            reply_markup: {
                inline_keyboard: [
                    [{ text: '🔴 Loss Orders (Sales Entry)', callback_data: 'run:lossorders' }],
                    [{ text: '🤖 Today\'s AI Summary', callback_data: 'run:summary' }],
                    [
                        { text: '⚠️ Out & Low Stock', callback_data: 'run:lowstock' },
                        { text: '📉 Price Variance', callback_data: 'run:variance' },
                    ],
                    [{ text: '💀 Dead Stock (Unsold 30–60d+)', callback_data: 'run:deadstock' }],
                    [{ text: '⬅️ Back to Menu', callback_data: 'mn:main' }],
                ],
            },
        }
    }
    return {
        text: [
            '🤖 <b>Daraz AI Support — Quick Menu</b>',
            'Choose a category below (Tip: <b>Pin</b> this message in your group for 1-tap access anytime!):',
            `<i>Product buttons auto-type <code>${botTag} &lt;action&gt; </code> so you can pick any product live.</i>`,
        ].join('\n'),
        reply_markup: {
            inline_keyboard: [
                [
                    { text: '📦 Inventory', callback_data: 'mn:inv' },
                    { text: '📊 Stock Management', callback_data: 'mn:stk' },
                ],
                [
                    { text: '💰 Pricing', callback_data: 'mn:prc' },
                    { text: '📈 Reports & AI', callback_data: 'mn:rep' },
                ],
                [{ text: '🔍 Quick Search Product (@)', switch_inline_query_current_chat: '' }],
            ],
        },
    }
}

// ── Plain-English Command Parser for ERP Support Group (no / or @bot needed) ─

export function parsePlainSupportCommand(rawInput: string): {
    normalizedCommand: string
    isWrite: boolean
    needsQtyPromptIfSingle?: boolean
    needsSellPricePromptIfSingle?: boolean
} | null {
    const clean = String(rawInput || '')
        .trim()
        .replace(/^`+|`+$/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    if (!clean) return null

    // Already a slash command? Determine write vs read cleanly
    if (clean.startsWith('/')) {
        const writeSlash = /^\/(?:stockout|stockin|restock|priceincrease|setprice|decreaseprice|pricedecrease)(?:@\S+)?(?:\s|$)/i.test(clean)
        return { normalizedCommand: clean, isWrite: writeSlash }
    }

    // 1. Loss orders / Reports / Menu (exact or short triggers)
    if (/^(?:check\s+)?(?:loss\s*orders?|loss\s*alerts?|orders?\s+in\s+loss)$/i.test(clean)) {
        return { normalizedCommand: '/lossorders', isWrite: false }
    }
    if (/^(?:check\s+)?(?:dead\s*stock)$/i.test(clean)) {
        return { normalizedCommand: '/deadstock', isWrite: false }
    }
    if (/^(?:check\s+)?(?:low\s*stock|out\s+of\s+stock\s+list)$/i.test(clean)) {
        return { normalizedCommand: '/lowstock', isWrite: false }
    }
    if (/^(?:check\s+)?(?:price\s*variance|variance)$/i.test(clean)) {
        return { normalizedCommand: '/variance', isWrite: false }
    }
    if (/^(?:ai\s+)?summary$/i.test(clean)) {
        return { normalizedCommand: '/summary', isWrite: false }
    }
    if (/^menu$/i.test(clean)) {
        return { normalizedCommand: '/menu', isWrite: false }
    }

    // 2. Stock Out: "stock out piano", "stock out of piano", "out of stock piano", "mark/make piano stock out", "piano stock out"
    let m = clean.match(/^(?:please\s+)?(?:mark\s+|make\s+)?(?:stock\s*out|out\s+of\s+stock)\s+(?:of\s+|for\s+)?(.+)$/i)
    if (m && m[1].trim()) {
        return { normalizedCommand: `/stockout ${m[1].trim()}`, isWrite: true }
    }
    m = clean.match(/^(?:please\s+)?(?:mark\s+|make\s+)?(.+?)\s+(?:as\s+)?(?:stock\s*out|out\s+of\s+stock)$/i)
    if (m && m[1].trim() && m[1].trim().length >= 2) {
        return { normalizedCommand: `/stockout ${m[1].trim()}`, isWrite: true }
    }

    // 3. Restock / Stock In: "restock X 20", "restock X", "stock in X 20", "set stock X to 20"
    m = clean.match(/^(?:please\s+)?(?:restock|stock\s*in|set\s+stock(?:\s+of)?)\s+(.+)$/i)
    if (m && m[1].trim()) {
        const rest = m[1].trim().replace(/\s+to\s+(\d+)\s*$/i, ' $1')
        const hasQty = /\s+\d+\s*$/.test(rest)
        return {
            normalizedCommand: `/restock ${rest}`,
            isWrite: true,
            needsQtyPromptIfSingle: !hasQty,
        }
    }

    // 4. Price updates (increase, decrease, reduce, lower, update, change, set):
    //    - "increase/decrease/reduce/lower/update/change/set price X to 920" -> /setprice X 920
    //    - "decrease/reduce/lower price X 920" -> /setprice X 920
    //    - "decrease/reduce/lower price X" (no number) -> /setprice X (prompts for new selling price!)
    //    - "increase price X cost 480" -> /priceincrease X 480
    //    - "increase price X" (no number) -> /priceincrease X
    m = clean.match(
        /^(?:please\s+)?(?:increase|decrease|reduce|lower|update|change|set)\s+price\s+(?:of\s+|for\s+)?(.+?)\s+to\s+(?:rs\.?|npr)?\s*(\d+(?:\.\d+)?)\s*$/i
    )
    if (m && m[1].trim()) {
        return { normalizedCommand: `/setprice ${m[1].trim()} ${m[2]}`, isWrite: true }
    }
    m = clean.match(
        /^(?:please\s+)?(?:set|decrease|reduce|lower)\s+price\s+(?:of\s+|for\s+)?(.+?)\s+(?:rs\.?|npr)?\s*(\d+(?:\.\d+)?)\s*$/i
    )
    if (m && m[1].trim()) {
        return { normalizedCommand: `/setprice ${m[1].trim()} ${m[2]}`, isWrite: true }
    }
    m = clean.match(
        /^(?:please\s+)?(?:decrease|reduce|lower)\s+price\s+(?:of\s+|for\s+)?(.+)$/i
    )
    if (m && m[1].trim()) {
        return {
            normalizedCommand: `/setprice ${m[1].trim()}`,
            isWrite: true,
            needsSellPricePromptIfSingle: true,
        }
    }
    m = clean.match(
        /^(?:please\s+)?(?:increase\s+price|price\s+increase|update\s+price)\s+(?:of\s+|for\s+)?(.+?)\s+(?:cost|purchase(?:\s+cost)?)\s*(?:to|=|:)?\s*(?:rs\.?|npr)?\s*(\d+(?:\.\d+)?)\s*$/i
    )
    if (m && m[1].trim()) {
        return { normalizedCommand: `/priceincrease ${m[1].trim()} ${m[2]}`, isWrite: true }
    }
    m = clean.match(/^(?:please\s+)?(?:increase\s+price|price\s+increase|update\s+price)\s+(?:of\s+|for\s+)?(.+)$/i)
    if (m && m[1].trim()) {
        return { normalizedCommand: `/priceincrease ${m[1].trim()}`, isWrite: true }
    }

    // 5. Check Stock / Check Product / Analysis Product
    m = clean.match(/^(?:please\s+)?(?:check\s+stock|stock\s+check)\s+(?:of\s+|for\s+)?(.+)$/i)
    if (m && m[1].trim()) {
        return { normalizedCommand: `/checkstock ${m[1].trim()}`, isWrite: false }
    }
    m = clean.match(
        /^(?:please\s+)?(?:check\s+product|product\s+info|product\s+check|find\s+product|analysis\s+product|analyze\s+product|analyse\s+product|analysis|analyze|analyse)\s+(?:of\s+|for\s+)?(.+)$/i
    )
    if (m && m[1].trim()) {
        return { normalizedCommand: `/checkproduct ${m[1].trim()}`, isWrite: false }
    }
    // Natural "check <product name / SKU>" (ignore generic casual phrases like "check this", "check it", "check now", "check please")
    m = clean.match(/^(?:please\s+)?check\s+(?:price\s+(?:of\s+)?|details?\s+(?:of\s+)?)?(.+)$/i)
    if (m && m[1].trim()) {
        const arg = m[1].trim()
        const casualIgnore = /^(?:this|it|that|now|please|pls|ok|once|again|here|there|later|done|me|him|her|them|bro|sir|dai)$/i
        if (arg.length >= 2 && !casualIgnore.test(arg)) {
            return { normalizedCommand: `/checkproduct ${arg}`, isWrite: false }
        }
    }

    return null
}

// ── Inline Query Prefix Parser (@BotName stockout fl / stockin fl 50 / price sc 480) ──

interface ParsedInlinePrefix {
    key: string
    cmd: string
    badge: string
    searchTerm: string
    trailingNum: number | null
    supportsNum: boolean
}

function parseInlineQueryPrefix(rawQuery: string): ParsedInlinePrefix {
    const trimmed = rawQuery.trim()
    const m = trimmed.match(/^([a-zA-Z_]+)(?:\s+([\s\S]*))?$/)
    const first = m ? m[1].toLowerCase() : ''
    const rest = m ? (m[2] || '').trim() : ''

    const prefixMap: Record<string, { key: string; cmd: string; badge: string; supportsNum: boolean }> = {
        stockout: { key: 'so', cmd: '/stockout', badge: '⚠️ Stock Out', supportsNum: false },
        so: { key: 'so', cmd: '/stockout', badge: '⚠️ Stock Out', supportsNum: false },
        stockin: { key: 'si', cmd: '/stockin', badge: '📥 Stock In', supportsNum: true },
        restock: { key: 'si', cmd: '/stockin', badge: '📥 Stock In', supportsNum: true },
        si: { key: 'si', cmd: '/stockin', badge: '📥 Stock In', supportsNum: true },
        checkstock: { key: 'cs', cmd: '/checkstock', badge: '📋 Check Stock', supportsNum: false },
        cs: { key: 'cs', cmd: '/checkstock', badge: '📋 Check Stock', supportsNum: false },
        price: { key: 'pi', cmd: '/priceincrease', badge: '📈 Price Increase', supportsNum: true },
        priceincrease: { key: 'pi', cmd: '/priceincrease', badge: '📈 Price Increase', supportsNum: true },
        pi: { key: 'pi', cmd: '/priceincrease', badge: '📈 Price Increase', supportsNum: true },
        setprice: { key: 'sp', cmd: '/setprice', badge: '🏷️ Set Price', supportsNum: true },
        sp: { key: 'sp', cmd: '/setprice', badge: '🏷️ Set Price', supportsNum: true },
        check: { key: 'cp', cmd: '/checkproduct', badge: '🔍 Check', supportsNum: false },
        checkproduct: { key: 'cp', cmd: '/checkproduct', badge: '🔍 Check', supportsNum: false },
        cp: { key: 'cp', cmd: '/checkproduct', badge: '🔍 Check', supportsNum: false },
    }

    const hit = prefixMap[first]
    if (!hit) {
        return {
            key: 'cp',
            cmd: '/checkproduct',
            badge: '',
            searchTerm: trimmed,
            trailingNum: null,
            supportsNum: false,
        }
    }

    let searchTerm = rest
    let trailingNum: number | null = null
    if (hit.supportsNum && rest) {
        const numMatch = rest.match(/\s+(\d+(?:\.\d+)?)\s*$/)
        if (numMatch) {
            trailingNum = Number(numMatch[1])
            searchTerm = rest.slice(0, numMatch.index).trim()
        }
    }

    return {
        ...hit,
        searchTerm,
        trailingNum,
    }
}

// ── Interactive Prompts for Stock In / Price Increase / Set Price ───────────

async function sendStockInQtyPrompt(
    supabase: any,
    botToken: string,
    chatId: string | number,
    fromId: string | number,
    productId: string
) {
    const snap = await getProductSnapshot(supabase, productId, { includeLedgerAndSales: false })
    if (!snap) {
        await sendTelegramSafe(botToken, { chat_id: chatId, text: '❌ Product not found in inventory.' })
        return
    }
    const activeSlots = snap.slots.filter((s) => s.store_id)
    if (activeSlots.length === 0) {
        await sendTelegramSafe(botToken, {
            chat_id: chatId,
            text: `<b>${escHtml(snap.product_name)}</b> has no active Daraz store SKU linked.`,
            parse_mode: 'HTML',
        })
        return
    }
    await setAwaitingCommand(supabase, chatId, fromId, `/restock #${productId}`)
    const slotLines = activeSlots.map(
        (s) => `• <b>${escHtml(s.store_name)}</b> (<code>${escHtml(s.seller_sku)}</code>): Current Stock <b>${s.live_stock ?? '-'}</b>`
    )
    await sendTelegramSafe(botToken, {
        chat_id: chatId,
        text: [
            `📥 <b>Stock In / Restock — ${escHtml(snap.product_name)}</b>`,
            ...slotLines,
            '',
            'Tap a quantity below, or <b>reply to this message</b> with a custom number (e.g. <code>35</code>):',
        ].join('\n'),
        parse_mode: 'HTML',
        reply_markup: {
            inline_keyboard: [
                [
                    { text: 'Set 10', callback_data: `sq:${productId}:10` },
                    { text: 'Set 25', callback_data: `sq:${productId}:25` },
                    { text: 'Set 50', callback_data: `sq:${productId}:50` },
                    { text: 'Set 100', callback_data: `sq:${productId}:100` },
                ],
                [
                    { text: '✏️ Type Custom Qty', callback_data: `ask:rs:${productId}` },
                    { text: '⚠️ Stock Out (0)', callback_data: `act:so:${productId}` },
                ],
            ],
        },
    })
}

async function sendPriceActionPrompt(
    supabase: any,
    botToken: string,
    chatId: string | number,
    fromId: string | number,
    productId: string,
    mode: 'cost' | 'sell'
) {
    const snap = await getProductSnapshot(supabase, productId, { includeLedgerAndSales: false })
    if (!snap) {
        await sendTelegramSafe(botToken, { chat_id: chatId, text: '❌ Product not found in inventory.' })
        return
    }
    const activeSlots = snap.slots.filter((s) => s.store_id)
    if (activeSlots.length === 0) {
        await sendTelegramSafe(botToken, {
            chat_id: chatId,
            text: `<b>${escHtml(snap.product_name)}</b> has no active Daraz store SKU linked.`,
            parse_mode: 'HTML',
        })
        return
    }
    await setAwaitingCommand(supabase, chatId, fromId, `${mode === 'sell' ? '/setprice' : '/priceincrease'} #${productId}`)
    const slotLines = activeSlots.map(
        (s) =>
            `• <b>${escHtml(s.store_name)}</b> (<code>${escHtml(s.seller_sku)}</code>): Live <b>${s.live_price ? `Rs. ${s.live_price}` : '-'}</b>` +
            (s.profit_rs != null ? ` (Profit: ${s.profit_rs >= 0 ? '+' : ''}Rs. ${s.profit_rs})` : '')
    )
    const rows: any[][] = []
    if (snap.regular_20_price > 0) {
        rows.push([{ text: `✅ Push Current 20% Price (Rs. ${snap.regular_20_price})`, callback_data: `act:pr:${productId}` }])
    }
    rows.push([
        { text: '✏️ Enter New Cost (Rs.)', callback_data: `ask:pi:${productId}` },
        { text: '🏷️ Enter Custom Daraz Price', callback_data: `ask:sp:${productId}` },
    ])

    await sendTelegramSafe(botToken, {
        chat_id: chatId,
        text: [
            `${mode === 'sell' ? '🏷️ <b>Set Daraz Price' : '📈 <b>Price Increase (20% Calc)'} — ${escHtml(snap.product_name)}</b>`,
            `Cost: <b>Rs. ${snap.purchasing_price}</b> (${escHtml(snap.purchasing_source)}) · Comm: <b>${snap.commission_percent}%</b> · Breakeven: <b>Rs. ${snap.breakeven_price}</b> · 20% Price: <b>Rs. ${snap.regular_20_price}</b>`,
            ...slotLines,
            '',
            mode === 'sell'
                ? '<b>Reply to this message</b> with the new Daraz selling price (e.g. <code>999</code>) or tap a button below:'
                : '<b>Reply to this message</b> with the new purchase cost (e.g. <code>480</code>) to auto-calculate 20% profit, or tap a button below:',
        ].join('\n'),
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: rows },
    })
}

function formatSnapshotInlineKeyboard(snap: ProductSnapshot, botUsername?: string) {
    const rows: any[][] = [
        [
            { text: '⚠️ Stock Out (0)', callback_data: `act:so:${snap.product_id}` },
            { text: '📥 Stock In...', callback_data: `act:si:${snap.product_id}` },
        ],
        [
            { text: '📈 Update Price...', callback_data: `act:pi:${snap.product_id}` },
            { text: '📋 Menu', callback_data: 'mn:new' },
        ],
    ]
    if (botUsername) {
        rows[1].push({ text: '🔍 Search (@)', switch_inline_query_current_chat: '' })
    }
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

function getSelectedTargetKeys(action: PendingSupportAction): string[] {
    const allKeys = action.targets.map((t) => getTargetKey(t))
    if (Array.isArray(action.selected_target_keys)) {
        return action.selected_target_keys.filter((k) => allKeys.includes(k))
    }
    return allKeys
}

function formatActionConfirmText(action: PendingSupportAction): string {
    const lines: string[] = []
    const selectedSet = new Set(getSelectedTargetKeys(action))
    const isMulti = action.targets.length > 1 && !action.locked_single_sku

    if (action.type === 'price_update') {
        lines.push(`💰 <b>Confirm Daraz Price Update</b>${action.locked_single_sku ? ' 🎯 <i>(Loss Order SKU Only)</i>' : ''}`)
        lines.push(`<b>${escHtml(action.product_name)}</b>`)
        if (action.new_cost) {
            lines.push(
                `Cost: Rs. ${action.current_cost ?? 0} → <b>Rs. ${action.new_cost}</b> | New Breakeven: Rs. ${action.new_breakeven ?? '-'}`
            )
        }
        for (const t of action.targets) {
            const check = isMulti ? (selectedSet.has(getTargetKey(t)) ? '☑️ ' : '⬜ ') : '• '
            lines.push(
                `${check}<b>${escHtml(t.store_name)}</b> (<code>${escHtml(t.seller_sku)}</code>): Rs. ${t.current_price ?? '-'} → <b>Rs. ${t.new_price}</b>` +
                (t.current_stock != null ? ` | Stock: ${t.current_stock}` : '') +
                (t.new_profit_rs != null ? ` (Profit: ${t.new_profit_rs >= 0 ? '+' : ''}Rs. ${t.new_profit_rs} / ${t.new_profit_pct}%)` : '')
            )
        }
    } else {
        const label = action.type === 'stock_out' ? '⚠️ Confirm Stock Out' : '📦 Confirm Restock'
        lines.push(`<b>${label}</b>${action.locked_single_sku ? ' 🎯 <i>(Loss Order SKU Only)</i>' : ''}`)
        lines.push(`<b>${escHtml(action.product_name)}</b>`)
        for (const t of action.targets) {
            const check = isMulti ? (selectedSet.has(getTargetKey(t)) ? '☑️ ' : '⬜ ') : '• '
            const reservedNote =
                action.type === 'stock_out' && (t.reserved_order_qty || 0) > 0
                    ? ` <i>(${t.reserved_order_qty} Pending/Packed reserved → Sellable = 0)</i>`
                    : action.type === 'stock_out'
                        ? ' <i>(Sellable = 0)</i>'
                        : ''
            lines.push(
                `${check}<b>${escHtml(t.store_name)}</b> (<code>${escHtml(t.seller_sku)}</code>): ${t.current_price ? `Rs. ${t.current_price} | ` : ''}Stock ${t.current_stock ?? '-'} → <b>${t.new_stock}</b>${reservedNote}`
            )
        }
    }

    if (isMulti) {
        lines.push(
            `\n<i>Tap any store button below to toggle ON/OFF (${selectedSet.size}/${action.targets.length} selected):</i>`
        )
    }
    return lines.join('\n')
}

function formatActionInlineKeyboard(action: PendingSupportAction) {
    const rows: any[][] = []
    const selectedSet = new Set(getSelectedTargetKeys(action))
    const isMulti = action.targets.length > 1 && !action.locked_single_sku

    // Interactive per-SKU / per-store toggles when a product has multiple seller accounts/SKUs!
    if (isMulti) {
        for (let i = 0; i < action.targets.length; i += 2) {
            const pair = action.targets.slice(i, i + 2).map((t, offset) => {
                const idx = i + offset
                const on = selectedSet.has(getTargetKey(t))
                const shortStore = t.store_name.slice(0, 18)
                const priceTag = t.current_price ? ` Rs.${t.current_price}` : ''
                return {
                    text: `${on ? '☑️' : '⬜'} ${shortStore}${priceTag}`.slice(0, 32),
                    callback_data: `tg:${action.id}:${idx}`,
                }
            })
            rows.push(pair)
        }
        if (selectedSet.size < action.targets.length) {
            rows.push([{ text: `✅ Select All (${action.targets.length} stores)`, callback_data: `tg:${action.id}:all` }])
        }
    }

    const selCount = selectedSet.size
    const scopeSuffix = isMulti
        ? selCount === action.targets.length
            ? ` (All ${selCount} stores)`
            : ` (${selCount}/${action.targets.length} selected)`
        : ''

    if (action.type === 'price_update' && action.new_cost && action.new_cost > 0) {
        rows.push([{ text: `✅ Update Daraz Price Only${scopeSuffix}`, callback_data: `cf:${action.id}:daraz` }])
        rows.push([{ text: `✅ Update ERP Cost + Daraz Price${scopeSuffix}`, callback_data: `cf:${action.id}:both` }])
    } else if (action.type === 'stock_out') {
        rows.push([{ text: `✅ Confirm Stock Out${scopeSuffix}`, callback_data: `cf:${action.id}:daraz` }])
    } else {
        rows.push([{ text: `✅ Confirm & Push to Daraz${scopeSuffix}`, callback_data: `cf:${action.id}:daraz` }])
    }
    rows.push([{ text: '❌ Cancel', callback_data: `cx:${action.id}` }])
    return { inline_keyboard: rows }
}

function adaptTextForTelegram(text: string, botUsername?: string): string {
    const botTag = botUsername ? `@${botUsername}` : '@Bot'
    return String(text || '')
        .replace(/Type \*\*`@`\*\* to search products live \(e\.g\. `@flask`\)/gi, `Type **\`${botTag} flask\`** to search products live`)
        .replace(/Type \*\*`@`\*\* to search products live as you type \(`@p` → `@pa`\)/gi, `Type **\`${botTag} p\`** → **\`${botTag} pa\`** to search products live`)
        .replace(/type \*\*`@`\*\* to browse products live/gi, `type **\`${botTag} \`** to browse products live`)
}

async function sendSupportReplyToTelegram(
    botToken: string,
    botUsername: string,
    chatId: string | number,
    res: SupportChatMessage,
    isGroup = false
) {
    const cleanText = adaptTextForTelegram(res.text, botUsername)
    if (res.pending_action) {
        const html = formatActionConfirmText(res.pending_action)
        await sendTelegramSafe(botToken, {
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
                        : res.product_choices.command === '/setprice'
                            ? 'sp'
                            : res.product_choices.command === '/checkstock'
                                ? 'cs'
                                : 'cp'
        const extra = (res.product_choices.extra_arg || '').slice(0, 12)
        const items = res.product_choices.items.slice(0, 6)

        // Include full product name + store/SKU + live price/stock in message body so nothing is cut off on mobile
        const choiceLines = items.map((item, idx) => {
            const skuInfo =
                item.skus.length > 0
                    ? item.skus
                          .slice(0, 2)
                          .map(
                              (s) =>
                                  `${escHtml(s.store_name)} (<code>${escHtml(s.seller_sku)}</code>${s.live_price ? ` · Rs.${s.live_price}` : ''}${s.live_stock != null ? ` · Qty:${s.live_stock}` : ''})`
                          )
                          .join(', ')
                    : 'No Daraz SKU linked'
            return `${idx + 1}. <b>${escHtml(item.product_name)}</b>\n    ${skuInfo}`
        })

        const buttons = items.map((item, idx) => {
            const s0 = item.skus[0]
            const tag = s0
                ? ` · ${s0.store_name.split(' ')[0]}${s0.live_price ? ` Rs.${s0.live_price}` : ''}`
                : ''
            return [
                {
                    text: `${idx + 1}. ${item.product_name.slice(0, 38)}${tag}`.slice(0, 62),
                    callback_data: `pk:${cmdCode}:${item.product_id}${extra ? `:${extra}` : ''}`.slice(0, 64),
                },
            ]
        })

        await sendTelegramSafe(botToken, {
            chat_id: chatId,
            text: `${mdToTelegramHtml(cleanText)}\n\n${choiceLines.join('\n')}`,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: { inline_keyboard: buttons },
        })
        return
    }

    if (res.product_snapshot) {
        await sendTelegramSafe(botToken, {
            chat_id: chatId,
            text: mdToTelegramHtml(cleanText),
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: formatSnapshotInlineKeyboard(res.product_snapshot, botUsername),
        })
        return
    }

    await sendTelegramSafe(botToken, {
        chat_id: chatId,
        text: mdToTelegramHtml(cleanText),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(isGroup ? {} : { reply_markup: QUICK_REPLY_KEYBOARD }),
    })
}

// ── Main Telegram Update Processor ──────────────────────────────────────────

export async function processTelegramUpdate(supabase: any, update: any, settings: TelegramBotSettings) {
    const token = settings.bot_token
    if (!token || !settings.enabled) return

    // 0. Store every update (all groups & DMs for Muse audit/listing intake) & dedupe retries by update_id!
    const updateId = Number(update?.update_id || 0)
    const { duplicate } = await recordAndDedupeTelegramUpdate(supabase, update)
    if (duplicate) return

    // Auto-sync Telegram slash command list once whenever new commands are deployed
    if ((settings.commands_version || 0) < TELEGRAM_COMMANDS_VERSION) {
        callTelegramApi(token, 'setMyCommands', { commands: TELEGRAM_SLASH_COMMANDS })
            .then(() =>
                supabase.from('app_settings').upsert(
                    {
                        key: TELEGRAM_SETTINGS_KEY,
                        value: { ...settings, commands_version: TELEGRAM_COMMANDS_VERSION },
                        updated_at: new Date().toISOString(),
                    },
                    { onConflict: 'key' }
                )
            )
            .catch(() => { })
    }

    // Strict split between authorized ERP Support Group IDs (negative) and allowlisted Staff User IDs (positive)
    const allowedGroupIds = settings.allowed_chat_ids.filter((id) => id.startsWith('-'))
    const allowedUserIds = settings.allowed_chat_ids.filter((id) => !id.startsWith('-'))
    const isAllowedGroupChat = (chatId?: string | number | null): boolean =>
        chatId != null && allowedGroupIds.includes(String(chatId))
    const isAllowedStaffUser = (fromId?: string | number | null): boolean =>
        fromId != null && allowedUserIds.includes(String(fromId))
    const canConfirmOrWrite = (fromId?: string | number | null): boolean => {
        if (allowedUserIds.length === 0) return false
        return isAllowedStaffUser(fromId)
    }

    const formatExecutionSummaryHtml = (exec: Awaited<ReturnType<typeof executeSupportAction>>) => {
        const anyOk = exec.results.some((r) => r.success)
        const allOk = exec.results.length > 0 && exec.results.every((r) => r.success)
        const actionLabel =
            exec.action.type === 'stock_out'
                ? 'Stock Out'
                : exec.action.type === 'restock'
                    ? 'Restock'
                    : 'Price Update'
        const header = allOk
            ? `✅ <b>${actionLabel} Complete</b>`
            : anyOk
                ? `⚠️ <b>${actionLabel} Partially Completed</b>`
                : `❌ <b>${actionLabel} Failed — Check Daraz</b>`
        const lines = [header, `<b>${escHtml(exec.action.product_name)}</b>`]
        if (exec.erp_cost_updated) {
            lines.push(`🧾 ERP Purchase/Est. Cost updated to <b>Rs. ${exec.erp_cost_updated}</b>`)
        }
        const urlButtons: any[] = []
        for (const r of exec.results) {
            const target = exec.action.targets.find(
                (t) => t.store_id === r.store_id && t.seller_sku.toLowerCase() === r.seller_sku.toLowerCase()
            )
            const diffStr =
                exec.action.type === 'price_update'
                    ? `Rs. ${target?.current_price ?? '-'} → <b>Rs. ${r.live_price ?? target?.new_price ?? '-'}</b>`
                    : `Stock ${target?.current_stock ?? '-'} → <b>${r.live_stock ?? target?.new_stock ?? '-'}</b>`
            if (r.success) {
                lines.push(
                    `• ✅ <b>${escHtml(r.store_name)}</b> (<code>${escHtml(r.seller_sku)}</code>): ${diffStr} · ${escHtml(r.note || 'Verified Live on Daraz')}`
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
        return { text: lines.join('\n'), urlButtons }
    }

    // 1. LIVE INLINE AUTOCOMPLETE:
    //    "@YourBotName p" -> "@YourBotName pa" (check product)
    //    "@YourBotName stockout fl" -> auto-triggers /stockout on selected product!
    //    "@YourBotName stockin fl" or "stockin fl 50" -> Stock In qty picker or direct Confirm!
    //    "@YourBotName price sc" or "price sc 480" -> 20% Price Increase prompt or direct Confirm!
    if (update.inline_query) {
        const iq = update.inline_query
        const fromId = iq.from?.id
        if (!isAllowedStaffUser(fromId)) {
            await callTelegramApi(token, 'answerInlineQuery', {
                inline_query_id: iq.id,
                results: [
                    {
                        type: 'article',
                        id: 'auth_required',
                        title: '🔒 Live search needs your User ID in ERP',
                        description: 'Tap here to send /myid and ask admin to add your User ID in ERP Telegram Settings',
                        input_message_content: { message_text: '/myid' },
                    },
                ],
                cache_time: 5,
                is_personal: true,
            }).catch(() => { })
            return
        }

        const parsed = parseInlineQueryPrefix(String(iq.query || ''))
        const hits = await searchSupportProducts(supabase, parsed.searchTerm, 15)
        const results = hits.map((h) => {
            const first = h.skus[0]
            const stockDesc =
                h.skus.length > 0
                    ? h.skus
                        .slice(0, 2)
                        .map((s) => `${s.store_name}: ${s.live_price ? `Rs.${s.live_price}` : '-'} (Qty:${s.live_stock ?? '-'})`)
                        .join(' · ')
                    : 'No Daraz SKU linked'
            const valPart = parsed.trailingNum !== null ? ` #val=${parsed.trailingNum}` : ''
            const titlePrefix = parsed.badge
                ? `${parsed.badge}${parsed.trailingNum !== null ? ` (${parsed.trailingNum})` : ''}: `
                : ''
            const cmdToSend = parsed.cmd === '/stockin' && parsed.trailingNum !== null ? '/restock' : parsed.cmd
            return {
                type: 'article',
                id: `${parsed.key}:${h.product_id}`,
                title: `${titlePrefix}${h.product_name}`.slice(0, 100),
                description: stockDesc.slice(0, 140),
                ...(h.image_url && /^https?:\/\//i.test(h.image_url) ? { thumbnail_url: h.image_url } : {}),
                input_message_content: {
                    message_text: `${cmdToSend} ${h.product_name.slice(0, 55)}${valPart} #${h.product_id}`,
                },
                reply_markup:
                    parsed.key === 'cp' && first?.daraz_url
                        ? {
                            inline_keyboard: [[{ text: '🔗 Open on Daraz', url: first.daraz_url }]],
                        }
                        : undefined,
            }
        })

        await callTelegramApi(token, 'answerInlineQuery', {
            inline_query_id: iq.id,
            results,
            cache_time: 5,
            is_personal: true,
        })
        return
    }

    // 2. INLINE BUTTON CALLBACKS (Menu / Reports / Loss Alerts / Confirm / Cancel / Quick Actions / Product Picker)
    if (update.callback_query) {
        const cq = update.callback_query
        const chatId = cq.message?.chat?.id || cq.from?.id
        const messageId = cq.message?.message_id
        const fromId = cq.from?.id
        const data = String(cq.data || '')
        const cqIsGroup = cq.message?.chat?.type === 'group' || cq.message?.chat?.type === 'supergroup'

        // Strict group isolation: never respond to callbacks from unauthorized/store listing groups!
        if (cqIsGroup && !isAllowedGroupChat(chatId)) {
            return
        }
        if (!cqIsGroup && !isAllowedStaffUser(fromId)) {
            await callTelegramApi(token, 'answerCallbackQuery', {
                callback_query_id: cq.id,
                text: 'Unauthorized Telegram user.',
                show_alert: true,
            }).catch(() => { })
            return
        }

        const actorName = [cq.from?.first_name, cq.from?.last_name].filter(Boolean).join(' ') || cq.from?.username || 'Telegram User'

        // Confirm / Execute / Cancel / Toggle / Loss-Alert-Write callbacks ALWAYS require allowlisted staff User ID!
        const isWriteCallback =
            data.startsWith('cf:') ||
            data.startsWith('cx:') ||
            data.startsWith('tg:') ||
            data.startsWith('sq:') ||
            data.startsWith('ask:') ||
            (data.startsWith('act:') && !data.startsWith('act:cp:')) ||
            (data.startsWith('lo:') && !data.startsWith('lo:cp:')) ||
            (data.startsWith('pp:') && !data.startsWith('pp:cp:')) ||
            (data.startsWith('pk:') && !data.startsWith('pk:cp:') && !data.startsWith('pk:cs:'))

        if (isWriteCallback && !canConfirmOrWrite(fromId)) {
            await callTelegramApi(token, 'answerCallbackQuery', {
                callback_query_id: cq.id,
                text: `🔒 Only allowlisted staff can confirm Daraz changes. Ask admin to add your User ID (${fromId}) in ERP.`,
                show_alert: true,
            }).catch(() => { })
            await appendTelegramCommandAudit(supabase, {
                chat_id: String(chatId),
                actor_id: String(fromId || ''),
                actor_name: actorName,
                command: data,
                action_type: 'callback_denied',
                status: 'denied',
                note: 'Sender not in allowlisted staff user_ids',
            })
            return
        }

        await callTelegramApi(token, 'answerCallbackQuery', { callback_query_id: cq.id }).catch(() => { })

        // Grouped Menu navigation: mn:main | mn:inv | mn:stk | mn:prc | mn:rep | mn:new
        if (data.startsWith('mn:')) {
            const target = data.slice(3)
            if (target === 'new') {
                const payload = buildMenuPayload('main', settings.bot_username)
                await sendTelegramSafe(token, {
                    chat_id: chatId,
                    text: payload.text,
                    parse_mode: 'HTML',
                    reply_markup: payload.reply_markup,
                })
                return
            }
            const group = (['main', 'inv', 'stk', 'prc', 'rep'].includes(target) ? target : 'main') as MenuGroupId
            const payload = buildMenuPayload(group, settings.bot_username)
            if (messageId) {
                try {
                    await callTelegramApi(token, 'editMessageText', {
                        chat_id: chatId,
                        message_id: messageId,
                        text: payload.text,
                        parse_mode: 'HTML',
                        reply_markup: payload.reply_markup,
                    })
                    return
                } catch (err: any) {
                    if (/message is not modified/i.test(String(err?.message || ''))) return
                }
            }
            await sendTelegramSafe(token, {
                chat_id: chatId,
                text: payload.text,
                parse_mode: 'HTML',
                reply_markup: payload.reply_markup,
            })
            return
        }

        // 1-tap Report actions from menu: run:summary | run:deadstock | run:lowstock | run:variance | run:lossorders
        if (data.startsWith('run:')) {
            const kind = data.slice(4)
            const cmdMap: Record<string, string> = {
                summary: '/summary',
                deadstock: '/deadstock',
                lowstock: '/lowstock',
                variance: '/variance',
                lossorders: '/lossorders',
            }
            const cmd = cmdMap[kind]
            if (cmd) {
                const replyMsg = await handleSupportMessage(supabase, { message: cmd })
                await sendTelegramSafe(token, {
                    chat_id: chatId,
                    text: mdToTelegramHtml(adaptTextForTelegram(replyMsg.text, settings.bot_username)),
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    reply_markup: {
                        inline_keyboard: [[{ text: '📋 Open Menu', callback_data: 'mn:new' }]],
                    },
                })
            }
            return
        }

        // Purchase Price Increase Alert interactive buttons: pp:pr|so|sk|cp:<shortId>
        if (data.startsWith('pp:')) {
            const [, kind, shortId] = data.split(':')
            const alert = await findPurchasePriceAlert(supabase, shortId)
            if (!alert) {
                await sendTelegramSafe(token, {
                    chat_id: chatId,
                    text: '⚠️ This purchase price alert has expired or was already cleaned up.',
                })
                return
            }

            if (kind === 'sk') {
                await resolvePurchasePriceAlert(supabase, shortId, {
                    status: 'skipped',
                    actorName: `${actorName} (Telegram)`,
                    note: 'Skipped from Telegram alert',
                })
                const updatedText = formatPurchasePriceAlertTelegramText(
                    alert,
                    `⏭️ <b>Skipped</b> by ${escHtml(actorName)}`
                )
                if (messageId) {
                    await callTelegramApi(token, 'editMessageText', {
                        chat_id: chatId,
                        message_id: messageId,
                        text: updatedText,
                        parse_mode: 'HTML',
                        disable_web_page_preview: true,
                    }).catch(() => {})
                } else {
                    await sendTelegramSafe(token, {
                        chat_id: chatId,
                        text: `⏭️ Purchase price alert for <b>${escHtml(alert.product_name)}</b> marked as <b>Skipped</b>.`,
                        parse_mode: 'HTML',
                    })
                }
                return
            }

            if (kind === 'cp') {
                const replyMsg = await handleSupportMessage(supabase, {
                    message: `/checkproduct #${alert.product_id}`,
                    productId: alert.product_id,
                })
                await sendSupportReplyToTelegram(token, settings.bot_username, chatId, replyMsg, cqIsGroup)
                return
            }

            const snap = await getProductSnapshot(supabase, alert.product_id, {
                includeLedgerAndSales: false,
            })
            if (!snap || snap.slots.filter((s) => s.store_id).length === 0) {
                await sendTelegramSafe(token, {
                    chat_id: chatId,
                    text: `⚠️ <b>${escHtml(alert.product_name)}</b> has no active Daraz store SKU linked.`,
                    parse_mode: 'HTML',
                })
                return
            }

            if (kind === 'so') {
                // Multi-SKU picker + reserved-order-safe Stock Out confirmation
                const pendingAction = await buildStockAction(supabase, snap, 0)
                await sendTelegramSafe(token, {
                    chat_id: chatId,
                    text: formatActionConfirmText(pendingAction),
                    parse_mode: 'HTML',
                    reply_markup: formatActionInlineKeyboard(pendingAction),
                })
                return
            }

            if (kind === 'pr') {
                // Multi-SKU picker + new 20% target price based on the NEW purchase cost
                const pendingAction = await buildPriceAction(supabase, snap, {
                    newCost: alert.new_price,
                })
                const kb = formatActionInlineKeyboard(pendingAction)
                kb.inline_keyboard.splice(kb.inline_keyboard.length - 1, 0, [
                    { text: '🏷️ Custom Daraz Price', callback_data: `ask:sp:${snap.product_id}` },
                ])
                await sendTelegramSafe(token, {
                    chat_id: chatId,
                    text: formatActionConfirmText(pendingAction),
                    parse_mode: 'HTML',
                    reply_markup: kb,
                })
                return
            }
            return
        }

        // Loss Order Alert interactive buttons: lo:so|pr|sk|cp:<shortId>
        if (data.startsWith('lo:')) {
            const [, kind, shortId] = data.split(':')
            const alert = await findLossOrderAlert(supabase, shortId)
            if (!alert) {
                await sendTelegramSafe(token, {
                    chat_id: chatId,
                    text: '⚠️ This loss order alert has expired or was already cleaned up.',
                })
                return
            }

            if (kind === 'sk') {
                await resolveLossOrderAlert(supabase, alert.order_id, {
                    status: 'skipped',
                    actorName: `${actorName} (Telegram)`,
                    note: 'Skipped from Telegram alert',
                })
                const updatedText = formatLossOrderTelegramText(
                    alert,
                    `⏭️ <b>Skipped</b> by ${escHtml(actorName)}`
                )
                if (messageId) {
                    await callTelegramApi(token, 'editMessageText', {
                        chat_id: chatId,
                        message_id: messageId,
                        text: updatedText,
                        parse_mode: 'HTML',
                        disable_web_page_preview: true,
                    }).catch(() => {})
                } else {
                    await sendTelegramSafe(token, {
                        chat_id: chatId,
                        text: `⏭️ Order <code>#${escHtml(alert.order_number)}</code> marked as <b>Skipped</b>.`,
                        parse_mode: 'HTML',
                    })
                }
                return
            }

            if (!alert.primary_product_id) {
                await sendTelegramSafe(token, {
                    chat_id: chatId,
                    text: `⚠️ Order <code>#${escHtml(alert.order_number)}</code> (${escHtml(alert.primary_product_name)}) is not linked to an ERP inventory product yet.`,
                    parse_mode: 'HTML',
                })
                return
            }

            if (kind === 'cp') {
                const replyMsg = await handleSupportMessage(supabase, {
                    message: `/checkproduct #${alert.primary_product_id}`,
                    productId: alert.primary_product_id,
                })
                await sendSupportReplyToTelegram(token, settings.bot_username, chatId, replyMsg, cqIsGroup)
                return
            }

            const snap = await getProductSnapshot(supabase, alert.primary_product_id, {
                includeLedgerAndSales: false,
            })
            if (!snap || snap.slots.filter((s) => s.store_id).length === 0) {
                await sendTelegramSafe(token, {
                    chat_id: chatId,
                    text: `⚠️ <b>${escHtml(alert.primary_product_name)}</b> has no active Daraz store SKU linked.`,
                    parse_mode: 'HTML',
                })
                return
            }

            if (kind === 'so') {
                // Strictly lock Loss Alert Stock Out to ONLY that loss order's exact Seller Account & SKU!
                const pendingAction = await buildStockAction(
                    supabase,
                    snap,
                    0,
                    alert.seller_account,
                    alert.order_id,
                    alert.primary_seller_sku
                )
                await sendTelegramSafe(token, {
                    chat_id: chatId,
                    text: formatActionConfirmText(pendingAction),
                    parse_mode: 'HTML',
                    reply_markup: formatActionInlineKeyboard(pendingAction),
                })
                return
            }

            if (kind === 'pr') {
                // Strictly lock Loss Alert Price Increase to ONLY that loss order's exact Seller Account & SKU!
                const pendingAction = await buildPriceAction(supabase, snap, {
                    storeFilter: alert.seller_account,
                    skuFilter: alert.primary_seller_sku,
                    lossAlertId: alert.order_id,
                })
                const kb = formatActionInlineKeyboard(pendingAction)
                kb.inline_keyboard.splice(kb.inline_keyboard.length - 1, 0, [
                    { text: '✏️ Enter New Cost (Rs.)', callback_data: `ask:pi:${snap.product_id}` },
                    { text: '🏷️ Custom Daraz Price', callback_data: `ask:sp:${snap.product_id}` },
                ])
                await sendTelegramSafe(token, {
                    chat_id: chatId,
                    text: formatActionConfirmText(pendingAction),
                    parse_mode: 'HTML',
                    reply_markup: kb,
                })
                return
            }
            return
        }

        // Interactive Per-Store / Per-SKU toggle on confirmation card: tg:<actionId>:<idx|all>
        if (data.startsWith('tg:')) {
            const [, actionId, arg] = data.split(':')
            const updated = await togglePendingActionTarget(
                supabase,
                actionId,
                arg === 'all' ? { selectAll: true } : { targetIndex: Number(arg) }
            )
            if (updated && updated.status === 'pending' && messageId) {
                await callTelegramApi(token, 'editMessageText', {
                    chat_id: chatId,
                    message_id: messageId,
                    text: formatActionConfirmText(updated),
                    parse_mode: 'HTML',
                    reply_markup: formatActionInlineKeyboard(updated),
                }).catch(() => {})
            }
            return
        }

        // Stock In quick quantity button: sq:<pid>:<qty>
        if (data.startsWith('sq:')) {
            const [, pid, qtyStr] = data.split(':')
            const qty = Number(qtyStr)
            if (pid && Number.isFinite(qty) && qty >= 0) {
                const replyMsg = await handleSupportMessage(supabase, {
                    message: `/restock #val=${Math.round(qty)} #${pid}`,
                    productId: pid,
                })
                await sendSupportReplyToTelegram(token, settings.bot_username, chatId, replyMsg, cqIsGroup)
            }
            return
        }

        // Prompt user with ForceReply for custom qty / new cost / custom price: ask:rs|pi|sp:<pid>
        if (data.startsWith('ask:')) {
            const [, kind, pid] = data.split(':')
            if (pid) {
                const cfg: Record<string, { cmd: string; prompt: string }> = {
                    rs: {
                        cmd: `/restock #${pid}`,
                        prompt: '📥 Reply with the new Daraz stock quantity (number only, e.g. <code>35</code>):',
                    },
                    pi: {
                        cmd: `/priceincrease #${pid}`,
                        prompt: '📈 Reply with the new purchase cost in Rs. (e.g. <code>480</code>) to calculate 20% net profit:',
                    },
                    sp: {
                        cmd: `/setprice #${pid}`,
                        prompt: '🏷️ Reply with the new Daraz selling price in Rs. (e.g. <code>999</code>):',
                    },
                }
                const picked = cfg[kind]
                if (picked) {
                    await setAwaitingCommand(supabase, chatId, fromId, picked.cmd)
                    await sendTelegramSafe(token, {
                        chat_id: chatId,
                        text: picked.prompt,
                        parse_mode: 'HTML',
                        reply_markup: { force_reply: true, selective: true },
                    })
                }
            }
            return
        }

        // Confirm action: cf:<actionId>:daraz | cf:<actionId>:both
        if (data.startsWith('cf:')) {
            const [, actionId, mode] = data.split(':')
            try {
                const pendingAct = await getPendingAction(supabase, actionId)
                if (pendingAct && pendingAct.status === 'pending' && getSelectedTargetKeys(pendingAct).length === 0) {
                    await sendTelegramSafe(token, {
                        chat_id: chatId,
                        text: '⚠️ Select at least 1 store/SKU first (tap a store button above to toggle ☑️), then tap Confirm.',
                    })
                    return
                }

                // Remove Confirm/Cancel buttons immediately so nobody can double-tap
                if (messageId) {
                    callTelegramApi(token, 'editMessageReplyMarkup', {
                        chat_id: chatId,
                        message_id: messageId,
                        reply_markup: { inline_keyboard: [] },
                    }).catch(() => {})
                }

                const exec = await executeSupportAction(supabase, actionId, {
                    actorId: `telegram:${fromId}`,
                    actorName: `${actorName} (Telegram)`,
                    source: 'api',
                    updateErpCost: mode === 'both',
                })

                const summary = formatExecutionSummaryHtml(exec)
                await sendTelegramSafe(token, {
                    chat_id: chatId,
                    text: summary.text,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    reply_markup:
                        summary.urlButtons.length > 0 ? { inline_keyboard: [summary.urlButtons.slice(0, 2)] } : undefined,
                })

                await appendTelegramCommandAudit(supabase, {
                    chat_id: String(chatId),
                    actor_id: String(fromId || ''),
                    actor_name: actorName,
                    command: data,
                    action_type: exec.action.type,
                    product_id: exec.action.product_id,
                    product_name: exec.action.product_name,
                    changes: exec.results.map((r) => {
                        const t = exec.action.targets.find(
                            (x) => x.store_id === r.store_id && x.seller_sku.toLowerCase() === r.seller_sku.toLowerCase()
                        )
                        return {
                            store_name: r.store_name,
                            seller_sku: r.seller_sku,
                            old_val: exec.action.type === 'price_update' ? t?.current_price : t?.current_stock,
                            new_val: exec.action.type === 'price_update' ? r.live_price ?? t?.new_price : r.live_stock ?? t?.new_stock,
                            verified: r.verified,
                        }
                    }),
                    status: exec.results.some((r) => r.success) ? 'confirmed' : 'failed',
                    note: exec.erp_cost_updated ? `ERP cost updated to Rs. ${exec.erp_cost_updated}` : null,
                })

                // If this action came from a Loss Order Alert card, mark the original alert message resolved in-place
                if (exec.action.loss_alert_id && exec.results.some((r) => r.success)) {
                    const origAlert = await findLossOrderAlert(supabase, exec.action.loss_alert_id)
                    if (origAlert?.telegram_chat_id && origAlert?.telegram_message_id) {
                        const label =
                            exec.action.type === 'price_update'
                                ? `✅ <b>Price Updated on Daraz</b> by ${escHtml(actorName)}`
                                : `✅ <b>Stocked Out (0) on Daraz</b> by ${escHtml(actorName)}`
                        await callTelegramApi(token, 'editMessageText', {
                            chat_id: origAlert.telegram_chat_id,
                            message_id: origAlert.telegram_message_id,
                            text: formatLossOrderTelegramText(origAlert, label),
                            parse_mode: 'HTML',
                            disable_web_page_preview: true,
                        }).catch(() => {})
                    }
                }
                if (updateId > 0) await markTelegramUpdateAckedInternal(supabase, updateId, 'done', `Confirmed ${actionId}`)
            } catch (err: any) {
                await sendTelegramSafe(token, {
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
            if (messageId) {
                callTelegramApi(token, 'editMessageReplyMarkup', {
                    chat_id: chatId,
                    message_id: messageId,
                    reply_markup: { inline_keyboard: [] },
                }).catch(() => {})
            }
            const cancelled = await executeSupportAction(supabase, actionId, {
                actorId: `telegram:${fromId}`,
                actorName: `${actorName} (Telegram)`,
                source: 'api',
                cancel: true,
            }).catch(() => null)
            await appendTelegramCommandAudit(supabase, {
                chat_id: String(chatId),
                actor_id: String(fromId || ''),
                actor_name: actorName,
                command: data,
                action_type: cancelled?.action?.type || 'cancel',
                product_id: cancelled?.action?.product_id || null,
                product_name: cancelled?.action?.product_name || null,
                status: 'cancelled',
            })
            if (updateId > 0) await markTelegramUpdateAckedInternal(supabase, updateId, 'done', `Cancelled ${actionId}`)
            await sendTelegramSafe(token, {
                chat_id: chatId,
                text: '❌ Cancelled — no changes were made on Daraz.',
            })
            return
        }

        // Product card quick buttons: act:so|si|rs50|pi|pr:<pid>
        if (data.startsWith('act:')) {
            const [, kind, pid] = data.split(':')
            if (kind === 'si') {
                await sendStockInQtyPrompt(supabase, token, chatId, fromId, pid)
                return
            }
            if (kind === 'pi') {
                await sendPriceActionPrompt(supabase, token, chatId, fromId, pid, 'cost')
                return
            }
            const syntheticMsg =
                kind === 'so'
                    ? `/stockout #${pid}`
                    : kind === 'rs50'
                        ? `/restock #val=50 #${pid}`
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
            if (cmdCode === 'rs' && !extra) {
                await sendStockInQtyPrompt(supabase, token, chatId, fromId, pid)
                return
            }
            if (cmdCode === 'pr' && !extra) {
                await sendPriceActionPrompt(supabase, token, chatId, fromId, pid, 'cost')
                return
            }
            if (cmdCode === 'sp' && !extra) {
                await sendPriceActionPrompt(supabase, token, chatId, fromId, pid, 'sell')
                return
            }
            const cmdMap: Record<string, string> = {
                so: '/stockout',
                rs: '/restock',
                pr: '/priceincrease',
                sp: '/setprice',
                cs: '/checkstock',
                cp: '/checkproduct',
            }
            const cmd = cmdMap[cmdCode] || '/checkproduct'
            const valArg = extra && /^\d+(?:\.\d+)?$/.test(extra.trim()) ? `#val=${extra.trim()}` : extra
            const replyMsg = await handleSupportMessage(supabase, {
                message: `${cmd} ${valArg} #${pid}`.trim(),
                productId: pid,
            })
            await sendSupportReplyToTelegram(token, settings.bot_username, chatId, replyMsg, cqIsGroup)
            return
        }
        return
    }

    // 3. STANDARD TEXT MESSAGE (Authorized ERP Support Group or Authorized Private DM)
    const msg = update.message
    if (!msg || !msg.text) return
    // Always ignore bot's own messages (or any bot message)
    if (msg.from?.is_bot) return

    const chatId = msg.chat?.id
    const fromId = msg.from?.id
    const chatType = String(msg.chat?.type || 'private')
    const isGroup = chatType === 'group' || chatType === 'supergroup'
    const actorName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || msg.from?.username || 'Telegram User'
    // Strip accidental surrounding backticks when users copy/paste commands
    const rawText = String(msg.text || '').trim().replace(/^`+|`+$/g, '').trim()
    const botUserLower = (settings.bot_username || '').toLowerCase()

    // STRICT CHAT ISOLATION: In ANY group NOT in allowedGroupIds (e.g. BTAS / store listing groups),
    // stay 100% silent — NEVER send Product Control replies to store listing groups!
    // (The raw update was already stored in daraz_telegram_updates_log above for Muse listing intake.)
    if (isGroup && !isAllowedGroupChat(chatId)) {
        return
    }

    // Always allow /myid in authorized ERP Support group or private DM so staff can get their User ID for allowlisting!
    if (/^\/myid(?:@\S+)?\b/i.test(rawText)) {
        const lines = [`🪪 <b>Your User ID:</b> <code>${escHtml(fromId)}</code>`]
        if (isGroup) {
            lines.push(`👥 <b>This Group Chat ID:</b> <code>${escHtml(chatId)}</code>`)
            lines.push(
                `\nTip: Ask admin to add your <b>User ID</b> in ERP Telegram Settings so you can confirm Daraz changes and use <code>@${escHtml(settings.bot_username || 'YourBot')}</code> live search.`
            )
        } else {
            lines.push(
                `Paste this into <b>ERP → Daraz Analysis → AI Support → Telegram Bot Settings</b> to authorize yourself.`
            )
        }
        await sendTelegramSafe(token, {
            chat_id: chatId,
            text: lines.join('\n'),
            parse_mode: 'HTML',
        })
        if (updateId > 0) await markTelegramUpdateAckedInternal(supabase, updateId, 'done', '/myid')
        return
    }

    // Private DM authorization check
    if (!isGroup && !isAllowedStaffUser(fromId)) {
        await sendTelegramSafe(token, {
            chat_id: chatId,
            text: `🔒 Unauthorized.\nAsk the ERP admin to add User ID <code>${escHtml(fromId)}</code> in <b>Daraz Analysis → AI Support → Telegram Settings</b>.`,
            parse_mode: 'HTML',
        })
        return
    }

    // Inside ERP Support group: respond immediately to
    //   a) Plain English commands ("stock out piano", "restock X 20", "increase price X to 920", "check product piano", "check stock X", "loss orders")
    //   b) Slash commands ("/stockout ...", "/menu", etc.)
    //   c) @bot mentions, direct replies to bot, or inline selections via_bot
    // Stay 100% silent on casual teammate chatter ("ok", "thanks", "hello")!
    let text = rawText
    let plainParsed = parsePlainSupportCommand(rawText)
    let needsQtyPromptIfSingle = Boolean(plainParsed?.needsQtyPromptIfSingle)
    let needsSellPricePromptIfSingle = Boolean(plainParsed?.needsSellPricePromptIfSingle)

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

        if (mentionsBot && botUserLower) {
            text = rawText.replace(new RegExp(`@${botUserLower}\\b`, 'ig'), '').trim()
            plainParsed = parsePlainSupportCommand(text)
            needsQtyPromptIfSingle = Boolean(plainParsed?.needsQtyPromptIfSingle)
            needsSellPricePromptIfSingle = Boolean(plainParsed?.needsSellPricePromptIfSingle)
            if (plainParsed) {
                text = plainParsed.normalizedCommand
            } else if (
                text &&
                !text.startsWith('/') &&
                /^(?:menu|start|help|summary|deadstock|lowstock|variance|lossorders|check|checkproduct|checkstock|stockout|stockin|restock|price|priceincrease|setprice)(?:\s|$)/i.test(
                    text
                )
            ) {
                text = `/${text}`
            }
        } else if (plainParsed) {
            text = plainParsed.normalizedCommand
        } else if (!startsWithSlash && !isReplyToBot && !sentViaBot) {
            // Normal casual teammate message in ERP Support group — stay silent!
            return
        }
    } else if (plainParsed && !rawText.startsWith('/')) {
        text = plainParsed.normalizedCommand
    }

    // Security inside ERP Support group: non-allowlisted senders are read-only (cannot trigger write commands)
    const isWriteIntent =
        Boolean(plainParsed?.isWrite) ||
        /^\/(?:stockout|stockin|restock|priceincrease|setprice)(?:@\S+)?(?:\s|$)/i.test(text)
    if (isGroup && isWriteIntent && !canConfirmOrWrite(fromId)) {
        await appendTelegramCommandAudit(supabase, {
            chat_id: String(chatId),
            actor_id: String(fromId || ''),
            actor_name: actorName,
            command: rawText,
            action_type: 'write_denied',
            status: 'denied',
            note: 'Sender user_id not in allowlisted staff list',
        })
        if (updateId > 0) await markTelegramUpdateAckedInternal(supabase, updateId, 'ignored', 'Unauthorized write sender')
        return
    }

    try {
        // Grouped Interactive Menu (/menu or /start)
        if (/^\/(?:menu|start)(?:@\S+)?$/i.test(text)) {
            const payload = buildMenuPayload('main', settings.bot_username)
            await sendTelegramSafe(token, {
                chat_id: chatId,
                text: payload.text,
                parse_mode: 'HTML',
                reply_markup: payload.reply_markup,
            })
            if (updateId > 0) await markTelegramUpdateAckedInternal(supabase, updateId, 'done', '/menu')
            return
        }

        // Inline-picked /stockin, /priceincrease, or /setprice with #uuid but NO #val yet -> show smart 1-tap prompt!
        const inlineNeedValMatch = text.match(
            /^\/(stockin|restock|priceincrease|setprice)(?:@\S+)?\s+([\s\S]*?)#([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/i
        )
        if (inlineNeedValMatch && !/#val=/i.test(text)) {
            const cmdWord = inlineNeedValMatch[1].toLowerCase()
            const middle = inlineNeedValMatch[2].trim()
            const pid = inlineNeedValMatch[3]
            // Only intercept when middle is a product title (NOT a bare number like "/restock 50 #<uuid>")
            const isBareNumber = /^\d+(?:\.\d+)?$/.test(middle)
            if (!isBareNumber) {
                if (cmdWord === 'stockin' || cmdWord === 'restock') {
                    await sendStockInQtyPrompt(supabase, token, chatId, fromId, pid)
                    if (updateId > 0) await markTelegramUpdateAckedInternal(supabase, updateId, 'done', 'qty prompt')
                    return
                }
                if (cmdWord === 'priceincrease') {
                    await sendPriceActionPrompt(supabase, token, chatId, fromId, pid, 'cost')
                    if (updateId > 0) await markTelegramUpdateAckedInternal(supabase, updateId, 'done', 'price prompt')
                    return
                }
                if (cmdWord === 'setprice') {
                    await sendPriceActionPrompt(supabase, token, chatId, fromId, pid, 'sell')
                    if (updateId > 0) await markTelegramUpdateAckedInternal(supabase, updateId, 'done', 'setprice prompt')
                    return
                }
            }
        }

        // 2-step interactive menu support: if user tapped a bare product command like "/stockout" from Telegram's / list
        const bareCmdMatch = text.match(/^\/(stockout|stockin|restock|checkproduct|checkstock|priceincrease|setprice)(?:@\S+)?$/i)
        if (bareCmdMatch) {
            const rawCmd = bareCmdMatch[1].toLowerCase()
            const cmd = rawCmd === 'stockin' ? '/restock' : `/${rawCmd}`
            await setAwaitingCommand(supabase, chatId, fromId, cmd)
            const inlinePrefixes: Record<string, string> = {
                '/stockout': 'stockout ',
                '/restock': 'stockin ',
                '/checkproduct': 'check ',
                '/checkstock': 'checkstock ',
                '/priceincrease': 'price ',
                '/setprice': 'setprice ',
            }
            const actionLabels: Record<string, string> = {
                '/stockout': 'mark <b>Stock Out (0)</b> on Daraz',
                '/restock': '<b>Stock In / Restock</b>',
                '/checkproduct': 'check full details for',
                '/checkstock': 'check stock for',
                '/priceincrease': 'recalculate 20% price for',
                '/setprice': 'set Daraz selling price for',
            }
            await sendTelegramSafe(token, {
                chat_id: chatId,
                text: `Which product do you want to ${actionLabels[cmd] || 'check'}?\n\n• Tap <b>🔍 Search Product Live</b> below to auto-type & pick the product\n• Or <b>reply to this message</b> with the product name or SKU`,
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [
                        [
                            {
                                text: '🔍 Search Product Live (@)',
                                switch_inline_query_current_chat: inlinePrefixes[cmd] ?? '',
                            },
                        ],
                    ],
                },
            })
            if (updateId > 0) await markTelegramUpdateAckedInternal(supabase, updateId, 'done', `awaiting ${cmd}`)
            return
        }

        // If user replied after tapping a bare command or a qty/cost/price prompt, combine cleanly!
        if (!text.startsWith('/')) {
            const pendingCmd = await consumeAwaitingCommand(supabase, chatId, fromId)
            if (pendingCmd) {
                const pendingPidMatch = pendingCmd.match(
                    /^(\/\S+)\s+#([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
                )
                if (pendingPidMatch) {
                    const numMatch = text.match(/(\d+(?:\.\d+)?)/)
                    if (!numMatch) {
                        await setAwaitingCommand(supabase, chatId, fromId, pendingCmd)
                        await sendTelegramSafe(token, {
                            chat_id: chatId,
                            text: 'Please reply with a valid number (for example: <code>50</code> or <code>480</code>).',
                            parse_mode: 'HTML',
                        })
                        return
                    }
                    text = `${pendingPidMatch[1]} #val=${numMatch[1]} #${pendingPidMatch[2]}`
                } else {
                    text = `${pendingCmd} ${text}`
                }
            }
        }

        const replyMsg = await handleSupportMessage(supabase, { message: text })

        // If user typed "restock <product>" without a quantity and it matched 1 product, show quick Set 10/25/50/100 buttons instead of guessing 50
        if (needsQtyPromptIfSingle && replyMsg.pending_action?.type === 'restock') {
            await sendStockInQtyPrompt(supabase, token, chatId, fromId, replyMsg.pending_action.product_id)
            if (updateId > 0) await markTelegramUpdateAckedInternal(supabase, updateId, 'done', 'restock qty prompt')
            return
        }

        // If user typed "decrease price <product>" without a target price and it matched 1 product, show interactive price prompt
        if (needsSellPricePromptIfSingle && replyMsg.pending_action?.type === 'price_update') {
            await sendPriceActionPrompt(supabase, token, chatId, fromId, replyMsg.pending_action.product_id, 'sell')
            if (updateId > 0) await markTelegramUpdateAckedInternal(supabase, updateId, 'done', 'decrease price prompt')
            return
        }

        // Optional fast path (DEFAULT OFF until Devid explicitly enables it in settings!)
        if (
            replyMsg.pending_action &&
            settings.fast_path_enabled === true &&
            settings.fast_path_admin_id &&
            String(fromId) === settings.fast_path_admin_id
        ) {
            const exec = await executeSupportAction(supabase, replyMsg.pending_action.id, {
                actorId: `telegram:${fromId}`,
                actorName: `${actorName} (Telegram Fast-Path)`,
                source: 'api',
                updateErpCost: false,
            })
            const summary = formatExecutionSummaryHtml(exec)
            await sendTelegramSafe(token, {
                chat_id: chatId,
                text: summary.text,
                parse_mode: 'HTML',
                disable_web_page_preview: true,
                reply_markup:
                    summary.urlButtons.length > 0 ? { inline_keyboard: [summary.urlButtons.slice(0, 2)] } : undefined,
            })
            await appendTelegramCommandAudit(supabase, {
                chat_id: String(chatId),
                actor_id: String(fromId || ''),
                actor_name: actorName,
                command: rawText,
                action_type: exec.action.type,
                product_id: exec.action.product_id,
                product_name: exec.action.product_name,
                status: 'fast_executed',
            })
            if (updateId > 0) await markTelegramUpdateAckedInternal(supabase, updateId, 'done', 'fast_executed')
            return
        }

        if (replyMsg.pending_action) {
            await appendTelegramCommandAudit(supabase, {
                chat_id: String(chatId),
                actor_id: String(fromId || ''),
                actor_name: actorName,
                command: rawText,
                action_type: replyMsg.pending_action.type,
                product_id: replyMsg.pending_action.product_id,
                product_name: replyMsg.pending_action.product_name,
                status: 'proposed',
            })
        }

        await sendSupportReplyToTelegram(token, settings.bot_username, chatId, replyMsg, isGroup)
        if (updateId > 0) await markTelegramUpdateAckedInternal(supabase, updateId, 'done', `Handled: ${text.slice(0, 60)}`)
    } catch (err: any) {
        console.error('[Telegram] Message handling error:', err?.message || err)
        await sendTelegramSafe(token, {
            chat_id: chatId,
            text: `⚠️ Sorry, something went wrong: ${escHtml(err?.message || 'Unexpected error')}`,
            parse_mode: 'HTML',
        }).catch(() => { })
    }
}
