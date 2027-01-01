'use server'

import { createAdminClient } from '@/lib/supabase/server'
import { format } from 'date-fns'
import {
    getStatementBreakdown,
    extractTaxInvoicesFromBreakdown,
    type TaxInvoiceFeeBreakdown
} from '@/features/sales/utils/daraz-statement-calculator'

export interface DarazTaxInvoiceRecord {
    id: string
    statement_number?: string | null
    date: string
    date_period: string
    period_start?: string | null
    period_end?: string | null
    store_id?: string | null
    store_name: string
    company_name: string
    invoice_number?: string | null
    description: string
    taxable_amount: number
    vat_amount: number
    grand_total: number
    is_verified: boolean
    locked?: boolean
    verified_at?: string | null
    verified_by?: string | null
    pdf_url?: string | null
    pdf_filename?: string | null
    gmail_message_id?: string | null
    gmail_account?: string | null
    source: 'auto' | 'manual' | 'gmail'
    notes?: string | null
    fiscal_year_id?: string | null
    fee_breakdown?: TaxInvoiceFeeBreakdown | null
    created_at?: string
    updated_at?: string
}

export interface GetDarazTaxInvoicesParams {
    fiscalYearId?: string
    startDate?: string
    endDate?: string
    companyName?: string
    storeName?: string
    verificationStatus?: 'all' | 'verified' | 'unverified'
}


/**
 * Fetch live statement tax invoices from database / API
 */
