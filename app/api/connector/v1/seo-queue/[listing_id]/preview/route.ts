import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import {
    getSeoQueueMap,
    saveSeoQueueMap,
} from '@/lib/daraz/daily-analysis-service'
import { appendDailyAuditEntry } from '@/lib/daraz/daraz-live-updater'
import { saveListingDraft } from '@/lib/daraz/listings-service'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/seo-queue/{listing_id}/preview
// Muse submits generated title/description/highlights preview for Devid to review & approve in ERP.
// NEVER pushes to Daraz without Devid's explicit approval in the ERP report.
export async function POST(
    req: NextRequest,
    context: { params: Promise<{ listing_id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const { listing_id } = await context.params
        const body = await req.json().catch(() => null)
        if (!body || typeof body !== 'object') {
            return connectorError('VALIDATION', 'Invalid JSON request body.', 422)
        }

        const title = typeof body.title === 'string' ? body.title.trim() : null
        const description = typeof body.description === 'string' ? body.description.trim() : null
        const highlightsArr = Array.isArray(body.highlights)
            ? body.highlights.map((h: any) => String(h || '').trim()).filter(Boolean)
            : typeof body.highlights === 'string'
                ? body.highlights.split(/\r?\n/).map((h: string) => h.trim()).filter(Boolean)
                : null

        if (!title && !description && (!highlightsArr || highlightsArr.length === 0)) {
            return connectorError(
                'VALIDATION',
                'Provide at least one of title, description, or highlights for preview.',
                422
            )
        }

        const supabase = await createAdminClient()
        const { data: listing } = await supabase
            .from('daraz_listings')
            .select('*')
            .eq('id', listing_id)
            .maybeSingle()

        if (!listing) {
            return connectorError('NOT_FOUND', `Daraz listing "${listing_id}" not found.`, 404)
        }
        if (auth.ctx.scope.restricted && !auth.ctx.scope.allowedStoreIds.includes(listing.store_id)) {
            return connectorError('UNAUTHORIZED', 'You do not have permission for this seller account.', 403)
        }

        // Save as local draft only — never pushes to Daraz
        await saveListingDraft(
            auth.ctx.scope,
            listing_id,
            {
                title: title || undefined,
                description: description || undefined,
                highlights: highlightsArr ? highlightsArr.join('\n') : undefined,
            },
            'connector'
        )

        const nowIso = new Date().toISOString()
        const queueMap = await getSeoQueueMap(supabase)
        const existing = queueMap[listing_id]
        queueMap[listing_id] = {
            listing_id,
            product_id: listing.product_id,
            seller_sku: listing.seller_sku,
            store_id: listing.store_id,
            store_name: listing.seller_account || existing?.store_name || 'Unknown',
            daraz_item_id: listing.daraz_item_id || null,
            current_title: listing.title || null,
            current_description: listing.description || null,
            current_highlights: listing.highlights || null,
            issues: existing?.issues || (Array.isArray(listing.content_missing) ? listing.content_missing : []),
            status: 'preview_ready',
            requested_at: existing?.requested_at || nowIso,
            requested_by: existing?.requested_by || auth.ctx.userName,
            preview_title: title,
            preview_description: description,
            preview_highlights: highlightsArr,
            preview_notes: typeof body.notes === 'string' ? body.notes.trim() : null,
            preview_submitted_at: nowIso,
            preview_submitted_by: auth.ctx.userName,
        }
        await saveSeoQueueMap(supabase, queueMap)

        const audit = await appendDailyAuditEntry(supabase, {
            actor_id: auth.ctx.userId,
            actor_name: auth.ctx.userName,
            source: 'api',
            action: 'seo_preview_submitted',
            store_id: listing.store_id,
            store_name: listing.seller_account || 'Unknown',
            seller_sku: listing.seller_sku,
            product_id: listing.product_id,
            listing_id,
            before: { title: listing.title },
            after: { preview_title: title, seo_status: 'preview_ready' },
            verified: null,
            verification_note: 'Saved as preview draft — awaiting human approval in ERP before Daraz push',
            success: true,
        })

        return connectorOk({
            ...queueMap[listing_id],
            audit_id: audit.id,
        })
    } catch (err: any) {
        console.error('[ConnectorV1 POST /seo-queue/:listing_id/preview] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to save SEO preview', 500)
    }
}
