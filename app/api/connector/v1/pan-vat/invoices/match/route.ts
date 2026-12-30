import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import {
    findDuplicateInvoiceByNo,
    getPanVatStoresAndMapping,
    isValidIsoDate,
    queryPanVatInvoices,
    resolvePanVatDescription,
    resolvePanVatStore,
    serializePanVatInvoice,
    type ActiveStoreInfo,
} from '@/lib/connector-v1/pan-vat-service'

export const maxDuration = 60

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/pan-vat/invoices/match
// Body: { store, period_start, period_end, description, invoice_no? }
// Returns: { match: row|null, candidates: [rows same store+period], duplicate: row|null, resolved_store, resolved_description }
export async function POST(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const body = await req.json().catch(() => null)
        if (!body || typeof body !== 'object') {
            return connectorError('VALIDATION', 'Invalid JSON request body.', 422)
        }

        const rawStore = String(body.store || body.store_name || '').trim()
        const periodStart = String(body.period_start || body.start || '').trim()
        const periodEnd = String(body.period_end || body.end || '').trim()
        const rawDesc = String(body.description || '').trim()
        const invoiceNo = String(body.invoice_no || body.invoice_number || '').trim()

        if (!rawStore) {
            return connectorError('VALIDATION', 'store is required.', 422)
        }
        if (periodStart && !isValidIsoDate(periodStart)) {
            return connectorError('VALIDATION', 'period_start must be YYYY-MM-DD.', 422)
        }
        if (periodEnd && !isValidIsoDate(periodEnd)) {
            return connectorError('VALIDATION', 'period_end must be YYYY-MM-DD.', 422)
        }

        const supabase = await createAdminClient()
        const [{ stores }, matchedStore] = await Promise.all([
            getPanVatStoresAndMapping(supabase),
            resolvePanVatStore(supabase, rawStore),
        ])

        const storesByName = new Map<string, ActiveStoreInfo>()
        for (const s of stores) storesByName.set(s.name.toLowerCase(), s)

        // 1. Check duplicate invoice_no across the whole table first
        let duplicate: ReturnType<typeof serializePanVatInvoice> | null = null
        if (invoiceNo) {
            const dupRow = await findDuplicateInvoiceByNo(supabase, invoiceNo)
            if (dupRow) duplicate = serializePanVatInvoice(dupRow, storesByName)
        }

        if (!matchedStore) {
            return connectorOk({
                match: null,
                candidates: [],
                duplicate,
                resolved_store: null,
                resolved_description: resolvePanVatDescription(rawDesc)?.value || null,
            })
        }

        // 2. Load all candidates for same store + overlapping period
        const queried = await queryPanVatInvoices(supabase, {
            store: matchedStore.name,
            start: periodStart || null,
            end: periodEnd || null,
            page: 1,
            per_page: 500,
            sort: 'period_start',
        })

        const candidates = queried.invoices
        const descDef = resolvePanVatDescription(rawDesc)
        const targetDescLower = (descDef?.value || rawDesc).toLowerCase()

        // Prefer exact period_start & period_end + description match, else overlapping period + description match (preferring pending)
        let match =
            candidates.find(
                (c) =>
                    c.description.toLowerCase() === targetDescLower &&
                    (!periodStart || c.period_start === periodStart) &&
                    (!periodEnd || c.period_end === periodEnd) &&
                    c.status === 'pending'
            ) ||
            candidates.find(
                (c) =>
                    c.description.toLowerCase() === targetDescLower &&
                    (!periodStart || c.period_start === periodStart) &&
                    (!periodEnd || c.period_end === periodEnd)
            ) ||
            candidates.find(
                (c) => c.description.toLowerCase() === targetDescLower && c.status === 'pending'
            ) ||
            candidates.find((c) => c.description.toLowerCase() === targetDescLower) ||
            null

        return connectorOk({
            match,
            candidates,
            duplicate,
            resolved_store: matchedStore,
            resolved_description: descDef?.value || null,
        })
    } catch (err: any) {
        console.error('[ConnectorV1 POST /pan-vat/invoices/match] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to match PAN/VAT invoice', 500)
    }
}
