import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getRequestListingScope } from '@/lib/daraz/listing-access'
import {
    callTelegramApi,
    configureAndSaveTelegramBot,
    getTelegramBotSettings,
} from '@/lib/daraz/telegram-bot-service'

// POST /api/daraz/ai-support/telegram
// { action: 'save', bot_token?, allowed_chat_ids, enabled? }
// { action: 'test', chat_id? }
export async function POST(req: NextRequest) {
    try {
        const scope = await getRequestListingScope()
        if (!scope.userId) {
            return NextResponse.json({ success: false, error: 'Not authenticated' }, { status: 401 })
        }
        if (!scope.canEdit) {
            return NextResponse.json({ success: false, error: 'You have view-only permission' }, { status: 403 })
        }

        const body = await req.json().catch(() => ({}))
        const supabase = await createAdminClient()

        if (body.action === 'test') {
            const cfg = await getTelegramBotSettings(supabase)
            if (!cfg.bot_token) {
                return NextResponse.json({ success: false, error: 'Save your Telegram Bot Token first.' }, { status: 400 })
            }
            const targetChatId = String(body.chat_id || cfg.allowed_chat_ids[0] || '').trim()
            if (!targetChatId) {
                return NextResponse.json(
                    { success: false, error: 'Add at least one Authorized Telegram User/Chat ID first (send /myid to your bot).' },
                    { status: 400 }
                )
            }
            await callTelegramApi(cfg.bot_token, 'sendMessage', {
                chat_id: targetChatId,
                text: `✅ <b>Bagmati Traders ERP — Daraz AI Support Connected!</b>\nType <code>/</code> for commands or type <code>@${cfg.bot_username} </code> to search products live.`,
                parse_mode: 'HTML',
            })
            return NextResponse.json({ success: true, message: `Test message sent to Telegram ID ${targetChatId}!` })
        }

        const origin =
            req.headers.get('origin') ||
            process.env.NEXT_PUBLIC_APP_URL ||
            'https://www.daraz.sajhacart.com.np'

        const saved = await configureAndSaveTelegramBot(supabase, {
            bot_token: typeof body.bot_token === 'string' ? body.bot_token : undefined,
            allowed_chat_ids: body.allowed_chat_ids,
            enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
            origin,
        })

        const isHttps = /^https:\/\//i.test(saved.webhook_url)
        const inlineWarn = !saved.supports_inline_queries
            ? ' Note: Live @ search is still OFF in @BotFather — send /setinline to @BotFather to turn it on!'
            : ''
        return NextResponse.json({
            success: true,
            telegram: {
                enabled: saved.enabled,
                connected: Boolean(saved.bot_token && saved.bot_username),
                bot_username: saved.bot_username,
                allowed_chat_ids: saved.allowed_chat_ids,
                webhook_url: saved.webhook_url,
                connected_at: saved.connected_at,
                supports_inline_queries: Boolean(saved.supports_inline_queries),
                masked_token: saved.bot_token
                    ? `${saved.bot_token.slice(0, 6)}•••${saved.bot_token.slice(-4)}`
                    : '',
            },
            message:
                (isHttps
                    ? `Connected @${saved.bot_username} & registered webhook + slash commands!`
                    : `Verified @${saved.bot_username} & registered slash commands! (Webhook auto-activates once saved from your HTTPS live domain.)`) +
                inlineWarn,
        })
    } catch (err: any) {
        console.error('[API POST /api/daraz/ai-support/telegram] Error:', err)
        return NextResponse.json({ success: false, error: err?.message || 'Telegram setup failed' }, { status: 500 })
    }
}
