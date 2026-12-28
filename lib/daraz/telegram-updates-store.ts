const TELEGRAM_UPDATES_KEY = 'daraz_telegram_updates_log'
const TELEGRAM_AUDIT_KEY = 'daraz_telegram_command_audit'
const MAX_STORED_UPDATES = 500
const MAX_AUDIT_ENTRIES = 300

// Fast in-memory dedupe set (catches concurrent/immediate Telegram webhook retries before DB write settles)
const SEEN_UPDATE_IDS = new Set<number>()

export interface StoredTelegramUpdate {
    update_id: number
    message_id: number | null
    chat_id: string
    chat_title: string | null
    chat_type: string | null
    sender_id: string | null
    sender_name: string | null
    sender_username: string | null
    sender_is_bot: boolean
    text: string
    caption: string | null
    has_photo: boolean
    photo_file_id: string | null
    reply_to_message_id: number | null
    update_type: 'message' | 'callback_query' | 'inline_query' | 'other'
    created_at: string
    ack_status: 'pending' | 'done' | 'ignored'
    ack_note?: string | null
    ack_at?: string | null
    ack_by?: string | null
}

export interface TelegramCommandAuditEntry {
    at: string
    chat_id: string
    actor_id: string
    actor_name: string
    command: string
    action_type: string
    product_id?: string | null
    product_name?: string | null
    changes?: Array<{ store_name: string; seller_sku: string; old_val: any; new_val: any; verified?: boolean }>
    status: 'proposed' | 'confirmed' | 'cancelled' | 'fast_executed' | 'failed' | 'skipped' | 'denied'
    note?: string | null
}

function buildSenderName(from: any): string | null {
    if (!from) return null
    const full = [from.first_name, from.last_name].filter(Boolean).join(' ').trim()
    return full || from.username || (from.id ? String(from.id) : null)
}

export function extractStoredTelegramUpdate(update: any): StoredTelegramUpdate | null {
    const updateId = Number(update?.update_id)
    if (!Number.isFinite(updateId) || updateId <= 0) return null

    if (update.message || update.edited_message) {
        const msg = update.message || update.edited_message
        const photos = Array.isArray(msg.photo) ? msg.photo : []
        const largestPhoto = photos.length > 0 ? photos[photos.length - 1] : null
        const createdIso =
            typeof msg.date === 'number' && msg.date > 0
                ? new Date(msg.date * 1000).toISOString()
                : new Date().toISOString()
        return {
            update_id: updateId,
            message_id: typeof msg.message_id === 'number' ? msg.message_id : null,
            chat_id: msg.chat?.id != null ? String(msg.chat.id) : '',
            chat_title: msg.chat?.title ? String(msg.chat.title) : null,
            chat_type: msg.chat?.type ? String(msg.chat.type) : null,
            sender_id: msg.from?.id != null ? String(msg.from.id) : null,
            sender_name: buildSenderName(msg.from),
            sender_username: msg.from?.username ? String(msg.from.username) : null,
            sender_is_bot: Boolean(msg.from?.is_bot),
            text: typeof msg.text === 'string' ? msg.text : typeof msg.caption === 'string' ? msg.caption : '',
            caption: typeof msg.caption === 'string' ? msg.caption : null,
            has_photo: photos.length > 0,
            photo_file_id: largestPhoto?.file_id ? String(largestPhoto.file_id) : null,
            reply_to_message_id:
                typeof msg.reply_to_message?.message_id === 'number' ? msg.reply_to_message.message_id : null,
            update_type: 'message',
            created_at: createdIso,
            ack_status: 'pending',
        }
    }

    if (update.callback_query) {
        const cq = update.callback_query
        return {
            update_id: updateId,
            message_id: typeof cq.message?.message_id === 'number' ? cq.message.message_id : null,
            chat_id: cq.message?.chat?.id != null ? String(cq.message.chat.id) : cq.from?.id != null ? String(cq.from.id) : '',
            chat_title: cq.message?.chat?.title ? String(cq.message.chat.title) : null,
            chat_type: cq.message?.chat?.type ? String(cq.message.chat.type) : null,
            sender_id: cq.from?.id != null ? String(cq.from.id) : null,
            sender_name: buildSenderName(cq.from),
            sender_username: cq.from?.username ? String(cq.from.username) : null,
            sender_is_bot: Boolean(cq.from?.is_bot),
            text: typeof cq.data === 'string' ? cq.data : '',
            caption: null,
            has_photo: false,
            photo_file_id: null,
            reply_to_message_id: null,
            update_type: 'callback_query',
            created_at: new Date().toISOString(),
            ack_status: 'pending',
        }
    }

    if (update.inline_query) {
        const iq = update.inline_query
        return {
            update_id: updateId,
            message_id: null,
            chat_id: iq.from?.id != null ? String(iq.from.id) : '',
            chat_title: null,
            chat_type: iq.chat_type ? String(iq.chat_type) : null,
            sender_id: iq.from?.id != null ? String(iq.from.id) : null,
            sender_name: buildSenderName(iq.from),
            sender_username: iq.from?.username ? String(iq.from.username) : null,
            sender_is_bot: Boolean(iq.from?.is_bot),
            text: typeof iq.query === 'string' ? iq.query : '',
            caption: null,
            has_photo: false,
            photo_file_id: null,
            reply_to_message_id: null,
            update_type: 'inline_query',
            created_at: new Date().toISOString(),
            ack_status: 'pending',
        }
    }

    return {
        update_id: updateId,
        message_id: null,
        chat_id: '',
        chat_title: null,
        chat_type: null,
        sender_id: null,
        sender_name: null,
        sender_username: null,
        sender_is_bot: false,
        text: '',
        caption: null,
        has_photo: false,
        photo_file_id: null,
        reply_to_message_id: null,
        update_type: 'other',
        created_at: new Date().toISOString(),
        ack_status: 'pending',
    }
}

