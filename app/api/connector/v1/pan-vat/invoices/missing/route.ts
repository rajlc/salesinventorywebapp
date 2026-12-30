import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import {
    isValidIsoDate,
    queryPanVatInvoices,
} from '@/lib/connector-v1/pan-vat-service'

export const maxDuration = 60

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/pan-vat/invoices/missing
// Query: start, end, store, company, page, per_page
// Equivalent to UI "Copy Missing Invoices List" — returns pending/unverified invoices + summary.
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const sp = req.nextUrl.searchParams
        const start = sp.get('start')
        const end = sp.get('end')

        if (start && !isValidIsoDate(start)) {
            return connectorError('VALIDATION', 'start must be YYYY-MM-DD.', 422)
        }
        if (end && !isValidIsoDate(end)) {
            return connectorError('VALIDATION', 'end must be YYYY-MM-DD.', 422)
        }

        const supabase = await createAdminClient()
        const result = await queryPanVatInvoices(supabase, {
            store: sp.get('store'),
            company: sp.get('company'),
            start,
            end,
            status: 'pending',
            page: sp.get('page') ? Number(sp.get('page')) : 1,
            per_page: sp.get('per_page') ? Number(sp.get('per_page')) : 500,
            sort: sp.get('sort') || 'period_start',
        })

        return connectorOk(result)
    } catch (err: any) {
        console.error('[ConnectorV1 GET /pan-vat/invoices/missing] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to load missing invoices', 500)
    }
}
