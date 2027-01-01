'use server'

import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { after } from 'next/server'
import { completePlanForProduct } from './plan-actions'

// ============================================================================
// TYPES
// ============================================================================

export interface Purchase {
    id: string
    purchase_date: string
    product_id: string
    product?: {
        product_name: string
    }
    quantity: number
    unit_amount: number
    total_amount: number
    supplier_id: string
    supplier?: {
        supplier_name: string
    }
    payment_type: 'Cash' | 'Due' | 'Online' | 'Others'
    purchase_type?: string
    purchase_name?: string
    remarks?: string
    created_at: string
    created_by?: string
}

export interface CreatePurchaseData {
    purchase_date?: string
    product_id: string
    quantity: number
    unit_amount: number
    total_amount: number
    supplier_id: string
    payment_type: string
    purchase_type?: string
    purchase_name?: string
    remarks?: string
    account_id?: string | null
}

// ============================================================================
// READ OPERATIONS
// ============================================================================

/**
 * Get purchases with optional filtering
 */
export async function getPurchases(params: {
    page?: number
    limit?: number
    search?: string
    startDate?: string
    endDate?: string
    fiscalYearId?: string  // Filter by specific fiscal year
    supplierId?: string    // Filter by supplier
    showAll?: boolean      // Bypass fiscal year filtering
}) {
    const { page = 1, limit = 50, search, startDate, endDate, fiscalYearId, supplierId, showAll = false } = params
    const supabase = await createClient()

    const from = (page - 1) * limit
    const to = from + limit - 1

    // If search term is provided, use RPC function for better performance
    if (search && search.trim()) {
        const { data, error } = await supabase.rpc('search_purchases', {
            search_term: search.trim(),
            supplier_filter: supplierId || null,
            start_date_filter: startDate || null,
            end_date_filter: endDate || null,
            fiscal_year_filter: fiscalYearId || null,
            show_all_flag: showAll,
            page_number: page,
            page_limit: limit
        })

        if (error) throw error

        const totalCount = data && data.length > 0 ? data[0].total_count : 0

        return {
            purchases: (data || []).map((item: any) => ({
                ...item,
                product: { product_name: item.product_name },
                supplier: { supplier_name: item.supplier_name }
            })),
            totalCount: Number(totalCount),
            totalPages: Math.ceil(Number(totalCount) / limit),
            currentPage: page
        }
    }

    // Otherwise use standard query
    let query = supabase
        .from('purchases')
        .select(`
            *,
            product:products(product_name),
            supplier:suppliers(supplier_name),
            created_user:user_profiles!purchases_created_by_fkey(full_name)
        `, { count: 'exact' })

    // Fiscal year filtering (unless showAll is true)
    if (!showAll && !startDate && !endDate) {
        if (fiscalYearId) {
            // Filter by specific fiscal year
            const { data: fiscalYear } = await supabase
                .from('fiscal_years')
                .select('start_date, end_date')
                .eq('id', fiscalYearId)
                .single()

            if (fiscalYear) {
                query = query
                    .gte('purchase_date', fiscalYear.start_date)
                    .lte('purchase_date', fiscalYear.end_date)
            }
        } else {
            // Filter by active fiscal year by default
            const { data: activeFY } = await supabase
                .from('fiscal_years')
                .select('start_date, end_date')
                .eq('is_active', true)
                .single()

            if (activeFY) {
                query = query
                    .gte('purchase_date', activeFY.start_date)
                    .lte('purchase_date', activeFY.end_date)
            }
        }
    }

    // Date filters (override fiscal year if provided)
    if (startDate) {
        query = query.gte('purchase_date', startDate)
    }
    if (endDate) {
        query = query.lte('purchase_date', endDate)
    }

    // Supplier filter
    if (supplierId && supplierId.trim()) {
        query = query.eq('supplier_id', supplierId.trim())
    }

    // Search filter - currently searches only in remarks
    // Note: To search in product.product_name or supplier.supplier_name, 
    // we would need to create a PostgreSQL function (RPC) or filter client-side
    if (search && search.trim()) {
        query = query.ilike('remarks', `%${search.trim()}%`)
    }

    query = query
        .order('purchase_date', { ascending: false })
        .order('created_at', { ascending: false })
        .range(from, to)

    const { data, count, error } = await query

    if (error) throw error

    return {
        purchases: data || [],
        totalCount: count || 0,
        totalPages: Math.ceil((count || 0) / limit),
        currentPage: page
    }
}

