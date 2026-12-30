import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import {
    appendPanVatAuditLog,
    computeTaxAmounts,
    computeWeeklyPeriodFromDate,
    findDuplicateInvoiceByNo,
    formatDatePeriodFromIso,
    getPanVatStoresAndMapping,
    isValidIsoDate,
    PAN_VAT_ALLOWED_DESCRIPTIONS,
    parseBoolField,
    parseJsonOrMultipartBody,
    queryPanVatInvoices,
    resolvePanVatDescription,
    resolvePanVatStore,
    serializePanVatInvoice,
    uploadTaxInvoicePdfFile,
    type ActiveStoreInfo,
} from '@/lib/connector-v1/pan-vat-service'

export const maxDuration = 60

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// GET /api/connector/v1/pan-vat/invoices
// Query: store, company, start, end, status, description, invoice_no, page, per_page (max 500), sort=period_start
export async function GET(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'read')
        if (!auth.ok) return auth.response

        const sp = req.nextUrl.searchParams
        const start = sp.get('start')
        const end = sp.get('end')

        if (start && !isValidIsoDate(start)) {
            return connectorError('VALIDATION', 'start must be YYYY-MM-DD.', 422)
        }
        if (end && !isValidIsoDate(end)) {
            return connectorError('VALIDATION', 'end must be YYYY-MM-DD.', 422)
        }

        const supabase = await createAdminClient()
        const result = await queryPanVatInvoices(supabase, {
            store: sp.get('store'),
            company: sp.get('company'),
            start,
            end,
            status: sp.get('status'),
            description: sp.get('description'),
            invoice_no: sp.get('invoice_no') || sp.get('invoice_number'),
            page: sp.get('page') ? Number(sp.get('page')) : 1,
            per_page: sp.get('per_page') ? Number(sp.get('per_page')) : 50,
            sort: sp.get('sort') || 'period_start',
        })

        return connectorOk(result)
    } catch (err: any) {
        console.error('[ConnectorV1 GET /pan-vat/invoices] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to list PAN/VAT invoices', 500)
    }
}

