import { NextRequest, NextResponse } from 'next/server'
import { syncDarazListingsAction } from '@/features/inventory/actions/daraz-listings-sync'

export const maxDuration = 300

// POST { storeId?: string } - syncs Daraz listings (never adds products to Inventory)
export async function POST(request: NextRequest) {
    try {
        const body = await request.json().catch(() => ({}))
        const result = await syncDarazListingsAction({ storeId: body?.storeId || undefined })
        return NextResponse.json(result)
    } catch (error: any) {
        console.error('Products Sync API Error:', error.message)
        return NextResponse.json({ success: false, error: 'Failed to sync products', details: error.message }, { status: 500 })
    }
}