export async function getLiveDarazStatementTaxMap(statements?: Array<{
    statementNumber?: string
    storeId?: string
    period?: string
    itemRevenue?: number
    storeName?: string
}>): Promise<Record<string, Array<{
    desc: string
    net: number
    taxableAmt: number
    vatAmt: number
    grandTotal: number
}>>> {
    try {
        const supabase = await createAdminClient()

        const { data: storeRows } = await supabase
            .from('online_stores')
            .select('id, seller_account, seller_id, company_name')

        const storeNameMap: Record<string, string> = {}
        storeRows?.forEach((s: any) => {
            if (s.id && s.seller_account) {
                storeNameMap[s.id] = s.seller_account
            }
        })

        const stmtNumbers = Array.from(new Set((statements || [])
            .map(s => s.statementNumber?.trim())
            .filter(Boolean) as string[]))

        const periods = Array.from(new Set((statements || [])
            .map(s => s.period?.trim())
            .filter(Boolean) as string[]))

        const searchTokens = Array.from(new Set([...stmtNumbers, ...periods]))

        // Fetch transactions from daraz_finance_transactions fast in batches
        let allTx: any[] = []
        if (searchTokens.length > 0) {
            const batchSize = 60
            for (let i = 0; i < searchTokens.length; i += batchSize) {
                const batch = searchTokens.slice(i, i + batchSize)
                const { data: chunk, error } = await supabase
                    .from('daraz_finance_transactions')
                    .select('statement, store_id, fee_name, transaction_type, amount, transaction_date')
                    .in('statement', batch)
                if (!error && chunk) {
                    allTx.push(...chunk)
                }
            }
        }

        // Group DB transactions by statement & store
        const groupedByStatement: Record<string, Record<string, number>> = {}

        allTx.forEach(tx => {
            const stmt = tx.statement?.trim() || ''
            if (!stmt) return

            const store = storeNameMap[tx.store_id] || ''
            const key1 = stmt.toLowerCase()
            const key2 = `${stmt.toLowerCase()}_${store.toLowerCase()}`

            const feeName = (tx.fee_name || '').trim().toLowerCase()
            const amount = typeof tx.amount === 'number' ? tx.amount : parseFloat(String(tx.amount || 0)) || 0

            for (const key of [key1, key2]) {
                if (!groupedByStatement[key]) groupedByStatement[key] = {}
                groupedByStatement[key][feeName] = (groupedByStatement[key][feeName] || 0) + amount
            }
        })

        const getFee = (group: Record<string, number>, searchName: string) => {
            const q = searchName.toLowerCase().trim()
            // 1. Exact match
            if (group[q] !== undefined) {
                return Math.abs(group[q])
            }
            // 2. Partial match
            for (const [k, v] of Object.entries(group)) {
                if (k.toLowerCase().includes(q)) return Math.abs(v)
            }
            return 0
        }

        const resultMap: Record<string, Array<{ desc: string; net: number; taxableAmt: number; vatAmt: number; grandTotal: number }>> = {}

        // 1. Process statements that have DB transactions
        for (const [key, group] of Object.entries(groupedByStatement)) {
            const voucherCharge = getFee(group, 'co-funded voucher max')
            const voucherRefund = getFee(group, 'co-funded voucher max reversal')
            const voucherNet = Math.max(0, Math.round((voucherCharge - voucherRefund) * 100) / 100)

            const paymentCharge = getFee(group, 'payment fee')
            const paymentRefund = getFee(group, 'payment fee refunded')
            const paymentNet = Math.max(0, Math.round((paymentCharge - paymentRefund) * 100) / 100)

            const commCharge = getFee(group, 'commission fee')
            const commRefund = getFee(group, 'commission fee refunded')
            const commNet = Math.max(0, Math.round((commCharge - commRefund) * 100) / 100)

            const listingNet = Math.max(0, Math.round((commNet + paymentNet) * 100) / 100)
            const commTaxable = Math.round((commNet / 1.13) * 100) / 100
            const commVat = Math.round(commTaxable * 0.13 * 100) / 100
            const payTaxable = Math.round((paymentNet / 1.13) * 100) / 100
            const payVat = Math.round(payTaxable * 0.13 * 100) / 100
            const listingBreakdown: TaxInvoiceFeeBreakdown = {
                commission_fee: {
                    taxable: commTaxable,
                    vat: commVat,
                    grand: Math.round((commTaxable + commVat) * 100) / 100
                },
                payment_fee: {
                    taxable: payTaxable,
                    vat: payVat,
                    grand: Math.round((payTaxable + payVat) * 100) / 100
                }
            }

            const freeShipCharge = getFee(group, 'free shipping max fee')
            const freeShipRefund = getFee(group, 'reversal of free shipping max fee')
            const freeShipNet = Math.max(0, Math.round((freeShipCharge - freeShipRefund) * 100) / 100)

            const coinsCharge = getFee(group, 'daraz coins discount participation fee')
            const coinsRefund = getFee(group, 'reversal of daraz coins discount participation fee')
            const coinsNet = Math.max(0, Math.round((coinsCharge - coinsRefund) * 100) / 100)

            const handlingCharge = getFee(group, 'handling fee')
            const returnHandling = getFee(group, 'handling fee for return')
            const handlingNet = Math.max(0, Math.round((handlingCharge + returnHandling) * 100) / 100)

            const isBagmati = key.toLowerCase().includes('bagmati') || key.toLowerCase().includes('npdznlue6t')

            const merchantCharge = isBagmati ? getFee(group, 'merchant managed services charge') : 0
            const merchantNet = isBagmati ? Math.max(0, Math.round(merchantCharge * 100) / 100) : 0

            const sponsoredCharge =
                getFee(group, 'sponsored solutions: top-up') ||
                getFee(group, 'sponsored solutions top-up') ||
                getFee(group, 'sponsored solutions')
            const sponsoredNet = Math.max(0, Math.round(sponsoredCharge * 100) / 100)

            const rawItems: Array<{ desc: string; net: number; feeBreakdown?: TaxInvoiceFeeBreakdown | null }> = [
                { desc: 'Tax Invoice - Co Funded Voucher Max', net: voucherNet },
                { desc: 'Tax Invoice - Listing Fees', net: listingNet, feeBreakdown: listingBreakdown },
                { desc: 'Tax Invoice - Free Shipping Max', net: freeShipNet },
                { desc: 'Tax Invoice - Daraz Coins Discount Participation Fee', net: coinsNet },
                { desc: 'Tax Invoice - Handling Fee', net: handlingNet },
                ...(isBagmati && merchantNet > 0 ? [{ desc: 'Tax Invoice - Merchant Managed Services Charge', net: merchantNet }] : []),
                ...(sponsoredNet > 0 ? [{ desc: 'Tax Invoice - Sponsored Solutions Top-Up', net: sponsoredNet }] : [])
            ]

            resultMap[key] = rawItems
                .filter(t => t.net > 0)
                .map(t => {
                    const taxableAmt = t.feeBreakdown
                        ? Math.round((t.feeBreakdown.commission_fee.taxable + t.feeBreakdown.payment_fee.taxable) * 100) / 100
                        : Math.round((t.net / 1.13) * 100) / 100
                    const vatAmt = Math.round((taxableAmt * 0.13) * 100) / 100
                    const grandTotal = Math.round((taxableAmt + vatAmt) * 100) / 100
                    return {
                        desc: t.desc,
                        net: t.net,
                        taxableAmt,
                        vatAmt,
                        grandTotal,
                        feeBreakdown: t.feeBreakdown || null
                    }
                })
        }

        // 2. Ensure ALL requested statements are populated with exact calculated tax invoices
        (statements || []).forEach(stmt => {
            const stmtNo = (stmt.statementNumber || '').trim().toLowerCase()
            const periodStr = (stmt.period || '').trim().toLowerCase()
            const rawStore = (stmt.storeName || '').trim().toLowerCase()
            const isBagmati = rawStore.includes('bagmati') || stmtNo.includes('npdznlue6t')

            const key1 = stmtNo
            const key2 = `${stmtNo}_${rawStore}`
            const key3 = periodStr
            const key4 = `${periodStr}_${rawStore}`

            const existing = (key2 && resultMap[key2]) || (key1 && resultMap[key1]) || (key4 && resultMap[key4]) || (key3 && resultMap[key3])

            if (existing && existing.length > 0) {
                // Ensure all aliases have the record
                if (key1) resultMap[key1] = existing
                if (key2) resultMap[key2] = existing
                if (key3) resultMap[key3] = existing
                if (key4) resultMap[key4] = existing
            } else {
                // Compute from statement breakdown
                const b = getStatementBreakdown({
                    statement_number: stmt.statementNumber,
                    statement: stmt.period,
                    created_at: stmt.period,
                    store_name: stmt.storeName,
                    item_revenue: stmt.itemRevenue
                })

                const taxItems = extractTaxInvoicesFromBreakdown(b, isBagmati)

                if (key1) resultMap[key1] = taxItems
                if (key2) resultMap[key2] = taxItems
                if (key3) resultMap[key3] = taxItems
                if (key4) resultMap[key4] = taxItems
            }
        })

        return resultMap
    } catch (err: any) {
        console.warn('getLiveDarazStatementTaxMap error:', err.message)
        return {}
    }
}