async function loadUpdatesMap(supabase: any): Promise<Record<string, StoredTelegramUpdate>> {
    const { data } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', TELEGRAM_UPDATES_KEY)
        .maybeSingle()
    const raw = data?.value?.updates
    return raw && typeof raw === 'object' ? { ...raw } : {}
}

async function saveUpdatesMap(supabase: any, map: Record<string, StoredTelegramUpdate>) {
    const entries = Object.entries(map)
        .sort((a, b) => Number(b[0]) - Number(a[0]))
        .slice(0, MAX_STORED_UPDATES)
    await supabase.from('app_settings').upsert(
        {
            key: TELEGRAM_UPDATES_KEY,
            value: { updates: Object.fromEntries(entries) },
            updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
    )
}

/**
 * Records an incoming Telegram webhook update (from any group/DM) and deduplicates by update_id.
 * Returns { duplicate: true } if this update_id was already processed (Telegram retry protection).
 */
export async function recordAndDedupeTelegramUpdate(
    supabase: any,
    update: any
): Promise<{ duplicate: boolean; record: StoredTelegramUpdate | null }> {
    const rec = extractStoredTelegramUpdate(update)
    if (!rec) return { duplicate: false, record: null }

    // 1. Fast in-memory dedupe check
    if (SEEN_UPDATE_IDS.has(rec.update_id)) {
        return { duplicate: true, record: rec }
    }

    // 2. Persistent DB dedupe check + store
    try {
        const map = await loadUpdatesMap(supabase)
        const key = String(rec.update_id)
        if (map[key]) {
            SEEN_UPDATE_IDS.add(rec.update_id)
            return { duplicate: true, record: map[key] }
        }

        // Mark seen in memory immediately
        if (SEEN_UPDATE_IDS.size > 1500) {
            const first = SEEN_UPDATE_IDS.values().next().value
            if (first !== undefined) SEEN_UPDATE_IDS.delete(first)
        }
        SEEN_UPDATE_IDS.add(rec.update_id)

        // Store all messages & callbacks (skip high-frequency keystroke inline_queries from cluttering the feed)
        if (rec.update_type !== 'inline_query') {
            map[key] = rec
            await saveUpdatesMap(supabase, map)
        }
        return { duplicate: false, record: rec }
    } catch (err: any) {
        console.warn('[TelegramUpdatesStore] Dedupe/store warning:', err?.message)
        SEEN_UPDATE_IDS.add(rec.update_id)
        return { duplicate: false, record: rec }
    }
}

export async function markTelegramUpdateAckedInternal(
    supabase: any,
    updateId: number,
    status: 'done' | 'ignored',
    note?: string,
    actorName = 'ERP Webhook'
): Promise<StoredTelegramUpdate | null> {
    if (!Number.isFinite(updateId) || updateId <= 0) return null
    try {
        const map = await loadUpdatesMap(supabase)
        const key = String(updateId)
        const rec = map[key]
        if (!rec) return null
        rec.ack_status = status
        rec.ack_note = note || null
        rec.ack_at = new Date().toISOString()
        rec.ack_by = actorName
        map[key] = rec
        await saveUpdatesMap(supabase, map)
        return rec
    } catch {
        return null
    }
}

export async function listStoredTelegramUpdates(
    supabase: any,
    opts?: {
        chatId?: string | null
        afterUpdateId?: number | null
        ackStatus?: 'all' | 'pending' | 'done' | 'ignored'
        limit?: number
    }
): Promise<{
    updates: StoredTelegramUpdate[]
    next_after_update_id: number
    total_stored: number
}> {
    const map = await loadUpdatesMap(supabase)
    const all = Object.values(map)
    const chatFilter = (opts?.chatId || '').trim()
    const afterId = typeof opts?.afterUpdateId === 'number' && Number.isFinite(opts.afterUpdateId) ? opts.afterUpdateId : 0
    const ackFilter = opts?.ackStatus || 'all'
    const limit = Math.max(1, Math.min(200, Number(opts?.limit) || 50))

    const filtered = all
        .filter((u) => {
            if (u.sender_is_bot) return false
            if (chatFilter && u.chat_id !== chatFilter) return false
            if (afterId > 0 && u.update_id <= afterId) return false
            if (ackFilter !== 'all' && u.ack_status !== ackFilter) return false
            return true
        })
        .sort((a, b) => a.update_id - b.update_id)
        .slice(0, limit)

    const nextAfter = filtered.length > 0 ? filtered[filtered.length - 1].update_id : afterId

    return {
        updates: filtered,
        next_after_update_id: nextAfter,
        total_stored: all.length,
    }
}

export async function appendTelegramCommandAudit(
    supabase: any,
    entry: Omit<TelegramCommandAuditEntry, 'at'>
): Promise<void> {
    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', TELEGRAM_AUDIT_KEY)
            .maybeSingle()
        const existing: TelegramCommandAuditEntry[] = Array.isArray(data?.value?.entries) ? data.value.entries : []
        const next: TelegramCommandAuditEntry[] = [
            { at: new Date().toISOString(), ...entry },
            ...existing,
        ].slice(0, MAX_AUDIT_ENTRIES)
        await supabase.from('app_settings').upsert(
            {
                key: TELEGRAM_AUDIT_KEY,
                value: { entries: next },
                updated_at: new Date().toISOString(),
            },
            { onConflict: 'key' }
        )
    } catch (err: any) {
        console.warn('[TelegramAudit] Failed to append audit entry:', err?.message)
    }
}
