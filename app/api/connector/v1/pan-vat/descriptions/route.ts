import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import {
    getPanVatStoresAndMapping,
    PAN_VAT_ALLOWED_DESCRIPTIONS,
    PAN_VAT_DESCRIPTIONS,
} from '@/lib/connector-v1/pan-vat-service'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/pan-vat/descriptions
// Returns exact allowed description enum, ERP stores, and PDF seller-name -> ERP store mapping.
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const supabase = await createAdminClient()
        const { stores, seller_name_mapping } = await getPanVatStoresAndMapping(supabase)

        return connectorOk({
            descriptions: PAN_VAT_ALLOWED_DESCRIPTIONS,
            items: PAN_VAT_DESCRIPTIONS,
            stores,
            seller_name_mapping,
        })
    } catch (err: any) {
        console.error('[ConnectorV1 GET /pan-vat/descriptions] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to load descriptions', 500)
    }
}
