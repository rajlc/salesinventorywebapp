import { randomBytes } from 'crypto'
import { format } from 'date-fns'
import { fetchDarazPayoutStatus } from '@/features/sales/actions/daraz-finance-service'
import {
    extractTaxInvoicesFromBreakdown,
    getStatementBreakdown,
} from '@/features/sales/utils/daraz-statement-calculator'

export const TAX_INVOICE_BUCKET = 'daraz-tax-invoices'
export const MAX_PDF_BYTES = 10 * 1024 * 1024 // 10 MB
export const SELLER_MAPPING_SETTINGS_KEY = 'daraz_pan_vat_seller_mapping'

export interface PanVatDescriptionDef {
    value: string
    db_label: string
    aliases: string[]
}

export const PAN_VAT_DESCRIPTIONS: PanVatDescriptionDef[] = [
    {
        value: 'Commission Fee',
        db_label: 'Tax Invoice - Commission Fee',
        aliases: ['Commission Fees'],
    },
    {
        value: 'Payment Fee',
        db_label: 'Tax Invoice - Payment Fee',
        aliases: ['Payment Fees'],
    },
    {
        value: 'Shipping Fee',
        db_label: 'Tax Invoice - Shipping Fee',
        aliases: ['Shipping Fees'],
    },
    {
        value: 'Handling Fee',
        db_label: 'Tax Invoice - Handling Fee',
        aliases: ['Handling Fees'],
    },
    {
        value: 'Free Shipping Max',
        db_label: 'Tax Invoice - Free Shipping Max',
        aliases: ['Free Shipping Max Fee', 'Free Shipping Program'],
    },
    {
        value: 'Co Funded Voucher Max',
        db_label: 'Tax Invoice - Co Funded Voucher Max',
        aliases: ['Co-Funded Voucher Max', 'Co-Funded Voucher Max Fee'],
    },
    {
        value: 'Sponsored Solutions Top-Up',
        db_label: 'Tax Invoice - Sponsored Solutions Top-Up',
        aliases: ['Sponsored Solutions Top Up', 'Sponsored Solutions', 'Sponsored Discovery Top-Up'],
    },
    {
        value: 'Daraz Coins Discount Participation Fee',
        db_label: 'Tax Invoice - Daraz Coins Discount Participation Fee',
        aliases: ['Daraz Coins Participation Fee', 'Coins Discount Participation Fee'],
    },
    {
        value: 'Listing Fees',
        db_label: 'Tax Invoice - Listing Fees',
        aliases: ['Listing Fee'],
    },
    {
        value: 'Merchant Managed Services Charge',
        db_label: 'Tax Invoice - Merchant Managed Services Charge',
        aliases: ['Merchant Managed Service Charge'],
    },
    {
        value: 'Order Processing Fee',
        db_label: 'Tax Invoice - Order Processing Fee',
        aliases: ['Order Processing Fees'],
    },
]

export const PAN_VAT_ALLOWED_DESCRIPTIONS = PAN_VAT_DESCRIPTIONS.map((d) => d.value)

export interface SellerNameMappingEntry {
    pdf_seller_name: string
    erp_store_name: string
    company: string
    confirmed: boolean
    note?: string
}

export const DEFAULT_PAN_VAT_SELLER_MAPPING: SellerNameMappingEntry[] = [
    {
        pdf_seller_name: 'Luminelle Beauty',
        erp_store_name: 'Cosmetic Shop',
        company: 'Bagmati Traders & Suppliers',
        confirmed: true,
    },
    {
        pdf_seller_name: 'Balaju shop',
        erp_store_name: 'Balaju Shop',
        company: 'Bagmati Traders & Suppliers',
        confirmed: true,
    },
    {
        pdf_seller_name: 'BLJ Shop',
        erp_store_name: 'Balaju Shop',
        company: 'Bagmati Traders & Suppliers',
        confirmed: false,
        note: 'Confirm with Devid',
    },
    {
        pdf_seller_name: 'Bagmati traders',
        erp_store_name: 'Bagmati Traders',
        company: 'Bagmati Traders & Suppliers',
        confirmed: true,
    },
    {
        pdf_seller_name: 'Bagmati traders & suppliers',
        erp_store_name: 'Bagmati Traders',
        company: 'Bagmati Traders & Suppliers',
        confirmed: false,
        note: 'Confirm with Devid if separate store',
    },
    {
        pdf_seller_name: 'BTAS',
        erp_store_name: 'BTAS',
        company: 'Bagmati Traders & Suppliers',
        confirmed: true,
    },
    {
        pdf_seller_name: 'Sajha Cart Gift Shop',
        erp_store_name: 'Sajha Cart Gift Shop',
        company: 'SajhaCart',
        confirmed: true,
    },
]

