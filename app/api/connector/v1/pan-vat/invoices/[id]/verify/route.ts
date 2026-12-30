import { NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import {
    connectorError,
    connectorOk,
    connectorOptionsResponse,
    requireConnectorAuth,
} from '@/lib/connector-v1/auth-and-errors'
import { isValidUuid } from '@/lib/connector-v1/serializer'
import {
    appendPanVatAuditLog,
    computeTaxAmounts,
    findDuplicateInvoiceByNo,
    getPanVatStoresAndMapping,
    parseBoolField,
    parseJsonOrMultipartBody,
    round2,
    serializePanVatInvoice,
    uploadTaxInvoicePdfFile,
    type ActiveStoreInfo,
} from '@/lib/connector-v1/pan-vat-service'

export const maxDuration = 60

export async function OPTIONS() {
    return connectorOptionsResponse()
}

// POST /api/connector/v1/pan-vat/invoices/{id}/verify
// Multipart or JSON.
// Body: invoice_no (required), taxable_amount (required), lock (default true),
//       unlock (bool, admin-only), reason (required with unlock),
//       gmail_message_id, gmail_account, notes, optional `pdf` file (PDF/JPG/PNG max 10MB).
export async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const auth = await requireConnectorAuth(req, 'write')
        if (!auth.ok) return auth.response

        const { id } = await context.params
        if (!isValidUuid(id)) {
            return connectorError('NOT_FOUND', `Invoice "${id}" not found.`, 404)
        }

        const { fields, pdfFile } = await parseJsonOrMultipartBody(req)

        const invoiceNo = String(fields.invoice_no || fields.invoice_number || '').trim()
        if (!invoiceNo) {
            return connectorError('VALIDATION', 'invoice_no is required.', 422)
        }

        // Server ALWAYS computes VAT 13% & grand_total from taxable_amount (ignore client VAT/grand)
        const amounts = computeTaxAmounts(fields.taxable_amount)
        if (!amounts) {
            return connectorError('VALIDATION', 'taxable_amount must be a positive number.', 422)
        }

        const unlockRequested = parseBoolField(fields.unlock, false)
        const unlockReason = typeof fields.reason === 'string' ? fields.reason.trim() : ''
        const shouldLock = parseBoolField(fields.lock, true)

        const supabase = await createAdminClient()
        const [{ data: existing, error: fetchErr }, { stores }] = await Promise.all([
            supabase.from('daraz_tax_invoices').select('*').eq('id', id).maybeSingle(),
            getPanVatStoresAndMapping(supabase),
        ])

        if (fetchErr) throw fetchErr
        if (!existing) {
            return connectorError('NOT_FOUND', `Invoice "${id}" not found.`, 404)
        }

        const storesByName = new Map<string, ActiveStoreInfo>()
        for (const s of stores) storesByName.set(s.name.toLowerCase(), s)

        const existingSerialized = serializePanVatInvoice(existing, storesByName)
        const isLocked = Boolean(existing.locked ?? existing.is_verified)

        // 1. Idempotency check: same id + same invoice_no + same taxable_amount on an already-verified row -> 200 already_verified, no change
        const sameInvoiceNo =
            Boolean(existingSerialized.invoice_no) &&
            existingSerialized.invoice_no!.toLowerCase() === invoiceNo.toLowerCase()
        const sameTaxable = Math.abs(round2(existingSerialized.taxable_amount) - amounts.taxable_amount) < 0.005

        if (existingSerialized.status === 'verified' && sameInvoiceNo && sameTaxable && !unlockRequested) {
            return connectorOk({
                ...existingSerialized,
                already_verified: true,
            })
        }

        // 2. Lock protection: verified/locked row cannot be changed unless { unlock: true, reason } by non-restricted admin
        if (isLocked) {
            if (!unlockRequested) {
                return connectorError(
                    'LOCKED',
                    `Invoice "${id}" is verified and locked. Pass { unlock: true, reason } as admin to modify it.`,
                    409,
                    {
                        invoice_id: existingSerialized.id,
                        existing: existingSerialized,
                    }
                )
            }
            if (auth.ctx.scope.restricted) {
                return connectorError(
                    'LOCKED',
                    'Only admin (Devid) can unlock and edit a locked tax invoice.',
                    403,
                    { invoice_id: existingSerialized.id }
                )
            }
            if (!unlockReason) {
                return connectorError(
                    'VALIDATION',
                    'A non-empty "reason" is required when using unlock: true.',
                    422
                )
            }
        }

        // 3. Duplicate invoice_no check across ALL other rows -> 409 DUPLICATE_INVOICE
        const duplicate = await findDuplicateInvoiceByNo(supabase, invoiceNo, id)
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

        // 4. Optional PDF attachment upload
        let pdfUrl: string | null = existing.pdf_url || null
        let pdfFilename: string | null = existing.pdf_filename || null
        if (typeof fields.pdf_url === 'string' && fields.pdf_url.trim()) {
            pdfUrl = fields.pdf_url.trim()
        }
        if (typeof fields.pdf_filename === 'string' && fields.pdf_filename.trim()) {
            pdfFilename = fields.pdf_filename.trim()
        }
        if (pdfFile) {
            try {
                const uploaded = await uploadTaxInvoicePdfFile(supabase, pdfFile, {
                    storeName: existingSerialized.store_name,
                    invoiceNo,
                })
                pdfUrl = uploaded.pdf_url
                pdfFilename = uploaded.pdf_filename
            } catch (upErr: any) {
                return connectorError('VALIDATION', upErr?.message || 'Invalid PDF attachment', 422)
            }
        }

        const gmailMessageId =
            typeof fields.gmail_message_id === 'string' && fields.gmail_message_id.trim()
                ? fields.gmail_message_id.trim()
                : existing.gmail_message_id || null
        const gmailAccount =
            typeof fields.gmail_account === 'string' && fields.gmail_account.trim()
                ? fields.gmail_account.trim()
                : existing.gmail_account || null
        const notes =
            typeof fields.notes === 'string'
                ? (fields.notes.trim() || null)
                : existing.notes || null

        const nowIso = new Date().toISOString()

        const { data: updated, error: updateErr } = await supabase
            .from('daraz_tax_invoices')
            .update({
                invoice_number: invoiceNo,
                taxable_amount: amounts.taxable_amount,
                vat_amount: amounts.vat_amount,
                grand_total: amounts.grand_total,
                is_verified: true,
                locked: shouldLock,
                verified_at: nowIso,
                verified_by: `connector:${auth.ctx.userName}`,
                pdf_url: pdfUrl,
                pdf_filename: pdfFilename,
                gmail_message_id: gmailMessageId,
                gmail_account: gmailAccount,
                notes,
                updated_at: nowIso,
            })
            .eq('id', id)
            .select('*')
            .single()

        if (updateErr) {
            if (updateErr.code === '23505') {
                const racedDup = await findDuplicateInvoiceByNo(supabase, invoiceNo, id)
                const dupSerialized = racedDup ? serializePanVatInvoice(racedDup, storesByName) : null
                return connectorError(
                    'DUPLICATE_INVOICE',
                    `Invoice number "${invoiceNo}" already exists.`,
                    409,
                    dupSerialized ? { existing_id: dupSerialized.id, existing: dupSerialized } : undefined
                )
            }
            throw updateErr
        }

        const updatedSerialized = serializePanVatInvoice(updated, storesByName)

        await appendPanVatAuditLog(supabase, {
            invoice_id: id,
            action: isLocked && unlockRequested ? 'unlock' : 'verify',
            actor_id: auth.ctx.userId,
            actor_name: auth.ctx.userName,
            source: 'connector',
            reason: unlockReason || null,
            old_values: {
                invoice_no: existingSerialized.invoice_no,
                taxable_amount: existingSerialized.taxable_amount,
                vat_amount: existingSerialized.vat_amount,
                grand_total: existingSerialized.grand_total,
                status: existingSerialized.status,
                locked: existingSerialized.locked,
            },
            new_values: {
                invoice_no: updatedSerialized.invoice_no,
                taxable_amount: updatedSerialized.taxable_amount,
                vat_amount: updatedSerialized.vat_amount,
                grand_total: updatedSerialized.grand_total,
                status: updatedSerialized.status,
                locked: updatedSerialized.locked,
                gmail_message_id: updatedSerialized.gmail_message_id,
                pdf_filename: updatedSerialized.pdf_filename,
            },
        })

        return connectorOk({
            ...updatedSerialized,
            already_verified: false,
        })
    } catch (err: any) {
        console.error('[ConnectorV1 POST /pan-vat/invoices/:id/verify] Error:', err)
        return connectorError('INTERNAL', err?.message || 'Failed to verify PAN/VAT invoice', 500)
    }
}
