import { NextRequest, NextResponse, after } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { requireApiAuth } from '@/lib/auth/api-auth'
import { syncSingleDarazOrderAction } from '@/features/sales/actions/daraz-sync-order'
import {
    enqueueReturnOrderAlerts,
    normalizeReturnAlertStatus,
    waitAndFlushReturnOrderAlerts,
} from '@/lib/daraz/return-order-alert-service'

export const maxDuration = 60

export async function POST(request: NextRequest) {
    const authErr = await requireApiAuth()
    if (authErr) return authErr

    try {
        const body = await request.json()
        const { orderId, storeId } = body

        if (!orderId || !storeId) {
            return NextResponse.json({ error: 'Order ID and Store ID are required' }, { status: 400 })
        }

        const result = await syncSingleDarazOrderAction(String(orderId), String(storeId))

        const newNormReturn = normalizeReturnAlertStatus(result.newStatus)
        const prevNormReturn = normalizeReturnAlertStatus(result.previousStatus)
        if (newNormReturn && newNormReturn !== prevNormReturn) {
            try {
                const supabase = await createAdminClient()
                const enqueueRes = await enqueueReturnOrderAlerts(supabase, [
                    {
                        orderNumber: result.orderNumber || String(orderId),
                        orderId: String(orderId),
                        storeId: String(storeId),
                        orderStatus: newNormReturn,
                        orderAmount: result.orderAmount || 0,
                    },
                ])
                if (enqueueRes.isBatchLeader) {
                    after(async () => {
                        await waitAndFlushReturnOrderAlerts(createAdminClient, enqueueRes.waitMs)
                    })
                }
            } catch (retErr: any) {
                console.warn('[Order Refresh] Return alert queue warning:', retErr?.message)
            }
        }

        return NextResponse.json({
            success: true,
            message: 'Order refreshed successfully',
            newStatus: result.newStatus
        })

    } catch (error: any) {
        console.error('Order Refresh API Error:', error.message)
        return NextResponse.json({
            error: 'Failed to refresh order',
            details: error.message
        }, { status: 500 })
    }
}