// POST /api/connector/v1/pan-vat/invoices (Manual add missing row)
// Accepts JSON or multipart/form-data (with optional `pdf` file max 10MB).
export async function POST(req: NextRequest) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const { fields, pdfFile } = await parseJsonOrMultipartBody(req)
        const supabase = await createAdminClient()

        // 1. Validate store (exact ERP store name, UUID, or mapped seller alias)
        const rawStore = String(fields.store || fields.store_name || fields.store_id || '').trim()
        if (!rawStore) {
            return connectorError('VALIDATION', 'store is required.', 422)
        }
        const matchedStore = await resolvePanVatStore(supabase, rawStore)
        if (!matchedStore) {
            const { stores } = await getPanVatStoresAndMapping(supabase)
            return connectorError(
                'VALIDATION',
                `Unknown store "${rawStore}".`,
                422,
                { allowed_stores: stores.map((s) => s.name) }
            )
        }

        // 2. Validate invoice_no (required + strict unique check)
        const invoiceNo = String(fields.invoice_no || fields.invoice_number || '').trim()
        if (!invoiceNo) {
            return connectorError('VALIDATION', 'invoice_no is required.', 422)
        }

        // 3. Validate description against allowed enum
        const rawDesc = String(fields.description || '').trim()
        const descDef = resolvePanVatDescription(rawDesc)
        if (!descDef) {
            return connectorError(
                'VALIDATION',
                `Unknown description "${rawDesc || ''}". Use one of the allowed descriptions.`,
                422,
                { allowed_descriptions: PAN_VAT_ALLOWED_DESCRIPTIONS }
            )
        }

        // 4. Validate taxable_amount (server ALWAYS calculates VAT 13% & grand_total, ignoring client values)
        const amounts = computeTaxAmounts(fields.taxable_amount)
        if (!amounts) {
            return connectorError('VALIDATION', 'taxable_amount must be a positive number.', 422)
        }

        // 5. Validate period_start / period_end
        const rawStart = String(fields.period_start || '').trim()
        const rawEnd = String(fields.period_end || '').trim()
        const rawDate = String(fields.date || '').trim()

        let periodStart: string
        let periodEnd: string
        let datePeriod: string

        if (rawStart && rawEnd) {
            if (!isValidIsoDate(rawStart) || !isValidIsoDate(rawEnd)) {
                return connectorError('VALIDATION', 'period_start and period_end must be YYYY-MM-DD.', 422)
            }
            if (rawStart > rawEnd) {
                return connectorError('VALIDATION', 'period_start cannot be after period_end.', 422)
            }
            periodStart = rawStart
            periodEnd = rawEnd
            datePeriod = formatDatePeriodFromIso(periodStart, periodEnd)
        } else if (rawStart || rawEnd || rawDate) {
            const anchor = rawEnd || rawStart || rawDate
            if (!isValidIsoDate(anchor)) {
                return connectorError('VALIDATION', 'Date must be YYYY-MM-DD.', 422)
            }
            const wk = computeWeeklyPeriodFromDate(anchor)
            periodStart = wk.period_start
            periodEnd = wk.period_end
            datePeriod = wk.date_period
        } else {
            return connectorError('VALIDATION', 'period_start and period_end (YYYY-MM-DD) are required.', 422)
        }

        const { stores } = await getPanVatStoresAndMapping(supabase)
        const storesByName = new Map<string, ActiveStoreInfo>()
        for (const s of stores) storesByName.set(s.name.toLowerCase(), s)

        // 6. Duplicate protection by invoice_no -> 409 DUPLICATE_INVOICE with existing row
        const duplicate = await findDuplicateInvoiceByNo(supabase, invoiceNo)
        if (duplicate) {
            const dupSerialized = serializePanVatInvoice(duplicate, storesByName)
            return connectorError(
                'DUPLICATE_INVOICE',
                `Invoice number "${invoiceNo}" already exists on row ${dupSerialized.id}.`,
                409,
                {
                    existing_id: dupSerialized.id,
                    existing: dupSerialized,
                }
            )
        }

        // 7. Optional PDF / image upload
        let pdfUrl: string | null = typeof fields.pdf_url === 'string' && fields.pdf_url.trim() ? fields.pdf_url.trim() : null
        let pdfFilename: string | null = typeof fields.pdf_filename === 'string' && fields.pdf_filename.trim() ? fields.pdf_filename.trim() : null
        if (pdfFile) {
            try {
                const uploaded = await uploadTaxInvoicePdfFile(supabase, pdfFile, {
                    storeName: matchedStore.name,
                    invoiceNo,
                })
                pdfUrl = uploaded.pdf_url
                pdfFilename = uploaded.pdf_filename
            } catch (upErr: any) {
                return connectorError('VALIDATION', upErr?.message || 'Invalid PDF attachment', 422)
            }
        }

        const verifyAndLock = parseBoolField(fields.verify_and_lock, true)
        const gmailMessageId = typeof fields.gmail_message_id === 'string' && fields.gmail_message_id.trim()
            ? fields.gmail_message_id.trim()
            : null
        const gmailAccount = typeof fields.gmail_account === 'string' && fields.gmail_account.trim()
            ? fields.gmail_account.trim()
            : null
        const notes = typeof fields.notes === 'string' && fields.notes.trim() ? fields.notes.trim() : null
        const companyName = typeof fields.company === 'string' && fields.company.trim()
            ? fields.company.trim()
            : matchedStore.company || 'Bagmati Traders & Suppliers'

        // Match fiscal year automatically from period_end
        const { data: fyRows } = await supabase.from('fiscal_years').select('id, start_date, end_date')
        const matchedFy = (fyRows || []).find((f: any) => f.start_date <= periodEnd && f.end_date >= periodEnd)

        const nowIso = new Date().toISOString()
        const dbSource = gmailMessageId ? 'gmail' : 'manual'

        const { data: inserted, error: insertErr } = await supabase
            .from('daraz_tax_invoices')
            .insert({
                statement_number: null,
                date: periodEnd,
                date_period: datePeriod,
                period_start: periodStart,
                period_end: periodEnd,
                store_id: matchedStore.id || null,
                store_name: matchedStore.name,
                company_name: companyName,
                invoice_number: invoiceNo,
                description: descDef.db_label,
                taxable_amount: amounts.taxable_amount,
                vat_amount: amounts.vat_amount,
                grand_total: amounts.grand_total,
                is_verified: verifyAndLock,
                locked: verifyAndLock,
                verified_at: verifyAndLock ? nowIso : null,
                verified_by: verifyAndLock ? `connector:${auth.ctx.userName}` : null,
                pdf_url: pdfUrl,
                pdf_filename: pdfFilename,
                gmail_message_id: gmailMessageId,
                gmail_account: gmailAccount,
                source: dbSource,
                notes,
                fiscal_year_id: matchedFy?.id || null,
                created_at: nowIso,
                updated_at: nowIso,
            })
            .select('*')
            .single()

        if (insertErr) {
            // Handle DB unique constraint race cleanly
            if (insertErr.code === '23505') {
                const racedDup = await findDuplicateInvoiceByNo(supabase, invoiceNo)
                const dupSerialized = racedDup ? serializePanVatInvoice(racedDup, storesByName) : null
                return connectorError(
                    'DUPLICATE_INVOICE',
                    `Invoice number "${invoiceNo}" already exists.`,
                    409,
                    dupSerialized ? { existing_id: dupSerialized.id, existing: dupSerialized } : undefined
                )
            }
            throw insertErr
        }

        const serialized = serializePanVatInvoice(inserted, storesByName)

        await appendPanVatAuditLog(supabase, {
            invoice_id: serialized.id,
            action: 'manual_add',
            actor_id: auth.ctx.userId,
            actor_name: auth.ctx.userName,
            source: 'connector',
            old_values: null,
            new_values: {
                store_name: serialized.store_name,
                invoice_no: serialized.invoice_no,
                description: serialized.description,
                taxable_amount: serialized.taxable_amount,
                vat_amount: serialized.vat_amount,
                grand_total: serialized.grand_total,
                status: serialized.status,
                locked: serialized.locked,
                gmail_message_id: serialized.gmail_message_id,
                pdf_filename: serialized.pdf_filename,
            },
        })

        return connectorOk(serialized, 201)
    } catch (err: any) {
        console.error('[ConnectorV1 POST /pan-vat/invoices] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to create PAN/VAT invoice', 500)
    }
}
