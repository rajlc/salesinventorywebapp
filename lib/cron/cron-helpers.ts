import { randomBytes } from 'crypto'
import type { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { authenticateConnectorRequest } from '@/lib/claude/connector-auth'

export const CRON_SYNC_HISTORY_KEY = 'cron_sync_history'

export interface CronRunRecord {
    run_id: string
    job: string
    status: 'running' | 'success' | 'partial' | 'failed'
    started_at: string
    started_at_npt: string
    finished_at?: string | null
    finished_at_npt?: string | null
    elapsed_ms?: number | null
    summary?: string | null
    details?: unknown
    error?: string | null
}

export interface CronJobHistoryBucket {
    latest: CronRunRecord | null
    recent: CronRunRecord[]
}

export type CronHistoryMap = Record<string, CronJobHistoryBucket>

export function formatNepalTimestamp(date = new Date()): string {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Kathmandu',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
        }).formatToParts(date)
        const map = Object.fromEntries(parts.map((p) => [p.type, p.value]))
        return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second} NPT`
    } catch {
        return date.toISOString()
    }
}

export function createCronRunId(jobKey: string): string {
    return `${jobKey}_${Date.now()}_${randomBytes(3).toString('hex')}`
}

/**
 * Authorizes cron invocations via:
 *  - CRON_SECRET in `Authorization: Bearer <secret>`, `x-cron-secret`, or `?secret=<secret>`
 *  - Valid Staff Connector Token (`Authorization: Bearer <connector_token>`)
 *  - If CRON_SECRET is not configured in env, permits invocation (matches existing cron routes)
 */
export async function authorizeCronRequest(req: NextRequest): Promise<boolean> {
    const cronSecret = process.env.CRON_SECRET?.trim()
    if (cronSecret) {
        const authHeader = (req.headers.get('authorization') || '').trim()
        const cronHeader = (req.headers.get('x-cron-secret') || '').trim()
        const querySecret = (req.nextUrl.searchParams.get('secret') || '').trim()

        if (
            authHeader === cronSecret ||
            authHeader === `Bearer ${cronSecret}` ||
            cronHeader === cronSecret ||
            querySecret === cronSecret
        ) {
            return true
        }
    }

    try {
        const connAuth = await authenticateConnectorRequest(req)
        if (connAuth.ok) return true
    } catch {
        // ignore connector auth errors
    }

    if (!cronSecret) return true
    return false
}

/**
 * Determines whether the cron route should run asynchronously via Next.js `after()`
 * and return an immediate 200 OK (prevents cron-job.org 30-second HTTP timeouts).
 */
export function shouldRunCronAsync(req: NextRequest, defaultAsync: boolean = true): boolean {
    const sp = req.nextUrl.searchParams
    const waitParam = (sp.get('wait') || '').toLowerCase()
    const syncParam = (sp.get('sync') || '').toLowerCase()
    const asyncParam = (sp.get('async') || '').toLowerCase()

    if (waitParam === 'true' || waitParam === '1' || syncParam === 'true' || syncParam === '1') {
        return false
    }
    if (asyncParam === 'false' || asyncParam === '0') {
        return false
    }
    if (asyncParam === 'true' || asyncParam === '1') {
        return true
    }

    const ua = (req.headers.get('user-agent') || '').toLowerCase()
    if (ua.includes('cron-job.org')) {
        return true
    }

    return defaultAsync
}

export async function getAllCronHistory(): Promise<CronHistoryMap> {
    try {
        const supabase = await createAdminClient()
        const { data, error } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', CRON_SYNC_HISTORY_KEY)
            .maybeSingle()

        if (!error && data?.value && typeof data.value === 'object') {
            return data.value as CronHistoryMap
        }
    } catch (err: any) {
        console.warn('[CronHistory] Read warning:', err?.message)
    }
    return {}
}

/**
 * Checks whether the same cron job is already running within `maxAgeMs` (default 4 minutes).
 */
export async function checkRunningCronGuard(
    jobKey: string,
    maxAgeMs: number = 4 * 60 * 1000
): Promise<{ isRunning: boolean; latest?: CronRunRecord | null }> {
    const history = await getAllCronHistory()
    const latest = history[jobKey]?.latest
    if (!latest || latest.status !== 'running') {
        return { isRunning: false, latest }
    }
    const startedMs = Date.parse(latest.started_at)
    if (!isNaN(startedMs) && Date.now() - startedMs < maxAgeMs) {
        return { isRunning: true, latest }
    }
    return { isRunning: false, latest }
}

/**
 * Saves or updates a cron run entry in `app_settings` (`cron_sync_history`).
 * Retains the latest 5 runs per job key.
 */
export async function recordCronRun(
    jobKey: string,
    record: CronRunRecord
): Promise<void> {
    try {
        const supabase = await createAdminClient()
        const history = await getAllCronHistory()
        const bucket: CronJobHistoryBucket = history[jobKey] || { latest: null, recent: [] }

        const filtered = (bucket.recent || []).filter((r) => r.run_id !== record.run_id)
        const nextRecent = [record, ...filtered].slice(0, 5)

        const nextHistory: CronHistoryMap = {
            ...history,
            [jobKey]: {
                latest: record,
                recent: nextRecent,
            },
        }

        await supabase.from('app_settings').upsert(
            {
                key: CRON_SYNC_HISTORY_KEY,
                value: nextHistory,
                updated_at: new Date().toISOString(),
            },
            { onConflict: 'key' }
        )
    } catch (err: any) {
        console.warn(`[CronHistory] Save warning for ${jobKey}:`, err?.message)
    }
}