/**
 * Fetch stored Daraz tax invoices from database
 */
export async function getStoredDarazTaxInvoices(params: GetDarazTaxInvoicesParams = {}): Promise<DarazTaxInvoiceRecord[]> {
    try {
        const supabase = await createAdminClient()

        let query = supabase
            .from('daraz_tax_invoices')
            .select('*')
            .order('date', { ascending: false })
            .order('created_at', { ascending: false })

        if (params.fiscalYearId && params.fiscalYearId !== 'all') {
            // Only filter by fiscal_year_id when there is no date range.
            // When startDate+endDate are provided, date-range filtering is sufficient
            // and avoids excluding records that have fiscal_year_id = null
            // (e.g., auto-synced records from Statement Overview).
            if (!params.startDate && !params.endDate) {
                query = query.eq('fiscal_year_id', params.fiscalYearId)
            }
        }

        if (params.startDate) {
            query = query.gte('date', params.startDate)
        }

        if (params.endDate) {
            query = query.lte('date', params.endDate)
        }

        if (params.storeName && params.storeName !== 'all') {
            query = query.ilike('store_name', `%${params.storeName}%`)
        }

        if (params.companyName && params.companyName !== 'all') {
            query = query.ilike('company_name', `%${params.companyName}%`)
        }

        if (params.verificationStatus === 'verified') {
            query = query.eq('is_verified', true)
        } else if (params.verificationStatus === 'unverified') {
            query = query.eq('is_verified', false)
        }

        const { data, error } = await query

        if (error) {
            // If table doesn't exist yet, return empty list gracefully
            console.warn('[Daraz Tax Invoices] DB fetch warning (using fallback if unmigrated):', error.message)
            return []
        }

        return (data || []).map((row: any) => ({
            ...row,
            taxable_amount: parseFloat(row.taxable_amount) || 0,
            vat_amount: parseFloat(row.vat_amount) || 0,
            grand_total: parseFloat(row.grand_total) || 0,
            is_verified: !!row.is_verified
        }))
    } catch (err: any) {
        console.error('[Daraz Tax Invoices] Fetch error:', err.message)
        return []
    }
}

