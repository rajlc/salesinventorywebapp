import { randomUUID } from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    authenticateConnectorRequest,
    type ConnectorTokenScope,
} from '@/lib/claude/connector-auth'
import type { ListingScope } from '@/lib/daraz/listing-access'

export type ConnectorErrorCode =
    | 'NOT_FOUND'
    | 'VALIDATION'
    | 'UNAUTHORIZED'
    | 'CONFLICT'
    | 'DUPLICATE_INVOICE'
    | 'LOCKED'
    | 'RATE_LIMIT'
    | 'INTERNAL'

export function withConnectorCors<T extends Response>(res: T): T {
    res.headers.set('Access-Control-Allow-Origin', '*')
    res.headers.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
    res.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key, x-api-key')
    return res
}

export function connectorOptionsResponse(): NextResponse {
    return withConnectorCors(new NextResponse(null, { status: 204 }))
}

export function connectorOk(
    data: unknown,
    status = 200,
    extraTopLevel?: Record<string, unknown>
): NextResponse {
    return withConnectorCors(
        NextResponse.json(
            {
                success: true,
                data,
                ...(extraTopLevel || {}),
            },
            { status }
        )
    )
}

export function connectorError(
    code: ConnectorErrorCode,
    message: string,
    status: number,
    details?: Record<string, unknown>
): NextResponse {
    return withConnectorCors(
        NextResponse.json(
            {
                success: false,
                error: {
                    code,
                    message,
                    ...(details || {}),
                },
            },
            { status }
        )
    )
}

export interface ConnectorAuthContext {
    scope: ListingScope
    userId: string
    userName: string
    tokenId?: string
    tokenScopes: ConnectorTokenScope[]
}

export async function requireConnectorAuth(
    req: NextRequest,
    requiredScope: ConnectorTokenScope = 'read'
): Promise<{ ok: true; ctx: ConnectorAuthContext } | { ok: false; response: NextResponse }> {
    const auth = await authenticateConnectorRequest(req)
    if (!auth.ok || !auth.scope || !auth.scope.userId) {
        const httpStatus = auth.status === 403 ? 403 : 401
        return {
            ok: false,
            response: connectorError(
                'UNAUTHORIZED',
                auth.error || 'Unauthorized. Provide Authorization: Bearer <CONNECTOR_TOKEN>.',
                httpStatus
            ),
        }
    }

    const tokenScopes = auth.tokenScopes || ['read', 'write', 'qc']
    if (!tokenScopes.includes(requiredScope)) {
        return {
            ok: false,
            response: connectorError(
                'UNAUTHORIZED',
                `Token does not have required "${requiredScope}" scope.`,
                403
            ),
        }
    }

    if ((requiredScope === 'write' || requiredScope === 'qc') && auth.scope.restricted && !auth.scope.canEdit) {
        return {
            ok: false,
            response: connectorError(
                'UNAUTHORIZED',
                'This staff account has view-only permission for Daraz Listing.',
                403
            ),
        }
    }

    let userName = 'API Automation'
    if (auth.scope.userId && auth.scope.userId !== '__master__') {
        try {
            const admin = await createAdminClient()
            const { data: profile } = await admin
                .from('user_profiles')
                .select('full_name, email')
                .eq('id', auth.scope.userId)
                .maybeSingle()
            if (profile?.full_name) userName = String(profile.full_name)
            else if (profile?.email) userName = String(profile.email)
        } catch {
            // best-effort actor label
        }
    }

    return {
        ok: true,
        ctx: {
            scope: auth.scope,
            userId: auth.scope.userId,
            userName,
            tokenId: auth.tokenId,
            tokenScopes,
        },
    }
}

// ── Idempotency Helpers ─────────────────────────────────────────────────────

export function extractIdempotencyKey(req: NextRequest, body?: any): string | null {
    const fromBody = typeof body?.idempotency_key === 'string' ? body.idempotency_key.trim() : ''
    if (fromBody) return fromBody.slice(0, 160)
    const fromHeader = (req.headers.get('idempotency-key') || '').trim()
    if (fromHeader) return fromHeader.slice(0, 160)
    return null
}

interface StoredIdempotentEntry {
    key: string
    endpoint: string
    status: number
    body: any
    at: string
}