/**
 * Get today's purchases
 */
export async function getTodayPurchases() {
    const today = new Date().toISOString().split('T')[0]
    return getPurchases({ startDate: today, endDate: today, limit: 100 })
}

// ============================================================================
// WRITE OPERATIONS
// ============================================================================

/**
 * Create new purchase
 */
export async function createPurchase(data: CreatePurchaseData) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new Error('Not authenticated')

    // Capture previous latest purchase price before insert so we can log & webhook any cost change
    let prevUnitAmount: number | null = null
    if ((data.purchase_type || 'Buy').toLowerCase() !== 'sell' && data.product_id && Number(data.unit_amount) > 0) {
        const { data: prevRow } = await supabase
            .from('purchases')
            .select('unit_amount')
            .eq('product_id', data.product_id)
            .or('purchase_type.is.null,purchase_type.neq.Sell')
            .order('purchase_date', { ascending: false })
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle()
        if (prevRow?.unit_amount && Number(prevRow.unit_amount) > 0) {
            prevUnitAmount = Number(prevRow.unit_amount)
        }
    }

    const { data: purchase, error } = await supabase
        .from('purchases')
        .insert({
            purchase_date: data.purchase_date || new Date().toISOString().split('T')[0],
            product_id: data.product_id,
            quantity: data.quantity,
            unit_amount: data.unit_amount,
            total_amount: data.total_amount,
            supplier_id: data.supplier_id,
            payment_type: data.payment_type,
            purchase_type: data.purchase_type,
            purchase_name: data.purchase_name,
            remarks: data.remarks,
            ...(data.account_id ? { account_id: data.account_id } : {}),
            created_by: user.id,
            updated_by: user.id
        })
        .select()
        .single()

    if (error) throw error

    // Auto-sync Cash/Online purchases (never Credit/Due) to CashFlow & Bank Statement
    if (data.account_id && purchase?.id && (data.payment_type || '').toLowerCase() !== 'due') {
        try {
            const isSell = (data.purchase_type || 'Buy').toLowerCase() === 'sell'
            await supabase.from('cash_transactions').insert({
                transaction_date: data.purchase_date || new Date().toISOString().split('T')[0],
                account_id: data.account_id,
                direction: isSell ? 'in' : 'out',
                scope: 'business',
                category: isSell ? 'Supplier Refund' : 'Cash / Online Purchase',
                amount: Number(data.total_amount),
                party_or_particular: data.purchase_name || 'Stock Purchase',
                source_type: 'purchase',
                source_id: purchase.id,
                notes: data.remarks || null,
                created_by: user.id,
            })
            revalidatePath('/dashboard/account/transaction')
        } catch (syncErr) {
            console.error('Purchase CashFlow auto-sync skipped:', syncErr)
        }
    }

    // Auto-complete any pending plans for this product
    await completePlanForProduct(data.product_id)

    // Lookup supplier name once (used for activity log & Telegram price increase alert)
    let supplierName: string | undefined = undefined
    if (data.supplier_id) {
        try {
            const { data: supplier } = await supabase
                .from('suppliers')
                .select('supplier_name')
                .eq('id', data.supplier_id)
                .single()
            supplierName = supplier?.supplier_name
        } catch {
            // non-critical
        }
    }

    // Log the purchase creation activity
    try {
        const { logActivity } = await import('@/features/activity/actions/log-activity')
        await logActivity('purchase_created', {
            supplier_name: supplierName,
            amount: data.total_amount
        })
    } catch (logError) {
        console.error('Failed to log purchase creation:', logError)
    }

    // Record purchase price change in Master Products cost log + fire webhook + instant Telegram alert (>= Rs. 50 or >= 5%)
    if ((data.purchase_type || 'Buy').toLowerCase() !== 'sell' && data.product_id && Number(data.unit_amount) > 0) {
        try {
            const { createAdminClient } = await import('@/lib/supabase/server')
            const { recordPurchasePriceChange } = await import('@/lib/marketplace/master-meta')
            const admin = await createAdminClient()
            await recordPurchasePriceChange(admin, {
                productId: String(data.product_id),
                productName: data.purchase_name || null,
                oldPrice: prevUnitAmount,
                newPrice: Number(data.unit_amount),
                source: 'purchase_entry',
                changedBy: user.email || user.id,
            })
        } catch (costLogErr) {
            console.warn('[MasterCostLog] createPurchase log skipped:', costLogErr)
        }

        if (prevUnitAmount !== null && prevUnitAmount > 0 && Number(data.unit_amount) > prevUnitAmount) {
            const alertArgs = {
                purchaseId: purchase?.id ? String(purchase.id) : null,
                productId: String(data.product_id),
                productName: data.purchase_name || null,
                supplierName: supplierName || null,
                previousPrice: prevUnitAmount,
                newPrice: Number(data.unit_amount),
                createdBy: user.email || user.id,
            }
            after(async () => {
                try {
                    const { createAdminClient } = await import('@/lib/supabase/server')
                    const { maybeSendPurchasePriceIncreaseAlert } = await import('@/lib/daraz/purchase-price-alert-service')
                    const admin = await createAdminClient()
                    await maybeSendPurchasePriceIncreaseAlert(admin, alertArgs)
                } catch (alertErr) {
                    console.warn('[PurchasePriceAlert] Background Telegram alert skipped:', alertErr)
                }
            })
        }
    }

    revalidatePath('/dashboard/purchase/purchase-entry')
    revalidatePath('/dashboard/purchase/daily-purchase-list')
    revalidatePath('/dashboard/daraz-analysis/master-products')

    return purchase
}

