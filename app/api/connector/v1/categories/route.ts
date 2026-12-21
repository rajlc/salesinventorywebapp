import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import {
    resolveDarazCategoryByPath,
    searchDarazCategories,
    type DarazCategoryLeaf,
} from '@/lib/daraz/category-service'
import {
    calculateTotalCommissionPercent,
    getActiveDarazOtherFees,
    loadAllCategoryCommissions,
    matchExactCategoryCommission,
} from '@/lib/daraz/category-commission-service'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/categories?search=Hair+Removal&limit=10
// Also accepts ?path=Health+%26+Beauty+>+... for exact Daraz Seller Center path lookup
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const params = req.nextUrl.searchParams
        const pathParam = (params.get('path') || '').trim()
        const searchParam = (params.get('search') || params.get('q') || '').trim()
        const query = pathParam || searchParam
        const limit = Math.min(50, Math.max(1, parseInt(params.get('limit') || '10', 10) || 10))

        if (!query) {
            return connectorError(
                'VALIDATION',
                'Provide a "search" or "path" query parameter (e.g. GET /categories?search=Hair+Removal).',
                422
            )
        }

        const resultsMap = new Map<number, DarazCategoryLeaf & { exact_match?: boolean }>()

        if (pathParam || query.includes('>') || query.includes('›')) {
            const resolved = await resolveDarazCategoryByPath(query)
            if (resolved.matched) {
                resultsMap.set(resolved.matched.id, { ...resolved.matched, exact_match: true })
            }
            for (const s of resolved.suggestions) {
                if (!resultsMap.has(s.id)) {
                    resultsMap.set(s.id, { id: s.id, name: s.name, path: s.path })
                }
            }
        }

        if (resultsMap.size < limit) {
            const searched = await searchDarazCategories(query, limit)
            for (const s of searched) {
                if (!resultsMap.has(s.id)) {
                    resultsMap.set(s.id, { id: s.id, name: s.name, path: s.path })
                }
            }
        }

        const matchedLeaves = Array.from(resultsMap.values()).slice(0, limit)

        const supabase = await createAdminClient()
        const [commCache, otherFees] = await Promise.all([
            loadAllCategoryCommissions(supabase),
            getActiveDarazOtherFees(supabase),
        ])

        const enriched = matchedLeaves.map((cat) => {
            const matchedRate = matchExactCategoryCommission(commCache, cat.path)
            const rawRate = matchedRate !== null ? matchedRate : 12.0
            const totals = calculateTotalCommissionPercent(rawRate, otherFees)
            return {
                id: cat.id,
                name: cat.name,
                path: cat.path,
                exact_match: Boolean(cat.exact_match),
                commission_percent: totals.rawCommissionRate,
                total_commission_percent: totals.totalCommissionPercent,
                commission_matched: matchedRate !== null,
            }
        })

        return connectorOk(enriched)
    } catch (err: any) {
        console.error('[ConnectorV1 GET /categories] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to search categories', 500)
    }
}
