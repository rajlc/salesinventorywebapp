'use client'

import React, { Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import {
    AlertTriangle,
    ArrowDownRight,
    ArrowLeft,
    ArrowUpRight,
    Calendar,
    Check,
    CheckCircle2,
    Clock,
    Copy,
    Download,
    Eye,
    FileText,
    History,
    Info,
    Link2,
    Loader2,
    Package,
    Plus,
    RefreshCw,
    Search,
    Send,
    Settings,
    Sparkles,
    TrendingDown,
    X,
    XCircle,
} from 'lucide-react'

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

type TabKey = 'price_variance' | 'stock' | 'seo' | 'empty_prices' | 'extra' | 'audit'

interface RowResultBanner {
    success: boolean
    verified?: boolean
    message: string
}

function formatDateTime(iso?: string | null): string {
    if (!iso) return 'Never'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    return d.toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
    })
}

function highlightsToEditableLines(raw: string | string[] | null | undefined): string {
    if (!raw) return ''
    if (Array.isArray(raw)) {
        return raw
            .flatMap((item) => highlightsToEditableLines(item).split('\n'))
            .filter(Boolean)
            .join('\n')
    }
    const str = String(raw).trim()
    if (!str) return ''
    if (/<li[\s>]/i.test(str)) {
        const items: string[] = []
        const re = /<li[^>]*>([\s\S]*?)<\/li>/gi
        let m: RegExpExecArray | null
        while ((m = re.exec(str)) !== null) {
            const text = m[1]
                .replace(/<[^>]+>/g, '')
                .replace(/&nbsp;/gi, ' ')
                .replace(/&amp;/gi, '&')
                .replace(/&lt;/gi, '<')
                .replace(/&gt;/gi, '>')
                .trim()
            if (text) items.push(text)
        }
        if (items.length > 0) return items.join('\n')
    }
    return str
        .replace(/<[^>]+>/g, '\n')
        .split(/\r?\n/)
        .map((l) => l.replace(/^[•\-\*\s]+/, '').trim())
        .filter(Boolean)
        .join('\n')
}