/**
 * Update existing purchase
 */
export async function updatePurchase(id: string, data: CreatePurchaseData) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new Error('Not authenticated')

    let oldUnitAmount: number | null = null
    if ((data.purchase_type || 'Buy').toLowerCase() !== 'sell' && Number(data.unit_amount) > 0) {
        const { data: oldRow } = await supabase
            .from('purchases')
            .select('unit_amount')
            .eq('id', id)
            .maybeSingle()
        if (oldRow?.unit_amount && Number(oldRow.unit_amount) > 0) {
            oldUnitAmount = Number(oldRow.unit_amount)
        }
    }

    const { data: purchase, error } = await supabase
        .from('purchases')
        .update({
            purchase_date: data.purchase_date || new Date().toISOString().split('T')[0],
            product_id: data.product_id,
            quantity: data.quantity,
            unit_amount: data.unit_amount,
            total_amount: data.total_amount,
            supplier_id: data.supplier_id,
            payment_type: data.payment_type,
            purchase_type: data.purchase_type,
            purchase_name: data.purchase_name,
            remarks: data.remarks,
            updated_by: user.id
        })
        .eq('id', id)
        .select()
        .single()

    if (error) throw error

    if ((data.purchase_type || 'Buy').toLowerCase() !== 'sell' && data.product_id && Number(data.unit_amount) > 0) {
        try {
            const { createAdminClient } = await import('@/lib/supabase/server')
            const { recordPurchasePriceChange } = await import('@/lib/marketplace/master-meta')
            const admin = await createAdminClient()
            await recordPurchasePriceChange(admin, {
                productId: String(data.product_id),
                productName: data.purchase_name || null,
                oldPrice: oldUnitAmount,
                newPrice: Number(data.unit_amount),
                source: 'purchase_entry_edit',
                changedBy: user.email || user.id,
            })
        } catch (costLogErr) {
            console.warn('[MasterCostLog] updatePurchase log skipped:', costLogErr)
        }

        if (oldUnitAmount !== null && oldUnitAmount > 0 && Number(data.unit_amount) > oldUnitAmount) {
            const alertArgs = {
                purchaseId: String(id),
                productId: String(data.product_id),
                productName: data.purchase_name || null,
                supplierName: null as string | null,
                previousPrice: oldUnitAmount,
                newPrice: Number(data.unit_amount),
                createdBy: user.email || user.id,
            }
            after(async () => {
                try {
                    const { createAdminClient } = await import('@/lib/supabase/server')
                    const { maybeSendPurchasePriceIncreaseAlert } = await import('@/lib/daraz/purchase-price-alert-service')
                    const admin = await createAdminClient()
                    await maybeSendPurchasePriceIncreaseAlert(admin, alertArgs)
                } catch (alertErr) {
                    console.warn('[PurchasePriceAlert] Background edit Telegram alert skipped:', alertErr)
                }
            })
        }
    }

    revalidatePath('/dashboard/purchase/purchase-entry')
    revalidatePath('/dashboard/purchase/daily-purchase-list')
    revalidatePath('/dashboard/daraz-analysis/master-products')

    return purchase
}
