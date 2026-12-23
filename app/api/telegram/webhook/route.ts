import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    getTelegramBotSettings,
    processTelegramUpdate,
} from '@/lib/daraz/telegram-bot-service'

export const maxDuration = 60

// POST /api/telegram/webhook
// Receives Telegram Bot updates: messages, inline_query (@BotName live autocomplete), and callback_query (Confirm/Cancel buttons)
export async function POST(req: NextRequest) {
    try {
        const supabase = await createAdminClient()
        const settings = await getTelegramBotSettings(supabase)

        if (!settings.enabled || !settings.bot_token) {
            return NextResponse.json({ ok: true, ignored: 'disabled' })
        }

        // Verify Telegram secret header if configured
        const incomingSecret = req.headers.get('x-telegram-bot-api-secret-token') || ''
        if (settings.webhook_secret && incomingSecret !== settings.webhook_secret) {
            return NextResponse.json({ ok: false, error: 'Invalid webhook secret' }, { status: 401 })
        }

        const update = await req.json().catch(() => null)
        if (!update) return NextResponse.json({ ok: true })

        await processTelegramUpdate(supabase, update, settings)
        return NextResponse.json({ ok: true })
    } catch (err: any) {
        console.error('[Telegram Webhook] Error:', err?.message || err)
        // Always return 200 to Telegram so it doesn't endlessly retry a bad update
        return NextResponse.json({ ok: true })
    }
}
