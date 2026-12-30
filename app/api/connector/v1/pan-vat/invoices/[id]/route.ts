import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { isValidUuid } from '@/lib/connector-v1/serializer'
import {
    getPanVatStoresAndMapping,
    serializePanVatInvoice,
    type ActiveStoreInfo,
} from '@/lib/connector-v1/pan-vat-service'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/pan-vat/invoices/{id}
export async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const { id } = await context.params
        if (!isValidUuid(id)) {
            return connectorError('NOT_FOUND', `Invoice "${id}" not found.`, 404)
        }

        const supabase = await createAdminClient()
        const [{ data: row, error }, { stores }, auditRes] = await Promise.all([
            supabase.from('daraz_tax_invoices').select('*').eq('id', id).maybeSingle(),
            getPanVatStoresAndMapping(supabase),
            supabase
                .from('daraz_tax_invoice_audit_log')
                .select('*')
                .eq('invoice_id', id)
                .order('created_at', { ascending: false })
                .limit(20),
        ])

        if (error) throw error
        if (!row) {
            return connectorError('NOT_FOUND', `Invoice "${id}" not found.`, 404)
        }

        const storesByName = new Map<string, ActiveStoreInfo>()
        for (const s of stores) storesByName.set(s.name.toLowerCase(), s)

        return connectorOk({
            ...serializePanVatInvoice(row, storesByName),
            audit_log: auditRes.data || [],
        })
    } catch (err: any) {
        console.error('[ConnectorV1 GET /pan-vat/invoices/:id] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to load PAN/VAT invoice', 500)
    }
}