/**
 * Create a new Manual Tax Invoice
 */
export async function createDarazTaxInvoice(data: {
    date: string
    date_period: string
    store_name: string
    company_name: string
    invoice_number?: string
    description: string
    taxable_amount: number
    vat_amount: number
    grand_total: number
    is_verified?: boolean
    notes?: string
    fiscal_year_id?: string
}) {
    try {
        const supabase = await createAdminClient()

        const cleanInvoiceNo = data.invoice_number?.trim() || null
        if (cleanInvoiceNo) {
            const escaped = cleanInvoiceNo.replace(/[%_\\]/g, '\\$&')
            const { data: dups } = await supabase
                .from('daraz_tax_invoices')
                .select('id, invoice_number, store_name, date_period')
                .ilike('invoice_number', escaped)
                .limit(5)
            const exactDup = (dups || []).find(
                (r: any) => String(r.invoice_number || '').trim().toLowerCase() === cleanInvoiceNo.toLowerCase()
            )
            if (exactDup) {
                throw new Error(
                    `Duplicate invoice number "${cleanInvoiceNo}" already exists (${exactDup.store_name} · ${exactDup.date_period}).`
                )
            }
        }

        const isVerified = !!data.is_verified
        const verifiedAt = isVerified ? new Date().toISOString() : null
        const taxable = Math.round((Number(data.taxable_amount) || 0) * 100) / 100
        const vat = Math.round(taxable * 0.13 * 100) / 100
        const grand = Math.round((taxable + vat) * 100) / 100

        const { data: inserted, error } = await supabase
            .from('daraz_tax_invoices')
            .insert({
                date: data.date,
                date_period: data.date_period,
                store_name: data.store_name,
                company_name: data.company_name,
                invoice_number: cleanInvoiceNo,
                description: data.description.trim(),
                taxable_amount: taxable,
                vat_amount: vat,
                grand_total: grand,
                is_verified: isVerified,
                locked: isVerified,
                verified_at: verifiedAt,
                verified_by: isVerified ? 'ui' : null,
                source: 'manual',
                notes: data.notes?.trim() || null,
                fiscal_year_id: data.fiscal_year_id || null
            })
            .select()
            .single()

        if (error) {
            if (error.code === '23505') {
                throw new Error(`Duplicate invoice number "${cleanInvoiceNo}" already exists.`)
            }
            console.error('[Daraz Tax Invoices] Insert error:', error)
            throw new Error(`Failed to create tax invoice: ${error.message}`)
        }

        if (inserted?.id) {
            try {
                await supabase.from('daraz_tax_invoice_audit_log').insert({
                    invoice_id: inserted.id,
                    action: 'manual_add',
                    actor_name: 'ERP UI',
                    source: 'ui',
                    new_values: {
                        invoice_no: cleanInvoiceNo,
                        taxable_amount: taxable,
                        vat_amount: vat,
                        grand_total: grand,
                        status: isVerified ? 'verified' : 'pending',
                    },
                })
            } catch {
                // non-fatal audit log failure
            }
        }

        return { success: true, data: inserted }
    } catch (err: any) {
        console.error('createDarazTaxInvoice error:', err)
        throw err
    }
}

/**
 * Toggle or update verification status on a Tax Invoice
 */
export async function updateDarazTaxInvoiceVerification(id: string, isVerified: boolean) {
    try {
        const supabase = await createAdminClient()

        const verifiedAt = isVerified ? new Date().toISOString() : null

        const { error } = await supabase
            .from('daraz_tax_invoices')
            .update({
                is_verified: isVerified,
                verified_at: verifiedAt,
                updated_at: new Date().toISOString()
            })
            .eq('id', id)

        if (error) {
            console.error('[Daraz Tax Invoices] Verification update error:', error)
            throw new Error(`Failed to update verification: ${error.message}`)
        }

        return { success: true }
    } catch (err: any) {
        console.error('updateDarazTaxInvoiceVerification error:', err)
        throw err
    }
}