export interface SerializedPanVatInvoice {
    id: string
    statement_number: string | null
    company: string
    store_id: string | null
    store_name: string
    period_start: string
    period_end: string
    date_period: string
    description: string
    display_description: string
    invoice_no: string | null
    taxable_amount: number
    vat_amount: number
    grand_total: number
    status: 'pending' | 'verified' | 'missing_pdf'
    verified_at: string | null
    verified_by: string | null
    locked: boolean
    pdf_url: string | null
    pdf_filename: string | null
    source: 'erp_estimate' | 'manual' | 'gmail'
    gmail_message_id: string | null
    gmail_account: string | null
    notes: string | null
    fee_breakdown: {
        commission_fee: { taxable: number; vat: number; grand: number }
        payment_fee: { taxable: number; vat: number; grand: number }
    } | null
    created_at: string | null
    updated_at: string | null
}

// ── Description normalization ───────────────────────────────────────────────

function cleanDescKey(raw: string): string {
    return raw
        .trim()
        .replace(/^tax\s*invoice\s*[-–—:]\s*/i, '')
        .replace(/\s+/g, ' ')
        .toLowerCase()
}

export function resolvePanVatDescription(raw?: unknown): PanVatDescriptionDef | null {
    const str = typeof raw === 'string' ? raw.trim() : ''
    if (!str) return null
    const key = cleanDescKey(str)
    for (const def of PAN_VAT_DESCRIPTIONS) {
        if (cleanDescKey(def.value) === key) return def
        if (def.aliases.some((a) => cleanDescKey(a) === key)) return def
    }
    return null
}

export function toCanonicalDescription(dbDesc?: string | null): string {
    const str = String(dbDesc || '').trim()
    if (!str) return ''
    const resolved = resolvePanVatDescription(str)
    if (resolved) return resolved.value
    return str.replace(/^tax\s*invoice\s*[-–—:]\s*/i, '').trim()
}

// ── Money calculation (Server-side always) ──────────────────────────────────

export function round2(n: number): number {
    return Math.round((Number(n) || 0) * 100) / 100
}

export function computeTaxAmounts(rawTaxable: unknown): {
    taxable_amount: number
    vat_amount: number
    grand_total: number
} | null {
    if (rawTaxable === null || rawTaxable === undefined || rawTaxable === '') return null
    const num = Number(rawTaxable)
    if (!Number.isFinite(num) || num <= 0) return null
    const taxable_amount = round2(num)
    const vat_amount = round2(taxable_amount * 0.13)
    const grand_total = round2(taxable_amount + vat_amount)
    return { taxable_amount, vat_amount, grand_total }
}

