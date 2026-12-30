import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { loadLookups } from '@/lib/connector-v1/serializer'
import { getPanVatStoresAndMapping } from '@/lib/connector-v1/pan-vat-service'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/stores
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const supabase = await createAdminClient()
        const [lookups, panVatStores] = await Promise.all([
            loadLookups(supabase, auth.ctx.scope),
            getPanVatStoresAndMapping(supabase),
        ])

        const companyById = new Map(panVatStores.stores.map((s) => [s.id, s.company]))
        const aliasesByStore = new Map<string, string[]>()
        for (const m of panVatStores.seller_name_mapping) {
            const k = m.erp_store_name.trim().toLowerCase()
            if (!aliasesByStore.has(k)) aliasesByStore.set(k, [])
            aliasesByStore.get(k)!.push(m.pdf_seller_name)
        }

        const enriched = lookups.allStores.map((s) => ({
            ...s,
            company: companyById.get(s.id) || null,
            seller_aliases: aliasesByStore.get(s.name.trim().toLowerCase()) || [],
        }))

        return connectorOk(enriched)
    } catch (err: any) {
        console.error('[ConnectorV1 GET /stores] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to load stores', 500)
    }
}