/**
 * Delete a manual Tax Invoice
 */
export async function deleteDarazTaxInvoice(id: string) {
    try {
        const supabase = await createAdminClient()

        const { error } = await supabase
            .from('daraz_tax_invoices')
            .delete()
            .eq('id', id)

        if (error) {
            console.error('[Daraz Tax Invoices] Delete error:', error)
            throw new Error(`Failed to delete invoice: ${error.message}`)
        }

        return { success: true }
    } catch (err: any) {
        console.error('deleteDarazTaxInvoice error:', err)
        throw err
    }
}

/**
 * Save or update a Daraz Tax Invoice with edit support and locking
 */
export async function saveOrUpdateDarazTaxInvoice(data: {
    id?: string
    statement_number?: string | null
    date: string
    date_period: string
    store_name: string
    company_name: string
    invoice_number?: string | null
    description: string
    taxable_amount: number
    vat_amount: number
    grand_total: number
    is_verified: boolean
    notes?: string | null
    fiscal_year_id?: string | null
    fee_breakdown?: TaxInvoiceFeeBreakdown | null
}) {
    try {
        const supabase = await createAdminClient()
        const isVerified = !!data.is_verified
        const verifiedAt = isVerified ? new Date().toISOString() : null
        const now = new Date().toISOString()
        const cleanInvoiceNo = data.invoice_number?.trim() || null
        const taxable = Math.round((Number(data.taxable_amount) || 0) * 100) / 100
        const vat = Math.round(taxable * 0.13 * 100) / 100
        const grand = Math.round((taxable + vat) * 100) / 100

        // Duplicate invoice_number protection across all other rows
        if (cleanInvoiceNo) {
            const escaped = cleanInvoiceNo.replace(/[%_\\]/g, '\\$&')
            let dupQ = supabase
                .from('daraz_tax_invoices')
                .select('id, invoice_number, store_name, date_period')
                .ilike('invoice_number', escaped)
                .limit(5)
            if (data.id) dupQ = dupQ.neq('id', data.id)
            const { data: dups } = await dupQ
            const exactDup = (dups || []).find(
                (r: any) => String(r.invoice_number || '').trim().toLowerCase() === cleanInvoiceNo.toLowerCase()
            )
            if (exactDup) {
                throw new Error(
                    `Duplicate invoice number "${cleanInvoiceNo}" already exists (${exactDup.store_name} · ${exactDup.date_period}).`
                )
            }
        }

        if (data.id) {
            const { data: prev } = await supabase
                .from('daraz_tax_invoices')
                .select('invoice_number, taxable_amount, is_verified')
                .eq('id', data.id)
                .maybeSingle()

            const { error } = await supabase
                .from('daraz_tax_invoices')
                .update({
                    date: data.date,
                    date_period: data.date_period,
                    store_name: data.store_name,
                    company_name: data.company_name,
                    invoice_number: cleanInvoiceNo,
                    description: data.description.trim(),
                    taxable_amount: taxable,
                    vat_amount: vat,
                    grand_total: grand,
                    is_verified: isVerified,
                    locked: isVerified,
                    verified_at: verifiedAt,
                    verified_by: isVerified ? 'ui' : null,
                    notes: data.notes?.trim() || null,
                    fiscal_year_id: data.fiscal_year_id || null,
                    updated_at: now
                })
                .eq('id', data.id)

            if (error) {
                if (error.code === '23505') {
                    throw new Error(`Duplicate invoice number "${cleanInvoiceNo}" already exists.`)
                }
                console.error('[Daraz Tax Invoices] Update error:', error)
                throw new Error(`Failed to update tax invoice: ${error.message}`)
            }

            try {
                await supabase.from('daraz_tax_invoice_audit_log').insert({
                    invoice_id: data.id,
                    action: isVerified ? 'verify' : 'unlock',
                    actor_name: 'ERP UI',
                    source: 'ui',
                    old_values: prev || null,
                    new_values: {
                        invoice_no: cleanInvoiceNo,
                        taxable_amount: taxable,
                        vat_amount: vat,
                        grand_total: grand,
                        status: isVerified ? 'verified' : 'pending',
                    },
                })
            } catch {
                // non-fatal audit log failure
            }

            return { success: true }
        }

        // No id — use upsert via the unique index (statement_number, store_name, description)
        const { data: upserted, error } = await supabase
            .from('daraz_tax_invoices')
            .upsert(
                {
                    statement_number: data.statement_number || null,
                    date: data.date,
                    date_period: data.date_period,
                    store_name: data.store_name,
                    company_name: data.company_name,
                    invoice_number: cleanInvoiceNo,
                    description: data.description.trim(),
                    taxable_amount: taxable,
                    vat_amount: vat,
                    grand_total: grand,
                    is_verified: isVerified,
                    locked: isVerified,
                    verified_at: verifiedAt,
                    verified_by: isVerified ? 'ui' : null,
                    source: data.statement_number ? 'auto' : 'manual',
                    notes: data.notes?.trim() || null,
                    fiscal_year_id: data.fiscal_year_id || null,
                    ...(data.fee_breakdown ? { fee_breakdown: data.fee_breakdown } : {}),
                    updated_at: now
                },
                {
                    onConflict: 'statement_number,store_name,description',
                    ignoreDuplicates: false
                }
            )
            .select('id')
            .single()

        if (error) {
            if (error.code === '23505') {
                throw new Error(`Duplicate invoice number "${cleanInvoiceNo}" already exists.`)
            }
            console.error('[Daraz Tax Invoices] Upsert error:', error)
            throw new Error(`Failed to save tax invoice: ${error.message}`)
        }

        if (upserted?.id) {
            try {
                await supabase.from('daraz_tax_invoice_audit_log').insert({
                    invoice_id: upserted.id,
                    action: isVerified ? 'verify' : 'update',
                    actor_name: 'ERP UI',
                    source: 'ui',
                    new_values: {
                        invoice_no: cleanInvoiceNo,
                        taxable_amount: taxable,
                        vat_amount: vat,
                        grand_total: grand,
                        status: isVerified ? 'verified' : 'pending',
                    },
                })
            } catch {
                // non-fatal audit log failure
            }
        }

        return { success: true }
    } catch (err: any) {
        console.error('saveOrUpdateDarazTaxInvoice error:', err)
        throw err
    }
}