// ── Date & Period Parsing ───────────────────────────────────────────────────

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function isValidIsoDate(s?: string | null): boolean {
    if (!s || !ISO_DATE_RE.test(s.trim())) return false
    const [y, m, d] = s.trim().split('-').map(Number)
    const dt = new Date(Date.UTC(y, m - 1, d))
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

function parseLooseDateToIso(raw: string): string | null {
    const s = raw.trim()
    if (!s) return null
    if (isValidIsoDate(s)) return s
    const dt = new Date(s)
    if (Number.isNaN(dt.getTime())) return null
    return format(dt, 'yyyy-MM-dd')
}

export function formatIsoToDisplayDate(iso: string): string {
    const [y, m, d] = iso.split('-').map(Number)
    return format(new Date(y, m - 1, d), 'dd MMM yyyy')
}

export function formatDatePeriodFromIso(startIso: string, endIso: string): string {
    return `${formatIsoToDisplayDate(startIso)} - ${formatIsoToDisplayDate(endIso)}`
}

export function computeWeeklyPeriodFromDate(isoDate: string): {
    period_start: string
    period_end: string
    date_period: string
} {
    const [y, m, d] = isoDate.split('-').map(Number)
    const dt = new Date(y, m - 1, d)
    const dow = dt.getDay()
    const diffToMon = dow === 0 ? -6 : 1 - dow
    const mon = new Date(dt)
    mon.setDate(dt.getDate() + diffToMon)
    const sun = new Date(mon)
    sun.setDate(mon.getDate() + 6)
    const period_start = format(mon, 'yyyy-MM-dd')
    const period_end = format(sun, 'yyyy-MM-dd')
    return {
        period_start,
        period_end,
        date_period: formatDatePeriodFromIso(period_start, period_end),
    }
}

export function parseRowPeriodBounds(row: {
    period_start?: string | null
    period_end?: string | null
    date_period?: string | null
    date?: string | null
}): { period_start: string; period_end: string; date_period: string } {
    let pStart = row.period_start && isValidIsoDate(String(row.period_start).slice(0, 10))
        ? String(row.period_start).slice(0, 10)
        : null
    let pEnd = row.period_end && isValidIsoDate(String(row.period_end).slice(0, 10))
        ? String(row.period_end).slice(0, 10)
        : null

    const rawPeriod = String(row.date_period || '').trim()
    if ((!pStart || !pEnd) && rawPeriod.includes(' - ')) {
        const [a, b] = rawPeriod.split(' - ')
        if (!pStart) pStart = parseLooseDateToIso(a)
        if (!pEnd) pEnd = parseLooseDateToIso(b)
    }

    const fallbackDate = row.date && isValidIsoDate(String(row.date).slice(0, 10))
        ? String(row.date).slice(0, 10)
        : format(new Date(), 'yyyy-MM-dd')

    if (!pStart && pEnd) pStart = pEnd
    if (!pEnd && pStart) pEnd = pStart
    if (!pStart || !pEnd) {
        pStart = fallbackDate
        pEnd = fallbackDate
    }

    return {
        period_start: pStart,
        period_end: pEnd,
        date_period: rawPeriod || formatDatePeriodFromIso(pStart, pEnd),
    }
}

export function periodsOverlap(
    rowStart: string,
    rowEnd: string,
    filterStart?: string | null,
    filterEnd?: string | null
): boolean {
    if (filterStart && rowEnd < filterStart) return false
    if (filterEnd && rowStart > filterEnd) return false
    return true
}

// ── Seller-Name Mapping & Store Resolution ──────────────────────────────────

export interface ActiveStoreInfo {
    id: string
    name: string
    company: string
}

export async function getPanVatStoresAndMapping(supabase: any): Promise<{
    stores: ActiveStoreInfo[]
    seller_name_mapping: SellerNameMappingEntry[]
}> {
    const [storesRes, mappingRes] = await Promise.all([
        supabase
            .from('online_stores')
            .select('id, seller_account, company_name')
            .eq('is_active', true)
            .order('seller_account', { ascending: true }),
        supabase
            .from('app_settings')
            .select('value')
            .eq('key', SELLER_MAPPING_SETTINGS_KEY)
            .maybeSingle(),
    ])

    const stores: ActiveStoreInfo[] = (storesRes.data || []).map((s: any) => ({
        id: String(s.id),
        name: String(s.seller_account || '').trim(),
        company: String(s.company_name || 'Bagmati Traders & Suppliers').trim(),
    }))

    let mapping: SellerNameMappingEntry[] = []
    if (Array.isArray(mappingRes.data?.value?.mappings) && mappingRes.data.value.mappings.length > 0) {
        mapping = mappingRes.data.value.mappings
    } else if (Array.isArray(mappingRes.data?.value) && mappingRes.data.value.length > 0) {
        mapping = mappingRes.data.value
    } else {
        mapping = DEFAULT_PAN_VAT_SELLER_MAPPING
        // Seed default config in app_settings best-effort so Devid can edit it later
        try {
            await supabase
                .from('app_settings')
                .upsert(
                    {
                        key: SELLER_MAPPING_SETTINGS_KEY,
                        value: { mappings: DEFAULT_PAN_VAT_SELLER_MAPPING },
                        updated_at: new Date().toISOString(),
                    },
                    { onConflict: 'key' }
                )
        } catch {
            // non-fatal
        }
    }

    return { stores, seller_name_mapping: mapping }
}

export async function resolvePanVatStore(
    supabase: any,
    rawStore: string
): Promise<ActiveStoreInfo | null> {
    const q = String(rawStore || '').trim()
    if (!q) return null
    const { stores, seller_name_mapping } = await getPanVatStoresAndMapping(supabase)
    const lower = q.toLowerCase().replace(/\s+/g, ' ')

    // 1. Exact store UUID
    const byId = stores.find((s) => s.id.toLowerCase() === lower)
    if (byId) return byId

    // 2. Exact ERP store name
    const byExact = stores.find((s) => s.name.toLowerCase().replace(/\s+/g, ' ') === lower)
    if (byExact) return byExact

    // 3. Configured PDF seller-name alias mapping
    const mapped = seller_name_mapping.find(
        (m) => m.pdf_seller_name.trim().toLowerCase().replace(/\s+/g, ' ') === lower
    )
    if (mapped) {
        const target = stores.find(
            (s) => s.name.toLowerCase() === mapped.erp_store_name.trim().toLowerCase()
        )
        if (target) return target
        return {
            id: '',
            name: mapped.erp_store_name,
            company: mapped.company || 'Bagmati Traders & Suppliers',
        }
    }

    return null
}

// ── Serializer ──────────────────────────────────────────────────────────────

export function serializePanVatInvoice(
    row: any,
    storesByName?: Map<string, ActiveStoreInfo>
): SerializedPanVatInvoice {
    const bounds = parseRowPeriodBounds(row)
    const storeName = String(row.store_name || '').trim()
    const matchedStore = storesByName?.get(storeName.toLowerCase())
    const isVerified = Boolean(row.is_verified)
    const locked = Boolean(row.locked ?? row.is_verified)

    let apiSource: 'erp_estimate' | 'manual' | 'gmail' = 'erp_estimate'
    if (row.source === 'gmail' || (row.source === 'manual' && row.gmail_message_id)) {
        apiSource = 'gmail'
    } else if (row.source === 'manual') {
        apiSource = 'manual'
    }

    const dbDesc = String(row.description || '').trim()

    return {
        id: String(row.id),
        statement_number: row.statement_number ? String(row.statement_number) : null,
        company: String(row.company_name || matchedStore?.company || 'Bagmati Traders & Suppliers'),
        store_id: row.store_id ? String(row.store_id) : (matchedStore?.id || null),
        store_name: storeName,
        period_start: bounds.period_start,
        period_end: bounds.period_end,
        date_period: bounds.date_period,
        description: toCanonicalDescription(dbDesc),
        display_description: dbDesc,
        invoice_no: row.invoice_number ? String(row.invoice_number).trim() : null,
        taxable_amount: round2(Number(row.taxable_amount) || 0),
        vat_amount: round2(Number(row.vat_amount) || 0),
        grand_total: round2(Number(row.grand_total) || 0),
        status: isVerified ? 'verified' : 'pending',
        verified_at: row.verified_at || null,
        verified_by: row.verified_by || null,
        locked,
        pdf_url: row.pdf_url || null,
        pdf_filename: row.pdf_filename || null,
        source: apiSource,
        gmail_message_id: row.gmail_message_id || null,
        gmail_account: row.gmail_account || null,
        notes: row.notes || null,
        fee_breakdown: row.fee_breakdown || null,
        created_at: row.created_at || null,
        updated_at: row.updated_at || null,
    }
}

// ── Duplicate Protection ────────────────────────────────────────────────────

export async function findDuplicateInvoiceByNo(
    supabase: any,
    invoiceNo: string,
    excludeId?: string | null
): Promise<any | null> {
    const clean = String(invoiceNo || '').trim()
    if (!clean) return null

    // Escape LIKE metacharacters so exact case-insensitive lookup works cleanly
    const escaped = clean.replace(/[%_\\]/g, '\\$&')
    let q = supabase
        .from('daraz_tax_invoices')
        .select('*')
        .ilike('invoice_number', escaped)
        .limit(10)

    if (excludeId) {
        q = q.neq('id', excludeId)
    }

    const { data } = await q
    const targetLower = clean.toLowerCase()
    for (const row of data || []) {
        if (String(row.invoice_number || '').trim().toLowerCase() === targetLower) {
            return row
        }
    }
    return null
}

// ── Audit Log ───────────────────────────────────────────────────────────────

export async function appendPanVatAuditLog(
    supabase: any,
    entry: {
        invoice_id: string
        action: 'verify' | 'manual_add' | 'update' | 'unlock'
        actor_id: string
        actor_name: string
        source: 'connector' | 'ui'
        reason?: string | null
        old_values?: Record<string, any> | null
        new_values?: Record<string, any> | null
    }
) {
    try {
        await supabase.from('daraz_tax_invoice_audit_log').insert({
            invoice_id: entry.invoice_id,
            action: entry.action,
            actor_id: entry.actor_id,
            actor_name: entry.actor_name,
            source: entry.source,
            reason: entry.reason || null,
            old_values: entry.old_values || null,
            new_values: entry.new_values || null,
        })
    } catch (err: any) {
        console.warn('[PanVatAudit] Failed to insert audit log:', err?.message)
    }
}

// ── PDF Upload Helper (Multipart PDF / JPG / PNG, max 10MB) ────────────────

const ALLOWED_PDF_MIMES = new Set([
    'application/pdf',
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/webp',
])

const ALLOWED_PDF_EXTS = new Set(['pdf', 'jpg', 'jpeg', 'png', 'webp'])

export async function uploadTaxInvoicePdfFile(
    supabase: any,
    file: File,
    opts: { storeName: string; invoiceNo?: string | null }
): Promise<{ pdf_url: string; pdf_filename: string }> {
    if (file.size <= 0) {
        throw new Error('Uploaded file is empty.')
    }
    if (file.size > MAX_PDF_BYTES) {
        throw new Error('Uploaded file exceeds maximum allowed size of 10 MB.')
    }

    const origName = (file.name || 'invoice.pdf').trim()
    const extRaw = origName.includes('.') ? origName.split('.').pop()!.toLowerCase() : ''
    const mime = (file.type || '').toLowerCase()

    if (!ALLOWED_PDF_MIMES.has(mime) && !ALLOWED_PDF_EXTS.has(extRaw)) {
        throw new Error('Only PDF, JPG, PNG, or WebP files are allowed for tax invoice attachments.')
    }

    const ext = ALLOWED_PDF_EXTS.has(extRaw)
        ? extRaw
        : mime === 'application/pdf'
            ? 'pdf'
            : mime === 'image/png'
                ? 'png'
                : 'jpg'

    const contentType =
        ext === 'pdf'
            ? 'application/pdf'
            : ext === 'png'
                ? 'image/png'
                : ext === 'webp'
                    ? 'image/webp'
                    : 'image/jpeg'

    const storeSlug = opts.storeName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'store'
    const invSlug = (opts.invoiceNo || 'inv').toLowerCase().replace(/[^a-z0-9_-]+/g, '').slice(0, 40) || 'inv'
    const year = new Date().getFullYear()
    const filePath = `${year}/${storeSlug}/${invSlug}_${Date.now()}_${randomBytes(4).toString('hex')}.${ext}`

    const arrayBuf = await file.arrayBuffer()
    const { error } = await supabase.storage
        .from(TAX_INVOICE_BUCKET)
        .upload(filePath, Buffer.from(arrayBuf), {
            contentType,
            upsert: true,
        })

    if (error) {
        throw new Error(`Failed to upload PDF attachment: ${error.message}`)
    }

    const { data: pub } = supabase.storage.from(TAX_INVOICE_BUCKET).getPublicUrl(filePath)
    return {
        pdf_url: pub.publicUrl,
        pdf_filename: origName,
    }
}

// ── Materialize Live Payout Statements into daraz_tax_invoices (matches UI Report 1:1!) ─

function parseStatementPeriodFromPayoutItem(item: any): {
    period_start: string
    period_end: string
    date_period: string
} {
    const rawStr = String(item.statement || item.created_at || '').trim()
    let pStart: Date | null = null
    let pEnd: Date | null = null

    if (rawStr.includes(' - ')) {
        const parts = rawStr.split(' - ')
        const d1 = new Date(parts[0].trim())
        const d2 = new Date(parts[1].trim())
        if (!Number.isNaN(d1.getTime())) pStart = d1
        if (!Number.isNaN(d2.getTime())) pEnd = d2
    } else if (rawStr) {
        const d = new Date(rawStr)
        if (!Number.isNaN(d.getTime())) {
            const endSun = new Date(d)
            endSun.setDate(d.getDate() - 1)
            const startMon = new Date(endSun)
            startMon.setDate(endSun.getDate() - 6)
            pStart = startMon
            pEnd = endSun
        }
    }

    if (!pStart) pStart = new Date()
    if (!pEnd) pEnd = pStart

    const period_start = format(pStart, 'yyyy-MM-dd')
    const period_end = format(pEnd, 'yyyy-MM-dd')
    const date_period = rawStr.includes(' - ') ? rawStr : formatDatePeriodFromIso(period_start, period_end)

    return { period_start, period_end, date_period }
}

/**
 * Ensures all live weekly Daraz payout statements overlapping [start, end] (and optional store)
 * are materialized as real pending rows in `daraz_tax_invoices` with exact UI amounts.
 * Uses `ignoreDuplicates: true` so existing / verified / locked rows are NEVER modified.
 */
export async function materializeLiveStatementsForFilter(
    supabase: any,
    opts: {
        storeName?: string | null
        company?: string | null
        start?: string | null
        end?: string | null
    }
): Promise<void> {
    try {
        const [payoutData, fyRes, storesAndMap] = await Promise.all([
            fetchDarazPayoutStatus().catch(() => []),
            supabase.from('fiscal_years').select('id, start_date, end_date'),
            getPanVatStoresAndMapping(supabase),
        ])

        if (!Array.isArray(payoutData) || payoutData.length === 0) return

        const fyList: Array<{ id: string; start_date: string; end_date: string }> = fyRes.data || []
        const storesByName = new Map<string, ActiveStoreInfo>()
        for (const s of storesAndMap.stores) storesByName.set(s.name.toLowerCase(), s)

        const targetStoreLower = opts.storeName ? opts.storeName.trim().toLowerCase() : null
        const targetCompLower = opts.company ? opts.company.trim().toLowerCase() : null

        const matchingStmts: Array<{
            item: any
            statementNumber: string
            storeName: string
            storeId: string | null
            companyName: string
            period_start: string
            period_end: string
            date_period: string
        }> = []

        for (const item of payoutData as any[]) {
            const rawStore = item.store_name || item.seller_account
            const storeLabel =
                rawStore && rawStore !== 'All'
                    ? String(rawStore).trim()
                    : item.statement_number
                        ? String(item.statement_number).split('-')[0]
                        : 'Bagmati Traders'

            if (targetStoreLower && storeLabel.toLowerCase() !== targetStoreLower) continue

            const matchedStore = storesByName.get(storeLabel.toLowerCase())
            const companyName = String(item.company_name || matchedStore?.company || 'Bagmati Traders & Suppliers').trim()
            if (targetCompLower && !companyName.toLowerCase().includes(targetCompLower) && !targetCompLower.includes(companyName.toLowerCase())) {
                continue
            }

            const bounds = parseStatementPeriodFromPayoutItem(item)
            if (!periodsOverlap(bounds.period_start, bounds.period_end, opts.start, opts.end)) {
                continue
            }

            const stmtNo = String(item.statement_number || '').trim()
            if (!stmtNo) continue

            matchingStmts.push({
                item,
                statementNumber: stmtNo,
                storeName: storeLabel,
                storeId: matchedStore?.id || (item.store_id ? String(item.store_id) : null),
                companyName,
                ...bounds,
            })
        }

        if (matchingStmts.length === 0) return

        // Check which (statement_number, store_name, description) AND which
        // (store_name, overlapping period, canonical description) already have DB rows
        // (protects verified gmail/manual Listing Fees rows whose statement_number is null).
        const stmtNos = Array.from(new Set(matchingStmts.map((m) => m.statementNumber)))
        const matchedStoreNames = Array.from(new Set(matchingStmts.map((m) => m.storeName)))
        const existingKeySet = new Set<string>()
        for (let i = 0; i < stmtNos.length; i += 80) {
            const batch = stmtNos.slice(i, i + 80)
            const { data: rows } = await supabase
                .from('daraz_tax_invoices')
                .select('statement_number, store_name, description')
                .in('statement_number', batch)
            for (const r of rows || []) {
                existingKeySet.add(
                    `${String(r.statement_number || '').trim().toLowerCase()}|${String(r.store_name || '').trim().toLowerCase()}|${toCanonicalDescription(r.description).toLowerCase()}`
                )
            }
        }

        const existingPeriodRows: Array<{
            storeLower: string
            canonicalDescLower: string
            datePeriodLower: string
            period_start: string
            period_end: string
            is_verified: boolean
        }> = []
        if (matchedStoreNames.length > 0) {
            const { data: storeRows } = await supabase
                .from('daraz_tax_invoices')
                .select('store_name, description, date_period, period_start, period_end, date, is_verified')
                .in('store_name', matchedStoreNames)
                .eq('is_verified', true)
            for (const r of storeRows || []) {
                const b = parseRowPeriodBounds(r)
                existingPeriodRows.push({
                    storeLower: String(r.store_name || '').trim().toLowerCase(),
                    canonicalDescLower: toCanonicalDescription(r.description).toLowerCase(),
                    datePeriodLower: String(r.date_period || '').trim().toLowerCase(),
                    period_start: b.period_start,
                    period_end: b.period_end,
                    is_verified: Boolean(r.is_verified),
                })
            }
        }

        const toInsert: any[] = []
        const nowIso = new Date().toISOString()

        for (const st of matchingStmts) {
            const storeLower = st.storeName.toLowerCase()
            const stmtLower = st.statementNumber.toLowerCase()
            const isBagmati = storeLower.includes('bagmati') || stmtLower.includes('npdznlue6t')

            const breakdown = getStatementBreakdown(st.item)
            const taxItems = extractTaxInvoicesFromBreakdown(breakdown, isBagmati)

            const matchedFy = fyList.find((f) => f.start_date <= st.period_end && f.end_date >= st.period_end)

            for (const tItem of taxItems) {
                if (tItem.net <= 0) continue
                const canonicalLower = toCanonicalDescription(tItem.desc).toLowerCase()
                const key = `${stmtLower}|${storeLower}|${canonicalLower}`
                if (existingKeySet.has(key)) continue

                // Skip if a verified row for the same store + overlapping period + fee already exists
                // (e.g., Gmail-verified Listing Fees with statement_number = null)
                const alreadyVerifiedForPeriod = existingPeriodRows.some(
                    (er) =>
                        er.storeLower === storeLower &&
                        er.canonicalDescLower === canonicalLower &&
                        (er.datePeriodLower === st.date_period.toLowerCase() ||
                            periodsOverlap(er.period_start, er.period_end, st.period_start, st.period_end))
                )
                if (alreadyVerifiedForPeriod) continue

                existingKeySet.add(key)
                toInsert.push({
                    statement_number: st.statementNumber,
                    date: st.period_end,
                    date_period: st.date_period,
                    period_start: st.period_start,
                    period_end: st.period_end,
                    store_id: st.storeId,
                    store_name: st.storeName,
                    company_name: st.companyName,
                    invoice_number: null,
                    description: tItem.desc,
                    taxable_amount: round2(tItem.taxableAmt),
                    vat_amount: round2(tItem.vatAmt),
                    grand_total: round2(tItem.grandTotal),
                    is_verified: false,
                    locked: false,
                    source: 'auto',
                    fiscal_year_id: matchedFy?.id || null,
                    fee_breakdown: tItem.feeBreakdown || null,
                    updated_at: nowIso,
                })
            }
        }

        if (toInsert.length === 0) return

        // Insert missing rows safely (never overwrites existing / verified rows)
        for (let i = 0; i < toInsert.length; i += 100) {
            const chunk = toInsert.slice(i, i + 100)
            const { error } = await supabase
                .from('daraz_tax_invoices')
                .upsert(chunk, {
                    onConflict: 'statement_number,store_name,description',
                    ignoreDuplicates: true,
                })
            if (error) {
                console.warn('[PanVatService] Materialize upsert warning:', error.message)
            }
        }
    } catch (err: any) {
        console.warn('[PanVatService] Materialize live statements warning:', err?.message)
    }
}

// ── Unified Query Function (powers GET /invoices, GET /missing, POST /match) ─

export interface QueryPanVatInvoicesParams {
    store?: string | null
    company?: string | null
    start?: string | null
    end?: string | null
    status?: string | null // 'pending' | 'verified' | 'missing_pdf' | 'all'
    description?: string | null
    invoice_no?: string | null
    page?: number
    per_page?: number
    sort?: string | null
    skipMaterialize?: boolean
}

export async function queryPanVatInvoices(
    supabase: any,
    params: QueryPanVatInvoicesParams
): Promise<{
    invoices: SerializedPanVatInvoice[]
    total: number
    page: number
    per_page: number
    summary: {
        taxable: number
        vat: number
        grand: number
        verified_count: number
        pending_count: number
    }
}> {
    const { stores } = await getPanVatStoresAndMapping(supabase)
    const storesByName = new Map<string, ActiveStoreInfo>()
    for (const s of stores) storesByName.set(s.name.toLowerCase(), s)

    let resolvedStoreName: string | null = null
    if (params.store && params.store.trim() && params.store.trim().toLowerCase() !== 'all') {
        const matched = await resolvePanVatStore(supabase, params.store)
        resolvedStoreName = matched ? matched.name : params.store.trim()
    }

    const startFilter = params.start && isValidIsoDate(params.start) ? params.start.trim() : null
    const endFilter = params.end && isValidIsoDate(params.end) ? params.end.trim() : null
    const invoiceNoFilter = params.invoice_no ? params.invoice_no.trim() : null

    // Materialize live statements for date-bounded / store-bounded queries (skip for direct invoice_no lookup)
    if (!params.skipMaterialize && !invoiceNoFilter) {
        await materializeLiveStatementsForFilter(supabase, {
            storeName: resolvedStoreName,
            company: params.company || null,
            start: startFilter,
            end: endFilter,
        })
    }

    // Fetch all matching rows from daraz_tax_invoices in pages so >1000 rows are never capped
    const allRaw: any[] = []
    const PAGE_FETCH = 1000
    for (let from = 0; from < 10000; from += PAGE_FETCH) {
        let q = supabase.from('daraz_tax_invoices').select('*')

        if (resolvedStoreName) {
            q = q.ilike('store_name', resolvedStoreName)
        }
        if (invoiceNoFilter) {
            const escaped = invoiceNoFilter.replace(/[%_\\]/g, '\\$&')
            q = q.ilike('invoice_number', escaped)
        }
        // Coarse SQL date buffer (±10 days) so weekly overlap rows are guaranteed included, then exact overlap in JS
        if (startFilter) {
            const dt = new Date(`${startFilter}T00:00:00Z`)
            dt.setUTCDate(dt.getUTCDate() - 10)
            q = q.gte('date', dt.toISOString().slice(0, 10))
        }
        if (endFilter) {
            const dt = new Date(`${endFilter}T00:00:00Z`)
            dt.setUTCDate(dt.getUTCDate() + 10)
            q = q.lte('date', dt.toISOString().slice(0, 10))
        }

        q = q.range(from, from + PAGE_FETCH - 1)
        const { data, error } = await q
        if (error) throw error
        if (!data || data.length === 0) break
        allRaw.push(...data)
        if (data.length < PAGE_FETCH) break
    }

    const companyLower = params.company && params.company.trim().toLowerCase() !== 'all'
        ? params.company.trim().toLowerCase()
        : null
    const statusLower = params.status ? params.status.trim().toLowerCase() : null
    const descFilterDef = params.description ? resolvePanVatDescription(params.description) : null
    const descFilterRawLower = params.description ? cleanDescKey(params.description) : null

    // Filter cleanly with exact overlap, company, status, description, invoice_no
    const filtered: SerializedPanVatInvoice[] = []
    for (const raw of allRaw) {
        const item = serializePanVatInvoice(raw, storesByName)

        if (resolvedStoreName && item.store_name.toLowerCase() !== resolvedStoreName.toLowerCase()) continue

        if (companyLower) {
            const c = item.company.toLowerCase()
            if (!c.includes(companyLower) && !companyLower.includes(c)) continue
        }

        if (!periodsOverlap(item.period_start, item.period_end, startFilter, endFilter)) continue

        if (invoiceNoFilter) {
            if (!item.invoice_no || item.invoice_no.toLowerCase() !== invoiceNoFilter.toLowerCase()) continue
        }

        if (statusLower && statusLower !== 'all') {
            if (statusLower === 'verified' && item.status !== 'verified') continue
            if ((statusLower === 'pending' || statusLower === 'unverified' || statusLower === 'missing_pdf') && item.status === 'verified') {
                continue
            }
        }

        if (descFilterRawLower) {
            const itemDescKey = cleanDescKey(item.description)
            if (descFilterDef) {
                if (itemDescKey !== cleanDescKey(descFilterDef.value)) continue
            } else if (!itemDescKey.includes(descFilterRawLower)) {
                continue
            }
        }

        filtered.push(item)
    }

    // Sorting
    const sortKey = (params.sort || 'period_start').trim().toLowerCase()
    filtered.sort((a, b) => {
        if (sortKey === 'period_start_desc' || sortKey === '-period_start') {
            return b.period_start.localeCompare(a.period_start) || a.store_name.localeCompare(b.store_name) || a.description.localeCompare(b.description)
        }
        if (sortKey === 'created_at' || sortKey === '-created_at') {
            return String(b.created_at || '').localeCompare(String(a.created_at || ''))
        }
        // Default: period_start ascending
        return a.period_start.localeCompare(b.period_start) || a.store_name.localeCompare(b.store_name) || a.description.localeCompare(b.description)
    })

    // Summary across ALL matching rows (before pagination)
    let taxable = 0
    let vat = 0
    let grand = 0
    let verified_count = 0
    let pending_count = 0
    for (const r of filtered) {
        taxable += r.taxable_amount
        vat += r.vat_amount
        grand += r.grand_total
        if (r.status === 'verified') verified_count++
        else pending_count++
    }

    const page = Math.max(1, Math.floor(Number(params.page) || 1))
    const per_page = Math.max(1, Math.min(500, Math.floor(Number(params.per_page) || 50)))
    const offset = (page - 1) * per_page
    const paged = filtered.slice(offset, offset + per_page)

    return {
        invoices: paged,
        total: filtered.length,
        page,
        per_page,
        summary: {
            taxable: round2(taxable),
            vat: round2(vat),
            grand: round2(grand),
            verified_count,
            pending_count,
        },
    }
}

// ── Multipart OR JSON Body Parser ───────────────────────────────────────────

export async function parseJsonOrMultipartBody(req: Request): Promise<{
    fields: Record<string, any>
    pdfFile: File | null
}> {
    const ct = (req.headers.get('content-type') || '').toLowerCase()
    if (ct.includes('multipart/form-data')) {
        const fd = await req.formData()
        const fields: Record<string, any> = {}
        let pdfFile: File | null = null
        for (const [k, v] of fd.entries()) {
            if (v instanceof File) {
                if ((k === 'pdf' || k === 'file' || !pdfFile) && v.size > 0) {
                    pdfFile = v
                }
            } else {
                fields[k] = v
            }
        }
        return { fields, pdfFile }
    }
    const json = await req.json().catch(() => null)
    return {
        fields: json && typeof json === 'object' ? json : {},
        pdfFile: null,
    }
}

export function parseBoolField(v: unknown, defaultVal: boolean): boolean {
    if (v === undefined || v === null || v === '') return defaultVal
    if (typeof v === 'boolean') return v
    const s = String(v).trim().toLowerCase()
    if (['true', '1', 'yes', 'on'].includes(s)) return true
    if (['false', '0', 'no', 'off'].includes(s)) return false
    return defaultVal
}