function DailyAnalysisContent() {
    const searchParams = useSearchParams()
    const initialDate = searchParams.get('date') || ''
    const initialStore = searchParams.get('store') || ''

    const [date, setDate] = useState<string>(initialDate)
    const [selectedStore, setSelectedStore] = useState<string>(initialStore)
    const [report, setReport] = useState<any>(null)
    const [loading, setLoading] = useState<boolean>(true)
    const [error, setError] = useState<string | null>(null)
    const [activeTab, setActiveTab] = useState<TabKey>('price_variance')
    const [stockSubTab, setStockSubTab] = useState<'out' | 'low'>('out')
    const [extraSubTab, setExtraSubTab] = useState<'breakeven' | 'unmatched' | 'missing'>('breakeven')
    const [searchQuery, setSearchQuery] = useState<string>('')

    // Actions & UI feedback
    const [syncing, setSyncing] = useState<boolean>(false)
    const [submitting, setSubmitting] = useState<boolean>(false)
    const [copiedSummary, setCopiedSummary] = useState<boolean>(false)
    const [rowResults, setRowResults] = useState<Record<string, RowResultBanner>>({})
    const [bannerMessage, setBannerMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

    // Selections per section (key: store_id|seller_sku or listing_id)
    const [selectedVariance, setSelectedVariance] = useState<Set<string>>(new Set())
    const [selectedStock, setSelectedStock] = useState<Set<string>>(new Set())
    const [selectedSeo, setSelectedSeo] = useState<Set<string>>(new Set())
    const [selectedEmpty, setSelectedEmpty] = useState<Set<string>>(new Set())
    const [selectedBreakeven, setSelectedBreakeven] = useState<Set<string>>(new Set())

    // Editable values maps
    const [priceEdits, setPriceEdits] = useState<Record<string, string>>({})
    const [emptyPriceEdits, setEmptyPriceEdits] = useState<
        Record<string, { daraz: string; campaign: string; m_campaign: string }>
    >({})
    const [stockEdits, setStockEdits] = useState<Record<string, string>>({})
    const [expandedCalcKey, setExpandedCalcKey] = useState<string | null>(null)

    // Rotation settings modal
    const [rotationModalOpen, setRotationModalOpen] = useState<boolean>(false)
    const [editRotation, setEditRotation] = useState<{
        run_on_saturday: boolean
        schedule_time_npt: string
        day_store_map: Record<string, string>
    } | null>(null)
    const [savingRotation, setSavingRotation] = useState<boolean>(false)

    // SEO Preview & Human Approval Modal
    const [seoPreviewRow, setSeoPreviewRow] = useState<any>(null)
    const [seoEditTitle, setSeoEditTitle] = useState<string>('')
    const [seoEditDesc, setSeoEditDesc] = useState<string>('')
    const [seoEditHighlights, setSeoEditHighlights] = useState<string>('')
    const [seoDescViewMode, setSeoDescViewMode] = useState<'edit' | 'preview'>('edit')
    const [seoPushError, setSeoPushError] = useState<string | null>(null)
    const [pushingSeo, setPushingSeo] = useState<boolean>(false)

    // Link SKU modal (for Unmatched active SKUs)
    const [linkModalRow, setLinkModalRow] = useState<any>(null)
    const [linkTargetProductId, setLinkTargetProductId] = useState<string>('')

    const rowKey = (storeId: string, sku: string) => `${storeId}|${sku.toLowerCase()}`

    const fetchReport = useCallback(
        async (opts?: { targetDate?: string; targetStore?: string; fresh?: boolean }) => {
            setLoading(true)
            setError(null)
            try {
                const params = new URLSearchParams()
                const dVal = opts?.targetDate !== undefined ? opts.targetDate : date
                const sVal = opts?.targetStore !== undefined ? opts.targetStore : selectedStore
                if (dVal) params.set('date', dVal)
                if (sVal) params.set('store', sVal)
                if (opts?.fresh) params.set('fresh', '1')

                const res = await fetch(`/api/daraz/daily-analysis?${params.toString()}`, {
                    cache: 'no-store',
                })
                const json = await res.json()
                if (!res.ok || !json.success) {
                    throw new Error(json.error || 'Failed to load daily analysis report')
                }
                const data = json.data
                setReport(data)
                if (!dVal && data.date) setDate(data.date)
                if (!sVal && data.store?.id) setSelectedStore(data.store.id)

                // Seed editable defaults
                const nextPriceEdits: Record<string, string> = {}
                for (const r of data.price_variance || []) {
                    nextPriceEdits[rowKey(r.store_id, r.seller_sku)] = String(r.suggested_price ?? r.regular_price ?? '')
                }
                for (const r of data.below_breakeven || []) {
                    const k = rowKey(r.store_id, r.seller_sku)
                    if (!nextPriceEdits[k]) {
                        nextPriceEdits[k] = String(r.suggested_price ?? r.breakeven_price ?? '')
                    }
                }
                setPriceEdits(nextPriceEdits)

                const nextEmptyEdits: Record<string, { daraz: string; campaign: string; m_campaign: string }> = {}
                for (const r of data.empty_prices || []) {
                    nextEmptyEdits[rowKey(r.store_id, r.seller_sku)] = {
                        daraz: String(r.current_daraz_price ?? r.suggested_daraz_price ?? ''),
                        campaign: String(r.current_campaign_price ?? r.suggested_campaign_price ?? ''),
                        m_campaign: String(r.current_m_campaign_price ?? r.suggested_m_campaign_price ?? ''),
                    }
                }
                setEmptyPriceEdits(nextEmptyEdits)

                const nextStockEdits: Record<string, string> = {}
                for (const r of [...(data.stock_out || []), ...(data.low_stock || [])]) {
                    nextStockEdits[rowKey(r.store_id, r.seller_sku)] = String(r.suggested_restock_qty ?? 50)
                }
                setStockEdits(nextStockEdits)
            } catch (err: any) {
                setError(err?.message || 'Failed to load report')
            } finally {
                setLoading(false)
            }
        },
        [date, selectedStore]
    )

    useEffect(() => {
        fetchReport()
    }, [])

    const handleSyncNow = async () => {
        setSyncing(true)
        setBannerMessage(null)
        try {
            const res = await fetch('/api/daraz/daily-analysis', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'sync',
                    storeId: selectedStore || report?.store?.id || 'all',
                    includeListings: true,
                }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) {
                throw new Error(json.error || 'Sync failed')
            }
            setBannerMessage({
                type: 'success',
                text: `Synced ${json.live_sync?.count ?? 0} live SKUs & ${json.listings_sync?.totalMatched ?? 0} listings from Daraz.`,
            })
            await fetchReport({ fresh: true })
        } catch (err: any) {
            setBannerMessage({ type: 'error', text: err?.message || 'Daraz sync failed' })
        } finally {
            setSyncing(false)
        }
    }

    const handleCopySummary = () => {
        if (!report?.summary_message) return
        navigator.clipboard.writeText(report.summary_message)
        setCopiedSummary(true)
        setTimeout(() => setCopiedSummary(false), 2000)
    }

    const handleExportCsv = () => {
        if (!report) return
        let rows: Record<string, any>[] = []
        let filename = `daraz-daily-analysis-${report.date}-${activeTab}.csv`

        if (activeTab === 'price_variance') {
            rows = (report.price_variance || []).map((r: any) => ({
                Product: r.product_name,
                SellerSKU: r.seller_sku,
                Store: r.store_name,
                LivePrice: r.live_price,
                RegularPrice: r.regular_price,
                VariancePct: r.variance_percent,
                Purchasing: r.purchasing_price,
                CommissionPct: r.commission_percent,
                TotalCommPct: r.total_commission_percent,
                Breakeven: r.breakeven_price,
                ProfitRs: r.profit_rs,
                ProfitPct: r.profit_percent,
                SuggestedPrice: priceEdits[rowKey(r.store_id, r.seller_sku)] ?? r.suggested_price,
                LastSyncedAt: r.last_synced_at,
            }))
        } else if (activeTab === 'stock') {
            const src = stockSubTab === 'out' ? report.stock_out || [] : report.low_stock || []
            rows = src.map((r: any) => ({
                Product: r.product_name,
                SellerSKU: r.seller_sku,
                Store: r.store_name,
                Stock: r.stock,
                Sold60d: r.sold_60d,
                DailyVelocity: r.daily_velocity,
                DaysLeft: r.days_left ?? '',
                RestockQty: stockEdits[rowKey(r.store_id, r.seller_sku)] ?? r.suggested_restock_qty,
                LastSyncedAt: r.last_synced_at,
            }))
        } else if (activeTab === 'seo') {
            rows = (report.seo_issues || []).map((r: any) => ({
                ListingId: r.listing_id,
                SellerSKU: r.seller_sku,
                Store: r.store_name,
                Title: r.title || '',
                ContentScore: r.content_score,
                ImageCount: r.image_count,
                DaysSinceUpdate: r.days_since_update ?? '',
                Issues: (r.issues || []).join('; '),
                SeoStatus: r.seo_status,
            }))
        } else if (activeTab === 'empty_prices') {
            rows = (report.empty_prices || []).map((r: any) => {
                const ed = emptyPriceEdits[rowKey(r.store_id, r.seller_sku)]
                return {
                    Product: r.product_name,
                    SellerSKU: r.seller_sku,
                    Store: r.store_name,
                    LivePrice: r.live_price,
                    Purchasing: r.purchasing_price,
                    Breakeven: r.breakeven_price,
                    SuggestedDaraz: ed?.daraz ?? r.suggested_daraz_price ?? '',
                    SuggestedCampaign: ed?.campaign ?? r.suggested_campaign_price ?? '',
                    SuggestedMCampaign: ed?.m_campaign ?? r.suggested_m_campaign_price ?? '',
                    MissingFields: (r.missing_fields || []).join('; '),
                }
            })
        } else if (activeTab === 'extra') {
            rows =
                extraSubTab === 'breakeven'
                    ? report.below_breakeven || []
                    : extraSubTab === 'unmatched'
                        ? report.unmatched || []
                        : report.missing_data || []
        } else {
            rows = report.audit_log || []
        }

        if (rows.length === 0) {
            alert('No rows to export in the current tab.')
            return
        }

        const headers = Object.keys(rows[0])
        const escapeCell = (val: any) => {
            const s = val === null || val === undefined ? '' : typeof val === 'object' ? JSON.stringify(val) : String(val)
            return `"${s.replace(/"/g, '""')}"`
        }
        const csvLines = [
            headers.join(','),
            ...rows.map((r) => headers.map((h) => escapeCell(r[h])).join(',')),
        ]
        const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = filename
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
    }

    const submitRows = async (
        rowsPayload: any[],
        successLabel: string
    ): Promise<{ ok: boolean; succeeded: number; failed: number; errors: string[] } | null> => {
        if (!report || rowsPayload.length === 0) return null
        setSubmitting(true)
        setBannerMessage(null)
        try {
            const res = await fetch('/api/daraz/daily-analysis/submit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    reportId: report.id,
                    rows: rowsPayload,
                }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) {
                throw new Error(json.error || 'Submission failed')
            }

            const resultData = json.data
            const nextResults: Record<string, RowResultBanner> = { ...rowResults }
            const errors: string[] = []
            for (const item of resultData.results || []) {
                const k = item.listing_id || rowKey(item.store_id || report.store?.id || '', item.seller_sku || '')
                const errText = item.error || 'Failed'
                if (!item.success) {
                    errors.push(`${item.seller_sku || item.listing_id || 'Item'}: ${errText}`)
                }
                nextResults[k] = {
                    success: Boolean(item.success),
                    verified: item.verified,
                    message: item.success
                        ? item.verification_note || (item.verified ? 'Applied & Verified on Daraz' : 'Applied')
                        : errText,
                }
            }
            setRowResults(nextResults)
            setBannerMessage({
                type: resultData.failed === 0 ? 'success' : 'error',
                text:
                    errors.length > 0
                        ? `${successLabel}: ${resultData.succeeded} succeeded, ${resultData.failed} failed — ${errors.slice(0, 3).join(' | ')}`
                        : `${successLabel}: ${resultData.succeeded} succeeded, ${resultData.failed} failed.`,
            })
            await fetchReport({ fresh: true })
            return {
                ok: resultData.failed === 0 && resultData.succeeded > 0,
                succeeded: Number(resultData.succeeded || 0),
                failed: Number(resultData.failed || 0),
                errors,
            }
        } catch (err: any) {
            const msg = err?.message || 'Submission failed'
            setBannerMessage({ type: 'error', text: msg })
            return { ok: false, succeeded: 0, failed: rowsPayload.length, errors: [msg] }
        } finally {
            setSubmitting(false)
        }
    }

    const handleSubmitVariance = async () => {
        const list = (report?.price_variance || []).filter((r: any) =>
            selectedVariance.has(rowKey(r.store_id, r.seller_sku))
        )
        if (list.length === 0) return
        if (!window.confirm(`Push approved Daraz prices for ${list.length} SKU(s) and verify live read-back?`)) return
        const payload = list.map((r: any) => ({
            seller_sku: r.seller_sku,
            store_id: r.store_id,
            store: r.store_name,
            product_id: r.product_id,
            slot: r.slot,
            action: 'price_update',
            approved_price: Number(priceEdits[rowKey(r.store_id, r.seller_sku)] || r.suggested_price),
        }))
        await submitRows(payload, 'Price Variance Updates')
        setSelectedVariance(new Set())
    }

    const handleSubmitBreakeven = async () => {
        const list = (report?.below_breakeven || []).filter((r: any) =>
            selectedBreakeven.has(rowKey(r.store_id, r.seller_sku))
        )
        if (list.length === 0) return
        if (!window.confirm(`Push approved Daraz prices for ${list.length} below-breakeven SKU(s)?`)) return
        const payload = list.map((r: any) => ({
            seller_sku: r.seller_sku,
            store_id: r.store_id,
            store: r.store_name,
            product_id: r.product_id,
            slot: r.slot,
            action: 'price_update',
            approved_price: Number(priceEdits[rowKey(r.store_id, r.seller_sku)] || r.suggested_price),
        }))
        await submitRows(payload, 'Below-Breakeven Price Fixes')
        setSelectedBreakeven(new Set())
    }

    const handleSubmitRestock = async () => {
        const source = stockSubTab === 'out' ? report?.stock_out || [] : report?.low_stock || []
        const list = source.filter((r: any) => selectedStock.has(rowKey(r.store_id, r.seller_sku)))
        if (list.length === 0) return
        if (!window.confirm(`Update live Daraz stock for ${list.length} SKU(s) and verify read-back?`)) return
        const payload = list.map((r: any) => ({
            seller_sku: r.seller_sku,
            store_id: r.store_id,
            store: r.store_name,
            product_id: r.product_id,
            action: 'restock',
            restock_qty: Number(stockEdits[rowKey(r.store_id, r.seller_sku)] ?? r.suggested_restock_qty ?? 50),
        }))
        await submitRows(payload, 'Daraz Stock Updates')
        setSelectedStock(new Set())
    }

    const handleSubmitEmptyPrices = async () => {
        const list = (report?.empty_prices || []).filter((r: any) =>
            selectedEmpty.has(rowKey(r.store_id, r.seller_sku))
        )
        if (list.length === 0) return
        if (!window.confirm(`Save ERP prices & push Daraz selling price for ${list.length} SKU(s)?`)) return
        const payload = list.map((r: any) => {
            const ed = emptyPriceEdits[rowKey(r.store_id, r.seller_sku)]
            const daraz = Number(ed?.daraz || r.suggested_daraz_price || 0)
            const camp = ed?.campaign !== '' && ed?.campaign != null ? Number(ed.campaign) : r.suggested_campaign_price
            const mCamp = ed?.m_campaign !== '' && ed?.m_campaign != null ? Number(ed.m_campaign) : r.suggested_m_campaign_price
            return {
                seller_sku: r.seller_sku,
                store_id: r.store_id,
                store: r.store_name,
                product_id: r.product_id,
                slot: r.slot,
                action: 'price_update',
                approved_price: daraz,
                campaign_price: camp,
                m_campaign_price: mCamp,
            }
        })
        await submitRows(payload, 'Empty Price Suggestions Applied')
        setSelectedEmpty(new Set())
    }

    const handleQueueSeoForMuse = async () => {
        const list = (report?.seo_issues || []).filter((r: any) => selectedSeo.has(r.listing_id))
        if (list.length === 0) return
        const payload = list.map((r: any) => ({
            seller_sku: r.seller_sku,
            store_id: r.store_id,
            store: r.store_name,
            product_id: r.product_id,
            listing_id: r.listing_id,
            action: 'seo_fix',
        }))
        await submitRows(payload, 'Queued for Muse AI SEO Fix')
        setSelectedSeo(new Set())
    }

    const openSeoPreviewModal = (row: any) => {
        setSeoPreviewRow(row)
        setSeoPushError(null)
        setSeoDescViewMode('edit')
        setSeoEditTitle((row.preview_title || row.title || '').trim())
        setSeoEditDesc((row.preview_description || row.description || '').trim())
        const hl = highlightsToEditableLines(row.preview_highlights || row.highlights)
        setSeoEditHighlights(hl)
    }

    const handleApprovePushSeo = async () => {
        if (!seoPreviewRow) return
        setSeoPushError(null)
        const trimmedTitle = seoEditTitle.trim()
        const trimmedDesc = seoEditDesc.trim()
        if (!trimmedTitle) {
            setSeoPushError('Product Title is required before pushing to Daraz.')
            return
        }
        if (trimmedTitle.length > 255) {
            setSeoPushError('Product Title cannot exceed 255 characters.')
            return
        }
        if (!trimmedDesc) {
            setSeoPushError('Product Description is required before pushing to Daraz.')
            return
        }
        if (
            !window.confirm(
                `Push updated Title, Description & Highlights live to Daraz for SKU "${seoPreviewRow.seller_sku}" (${seoPreviewRow.store_name})?`
            )
        ) {
            return
        }
        setPushingSeo(true)
        try {
            const res = await submitRows(
                [
                    {
                        seller_sku: seoPreviewRow.seller_sku,
                        store_id: seoPreviewRow.store_id,
                        store: seoPreviewRow.store_name,
                        product_id: seoPreviewRow.product_id,
                        listing_id: seoPreviewRow.listing_id,
                        action: 'seo_approve_push',
                        title: trimmedTitle,
                        description: trimmedDesc,
                        highlights: seoEditHighlights.trim(),
                    },
                ],
                'Push to Daraz (SEO)'
            )
            if (res && res.ok) {
                setSeoPreviewRow(null)
            } else {
                setSeoPushError(
                    res?.errors?.[0] ||
                        'Push to Daraz failed. Check your Title, Description, Highlights, or Daraz API token.'
                )
            }
        } finally {
            setPushingSeo(false)
        }
    }

    const handleSaveRotation = async () => {
        if (!editRotation) return
        setSavingRotation(true)
        try {
            const res = await fetch('/api/daraz/daily-analysis', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'save_rotation',
                    config: editRotation,
                }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) throw new Error(json.error || 'Failed to save rotation')
            setRotationModalOpen(false)
            setBannerMessage({ type: 'success', text: 'Daily rotation & Saturday schedule saved.' })
            await fetchReport({ fresh: false })
        } catch (err: any) {
            alert(err?.message || 'Failed to save rotation')
        } finally {
            setSavingRotation(false)
        }
    }

    const matchesSearch = useCallback(
        (r: any) => {
            if (!searchQuery.trim()) return true
            const q = searchQuery.trim().toLowerCase()
            return (
                String(r.product_name || '').toLowerCase().includes(q) ||
                String(r.title || '').toLowerCase().includes(q) ||
                String(r.seller_sku || '').toLowerCase().includes(q) ||
                String(r.store_name || '').toLowerCase().includes(q)
            )
        },
        [searchQuery]
    )

    const filteredVariance = useMemo(
        () => (report?.price_variance || []).filter((r: any) => !r.ignored && matchesSearch(r)),
        [report, matchesSearch]
    )
    const filteredStockOut = useMemo(
        () => (report?.stock_out || []).filter((r: any) => !r.ignored && matchesSearch(r)),
        [report, matchesSearch]
    )
    const filteredLowStock = useMemo(
        () => (report?.low_stock || []).filter((r: any) => !r.ignored && matchesSearch(r)),
        [report, matchesSearch]
    )
    const filteredSeo = useMemo(
        () => (report?.seo_issues || []).filter(matchesSearch),
        [report, matchesSearch]
    )
    const filteredEmpty = useMemo(
        () => (report?.empty_prices || []).filter((r: any) => !r.ignored && matchesSearch(r)),
        [report, matchesSearch]
    )
    const filteredBreakeven = useMemo(
        () => (report?.below_breakeven || []).filter((r: any) => !r.ignored && matchesSearch(r)),
        [report, matchesSearch]
    )
    const filteredUnmatched = useMemo(
        () => (report?.unmatched || []).filter(matchesSearch),
        [report, matchesSearch]
    )
    const filteredMissing = useMemo(
        () => (report?.missing_data || []).filter(matchesSearch),
        [report, matchesSearch]
    )

    const summary = report?.summary || {}

    return (
        <div className="min-h-screen bg-slate-50 dark:bg-zinc-950 p-4 md:p-6 space-y-5">
            {/* Top Bar */}
            <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl p-4 shadow-xs space-y-4">
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                    <div className="flex items-start gap-3">
                        <Link
                            href="/dashboard/sales/daraz"
                            className="mt-0.5 p-2 rounded-lg border border-slate-200 dark:border-zinc-700 hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-600 dark:text-zinc-300 transition-colors"
                            title="Back to Daraz Sales"
                        >
                            <ArrowLeft size={16} />
                        </Link>
                        <div>
                            <div className="flex flex-wrap items-center gap-2">
                                <h1 className="text-lg md:text-xl font-bold text-slate-900 dark:text-zinc-100">
                                    Daraz Daily Analysis &amp; Action Report
                                </h1>
                                {report?.rotation && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                                        <Calendar size={11} />
                                        {report.rotation.day_name} Rotation:{' '}
                                        {report.rotation.should_run_today
                                            ? report.rotation.scheduled_store?.name || 'Not set'
                                            : 'Saturday Off'}
                                    </span>
                                )}
                            </div>
                            <div className="flex flex-wrap items-center gap-3 mt-1 text-xs text-slate-500 dark:text-zinc-400">
                                <span className="inline-flex items-center gap-1">
                                    <Clock size={12} className="text-slate-400" />
                                    Last Synced:{' '}
                                    <strong className="text-slate-700 dark:text-zinc-200">
                                        {formatDateTime(report?.last_synced_at)}
                                    </strong>
                                </span>
                                {report?.sync_error && (
                                    <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400 font-medium">
                                        <AlertTriangle size={12} />
                                        {report.sync_error}
                                    </span>
                                )}
                                <Link
                                    href="/dashboard/sales/daraz/average-sales-price"
                                    className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
                                >
                                    Open Average Sales Price →
                                </Link>
                            </div>
                        </div>
                    </div>

                    {/* Controls */}
                    <div className="flex flex-wrap items-center gap-2">
                        <input
                            type="date"
                            value={date}
                            onChange={(e) => {
                                const nextDate = e.target.value
                                setDate(nextDate)
                                fetchReport({ targetDate: nextDate })
                            }}
                            className="h-9 px-2.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs font-medium text-slate-800 dark:text-zinc-200"
                        />

                        <select
                            value={selectedStore}
                            onChange={(e) => {
                                const nextStore = e.target.value
                                setSelectedStore(nextStore)
                                fetchReport({ targetStore: nextStore })
                            }}
                            className="h-9 px-3 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs font-semibold text-slate-800 dark:text-zinc-200"
                        >
                            <option value="all">All Active Stores</option>
                            {(report?.stores || []).map((st: any) => (
                                <option key={st.id} value={st.id}>
                                    {st.name}
                                    {report?.rotation?.scheduled_store?.id === st.id ? ' (Today)' : ''}
                                </option>
                            ))}
                        </select>

                        <button
                            type="button"
                            onClick={() => {
                                if (report?.rotation?.config) {
                                    setEditRotation({
                                        run_on_saturday: Boolean(report.rotation.config.run_on_saturday),
                                        schedule_time_npt: report.rotation.config.schedule_time_npt || '10:00',
                                        day_store_map: { ...(report.rotation.config.day_store_map || {}) },
                                    })
                                    setRotationModalOpen(true)
                                }
                            }}
                            className="h-9 px-3 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 hover:bg-slate-50 dark:hover:bg-zinc-700 text-xs font-semibold text-slate-700 dark:text-zinc-200 inline-flex items-center gap-1.5"
                            title="Configure 10 AM store rotation & Saturday schedule"
                        >
                            <Settings size={13} />
                            Rotation
                        </button>

                        <button
                            type="button"
                            disabled={syncing}
                            onClick={handleSyncNow}
                            className="h-9 px-3.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 shadow-xs"
                        >
                            {syncing ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                            {syncing ? 'Syncing Daraz...' : 'Sync Live Prices & Stock'}
                        </button>

                        <button
                            type="button"
                            onClick={handleCopySummary}
                            className="h-9 px-3 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 hover:bg-emerald-100 text-emerald-700 dark:text-emerald-300 text-xs font-semibold inline-flex items-center gap-1.5"
                            title="Copy WhatsApp / Telegram summary with link"
                        >
                            {copiedSummary ? <Check size={13} /> : <Copy size={13} />}
                            {copiedSummary ? 'Copied!' : 'Summary Link'}
                        </button>

                        <button
                            type="button"
                            onClick={handleExportCsv}
                            className="h-9 px-3 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 hover:bg-slate-50 dark:hover:bg-zinc-700 text-xs font-semibold text-slate-700 dark:text-zinc-200 inline-flex items-center gap-1.5"
                        >
                            <Download size={13} />
                            Export CSV
                        </button>
                    </div>
                </div>

                {bannerMessage && (
                    <div
                        className={`p-3 rounded-lg border text-xs font-medium flex items-center justify-between gap-2 ${
                            bannerMessage.type === 'success'
                                ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                                : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
                        }`}
                    >
                        <span>{bannerMessage.text}</span>
                        <button type="button" onClick={() => setBannerMessage(null)}>
                            <X size={14} />
                        </button>
                    </div>
                )}

                {/* Summary Cards */}
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                    {[
                        {
                            key: 'price_variance' as TabKey,
                            label: 'A. Price Variance (>5%)',
                            value: summary.price_variance_count ?? 0,
                            accent: 'border-amber-200 bg-amber-50/70 text-amber-800 dark:bg-amber-950/20 dark:border-amber-900/50 dark:text-amber-300',
                        },
                        {
                            key: 'stock' as TabKey,
                            label: 'B. Stock Out / Low',
                            value: `${summary.stock_out_count ?? 0} / ${summary.low_stock_count ?? 0}`,
                            accent: 'border-rose-200 bg-rose-50/70 text-rose-800 dark:bg-rose-950/20 dark:border-rose-900/50 dark:text-rose-300',
                        },
                        {
                            key: 'seo' as TabKey,
                            label: 'C. SEO / Content',
                            value: summary.seo_issues_count ?? 0,
                            sub: summary.seo_previews_ready ? `${summary.seo_previews_ready} previews` : undefined,
                            accent: 'border-indigo-200 bg-indigo-50/70 text-indigo-800 dark:bg-indigo-950/20 dark:border-indigo-900/50 dark:text-indigo-300',
                        },
                        {
                            key: 'empty_prices' as TabKey,
                            label: 'D. Empty Prices',
                            value: summary.empty_prices_count ?? 0,
                            accent: 'border-purple-200 bg-purple-50/70 text-purple-800 dark:bg-purple-950/20 dark:border-purple-900/50 dark:text-purple-300',
                        },
                        {
                            key: 'extra' as TabKey,
                            label: 'E. Loss & Unmatched',
                            value: `${summary.below_breakeven_count ?? 0} / ${summary.unmatched_count ?? 0}`,
                            accent: 'border-orange-200 bg-orange-50/70 text-orange-800 dark:bg-orange-950/20 dark:border-orange-900/50 dark:text-orange-300',
                        },
                        {
                            key: 'audit' as TabKey,
                            label: 'Audit & History',
                            value: (report?.audit_log || []).length,
                            accent: 'border-slate-200 bg-slate-50 text-slate-800 dark:bg-zinc-800 dark:border-zinc-700 dark:text-zinc-200',
                        },
                    ].map((card) => (
                        <button
                            key={card.key}
                            type="button"
                            onClick={() => setActiveTab(card.key)}
                            className={`text-left p-3 rounded-xl border transition-all cursor-pointer ${card.accent} ${
                                activeTab === card.key ? 'ring-2 ring-slate-900 dark:ring-white shadow-sm' : 'opacity-90 hover:opacity-100'
                            }`}
                        >
                            <div className="text-[11px] font-semibold truncate">{card.label}</div>
                            <div className="mt-1 flex items-baseline justify-between gap-1">
                                <span className="text-xl font-bold tabular-nums">{card.value}</span>
                                {card.sub && (
                                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-600 text-white">
                                        {card.sub}
                                    </span>
                                )}
                            </div>
                        </button>
                    ))}
                </div>
            </div>

            {/* Filter & Search Bar */}
            <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl p-3 flex flex-wrap items-center justify-between gap-3 shadow-xs">
                <div className="relative flex-1 min-w-[220px] max-w-md">
                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Filter by product name, seller SKU, or store..."
                        className="w-full h-9 pl-8 pr-8 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-800 text-xs text-slate-800 dark:text-zinc-100 focus:outline-none focus:border-indigo-500"
                    />
                    {searchQuery && (
                        <button
                            type="button"
                            onClick={() => setSearchQuery('')}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                        >
                            <X size={13} />
                        </button>
                    )}
                </div>

                {/* Contextual Primary Submit Action per Tab */}
                <div className="flex flex-wrap items-center gap-2">
                    {activeTab === 'price_variance' && (
                        <button
                            type="button"
                            disabled={submitting || selectedVariance.size === 0}
                            onClick={handleSubmitVariance}
                            className="h-9 px-4 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 shadow-xs"
                        >
                            {submitting ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
                            Submit Approved Prices ({selectedVariance.size})
                        </button>
                    )}

                    {activeTab === 'stock' && (
                        <>
                            <div className="inline-flex rounded-lg border border-slate-200 dark:border-zinc-700 p-0.5 bg-slate-100 dark:bg-zinc-800">
                                <button
                                    type="button"
                                    onClick={() => {
                                        setStockSubTab('out')
                                        setSelectedStock(new Set())
                                    }}
                                    className={`px-3 py-1 rounded-md text-xs font-semibold ${
                                        stockSubTab === 'out'
                                            ? 'bg-white dark:bg-zinc-900 text-rose-600 shadow-2xs'
                                            : 'text-slate-600 dark:text-zinc-400'
                                    }`}
                                >
                                    Stock Out ({filteredStockOut.length})
                                </button>
                                <button
                                    type="button"
                                    onClick={() => {
                                        setStockSubTab('low')
                                        setSelectedStock(new Set())
                                    }}
                                    className={`px-3 py-1 rounded-md text-xs font-semibold ${
                                        stockSubTab === 'low'
                                            ? 'bg-white dark:bg-zinc-900 text-amber-600 shadow-2xs'
                                            : 'text-slate-600 dark:text-zinc-400'
                                    }`}
                                >
                                    Low Stock &lt;15 ({filteredLowStock.length})
                                </button>
                            </div>
                            <button
                                type="button"
                                disabled={submitting || selectedStock.size === 0}
                                onClick={handleSubmitRestock}
                                className="h-9 px-4 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 shadow-xs"
                            >
                                {submitting ? <Loader2 size={13} className="animate-spin" /> : <Package size={13} />}
                                Submit Restock to Daraz ({selectedStock.size})
                            </button>
                        </>
                    )}

                    {activeTab === 'seo' && (
                        <button
                            type="button"
                            disabled={submitting || selectedSeo.size === 0}
                            onClick={handleQueueSeoForMuse}
                            className="h-9 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 shadow-xs"
                        >
                            {submitting ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                            Queue Selected for Muse AI ({selectedSeo.size})
                        </button>
                    )}

                    {activeTab === 'empty_prices' && (
                        <button
                            type="button"
                            disabled={submitting || selectedEmpty.size === 0}
                            onClick={handleSubmitEmptyPrices}
                            className="h-9 px-4 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 shadow-xs"
                        >
                            {submitting ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
                            Apply &amp; Push Selected ({selectedEmpty.size})
                        </button>
                    )}

                    {activeTab === 'extra' && (
                        <>
                            <div className="inline-flex rounded-lg border border-slate-200 dark:border-zinc-700 p-0.5 bg-slate-100 dark:bg-zinc-800">
                                <button
                                    type="button"
                                    onClick={() => setExtraSubTab('breakeven')}
                                    className={`px-3 py-1 rounded-md text-xs font-semibold ${
                                        extraSubTab === 'breakeven'
                                            ? 'bg-white dark:bg-zinc-900 text-rose-600 shadow-2xs'
                                            : 'text-slate-600 dark:text-zinc-400'
                                    }`}
                                >
                                    Below Breakeven ({filteredBreakeven.length})
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setExtraSubTab('unmatched')}
                                    className={`px-3 py-1 rounded-md text-xs font-semibold ${
                                        extraSubTab === 'unmatched'
                                            ? 'bg-white dark:bg-zinc-900 text-indigo-600 shadow-2xs'
                                            : 'text-slate-600 dark:text-zinc-400'
                                    }`}
                                >
                                    Unmatched ({filteredUnmatched.length})
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setExtraSubTab('missing')}
                                    className={`px-3 py-1 rounded-md text-xs font-semibold ${
                                        extraSubTab === 'missing'
                                            ? 'bg-white dark:bg-zinc-900 text-amber-600 shadow-2xs'
                                            : 'text-slate-600 dark:text-zinc-400'
                                    }`}
                                >
                                    Data &amp; Price Alerts ({filteredMissing.length})
                                </button>
                            </div>
                            {extraSubTab === 'breakeven' && (
                                <button
                                    type="button"
                                    disabled={submitting || selectedBreakeven.size === 0}
                                    onClick={handleSubmitBreakeven}
                                    className="h-9 px-4 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 shadow-xs"
                                >
                                    {submitting ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
                                    Fix Loss Prices ({selectedBreakeven.size})
                                </button>
                            )}
                        </>
                    )}
                </div>
            </div>

            {/* Body Content */}
            {loading ? (
                <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl p-12 text-center text-slate-500">
                    <Loader2 size={26} className="animate-spin mx-auto mb-2 text-indigo-600" />
                    <p className="text-sm font-medium">Analyzing active Daraz SKUs, pricing, stock &amp; SEO...</p>
                </div>
            ) : error ? (
                <div className="bg-rose-50 dark:bg-rose-950/20 border border-rose-200 dark:border-rose-900 rounded-xl p-6 text-center text-rose-700 dark:text-rose-300 text-sm">
                    <AlertTriangle size={24} className="mx-auto mb-2" />
                    <p className="font-semibold">{error}</p>
                    <button
                        type="button"
                        onClick={() => fetchReport({ fresh: true })}
                        className="mt-3 px-4 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-semibold"
                    >
                        Retry
                    </button>
                </div>
            ) : (
                <div className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl overflow-hidden shadow-xs">
                    {/* ── TAB A: PRICE VARIANCE ────────────────────────────── */}
                    {activeTab === 'price_variance' && (
                        <div className="overflow-x-auto">
                            <table className="w-full text-xs text-left">
                                <thead className="bg-slate-50 dark:bg-zinc-800/70 border-b border-slate-200 dark:border-zinc-800 text-[11px] font-semibold text-slate-500 dark:text-zinc-400">
                                    <tr>
                                        <th className="p-3 w-10">
                                            <input
                                                type="checkbox"
                                                checked={
                                                    filteredVariance.length > 0 &&
                                                    filteredVariance.every((r: any) =>
                                                        selectedVariance.has(rowKey(r.store_id, r.seller_sku))
                                                    )
                                                }
                                                onChange={(e) => {
                                                    if (e.target.checked) {
                                                        setSelectedVariance(
                                                            new Set(filteredVariance.map((r: any) => rowKey(r.store_id, r.seller_sku)))
                                                        )
                                                    } else {
                                                        setSelectedVariance(new Set())
                                                    }
                                                }}
                                            />
                                        </th>
                                        <th className="p-3">Product &amp; SKU</th>
                                        <th className="p-3">Store</th>
                                        <th className="p-3 text-right">Live Daraz</th>
                                        <th className="p-3 text-right">ERP Regular</th>
                                        <th className="p-3 text-right">Variance</th>
                                        <th className="p-3 text-right">Cost / Comm / BE</th>
                                        <th className="p-3 text-right">Live Profit</th>
                                        <th className="p-3 text-right w-36">Approved Price</th>
                                        <th className="p-3 text-right">Status</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                                    {filteredVariance.length === 0 ? (
                                        <tr>
                                            <td colSpan={10} className="p-10 text-center text-slate-400">
                                                No active SKUs with &gt;5% price variance.
                                            </td>
                                        </tr>
                                    ) : (
                                        filteredVariance.map((r: any) => {
                                            const k = rowKey(r.store_id, r.seller_sku)
                                            const checked = selectedVariance.has(k)
                                            const resBanner = rowResults[k]
                                            return (
                                                <tr key={k} className="hover:bg-slate-50/70 dark:hover:bg-zinc-800/40">
                                                    <td className="p-3">
                                                        <input
                                                            type="checkbox"
                                                            checked={checked}
                                                            onChange={() => {
                                                                setSelectedVariance((prev) => {
                                                                    const next = new Set(prev)
                                                                    if (next.has(k)) next.delete(k)
                                                                    else next.add(k)
                                                                    return next
                                                                })
                                                            }}
                                                        />
                                                    </td>
                                                    <td className="p-3 max-w-[260px]">
                                                        <div className="flex items-center gap-2.5">
                                                            {r.image_url && (
                                                                <img
                                                                    src={r.image_url}
                                                                    alt=""
                                                                    className="w-9 h-9 rounded object-cover border border-slate-200 shrink-0"
                                                                />
                                                            )}
                                                            <div className="min-w-0">
                                                                <div className="font-semibold text-slate-900 dark:text-zinc-100 truncate" title={r.product_name}>
                                                                    {r.product_name}
                                                                </div>
                                                                <div className="text-[11px] font-mono text-slate-500">{r.seller_sku}</div>
                                                            </div>
                                                        </div>
                                                    </td>
                                                    <td className="p-3 font-medium text-slate-700 dark:text-zinc-300">{r.store_name}</td>
                                                    <td className="p-3 text-right font-bold tabular-nums text-slate-900 dark:text-zinc-100">
                                                        Rs. {r.live_price}
                                                    </td>
                                                    <td className="p-3 text-right tabular-nums text-slate-600 dark:text-zinc-300">
                                                        <div>Rs. {r.regular_price}</div>
                                                        <div className="text-[10px] text-slate-400">
                                                            {r.comparison_base === 'saved_daraz_price' ? 'Saved Daraz' : 'Regular 15%'}
                                                        </div>
                                                    </td>
                                                    <td className="p-3 text-right tabular-nums">
                                                        <span
                                                            className={`inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full font-bold text-[11px] ${
                                                                r.variance_percent < 0
                                                                    ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300'
                                                                    : 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300'
                                                            }`}
                                                        >
                                                            {r.variance_percent > 0 ? <ArrowUpRight size={11} /> : <ArrowDownRight size={11} />}
                                                            {r.variance_percent > 0 ? '+' : ''}
                                                            {r.variance_percent}%
                                                        </span>
                                                    </td>
                                                    <td className="p-3 text-right tabular-nums text-[11px] text-slate-600 dark:text-zinc-400">
                                                        <div>Cost: Rs.{r.purchasing_price}</div>
                                                        <div>
                                                            Comm: {r.commission_percent}% ({r.total_commission_percent}% tot)
                                                        </div>
                                                        <div>BE: Rs.{r.breakeven_price}</div>
                                                    </td>
                                                    <td className="p-3 text-right tabular-nums">
                                                        {r.profit_rs !== null ? (
                                                            <span
                                                                className={`font-bold ${
                                                                    r.profit_rs < 0 ? 'text-rose-600' : 'text-emerald-600'
                                                                }`}
                                                            >
                                                                {r.profit_rs >= 0 ? '+' : ''}Rs.{r.profit_rs}
                                                                <span className="block text-[10px] font-medium">
                                                                    ({r.profit_percent}%)
                                                                </span>
                                                            </span>
                                                        ) : (
                                                            <span className="text-slate-400">—</span>
                                                        )}
                                                    </td>
                                                    <td className="p-3 text-right">
                                                        <input
                                                            type="number"
                                                            value={priceEdits[k] ?? ''}
                                                            onChange={(e) =>
                                                                setPriceEdits((prev) => ({ ...prev, [k]: e.target.value }))
                                                            }
                                                            className="w-24 h-8 px-2 text-right font-bold rounded border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 tabular-nums"
                                                        />
                                                    </td>
                                                    <td className="p-3 text-right">
                                                        {resBanner ? (
                                                            <span
                                                                className={`inline-flex items-center gap-1 text-[11px] font-semibold ${
                                                                    resBanner.success ? 'text-emerald-600' : 'text-rose-600'
                                                                }`}
                                                                title={resBanner.message}
                                                            >
                                                                {resBanner.success ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                                                                {resBanner.verified ? 'Verified' : resBanner.success ? 'Updated' : 'Failed'}
                                                            </span>
                                                        ) : (
                                                            <button
                                                                type="button"
                                                                onClick={() =>
                                                                    submitRows(
                                                                        [
                                                                            {
                                                                                seller_sku: r.seller_sku,
                                                                                store_id: r.store_id,
                                                                                store: r.store_name,
                                                                                product_id: r.product_id,
                                                                                section: 'price_variance',
                                                                                action: 'ignore',
                                                                            },
                                                                        ],
                                                                        'Ignored row'
                                                                    )
                                                                }
                                                                className="text-[11px] text-slate-400 hover:text-slate-700 underline"
                                                            >
                                                                Ignore
                                                            </button>
                                                        )}
                                                    </td>
                                                </tr>
                                            )
                                        })
                                    )}
                                </tbody>
                            </table>
                        </div>
                    )}

                    {/* ── TAB B: STOCK OUT & LOW STOCK ─────────────────────── */}
                    {activeTab === 'stock' && (() => {
                        const rows = stockSubTab === 'out' ? filteredStockOut : filteredLowStock
                        return (
                            <div className="overflow-x-auto">
                                <table className="w-full text-xs text-left">
                                    <thead className="bg-slate-50 dark:bg-zinc-800/70 border-b border-slate-200 dark:border-zinc-800 text-[11px] font-semibold text-slate-500">
                                        <tr>
                                            <th className="p-3 w-10">
                                                <input
                                                    type="checkbox"
                                                    checked={
                                                        rows.length > 0 &&
                                                        rows.every((r: any) =>
                                                            selectedStock.has(rowKey(r.store_id, r.seller_sku))
                                                        )
                                                    }
                                                    onChange={(e) => {
                                                        if (e.target.checked) {
                                                            setSelectedStock(
                                                                new Set(rows.map((r: any) => rowKey(r.store_id, r.seller_sku)))
                                                            )
                                                        } else {
                                                            setSelectedStock(new Set())
                                                        }
                                                    }}
                                                />
                                            </th>
                                            <th className="p-3">Product &amp; SKU</th>
                                            <th className="p-3">Store</th>
                                            <th className="p-3 text-right">Daraz Stock</th>
                                            <th className="p-3 text-right">Sold (60d)</th>
                                            <th className="p-3 text-right">Velocity / Days Left</th>
                                            <th className="p-3 text-right">Live Price</th>
                                            <th className="p-3 text-right w-32">Restock Qty</th>
                                            <th className="p-3 text-right">Status</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                                        {rows.length === 0 ? (
                                            <tr>
                                                <td colSpan={9} className="p-10 text-center text-slate-400">
                                                    No {stockSubTab === 'out' ? 'stock-out' : 'low-stock (<15)'} active SKUs found.
                                                </td>
                                            </tr>
                                        ) : (
                                            rows.map((r: any) => {
                                                const k = rowKey(r.store_id, r.seller_sku)
                                                const resBanner = rowResults[k]
                                                return (
                                                    <tr key={k} className="hover:bg-slate-50/70 dark:hover:bg-zinc-800/40">
                                                        <td className="p-3">
                                                            <input
                                                                type="checkbox"
                                                                checked={selectedStock.has(k)}
                                                                onChange={() =>
                                                                    setSelectedStock((prev) => {
                                                                        const next = new Set(prev)
                                                                        if (next.has(k)) next.delete(k)
                                                                        else next.add(k)
                                                                        return next
                                                                    })
                                                                }
                                                            />
                                                        </td>
                                                        <td className="p-3 max-w-[260px]">
                                                            <div className="flex items-center gap-2.5">
                                                                {r.image_url && (
                                                                    <img
                                                                        src={r.image_url}
                                                                        alt=""
                                                                        className="w-9 h-9 rounded object-cover border border-slate-200 shrink-0"
                                                                    />
                                                                )}
                                                                <div className="min-w-0">
                                                                    <div className="font-semibold text-slate-900 dark:text-zinc-100 truncate">
                                                                        {r.product_name}
                                                                    </div>
                                                                    <div className="text-[11px] font-mono text-slate-500">
                                                                        {r.seller_sku}
                                                                        {r.is_final_stock_locked && (
                                                                            <span className="ml-1.5 text-amber-600 font-sans font-semibold">
                                                                                (Final Stock Lock)
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                </div>
                                                            </div>
                                                        </td>
                                                        <td className="p-3 font-medium">{r.store_name}</td>
                                                        <td className="p-3 text-right tabular-nums">
                                                            <span
                                                                className={`px-2 py-0.5 rounded-full font-bold text-[11px] ${
                                                                    r.stock === 0
                                                                        ? 'bg-rose-100 text-rose-700'
                                                                        : 'bg-amber-100 text-amber-800'
                                                                }`}
                                                            >
                                                                {r.stock}
                                                            </span>
                                                        </td>
                                                        <td className="p-3 text-right font-semibold tabular-nums">{r.sold_60d}</td>
                                                        <td className="p-3 text-right tabular-nums text-slate-600 dark:text-zinc-400">
                                                            {r.daily_velocity}/day
                                                            <span className="block text-[10px]">
                                                                {r.days_left !== null ? `~${r.days_left}d left` : 'No recent sales'}
                                                            </span>
                                                        </td>
                                                        <td className="p-3 text-right tabular-nums">Rs. {r.live_price}</td>
                                                        <td className="p-3 text-right">
                                                            <input
                                                                type="number"
                                                                min="0"
                                                                value={stockEdits[k] ?? ''}
                                                                onChange={(e) =>
                                                                    setStockEdits((prev) => ({ ...prev, [k]: e.target.value }))
                                                                }
                                                                className="w-20 h-8 px-2 text-right font-bold rounded border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 tabular-nums"
                                                            />
                                                        </td>
                                                        <td className="p-3 text-right">
                                                            {resBanner ? (
                                                                <span
                                                                    className={`inline-flex items-center gap-1 text-[11px] font-semibold ${
                                                                        resBanner.success ? 'text-emerald-600' : 'text-rose-600'
                                                                    }`}
                                                                    title={resBanner.message}
                                                                >
                                                                    {resBanner.success ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                                                                    {resBanner.verified ? 'Verified' : resBanner.success ? 'Updated' : 'Failed'}
                                                                </span>
                                                            ) : (
                                                                <span className="text-[10px] text-slate-400">
                                                                    {formatDateTime(r.last_synced_at)}
                                                                </span>
                                                            )}
                                                        </td>
                                                    </tr>
                                                )
                                            })
                                        )}
                                    </tbody>
                                </table>
                            </div>
                        )
                    })()}

                    {/* ── TAB C: SEO / CONTENT ─────────────────────────────── */}
                    {activeTab === 'seo' && (
                        <div className="overflow-x-auto">
                            <div className="px-4 py-2.5 bg-indigo-50/70 dark:bg-indigo-950/20 border-b border-indigo-100 dark:border-indigo-900/40 text-xs text-indigo-800 dark:text-indigo-300 flex items-center gap-2">
                                <Info size={14} className="shrink-0" />
                                <span>
                                    <strong>Human-Approved SEO Workflow:</strong> Select listings → Queue for Muse AI → Muse generates preview → You review &amp; click <strong>Approve &amp; Push</strong>. Nothing is ever pushed to Daraz without your approval.
                                </span>
                            </div>
                            <table className="w-full text-xs text-left">
                                <thead className="bg-slate-50 dark:bg-zinc-800/70 border-b border-slate-200 dark:border-zinc-800 text-[11px] font-semibold text-slate-500">
                                    <tr>
                                        <th className="p-3 w-10">
                                            <input
                                                type="checkbox"
                                                checked={
                                                    filteredSeo.length > 0 &&
                                                    filteredSeo.every((r: any) => selectedSeo.has(r.listing_id))
                                                }
                                                onChange={(e) => {
                                                    if (e.target.checked) {
                                                        setSelectedSeo(new Set(filteredSeo.map((r: any) => r.listing_id)))
                                                    } else {
                                                        setSelectedSeo(new Set())
                                                    }
                                                }}
                                            />
                                        </th>
                                        <th className="p-3">Listing Title &amp; SKU</th>
                                        <th className="p-3">Store</th>
                                        <th className="p-3">Score &amp; Media</th>
                                        <th className="p-3">SEO / Content Issues</th>
                                        <th className="p-3">Workflow Status</th>
                                        <th className="p-3 text-right">Action</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                                    {filteredSeo.length === 0 ? (
                                        <tr>
                                            <td colSpan={7} className="p-10 text-center text-slate-400">
                                                No active listings with SEO / content issues.
                                            </td>
                                        </tr>
                                    ) : (
                                        filteredSeo.map((r: any) => (
                                            <tr key={r.listing_id} className="hover:bg-slate-50/70 dark:hover:bg-zinc-800/40">
                                                <td className="p-3">
                                                    <input
                                                        type="checkbox"
                                                        checked={selectedSeo.has(r.listing_id)}
                                                        onChange={() =>
                                                            setSelectedSeo((prev) => {
                                                                const next = new Set(prev)
                                                                if (next.has(r.listing_id)) next.delete(r.listing_id)
                                                                else next.add(r.listing_id)
                                                                return next
                                                            })
                                                        }
                                                    />
                                                </td>
                                                <td className="p-3 max-w-[280px]">
                                                    <div className="flex items-center gap-2.5">
                                                        {r.image_url ? (
                                                            <img
                                                                src={r.image_url}
                                                                alt=""
                                                                className="w-9 h-9 rounded object-cover border border-slate-200 shrink-0"
                                                            />
                                                        ) : (
                                                            <div className="w-9 h-9 rounded bg-rose-100 text-rose-600 flex items-center justify-center text-[10px] font-bold shrink-0">
                                                                No Img
                                                            </div>
                                                        )}
                                                        <div className="min-w-0">
                                                            <div className="font-semibold text-slate-900 dark:text-zinc-100 line-clamp-2">
                                                                {r.title || '(Missing Title)'}
                                                            </div>
                                                            <div className="text-[11px] font-mono text-slate-500">
                                                                {r.seller_sku} {r.daraz_item_id ? `• #${r.daraz_item_id}` : ''}
                                                            </div>
                                                        </div>
                                                    </div>
                                                </td>
                                                <td className="p-3 font-medium">{r.store_name}</td>
                                                <td className="p-3">
                                                    <span
                                                        className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                                            r.content_score === 'excellent'
                                                                ? 'bg-emerald-100 text-emerald-700'
                                                                : r.content_score === 'to_be_improved'
                                                                    ? 'bg-amber-100 text-amber-800'
                                                                    : 'bg-rose-100 text-rose-700'
                                                        }`}
                                                    >
                                                        {r.content_score}
                                                    </span>
                                                    <div className="text-[10px] text-slate-500 mt-0.5">
                                                        {r.image_count} imgs • {r.days_since_update != null ? `${r.days_since_update}d old` : 'Age N/A'}
                                                    </div>
                                                </td>
                                                <td className="p-3 max-w-[260px]">
                                                    <div className="flex flex-wrap gap-1">
                                                        {(r.issues || []).map((iss: string, idx: number) => (
                                                            <span
                                                                key={idx}
                                                                className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 text-[10px] font-medium"
                                                            >
                                                                {iss}
                                                            </span>
                                                        ))}
                                                    </div>
                                                </td>
                                                <td className="p-3">
                                                    {r.seo_status === 'preview_ready' ? (
                                                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
                                                            <Sparkles size={10} />
                                                            Preview Ready
                                                        </span>
                                                    ) : r.seo_status === 'queued_for_muse' ? (
                                                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 text-blue-800">
                                                            <Clock size={10} />
                                                            Queued for Muse
                                                        </span>
                                                    ) : r.seo_status === 'pushed' ? (
                                                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-teal-100 text-teal-800">
                                                            <CheckCircle2 size={10} />
                                                            Pushed
                                                        </span>
                                                    ) : (
                                                        <span className="text-[11px] text-slate-400">Not queued</span>
                                                    )}
                                                </td>
                                                <td className="p-3 text-right">
                                                    <div className="inline-flex items-center justify-end gap-1.5">
                                                        {r.seo_status === 'preview_ready' ? (
                                                            <button
                                                                type="button"
                                                                onClick={() => openSeoPreviewModal(r)}
                                                                className="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold inline-flex items-center gap-1 shadow-2xs"
                                                            >
                                                                <Eye size={12} />
                                                                Review &amp; Approve
                                                            </button>
                                                        ) : (
                                                            <>
                                                                <button
                                                                    type="button"
                                                                    onClick={() => openSeoPreviewModal(r)}
                                                                    className="px-2.5 py-1 rounded-md border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 text-[11px] font-semibold inline-flex items-center gap-1"
                                                                    title="Edit & push Title, Description, Highlights to Daraz"
                                                                >
                                                                    <Send size={11} />
                                                                    Edit &amp; Push
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    onClick={() =>
                                                                        submitRows(
                                                                            [
                                                                                {
                                                                                    seller_sku: r.seller_sku,
                                                                                    store_id: r.store_id,
                                                                                    store: r.store_name,
                                                                                    product_id: r.product_id,
                                                                                    listing_id: r.listing_id,
                                                                                    action: 'seo_fix',
                                                                                },
                                                                            ],
                                                                            'Queued for Muse AI'
                                                                        )
                                                                    }
                                                                    className="px-2.5 py-1 rounded-md border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 text-[11px] font-semibold"
                                                                >
                                                                    Queue SEO Fix
                                                                </button>
                                                            </>
                                                        )}
                                                    </div>
                                                    {rowResults[r.listing_id] && (
                                                        <div
                                                            className={`mt-1 text-[10px] font-semibold flex items-center justify-end gap-1 ${
                                                                rowResults[r.listing_id].success
                                                                    ? 'text-emerald-600'
                                                                    : 'text-rose-600'
                                                            }`}
                                                            title={rowResults[r.listing_id].message}
                                                        >
                                                            {rowResults[r.listing_id].success ? (
                                                                <CheckCircle2 size={11} />
                                                            ) : (
                                                                <XCircle size={11} />
                                                            )}
                                                            <span className="max-w-[180px] truncate">
                                                                {rowResults[r.listing_id].message}
                                                            </span>
                                                        </div>
                                                    )}
                                                </td>
                                            </tr>
                                        ))
                                    )}
                                </tbody>
                            </table>
                        </div>
                    )}

                    {/* ── TAB D: EMPTY PRICE FIELDS ────────────────────────── */}
                    {activeTab === 'empty_prices' && (
                        <div className="overflow-x-auto">
                            <div className="px-4 py-2.5 bg-purple-50/70 dark:bg-purple-950/20 border-b border-purple-100 dark:border-purple-900/40 text-xs text-purple-900 dark:text-purple-200 flex items-center gap-2">
                                <Info size={14} className="shrink-0" />
                                <span>
                                    Suggested formula: <strong>Daraz Price = 20% NET profit</strong> (after category commission + 13% VAT + payment + handling bracket + active fees) • <strong>Campaign = Daraz − 5%</strong> • <strong>M Campaign = Campaign − 3%</strong>.
                                </span>
                            </div>
                            <table className="w-full text-xs text-left">
                                <thead className="bg-slate-50 dark:bg-zinc-800/70 border-b border-slate-200 dark:border-zinc-800 text-[11px] font-semibold text-slate-500">
                                    <tr>
                                        <th className="p-3 w-10">
                                            <input
                                                type="checkbox"
                                                checked={
                                                    filteredEmpty.length > 0 &&
                                                    filteredEmpty.every((r: any) =>
                                                        selectedEmpty.has(rowKey(r.store_id, r.seller_sku))
                                                    )
                                                }
                                                onChange={(e) => {
                                                    if (e.target.checked) {
                                                        setSelectedEmpty(
                                                            new Set(
                                                                filteredEmpty
                                                                    .filter((r: any) => r.purchasing_price > 0)
                                                                    .map((r: any) => rowKey(r.store_id, r.seller_sku))
                                                            )
                                                        )
                                                    } else {
                                                        setSelectedEmpty(new Set())
                                                    }
                                                }}
                                            />
                                        </th>
                                        <th className="p-3">Product &amp; SKU</th>
                                        <th className="p-3">Store</th>
                                        <th className="p-3 text-right">Cost / BE</th>
                                        <th className="p-3 text-right">Daraz Price (20% Net)</th>
                                        <th className="p-3 text-right">Campaign (−5%)</th>
                                        <th className="p-3 text-right">M Campaign (−3%)</th>
                                        <th className="p-3 text-right">Calc / Status</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                                    {filteredEmpty.length === 0 ? (
                                        <tr>
                                            <td colSpan={8} className="p-10 text-center text-slate-400">
                                                All active SKUs have Daraz, Campaign, and M Campaign prices filled.
                                            </td>
                                        </tr>
                                    ) : (
                                        filteredEmpty.map((r: any) => {
                                            const k = rowKey(r.store_id, r.seller_sku)
                                            const ed = emptyPriceEdits[k] || { daraz: '', campaign: '', m_campaign: '' }
                                            const resBanner = rowResults[k]
                                            const isExpanded = expandedCalcKey === k
                                            return (
                                                <React.Fragment key={k}>
                                                    <tr className="hover:bg-slate-50/70 dark:hover:bg-zinc-800/40">
                                                        <td className="p-3">
                                                            <input
                                                                type="checkbox"
                                                                disabled={!r.purchasing_price && !ed.daraz}
                                                                checked={selectedEmpty.has(k)}
                                                                onChange={() =>
                                                                    setSelectedEmpty((prev) => {
                                                                        const next = new Set(prev)
                                                                        if (next.has(k)) next.delete(k)
                                                                        else next.add(k)
                                                                        return next
                                                                    })
                                                                }
                                                            />
                                                        </td>
                                                        <td className="p-3 max-w-[240px]">
                                                            <div className="font-semibold text-slate-900 dark:text-zinc-100 truncate" title={r.product_name}>
                                                                {r.product_name}
                                                            </div>
                                                            <div className="text-[11px] font-mono text-slate-500">
                                                                {r.seller_sku} • Live: Rs.{r.live_price}
                                                            </div>
                                                        </td>
                                                        <td className="p-3 font-medium">{r.store_name}</td>
                                                        <td className="p-3 text-right tabular-nums text-[11px]">
                                                            <div>Cost: {r.purchasing_price > 0 ? `Rs.${r.purchasing_price}` : 'Missing'}</div>
                                                            <div className="text-slate-400">
                                                                BE: {r.breakeven_price > 0 ? `Rs.${r.breakeven_price}` : '—'}
                                                            </div>
                                                        </td>
                                                        <td className="p-3 text-right">
                                                            <input
                                                                type="number"
                                                                value={ed.daraz}
                                                                onChange={(e) => {
                                                                    const val = e.target.value
                                                                    const num = Number(val)
                                                                    const autoCamp = num > 0 ? Math.round((num * 0.95) / 5) * 5 : ''
                                                                    const autoMCamp = autoCamp ? Math.round((Number(autoCamp) * 0.97) / 5) * 5 : ''
                                                                    setEmptyPriceEdits((prev) => ({
                                                                        ...prev,
                                                                        [k]: {
                                                                            daraz: val,
                                                                            campaign: autoCamp ? String(autoCamp) : ed.campaign,
                                                                            m_campaign: autoMCamp ? String(autoMCamp) : ed.m_campaign,
                                                                        },
                                                                    }))
                                                                }}
                                                                placeholder="Daraz"
                                                                className="w-24 h-8 px-2 text-right font-bold rounded border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 tabular-nums"
                                                            />
                                                        </td>
                                                        <td className="p-3 text-right">
                                                            <input
                                                                type="number"
                                                                value={ed.campaign}
                                                                onChange={(e) =>
                                                                    setEmptyPriceEdits((prev) => ({
                                                                        ...prev,
                                                                        [k]: { ...ed, campaign: e.target.value },
                                                                    }))
                                                                }
                                                                placeholder="Camp"
                                                                className="w-24 h-8 px-2 text-right font-semibold rounded border border-purple-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 tabular-nums"
                                                            />
                                                        </td>
                                                        <td className="p-3 text-right">
                                                            <input
                                                                type="number"
                                                                value={ed.m_campaign}
                                                                onChange={(e) =>
                                                                    setEmptyPriceEdits((prev) => ({
                                                                        ...prev,
                                                                        [k]: { ...ed, m_campaign: e.target.value },
                                                                    }))
                                                                }
                                                                placeholder="M.Camp"
                                                                className="w-24 h-8 px-2 text-right font-semibold rounded border border-rose-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 tabular-nums"
                                                            />
                                                        </td>
                                                        <td className="p-3 text-right">
                                                            <div className="flex items-center justify-end gap-2">
                                                                {r.calculation && (
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => setExpandedCalcKey(isExpanded ? null : k)}
                                                                        className="text-[11px] font-semibold text-indigo-600 hover:underline"
                                                                    >
                                                                        {isExpanded ? 'Hide Calc' : 'View Calc'}
                                                                    </button>
                                                                )}
                                                                {resBanner && (
                                                                    <span
                                                                        className={`inline-flex items-center gap-1 text-[11px] font-semibold ${
                                                                            resBanner.success ? 'text-emerald-600' : 'text-rose-600'
                                                                        }`}
                                                                        title={resBanner.message}
                                                                    >
                                                                        {resBanner.success ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                                                                        {resBanner.verified ? 'Verified' : resBanner.success ? 'Saved' : 'Failed'}
                                                                    </span>
                                                                )}
                                                            </div>
                                                        </td>
                                                    </tr>
                                                    {isExpanded && r.calculation && (
                                                        <tr className="bg-purple-50/40 dark:bg-purple-950/10">
                                                            <td colSpan={8} className="px-6 py-3 text-[11px] text-slate-700 dark:text-zinc-300">
                                                                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                                                    <div>
                                                                        <strong>Purchasing:</strong> Rs.{r.calculation.purchasing_price}
                                                                    </div>
                                                                    <div>
                                                                        <strong>Category Comm + VAT:</strong> {r.calculation.raw_commission_percent}% → {r.calculation.commission_with_vat_percent}%
                                                                    </div>
                                                                    <div>
                                                                        <strong>Handling Fee:</strong> Rs.{r.calculation.handling_fee_rs} ({r.calculation.handling_fee_bracket})
                                                                    </div>
                                                                    <div>
                                                                        <strong>Total Deduction:</strong> {r.calculation.total_deduction_percent}% (Rs.{r.calculation.total_deduction_rs})
                                                                    </div>
                                                                    <div>
                                                                        <strong>Net Payout @ Daraz:</strong> Rs.{r.calculation.net_payout_rs}
                                                                    </div>
                                                                    <div className="text-emerald-700 dark:text-emerald-400 font-semibold">
                                                                        <strong>Net Profit @ Daraz:</strong> +Rs.{r.calculation.net_profit_rs} ({r.calculation.net_profit_percent}%)
                                                                    </div>
                                                                    <div>
                                                                        <strong>Profit @ Campaign (−5%):</strong> Rs.{r.calculation.campaign_profit_rs}
                                                                    </div>
                                                                    <div>
                                                                        <strong>Profit @ M.Camp (−3%):</strong> Rs.{r.calculation.m_campaign_profit_rs}
                                                                    </div>
                                                                </div>
                                                            </td>
                                                        </tr>
                                                    )}
                                                </React.Fragment>
                                            )
                                        })
                                    )}
                                </tbody>
                            </table>
                        </div>
                    )}

                    {/* ── TAB E: EXTRA CHECKS ──────────────────────────────── */}
                    {activeTab === 'extra' && (
                        <div className="overflow-x-auto">
                            {extraSubTab === 'breakeven' && (
                                <table className="w-full text-xs text-left">
                                    <thead className="bg-rose-50/70 dark:bg-rose-950/20 border-b border-rose-200 dark:border-rose-900/40 text-[11px] font-semibold text-rose-700 dark:text-rose-300">
                                        <tr>
                                            <th className="p-3 w-10">
                                                <input
                                                    type="checkbox"
                                                    checked={
                                                        filteredBreakeven.length > 0 &&
                                                        filteredBreakeven.every((r: any) =>
                                                            selectedBreakeven.has(rowKey(r.store_id, r.seller_sku))
                                                        )
                                                    }
                                                    onChange={(e) => {
                                                        if (e.target.checked) {
                                                            setSelectedBreakeven(
                                                                new Set(filteredBreakeven.map((r: any) => rowKey(r.store_id, r.seller_sku)))
                                                            )
                                                        } else {
                                                            setSelectedBreakeven(new Set())
                                                        }
                                                    }}
                                                />
                                            </th>
                                            <th className="p-3">Product &amp; SKU</th>
                                            <th className="p-3">Store</th>
                                            <th className="p-3 text-right">Live Price</th>
                                            <th className="p-3 text-right">Breakeven</th>
                                            <th className="p-3 text-right">Net Loss</th>
                                            <th className="p-3 text-right w-36">Fix Price (20% Net)</th>
                                            <th className="p-3 text-right">Status</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                                        {filteredBreakeven.length === 0 ? (
                                            <tr>
                                                <td colSpan={8} className="p-10 text-center text-slate-400">
                                                    No active SKUs selling below breakeven!
                                                </td>
                                            </tr>
                                        ) : (
                                            filteredBreakeven.map((r: any) => {
                                                const k = rowKey(r.store_id, r.seller_sku)
                                                const resBanner = rowResults[k]
                                                return (
                                                    <tr key={k} className="hover:bg-rose-50/30 dark:hover:bg-rose-950/10">
                                                        <td className="p-3">
                                                            <input
                                                                type="checkbox"
                                                                checked={selectedBreakeven.has(k)}
                                                                onChange={() =>
                                                                    setSelectedBreakeven((prev) => {
                                                                        const next = new Set(prev)
                                                                        if (next.has(k)) next.delete(k)
                                                                        else next.add(k)
                                                                        return next
                                                                    })
                                                                }
                                                            />
                                                        </td>
                                                        <td className="p-3 max-w-[260px]">
                                                            <div className="font-semibold text-slate-900 dark:text-zinc-100 truncate">
                                                                {r.product_name}
                                                            </div>
                                                            <div className="text-[11px] font-mono text-slate-500">{r.seller_sku}</div>
                                                        </td>
                                                        <td className="p-3 font-medium">{r.store_name}</td>
                                                        <td className="p-3 text-right font-bold text-rose-600 tabular-nums">
                                                            Rs. {r.live_price}
                                                        </td>
                                                        <td className="p-3 text-right tabular-nums">Rs. {r.breakeven_price}</td>
                                                        <td className="p-3 text-right font-bold text-rose-600 tabular-nums">
                                                            <span className="inline-flex items-center gap-0.5">
                                                                <TrendingDown size={12} />
                                                                Rs.{r.profit_rs} ({r.profit_percent}%)
                                                            </span>
                                                        </td>
                                                        <td className="p-3 text-right">
                                                            <input
                                                                type="number"
                                                                value={priceEdits[k] ?? ''}
                                                                onChange={(e) =>
                                                                    setPriceEdits((prev) => ({ ...prev, [k]: e.target.value }))
                                                                }
                                                                className="w-24 h-8 px-2 text-right font-bold rounded border border-rose-300 bg-white dark:bg-zinc-800 tabular-nums"
                                                            />
                                                        </td>
                                                        <td className="p-3 text-right">
                                                            {resBanner ? (
                                                                <span className={resBanner.success ? 'text-emerald-600 font-semibold' : 'text-rose-600 font-semibold'}>
                                                                    {resBanner.verified ? 'Verified ✓' : resBanner.message}
                                                                </span>
                                                            ) : (
                                                                <span className="text-[10px] text-rose-500 font-semibold">Loss Risk</span>
                                                            )}
                                                        </td>
                                                    </tr>
                                                )
                                            })
                                        )}
                                    </tbody>
                                </table>
                            )}

                            {extraSubTab === 'unmatched' && (
                                <table className="w-full text-xs text-left">
                                    <thead className="bg-slate-50 dark:bg-zinc-800/70 border-b border-slate-200 dark:border-zinc-800 text-[11px] font-semibold text-slate-500">
                                        <tr>
                                            <th className="p-3">Daraz Title &amp; Seller SKU</th>
                                            <th className="p-3">Store</th>
                                            <th className="p-3">Item ID</th>
                                            <th className="p-3">Last Seen</th>
                                            <th className="p-3 text-right">Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                                        {filteredUnmatched.length === 0 ? (
                                            <tr>
                                                <td colSpan={5} className="p-10 text-center text-slate-400">
                                                    No active unmatched Daraz SKUs for this store.
                                                </td>
                                            </tr>
                                        ) : (
                                            filteredUnmatched.slice(0, 150).map((r: any) => (
                                                <tr key={`${r.store_id}|${r.seller_sku}`} className="hover:bg-slate-50/70 dark:hover:bg-zinc-800/40">
                                                    <td className="p-3 max-w-[340px]">
                                                        <div className="flex items-center gap-2.5">
                                                            {r.image_url && (
                                                                <img
                                                                    src={r.image_url}
                                                                    alt=""
                                                                    className="w-9 h-9 rounded object-cover border shrink-0"
                                                                />
                                                            )}
                                                            <div className="min-w-0">
                                                                <div className="font-semibold text-slate-900 dark:text-zinc-100 truncate">
                                                                    {r.title || r.seller_sku}
                                                                </div>
                                                                <div className="text-[11px] font-mono text-slate-500">{r.seller_sku}</div>
                                                            </div>
                                                        </div>
                                                    </td>
                                                    <td className="p-3 font-medium">{r.store_name}</td>
                                                    <td className="p-3 font-mono text-slate-500">{r.daraz_item_id || '—'}</td>
                                                    <td className="p-3 text-slate-500">{formatDateTime(r.last_seen_at)}</td>
                                                    <td className="p-3 text-right space-x-2">
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                setLinkModalRow(r)
                                                                setLinkTargetProductId('')
                                                            }}
                                                            className="px-2.5 py-1 rounded border border-indigo-200 text-indigo-700 hover:bg-indigo-50 text-[11px] font-semibold inline-flex items-center gap-1"
                                                        >
                                                            <Link2 size={11} />
                                                            Link SKU
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                if (!window.confirm(`Create a new ERP inventory product for "${r.title || r.seller_sku}"?`)) return
                                                                submitRows(
                                                                    [
                                                                        {
                                                                            seller_sku: r.seller_sku,
                                                                            store_id: r.store_id,
                                                                            store: r.store_name,
                                                                            title: r.title,
                                                                            action: 'create_inventory',
                                                                        },
                                                                    ],
                                                                    'Created Inventory Product'
                                                                )
                                                            }}
                                                            className="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold inline-flex items-center gap-1"
                                                        >
                                                            <Plus size={11} />
                                                            Create Inventory
                                                        </button>
                                                    </td>
                                                </tr>
                                            ))
                                        )}
                                    </tbody>
                                </table>
                            )}

                            {extraSubTab === 'missing' && (
                                <table className="w-full text-xs text-left">
                                    <thead className="bg-slate-50 dark:bg-zinc-800/70 border-b border-slate-200 dark:border-zinc-800 text-[11px] font-semibold text-slate-500">
                                        <tr>
                                            <th className="p-3">Alert Type</th>
                                            <th className="p-3">Product &amp; SKU</th>
                                            <th className="p-3">Store</th>
                                            <th className="p-3">Details</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                                        {filteredMissing.length === 0 ? (
                                            <tr>
                                                <td colSpan={4} className="p-10 text-center text-slate-400">
                                                    No data or cross-store anomalies detected.
                                                </td>
                                            </tr>
                                        ) : (
                                            filteredMissing.slice(0, 200).map((r: any, idx: number) => (
                                                <tr key={`${r.issue_type}|${r.seller_sku}|${idx}`} className="hover:bg-slate-50/70 dark:hover:bg-zinc-800/40">
                                                    <td className="p-3">
                                                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                                                            {r.label}
                                                        </span>
                                                    </td>
                                                    <td className="p-3">
                                                        <div className="font-semibold text-slate-900 dark:text-zinc-100">{r.product_name}</div>
                                                        <div className="text-[11px] font-mono text-slate-500">{r.seller_sku}</div>
                                                    </td>
                                                    <td className="p-3 font-medium">{r.store_name}</td>
                                                    <td className="p-3 text-slate-600 dark:text-zinc-400">{r.details}</td>
                                                </tr>
                                            ))
                                        )}
                                    </tbody>
                                </table>
                            )}
                        </div>
                    )}

                    {/* ── AUDIT & HISTORY TAB ──────────────────────────────── */}
                    {activeTab === 'audit' && (
                        <div className="overflow-x-auto">
                            <table className="w-full text-xs text-left">
                                <thead className="bg-slate-50 dark:bg-zinc-800/70 border-b border-slate-200 dark:border-zinc-800 text-[11px] font-semibold text-slate-500">
                                    <tr>
                                        <th className="p-3">When</th>
                                        <th className="p-3">Actor &amp; Source</th>
                                        <th className="p-3">Action</th>
                                        <th className="p-3">Store &amp; SKU</th>
                                        <th className="p-3">Before → After</th>
                                        <th className="p-3">Daraz Verification</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                                    {(report?.audit_log || []).length === 0 ? (
                                        <tr>
                                            <td colSpan={6} className="p-10 text-center text-slate-400">
                                                No daily analysis actions recorded yet.
                                            </td>
                                        </tr>
                                    ) : (
                                        (report?.audit_log || []).map((a: any) => (
                                            <tr key={a.id} className="hover:bg-slate-50/70 dark:hover:bg-zinc-800/40">
                                                <td className="p-3 whitespace-nowrap text-slate-500">{formatDateTime(a.at)}</td>
                                                <td className="p-3">
                                                    <div className="font-semibold text-slate-800 dark:text-zinc-200">{a.actor_name}</div>
                                                    <div className="text-[10px] uppercase text-slate-400">{a.source}</div>
                                                </td>
                                                <td className="p-3">
                                                    <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 font-semibold text-[11px]">
                                                        {a.action}
                                                    </span>
                                                </td>
                                                <td className="p-3">
                                                    <div className="font-medium">{a.store_name}</div>
                                                    <div className="text-[11px] font-mono text-slate-500">{a.seller_sku}</div>
                                                </td>
                                                <td className="p-3 font-mono text-[11px] max-w-[300px] truncate" title={`${JSON.stringify(a.before)} -> ${JSON.stringify(a.after)}`}>
                                                    {a.before ? JSON.stringify(a.before) : '—'} → {a.after ? JSON.stringify(a.after) : '—'}
                                                </td>
                                                <td className="p-3">
                                                    {a.success ? (
                                                        <span className="inline-flex items-center gap-1 text-emerald-600 font-semibold">
                                                            <CheckCircle2 size={13} />
                                                            {a.verified === true
                                                                ? 'Verified Live'
                                                                : a.verification_note || 'Applied'}
                                                        </span>
                                                    ) : (
                                                        <span className="inline-flex items-center gap-1 text-rose-600 font-semibold">
                                                            <XCircle size={13} />
                                                            {a.error || 'Failed'}
                                                        </span>
                                                    )}
                                                </td>
                                            </tr>
                                        ))
                                    )}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>
            )}

            {/* ── Rotation Settings Modal ──────────────────────────────────── */}
            {rotationModalOpen && editRotation && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
                    onClick={() => !savingRotation && setRotationModalOpen(false)}
                >
                    <div
                        className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl shadow-2xl max-w-md w-full overflow-hidden"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="px-5 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
                            <div>
                                <h3 className="text-sm font-bold text-slate-900 dark:text-zinc-100">
                                    Daily 10:00 AM Store Rotation
                                </h3>
                                <p className="text-[11px] text-slate-500">
                                    One seller account synced &amp; analyzed per day (Nepal Time).
                                </p>
                            </div>
                            <button type="button" onClick={() => setRotationModalOpen(false)}>
                                <X size={16} className="text-slate-400" />
                            </button>
                        </div>

                        <div className="p-5 space-y-3 text-xs">
                            <label className="flex items-center justify-between p-2.5 rounded-lg bg-slate-50 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 cursor-pointer">
                                <span className="font-semibold text-slate-800 dark:text-zinc-200">
                                    Run scheduled sync on Saturday?
                                </span>
                                <input
                                    type="checkbox"
                                    checked={editRotation.run_on_saturday}
                                    onChange={(e) =>
                                        setEditRotation({ ...editRotation, run_on_saturday: e.target.checked })
                                    }
                                    className="w-4 h-4"
                                />
                            </label>

                            <div className="space-y-2">
                                {DAY_NAMES.map((dayName, idx) => (
                                    <div key={dayName} className="flex items-center justify-between gap-3">
                                        <span className="font-semibold text-slate-700 dark:text-zinc-300 w-24">
                                            {dayName}
                                        </span>
                                        <select
                                            disabled={idx === 6 && !editRotation.run_on_saturday}
                                            value={editRotation.day_store_map[String(idx)] || ''}
                                            onChange={(e) =>
                                                setEditRotation({
                                                    ...editRotation,
                                                    day_store_map: {
                                                        ...editRotation.day_store_map,
                                                        [String(idx)]: e.target.value,
                                                    },
                                                })
                                            }
                                            className="flex-1 h-8 px-2 rounded border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs disabled:opacity-50"
                                        >
                                            <option value="">Skip / None</option>
                                            {(report?.stores || []).map((s: any) => (
                                                <option key={s.id} value={s.id}>
                                                    {s.name}
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                ))}
                            </div>
                        </div>

                        <div className="px-5 py-3 border-t border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-900 flex justify-end gap-2">
                            <button
                                type="button"
                                onClick={() => setRotationModalOpen(false)}
                                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:bg-slate-200"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                disabled={savingRotation}
                                onClick={handleSaveRotation}
                                className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
                            >
                                {savingRotation ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                                Save Rotation
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* ── SEO Preview & Human Approval Modal ───────────────────────── */}
            {seoPreviewRow && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
                    onClick={() => !pushingSeo && setSeoPreviewRow(null)}
                >
                    <div
                        className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl shadow-2xl max-w-3xl w-full max-h-[90vh] flex flex-col overflow-hidden"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="px-5 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
                            <div>
                                <h3 className="text-sm font-bold text-slate-900 dark:text-zinc-100">
                                    Review &amp; Approve SEO Update — {seoPreviewRow.seller_sku}
                                </h3>
                                <p className="text-[11px] text-slate-500">
                                    Store: <strong className="text-slate-700 dark:text-zinc-300">{seoPreviewRow.store_name}</strong>
                                    {seoPreviewRow.daraz_item_id ? ` • Item #${seoPreviewRow.daraz_item_id}` : ''} • Review or edit Title, Highlights &amp; Description below, then click <strong>Push to Daraz</strong>.
                                </p>
                            </div>
                            <button type="button" disabled={pushingSeo} onClick={() => setSeoPreviewRow(null)}>
                                <X size={16} className="text-slate-400" />
                            </button>
                        </div>

                        <div className="p-5 overflow-y-auto space-y-4 text-xs">
                            {seoPushError && (
                                <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-rose-800 dark:text-rose-200 flex items-start gap-2">
                                    <AlertTriangle size={15} className="shrink-0 mt-0.5 text-rose-600" />
                                    <div className="min-w-0">
                                        <div className="font-bold">Push to Daraz Failed</div>
                                        <div className="text-[11px] break-words mt-0.5">{seoPushError}</div>
                                    </div>
                                </div>
                            )}

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                <div className="p-3 rounded-lg bg-slate-50 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700">
                                    <div className="text-[10px] font-bold uppercase text-slate-400 mb-1">Current Live Title</div>
                                    <div className="text-slate-700 dark:text-zinc-300">{seoPreviewRow.title || '(Empty)'}</div>
                                </div>
                                <div className="p-3 rounded-lg bg-emerald-50/50 dark:bg-emerald-950/20 border border-emerald-200 dark:border-emerald-900/50">
                                    <div className="flex items-center justify-between mb-1">
                                        <span className="text-[10px] font-bold uppercase text-emerald-700 dark:text-emerald-300">
                                            Product Title to Push *
                                        </span>
                                        <span
                                            className={`text-[10px] font-mono ${
                                                seoEditTitle.length > 255 ? 'text-rose-600 font-bold' : 'text-slate-400'
                                            }`}
                                        >
                                            {seoEditTitle.length}/255
                                        </span>
                                    </div>
                                    <input
                                        type="text"
                                        value={seoEditTitle}
                                        onChange={(e) => setSeoEditTitle(e.target.value)}
                                        className="w-full px-2.5 py-1.5 rounded border border-emerald-300 bg-white dark:bg-zinc-900 text-xs font-medium"
                                    />
                                </div>
                            </div>

                            <div>
                                <div className="flex items-center justify-between mb-1">
                                    <label className="block text-[11px] font-bold text-slate-700 dark:text-zinc-300">
                                        Highlights to Push (one bullet per line — auto-formatted as Daraz bullet list)
                                    </label>
                                    <span className="text-[10px] text-slate-400">
                                        {seoEditHighlights.split(/\r?\n/).filter((l) => l.trim()).length} bullets
                                    </span>
                                </div>
                                <textarea
                                    rows={5}
                                    value={seoEditHighlights}
                                    onChange={(e) => setSeoEditHighlights(e.target.value)}
                                    placeholder="Enter product highlights, one bullet per line..."
                                    className="w-full p-2.5 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs font-mono"
                                />
                            </div>

                            <div>
                                <div className="flex items-center justify-between mb-1">
                                    <label className="block text-[11px] font-bold text-slate-700 dark:text-zinc-300">
                                        Description to Push (HTML or Plain Text) *
                                    </label>
                                    <div className="inline-flex rounded-md border border-slate-200 dark:border-zinc-700 overflow-hidden text-[10px] font-semibold">
                                        <button
                                            type="button"
                                            onClick={() => setSeoDescViewMode('edit')}
                                            className={`px-2 py-0.5 ${
                                                seoDescViewMode === 'edit'
                                                    ? 'bg-slate-800 text-white'
                                                    : 'bg-white dark:bg-zinc-800 text-slate-500'
                                            }`}
                                        >
                                            Edit HTML
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setSeoDescViewMode('preview')}
                                            className={`px-2 py-0.5 ${
                                                seoDescViewMode === 'preview'
                                                    ? 'bg-slate-800 text-white'
                                                    : 'bg-white dark:bg-zinc-800 text-slate-500'
                                            }`}
                                        >
                                            Visual Preview
                                        </button>
                                    </div>
                                </div>
                                {seoDescViewMode === 'edit' ? (
                                    <textarea
                                        rows={7}
                                        value={seoEditDesc}
                                        onChange={(e) => setSeoEditDesc(e.target.value)}
                                        placeholder="Enter detailed product description..."
                                        className="w-full p-2.5 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs font-mono"
                                    />
                                ) : (
                                    <div
                                        className="w-full min-h-[150px] max-h-[260px] overflow-y-auto p-3 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50/70 dark:bg-zinc-950 prose prose-xs max-w-none"
                                        dangerouslySetInnerHTML={{
                                            __html: seoEditDesc || '<p class="text-slate-400 italic">(Empty description)</p>',
                                        }}
                                    />
                                )}
                            </div>
                        </div>

                        <div className="px-5 py-3 border-t border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-900 flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] text-slate-500">
                                Updates <strong>Title</strong>, <strong>Description</strong> &amp; <strong>Highlights</strong> live on Daraz.
                            </span>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    disabled={pushingSeo}
                                    onClick={() => setSeoPreviewRow(null)}
                                    className="px-3.5 py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:bg-slate-200 dark:hover:bg-zinc-800"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    disabled={pushingSeo}
                                    onClick={handleApprovePushSeo}
                                    className="px-4 py-1.5 rounded-lg bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 shadow-xs"
                                >
                                    {pushingSeo ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
                                    {pushingSeo ? 'Pushing to Daraz...' : 'Push to Daraz'}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* ── Link Unmatched SKU Modal ─────────────────────────────────── */}
            {linkModalRow && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
                    onClick={() => setLinkModalRow(null)}
                >
                    <div
                        className="bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl shadow-2xl max-w-md w-full overflow-hidden"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="px-5 py-4 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
                            <h3 className="text-sm font-bold text-slate-900 dark:text-zinc-100">
                                Link SKU &ldquo;{linkModalRow.seller_sku}&rdquo; to Inventory
                            </h3>
                            <button type="button" onClick={() => setLinkModalRow(null)}>
                                <X size={16} className="text-slate-400" />
                            </button>
                        </div>
                        <div className="p-5 space-y-3 text-xs">
                            <p className="text-slate-600 dark:text-zinc-400">
                                Enter the existing ERP Product UUID to attach this SKU to its next empty Seller SKU slot:
                            </p>
                            <input
                                type="text"
                                value={linkTargetProductId}
                                onChange={(e) => setLinkTargetProductId(e.target.value)}
                                placeholder="ERP Product UUID (from products table)"
                                className="w-full h-9 px-3 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs font-mono"
                            />
                        </div>
                        <div className="px-5 py-3 border-t border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-900 flex justify-end gap-2">
                            <button
                                type="button"
                                onClick={() => setLinkModalRow(null)}
                                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:bg-slate-200"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                disabled={!linkTargetProductId.trim() || submitting}
                                onClick={async () => {
                                    await submitRows(
                                        [
                                            {
                                                seller_sku: linkModalRow.seller_sku,
                                                store_id: linkModalRow.store_id,
                                                store: linkModalRow.store_name,
                                                target_product_id: linkTargetProductId.trim(),
                                                action: 'link_sku',
                                            },
                                        ],
                                        'Linked SKU to Inventory'
                                    )
                                    setLinkModalRow(null)
                                }}
                                className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold disabled:opacity-50"
                            >
                                Link SKU
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}

export default function DarazDailyAnalysisPage() {
    return (
        <Suspense
            fallback={
                <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-zinc-950 text-slate-500 text-sm">
                    <Loader2 size={22} className="animate-spin mr-2 text-indigo-600" />
                    Loading Daraz Daily Analysis...
                </div>
            }
        >
            <DailyAnalysisContent />
        </Suspense>
    )
}
