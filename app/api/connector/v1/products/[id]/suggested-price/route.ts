import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import {
    computeProductPricingAndProfit,
    fetchVisibleDraftById,
    toNumberOrNull,
} from '@/lib/connector-v1/serializer'
import {
    calculateDarazFeeBreakdown,
    DEFAULT_OTHER_FEES,
} from '@/features/sales/utils/daraz-fee-calculator'
import { lookupExactDarazCommission } from '@/lib/daraz/category-commission-service'

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/products/{id}/suggested-price
export async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const { id } = await context.params
        const supabase = await createAdminClient()
        const draft = await fetchVisibleDraftById(supabase, auth.ctx.scope, id)
        if (!draft) {
            return connectorError('NOT_FOUND', `Product "${id}" not found.`, 404)
        }

        const wholesale = toNumberOrNull(draft.wholesale_price)
        if (wholesale === null || wholesale <= 0) {
            return connectorError(
                'VALIDATION',
                'Wholesale price is missing on this product. Set wholesale_price first.',
                422,
                { reason: 'wholesale_missing' }
            )
        }

        const [pricing, commInfo] = await Promise.all([
            computeProductPricingAndProfit(supabase, draft),
            lookupExactDarazCommission(supabase, draft.category_path),
        ])

        // Compute payout & profit specifically at suggested_sales_price so callers always get
        // the exact payout & profit of the suggested price (plus current_profit if already priced)
        let payout = pricing.payout
        let profit = pricing.profit
        let totalDeductionPercent = pricing.total_deduction_percent

        if (pricing.suggested_sales_price !== null) {
            const otherFees =
                commInfo.otherFees && commInfo.otherFees.length > 0
                    ? commInfo.otherFees
                    : DEFAULT_OTHER_FEES
            const breakdown = calculateDarazFeeBreakdown({
                salesPrice: pricing.suggested_sales_price,
                categoryCommissionRate: commInfo.commissionRate,
                otherFees,
            })
            payout = Number(breakdown.netPayout.toFixed(2))
            profit = Number((breakdown.netPayout - wholesale).toFixed(2))
            totalDeductionPercent = Number(breakdown.totalEffectiveFeePercent.toFixed(2))
        }

        return connectorOk({
            wholesale_price: wholesale,
            suggested_sales_price: pricing.suggested_sales_price,
            suggested_campaign_price: pricing.suggested_campaign_price,
            suggested_m_campaign_price: pricing.suggested_m_campaign_price,
            commission_percent: pricing.commission_percent,
            total_deduction_percent: totalDeductionPercent,
            payout,
            profit,
            breakeven_price: pricing.breakeven_price,
        })
    } catch (err: any) {
        console.error('[ConnectorV1 GET /products/:id/suggested-price] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to calculate suggested price', 500)
    }
}
