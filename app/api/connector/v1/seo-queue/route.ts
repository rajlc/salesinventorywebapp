import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { getSeoQueueMap } from '@/lib/daraz/daily-analysis-service'
import { resolveStoreRecord } from '@/lib/daraz/daraz-live-updater'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/seo-queue?store=&status=queued_for_muse|preview_ready|pushed|all
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const sp = req.nextUrl.searchParams
        const storeParam = (sp.get('store') || '').trim()
        const statusParam = (sp.get('status') || 'queued_for_muse').trim().toLowerCase()

        const supabase = await createAdminClient()
        let filterStoreId: string | null = null
        if (storeParam && storeParam.toLowerCase() !== 'all') {
            const rec = await resolveStoreRecord(supabase, storeParam)
            if (!rec) return connectorError('NOT_FOUND', `Store "${storeParam}" not found.`, 404)
            filterStoreId = rec.id
        }

        const queueMap = await getSeoQueueMap(supabase)
        let items = Object.values(queueMap)

        if (auth.ctx.scope.restricted) {
            const allowed = new Set(auth.ctx.scope.allowedStoreIds)
            items = items.filter((item) => allowed.has(item.store_id))
        }
        if (filterStoreId) {
            items = items.filter((item) => item.store_id === filterStoreId)
        }
        if (statusParam !== 'all') {
            items = items.filter((item) => item.status === statusParam)
        }

        items.sort((a, b) => (b.requested_at || '').localeCompare(a.requested_at || ''))
        return connectorOk(items)
    } catch (err: any) {
        console.error('[ConnectorV1 GET /seo-queue] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to load SEO queue', 500)
    }
}