export function findProductIdempotentReplay(
    draft: { attributes?: Record<string, any> | null } | null | undefined,
    endpoint: string,
    idempotencyKey: string | null
): NextResponse | null {
    if (!idempotencyKey || !draft?.attributes) return null
    const list = draft.attributes._connector_idempotency
    if (!Array.isArray(list)) return null
    const hit = list.find(
        (item: any) =>
            item &&
            typeof item === 'object' &&
            item.key === idempotencyKey &&
            item.endpoint === endpoint
    ) as StoredIdempotentEntry | undefined
    if (!hit) return null
    const res = withConnectorCors(NextResponse.json(hit.body, { status: hit.status || 200 }))
    res.headers.set('X-Idempotent-Replay', 'true')
    return res
}

export function recordProductIdempotentResponse(
    attributes: Record<string, any>,
    endpoint: string,
    idempotencyKey: string | null,
    status: number,
    responseBody: any
): Record<string, any> {
    if (!idempotencyKey) return attributes
    const prev: StoredIdempotentEntry[] = Array.isArray(attributes._connector_idempotency)
        ? attributes._connector_idempotency
        : []
    const filtered = prev.filter((item) => !(item?.key === idempotencyKey && item?.endpoint === endpoint))
    filtered.push({
        key: idempotencyKey,
        endpoint,
        status,
        body: responseBody,
        at: new Date().toISOString(),
    })
    return {
        ...attributes,
        _connector_idempotency: filtered.slice(-30),
    }
}

const GLOBAL_IDEMPOTENCY_SETTINGS_KEY = 'connector_v1_create_idempotency'

export async function findGlobalIdempotentReplay(
    supabase: any,
    userId: string,
    endpoint: string,
    idempotencyKey: string | null
): Promise<NextResponse | null> {
    if (!idempotencyKey) return null
    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', GLOBAL_IDEMPOTENCY_SETTINGS_KEY)
            .maybeSingle()
        const entries: any[] = Array.isArray(data?.value?.entries) ? data.value.entries : []
        const hit = entries.find(
            (e) => e && e.userId === userId && e.endpoint === endpoint && e.key === idempotencyKey
        )
        if (!hit) return null
        const res = withConnectorCors(NextResponse.json(hit.body, { status: hit.status || 200 }))
        res.headers.set('X-Idempotent-Replay', 'true')
        return res
    } catch {
        return null
    }
}

export async function saveGlobalIdempotentResponse(
    supabase: any,
    userId: string,
    endpoint: string,
    idempotencyKey: string | null,
    status: number,
    body: any
): Promise<void> {
    if (!idempotencyKey) return
    try {
        const { data } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', GLOBAL_IDEMPOTENCY_SETTINGS_KEY)
            .maybeSingle()
        const entries: any[] = Array.isArray(data?.value?.entries) ? data.value.entries : []
        const filtered = entries.filter(
            (e) => !(e && e.userId === userId && e.endpoint === endpoint && e.key === idempotencyKey)
        )
        filtered.push({
            userId,
            endpoint,
            key: idempotencyKey,
            status,
            body,
            at: new Date().toISOString(),
        })
        await supabase.from('app_settings').upsert(
            {
                key: GLOBAL_IDEMPOTENCY_SETTINGS_KEY,
                value: { entries: filtered.slice(-150) },
                updated_at: new Date().toISOString(),
            },
            { onConflict: 'key' }
        )
    } catch (err) {
        console.warn('[ConnectorV1] Failed to persist create idempotency:', err)
    }
}

// ── Activity Log Helpers ────────────────────────────────────────────────────

export interface DraftActivityEntry {
    id: string
    at: string
    actor_id: string
    actor_name: string
    source: 'api' | 'manual' | 'generate_ai'
    action: string
    summary: string
    changes?: Record<string, unknown>
}

export function appendDraftActivity(
    attributes: Record<string, any>,
    entry: Omit<DraftActivityEntry, 'id' | 'at'>
): Record<string, any> {
    const prev: DraftActivityEntry[] = Array.isArray(attributes._activity_log)
        ? attributes._activity_log
        : []
    const next: DraftActivityEntry[] = [
        ...prev,
        {
            id: randomUUID(),
            at: new Date().toISOString(),
            ...entry,
        },
    ].slice(-50)
    return {
        ...attributes,
        _activity_log: next,
    }
}