/**
 * Sync auto-calculated statement tax invoices into database.
 * Uses DELETE + INSERT instead of upsert-on-partial-index because Supabase
 * cannot resolve partial unique indexes in onConflict. Verified records are
 * never touched.
 */
export async function syncStatementTaxInvoicesToDB(
    invoices: Array<{
        statement_number?: string
        date: string
        date_period: string
        store_name: string
        company_name: string
        description: string
        taxable_amount: number
        vat_amount: number
        grand_total: number
        fiscal_year_id?: string
        fee_breakdown?: TaxInvoiceFeeBreakdown | null
    }>,
    options?: {
        pruneMissingAutoFees?: boolean
    }
) {
    try {
        if (!invoices || invoices.length === 0) return { success: true, count: 0 }

        const supabase = await createAdminClient()

        // Prune incorrect auto MMS invoices for non-Bagmati stores
        await supabase
            .from('daraz_tax_invoices')
            .delete()
            .eq('source', 'auto')
            .ilike('description', '%merchant managed%')
            .not('store_name', 'ilike', '%bagmati%')

        // Fetch verified record keys (including manual/gmail verified rows whose statement_number may be null)
        // so we NEVER overwrite or duplicate any verified & locked invoice.
        const statementNumbers = Array.from(new Set(invoices.map(i => i.statement_number).filter(Boolean))) as string[]
        const storeNamesSet = Array.from(new Set(invoices.map(i => i.store_name).filter(Boolean)))
        const verifiedStmtKeys = new Set<string>()
        const verifiedRowsForStores: Array<{
            id: string
            store_name: string
            date_period: string
            period_start: string | null
            period_end: string | null
            description: string
            fee_breakdown: any
        }> = []

        const normDesc = (d?: string | null) =>
            String(d || '')
                .trim()
                .toLowerCase()
                .replace(/^tax\s*invoice\s*[-–—:]\s*/i, '')
                .replace(/^listing\s+fee$/, 'listing fees')

        const parsePeriodIso = (periodStr: string, fallbackDate: string): { start: string; end: string } => {
            if (periodStr && periodStr.includes(' - ')) {
                const parts = periodStr.split(' - ')
                const d1 = new Date(parts[0].trim())
                const d2 = new Date(parts[1].trim())
                if (!isNaN(d1.getTime()) && !isNaN(d2.getTime())) {
                    return { start: format(d1, 'yyyy-MM-dd'), end: format(d2, 'yyyy-MM-dd') }
                }
            }
            return { start: fallbackDate, end: fallbackDate }
        }

        if (statementNumbers.length > 0) {
            const { data: verifiedRows } = await supabase
                .from('daraz_tax_invoices')
                .select('statement_number, store_name, description')
                .in('statement_number', statementNumbers)
                .eq('is_verified', true)

            verifiedRows?.forEach((r: any) => {
                verifiedStmtKeys.add(`${String(r.statement_number || '').trim().toLowerCase()}_${String(r.store_name || '').trim().toLowerCase()}_${normDesc(r.description)}`)
            })
        }

        if (storeNamesSet.length > 0) {
            const { data: storeVerified } = await supabase
                .from('daraz_tax_invoices')
                .select('id, store_name, date_period, period_start, period_end, description, fee_breakdown')
                .in('store_name', storeNamesSet)
                .eq('is_verified', true)

            if (storeVerified) {
                verifiedRowsForStores.push(...(storeVerified as any[]))
            }
        }

        // Lookup fiscal year if not provided
        const { data: fyList } = await supabase
            .from('fiscal_years')
            .select('id, start_date, end_date')

        const isAlreadyVerified = (item: typeof invoices[number]): { matched: boolean; verifiedRowId?: string; hasBreakdown?: boolean } => {
            const stmtK = `${String(item.statement_number || '').trim().toLowerCase()}_${String(item.store_name || '').trim().toLowerCase()}_${normDesc(item.description)}`
            if (verifiedStmtKeys.has(stmtK)) return { matched: true }

            const itemStore = String(item.store_name || '').trim().toLowerCase()
            const itemPeriod = String(item.date_period || '').trim().toLowerCase()
            const itemDesc = normDesc(item.description)
            const bounds = parsePeriodIso(item.date_period, item.date)

            for (const vr of verifiedRowsForStores) {
                if (String(vr.store_name || '').trim().toLowerCase() !== itemStore) continue
                if (normDesc(vr.description) !== itemDesc) continue
                const vrPeriod = String(vr.date_period || '').trim().toLowerCase()
                const exactPeriod = vrPeriod === itemPeriod
                const overlaps = !!(vr.period_start && vr.period_end && vr.period_start <= bounds.end && vr.period_end >= bounds.start)
                if (exactPeriod || overlaps) {
                    return { matched: true, verifiedRowId: vr.id, hasBreakdown: !!vr.fee_breakdown }
                }
            }
            return { matched: false }
        }

        // Only process non-verified records; attach fee_breakdown to verified Listing Fees if missing
        const toInsert: any[] = []
        for (const item of invoices) {
            if (!item.statement_number) continue
            const check = isAlreadyVerified(item)
            if (check.matched) {
                if (check.verifiedRowId && !check.hasBreakdown && item.fee_breakdown) {
                    await supabase
                        .from('daraz_tax_invoices')
                        .update({ fee_breakdown: item.fee_breakdown })
                        .eq('id', check.verifiedRowId)
                }
                continue
            }

            let fyId = item.fiscal_year_id || null
            if (!fyId && fyList && item.date) {
                const matchedFy = fyList.find(f => f.start_date <= item.date && f.end_date >= item.date)
                if (matchedFy) fyId = matchedFy.id
            }
            const bounds = parsePeriodIso(item.date_period, item.date)
            toInsert.push({
                statement_number: item.statement_number,
                date: item.date,
                date_period: item.date_period,
                period_start: bounds.start,
                period_end: bounds.end,
                store_name: item.store_name,
                company_name: item.company_name,
                description: item.description,
                taxable_amount: item.taxable_amount,
                vat_amount: item.vat_amount,
                grand_total: item.grand_total,
                is_verified: false,
                locked: false,
                source: 'auto' as const,
                fiscal_year_id: fyId,
                fee_breakdown: item.fee_breakdown || null,
                updated_at: new Date().toISOString()
            })
        }

        // When Statement Overview syncs authoritative real Daraz API transactions for a statement,
        // prune any stale unverified `auto` fee rows (e.g. cancelled Merchant Managed Services Charge)
        // that had 0 amount in the real statement. Verified/locked/manual/gmail rows are NEVER touched.
        if (options?.pruneMissingAutoFees) {
            const inputByStmtStore = new Map<string, { stmtNo: string; storeName: string; presentDescs: Set<string> }>()
            for (const inv of invoices) {
                if (!inv.statement_number || !inv.store_name) continue
                const k = `${inv.statement_number}|||${inv.store_name}`
                if (!inputByStmtStore.has(k)) {
                    inputByStmtStore.set(k, {
                        stmtNo: inv.statement_number,
                        storeName: inv.store_name,
                        presentDescs: new Set<string>()
                    })
                }
                inputByStmtStore.get(k)!.presentDescs.add(inv.description)
            }

            const managedAutoDescs = [
                'Tax Invoice - Co Funded Voucher Max',
                'Tax Invoice - Listing Fees',
                'Tax Invoice - Commission Fee',
                'Tax Invoice - Payment Fee',
                'Tax Invoice - Free Shipping Max',
                'Tax Invoice - Daraz Coins Discount Participation Fee',
                'Tax Invoice - Handling Fee',
                'Tax Invoice - Merchant Managed Services Charge',
                'Tax Invoice - Sponsored Solutions Top-Up'
            ]

            for (const { stmtNo, storeName, presentDescs } of inputByStmtStore.values()) {
                const absentDescs = managedAutoDescs.filter(d => !presentDescs.has(d))
                if (absentDescs.length > 0) {
                    await supabase
                        .from('daraz_tax_invoices')
                        .delete()
                        .eq('statement_number', stmtNo)
                        .eq('store_name', storeName)
                        .eq('source', 'auto')
                        .eq('is_verified', false)
                        .in('description', absentDescs)
                }
            }
        }

        if (toInsert.length === 0) return { success: true, count: 0 }

        // Group by statement_number to delete+insert per statement
        // This avoids the partial-index upsert limitation in Supabase
        const byStatement: Record<string, typeof toInsert> = {}
        toInsert.forEach(item => {
            const k = item.statement_number
            if (!byStatement[k]) byStatement[k] = []
            byStatement[k].push(item)
        })

        for (const [stmtNo, rows] of Object.entries(byStatement)) {
            // Get unique store names in this batch
            const storeNames = Array.from(new Set(rows.map(r => r.store_name)))

            for (const storeName of storeNames) {
                const storeRows = rows.filter(r => r.store_name === storeName)
                const descriptions = Array.from(new Set([
                    ...storeRows.map(r => r.description),
                    // Also clean up any legacy unverified Commission/Payment rows when syncing Listing Fees
                    ...(storeRows.some(r => normDesc(r.description) === 'listing fees')
                        ? ['Tax Invoice - Commission Fee', 'Tax Invoice - Payment Fee']
                        : [])
                ]))

                // Delete existing unverified records for this statement+store+descriptions
                await supabase
                    .from('daraz_tax_invoices')
                    .delete()
                    .eq('statement_number', stmtNo)
                    .eq('store_name', storeName)
                    .eq('source', 'auto')
                    .eq('is_verified', false)
                    .in('description', descriptions)

                // Insert fresh records
                const { error } = await supabase
                    .from('daraz_tax_invoices')
                    .insert(storeRows)

                if (error) {
                    console.warn(`[Daraz Tax Invoices] Insert warning for ${stmtNo}/${storeName}:`, error.message)
                }
            }
        }

        return { success: true, count: toInsert.length }
    } catch (err: any) {
        console.warn('[Daraz Tax Invoices] Sync warning:', err.message)
        return { success: false, error: err.message }
    }
}
