'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import Link from 'next/link'
import * as XLSX from 'xlsx'
import {
    AlertTriangle,
    ArrowLeft,
    Check,
    ChevronLeft,
    ChevronRight,
    Download,
    Edit2,
    ExternalLink,
    Eye,
    Globe,
    History,
    Layers,
    Link2,
    Loader2,
    Lock,
    RefreshCw,
    ScanSearch,
    Search,
    Send,
    Settings,
    Sparkles,
    Trash2,
    TrendingDown,
    TrendingUp,
    Webhook,
    X,
} from 'lucide-react'

const MASTER_PLATFORM_KEY = 'facebook' // Underlying DB key preserved for 100% compatibility
const PAGE_SIZE = 50

type Row = any

function ProfitBadge({ rs, pct }: { rs: number | null | undefined; pct: number | null | undefined }) {
    if (rs == null) return null
    const pos = rs >= 0
    return (
        <div
            className={`text-[10px] font-semibold mt-0.5 ${
                pos ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
            }`}
        >
            {pos ? '+' : ''}Rs.{Math.round(rs)}
            {pct != null ? ` (${pos ? '+' : ''}${pct}%)` : ''}
        </div>
    )
}

export default function MasterProductsPage() {
    const platform = MASTER_PLATFORM_KEY

    const [rows, setRows] = useState<Row[]>([])
    const [total, setTotal] = useState(0)
    const [counts, setCounts] = useState<any>({})
    const [page, setPage] = useState(1)
    const [loading, setLoading] = useState(false)
    const [searchInput, setSearchInput] = useState('')
    const [search, setSearch] = useState('')
    const [status, setStatus] = useState('all')
    const [selected, setSelected] = useState<Set<string>>(new Set())
    const [busy, setBusy] = useState('')
    const [msg, setMsg] = useState<string | null>(null)
    const [showSettings, setShowSettings] = useState(false)
    const [showApiModal, setShowApiModal] = useState(false)
    const [showAnalysisMenu, setShowAnalysisMenu] = useState(false)
    const [panel, setPanel] = useState<null | 'duplicates' | 'issues'>(null)
    const [editRow, setEditRow] = useState<Row | null>(null)
    const [historyRow, setHistoryRow] = useState<Row | null>(null)
    const [previewRow, setPreviewRow] = useState<Row | null>(null)
    const [galleryRow, setGalleryRow] = useState<Row | null>(null)
    const [expanded, setExpanded] = useState<Set<string>>(new Set())
    const [inlineSavingId, setInlineSavingId] = useState<string | null>(null)

    const fetchData = useCallback(async (silent = false) => {
        if (!silent) setLoading(true)
        try {
            const params = new URLSearchParams({
                platform,
                search,
                status,
                offset: String((page - 1) * PAGE_SIZE),
                limit: String(PAGE_SIZE),
            })
            const res = await fetch(`/api/marketplace/products?${params}`).then((r) => r.json())
            if (res.success) {
                setRows(res.products)
                setTotal(res.total)
                setCounts(res.counts)
            } else {
                setMsg(res.error || 'Failed to load')
            }
        } catch (e: any) {
            setMsg(e.message)
        } finally {
            if (!silent) setLoading(false)
        }
    }, [platform, search, status, page])

    useEffect(() => {
        fetchData()
    }, [fetchData])

    useEffect(() => {
        setPage(1)
        setSelected(new Set())
    }, [search, status])

    // Poll while AI jobs are running
    const running = (counts.queued || 0) > 0
    const nudge = useRef(0)
    useEffect(() => {
        if (!running) return
        const t = setInterval(async () => {
            nudge.current++
            if (nudge.current % 3 === 0) {
                fetch('/api/marketplace/process', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ platform }),
                }).catch(() => {})
            }
            fetchData(true)
        }, 6000)
        return () => clearInterval(t)
    }, [running, platform, fetchData])

    const generate = async (ids: string[], allPending = false) => {
        setBusy('generate')
        setMsg(null)
        try {
            const res = await fetch('/api/marketplace/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ platform, ids, allPending }),
            }).then((r) => r.json())
            if (res.success) {
                setMsg(`${res.queuedCount} product(s) queued. AI runs in the background - you can close this page.`)
                setSelected(new Set())
                fetchData(true)
            } else {
                setMsg(res.error || 'Failed to queue')
            }
        } finally {
            setBusy('')
        }
    }

    const quickEditPrice = async (row: Row, channel: 'website' | 'fmarket') => {
        const label = channel === 'website' ? 'Website Price' : 'F.Market Price'
        const current =
            channel === 'website'
                ? row.website_price ?? row.website_suggested_price ?? row.daraz_price ?? ''
                : row.fmarket_price ?? row.suggested_price ?? row.daraz_price ?? ''
        const input = prompt(
            `Enter ${label} (NPR) for "${row.name}":\n(2-way synced with Average Sales Price · Leave blank to clear)`,
            current !== '' ? String(current) : ''
        )
        if (input === null) return
        const trimmed = input.trim()
        const num = trimmed === '' ? null : Math.round(parseFloat(trimmed))
        if (num !== null && (isNaN(num) || num < 0)) {
            alert('Please enter a valid price.')
            return
        }
        setInlineSavingId(`${row.productId}:${channel}`)
        try {
            const fields = channel === 'website' ? { website_price: num } : { price: num }
            const res = await fetch('/api/marketplace/update', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ platform, productId: row.productId, fields }),
            }).then((r) => r.json())
            if (!res.success) throw new Error(res.error || 'Save failed')
            await fetchData(true)
        } catch (err: any) {
            setMsg(`Error saving ${label}: ${err.message}`)
        } finally {
            setInlineSavingId(null)
        }
    }

    const doExport = async () => {
        setBusy('export')
        setMsg(null)
        try {
            const res = await fetch(`/api/marketplace/export?platform=${platform}`).then((r) => r.json())
            if (!res.success) {
                setMsg(res.error || 'Export failed')
                return
            }
            if (res.rows.length === 0) {
                setMsg('Nothing to export: no product has finished AI generation with all fields filled.')
                return
            }
            const data = res.rows.map((r: any) => ({
                'S.N': r.sn,
                'Image 1': r.images[0] || '',
                'Image 2': r.images[1] || '',
                'Image 3': r.images[2] || '',
                'Master Title': r.title,
                'Product ID': r.code,
                Category: r.category,
                Description: r.description,
                'F.Market Price': r.price,
                'Website Price': r.website_price ?? '',
                'Daraz Price': r.daraz_price ?? '',
                'Purchase Price': r.purchase_price ?? '',
                'Stock Qty': r.stock_qty ?? '',
            }))
            const ws = XLSX.utils.json_to_sheet(data)
            ws['!cols'] = [
                { wch: 6 },
                { wch: 45 },
                { wch: 45 },
                { wch: 45 },
                { wch: 45 },
                { wch: 14 },
                { wch: 24 },
                { wch: 70 },
                { wch: 14 },
                { wch: 14 },
                { wch: 14 },
                { wch: 14 },
                { wch: 12 },
            ]
            const wb = XLSX.utils.book_new()
            XLSX.utils.book_append_sheet(wb, ws, 'Master Products')
            XLSX.writeFile(wb, `master-products-${new Date().toISOString().slice(0, 10)}.xlsx`)
            setMsg(`Exported ${res.rows.length} product(s). Skipped ${res.skipped} (not AI-complete, empty fields or duplicate).`)
        } finally {
            setBusy('')
        }
    }

    const toggle = (id: string) =>
        setSelected((prev) => {
            const n = new Set(prev)
            n.has(id) ? n.delete(id) : n.add(id)
            return n
        })
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))

    const filterTabs = [
        { key: 'all', label: 'All', count: counts.total || 0 },
        { key: 'qc_pass', label: 'QC Pass Drafts', count: counts.qc_pass || 0, tone: 'teal' },
        { key: 'cost_changed', label: 'Cost Changed (Needs Reprice)', count: counts.cost_changed || 0, tone: 'amber' },
        { key: 'out_of_stock', label: 'Out of Stock', count: counts.out_of_stock || 0, tone: 'rose' },
        { key: 'pending', label: 'Not Generated', count: counts.pending || 0 },
        { key: 'queued', label: 'AI Running', count: counts.queued || 0 },
        { key: 'done', label: 'AI Done', count: counts.done || 0 },
        { key: 'failed', label: 'Failed', count: counts.failed || 0 },
    ]

    return (
        <div className="flex flex-col h-full bg-slate-50/70 dark:bg-zinc-950 font-[family-name:var(--font-inter)]">
            {/* Page Heading Bar */}
            <div className="bg-white dark:bg-zinc-900 border-b border-slate-200/80 dark:border-zinc-800 px-4 sm:px-6 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                    <Link
                        href="/dashboard/daraz-analysis"
                        className="p-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 text-slate-500 hover:text-slate-900 dark:hover:text-zinc-100 hover:bg-slate-50 dark:hover:bg-zinc-800 transition-colors shrink-0"
                        title="Back to Daraz Analysis"
                    >
                        <ArrowLeft size={15} />
                    </Link>
                    <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-emerald-500 to-teal-600 text-white flex items-center justify-center shrink-0 shadow-xs">
                        <Layers size={16} />
                    </div>
                    <div className="min-w-0">
                        <h1 className="text-base sm:text-lg font-semibold text-slate-900 dark:text-zinc-100 tracking-tight leading-snug">
                            Master Products
                        </h1>
                        <p className="text-xs text-slate-500 dark:text-zinc-400 truncate">
                            Single source of truth for Website, Facebook Marketplace &amp; Daraz — live stock, purchase cost history, 2-way channel pricing &amp; webhooks.
                        </p>
                    </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                        onClick={() => setShowApiModal(true)}
                        className="h-8 px-3 rounded-md border border-blue-200 bg-blue-50/70 text-blue-700 dark:bg-blue-950/30 dark:border-blue-800 dark:text-blue-300 text-xs font-semibold flex items-center gap-1.5 hover:bg-blue-100/70 cursor-pointer"
                    >
                        <Webhook size={13} /> API &amp; Webhooks
                    </button>
                    <button
                        onClick={() => setShowSettings(true)}
                        className="h-8 px-3 rounded-md border text-xs font-medium flex items-center gap-1.5 bg-white dark:bg-zinc-900 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
                    >
                        <Settings size={13} /> Settings &amp; Rules
                    </button>
                    <div className="relative">
                        <button
                            onClick={() => setShowAnalysisMenu((v) => !v)}
                            className="h-8 px-3 rounded-md border text-xs font-medium flex items-center gap-1.5 bg-white dark:bg-zinc-900 hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer"
                        >
                            <ScanSearch size={13} /> AI Analysis
                        </button>
                        {showAnalysisMenu && (
                            <div className="absolute right-0 mt-1 w-52 bg-white dark:bg-zinc-900 border rounded-md shadow-lg z-20 text-xs">
                                <button
                                    className="w-full text-left px-3 py-2 hover:bg-slate-50 dark:hover:bg-zinc-800"
                                    onClick={() => {
                                        setPanel('duplicates')
                                        setShowAnalysisMenu(false)
                                    }}
                                >
                                    Duplicate Products
                                </button>
                                <button
                                    className="w-full text-left px-3 py-2 hover:bg-slate-50 dark:hover:bg-zinc-800"
                                    onClick={() => {
                                        setPanel('issues')
                                        setShowAnalysisMenu(false)
                                    }}
                                >
                                    All Products Analysis
                                </button>
                            </div>
                        )}
                    </div>
                    <button
                        onClick={doExport}
                        disabled={busy === 'export'}
                        className="h-8 px-3 rounded-md border text-xs font-medium flex items-center gap-1.5 bg-white dark:bg-zinc-900 hover:bg-slate-50 dark:hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                    >
                        {busy === 'export' ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />} Export
                    </button>
                </div>
            </div>

            {/* Content Area */}
            <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 space-y-3">
                {/* Filter Tabs */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-1 scrollbar-none">
                    {filterTabs.map((t) => {
                        const active = status === t.key
                        let cls = active
                            ? 'bg-slate-900 text-white border-slate-900 dark:bg-zinc-100 dark:text-zinc-900'
                            : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-zinc-800 hover:border-slate-400'
                        if (!active && t.count > 0 && t.tone === 'amber') {
                            cls = 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100 dark:bg-amber-950/30 dark:text-amber-200 dark:border-amber-800'
                        } else if (!active && t.count > 0 && t.tone === 'teal') {
                            cls = 'bg-teal-50 text-teal-800 border-teal-300 hover:bg-teal-100 dark:bg-teal-950/30 dark:text-teal-200 dark:border-teal-800'
                        } else if (!active && t.count > 0 && t.tone === 'rose') {
                            cls = 'bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100 dark:bg-rose-950/30 dark:text-rose-200 dark:border-rose-800'
                        }
                        return (
                            <button
                                key={t.key}
                                type="button"
                                onClick={() => setStatus(t.key)}
                                className={`px-3 py-1.5 rounded-full border text-xs font-semibold whitespace-nowrap transition-all cursor-pointer flex items-center gap-1.5 ${cls}`}
                            >
                                <span>{t.label}</span>
                                <span className={`px-1.5 py-0.5 rounded-full text-[10px] ${active ? 'bg-white/20' : 'bg-black/5 dark:bg-white/10'}`}>
                                    {t.count}
                                </span>
                            </button>
                        )
                    })}
                </div>

                {/* Search & Bulk Actions */}
                <div className="flex flex-wrap items-center gap-2">
                    <div className="relative flex-1 min-w-[220px]">
                        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                        <input
                            value={searchInput}
                            onChange={(e) => setSearchInput(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && setSearch(searchInput)}
                            onBlur={() => setSearch(searchInput)}
                            placeholder="Search product name, Daraz title, Product ID or SKU (comma for many)"
                            className="w-full pl-9 pr-3 py-2 border rounded-md text-sm bg-white dark:bg-zinc-900 dark:border-zinc-700"
                        />
                    </div>
                    <button
                        onClick={() => fetchData()}
                        className="p-2 border rounded-md bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 cursor-pointer"
                        title="Refresh"
                    >
                        <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
                    </button>
                    <button
                        onClick={() => generate(Array.from(selected))}
                        disabled={selected.size === 0 || busy === 'generate'}
                        className="h-9 px-3 rounded-md bg-purple-600 hover:bg-purple-700 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                    >
                        <Sparkles size={13} /> Generate AI{selected.size > 0 ? ` (${selected.size})` : ''}
                    </button>
                    <button
                        onClick={() => {
                            if (confirm(`Queue AI for all ${counts.pending || 0} products that are not generated yet?`)) {
                                generate([], true)
                            }
                        }}
                        disabled={!counts.pending || busy === 'generate'}
                        className="h-9 px-3 rounded-md border border-purple-300 bg-white dark:bg-zinc-900 text-purple-700 dark:text-purple-300 text-xs font-semibold disabled:opacity-40 cursor-pointer"
                    >
                        Generate all pending
                    </button>
                </div>

                {running && (
                    <div className="text-xs px-3 py-2 rounded-md bg-purple-50 text-purple-800 border border-purple-200 flex items-center gap-2">
                        <Loader2 size={12} className="animate-spin" /> AI is generating {counts.queued} product(s) in the background. It continues even if you close this tab.
                    </div>
                )}
                {msg && (
                    <div className="text-xs px-3 py-2 rounded-md bg-blue-50 text-blue-800 border border-blue-200 flex justify-between items-center">
                        <span>{msg}</span>
                        <button onClick={() => setMsg(null)}>
                            <X size={12} />
                        </button>
                    </div>
                )}

                {/* Master Products Table */}
                <div className="bg-white dark:bg-zinc-900 border rounded-lg overflow-x-auto shadow-2xs">
                    <table className="w-full text-xs">
                        <thead className="bg-slate-50 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 text-left">
                            <tr>
                                <th className="p-2 w-8">
                                    <input
                                        type="checkbox"
                                        checked={rows.length > 0 && rows.every((r) => selected.has(r.productId))}
                                        onChange={(e) =>
                                            setSelected(e.target.checked ? new Set(rows.map((r) => r.productId)) : new Set())
                                        }
                                    />
                                </th>
                                <th className="p-2">Image</th>
                                <th className="p-2 min-w-[180px]">Product</th>
                                <th className="p-2 min-w-[105px]">Stock</th>
                                <th className="p-2 min-w-[115px]">Purchase Price</th>
                                <th className="p-2 min-w-[90px]">Daraz Price</th>
                                <th className="p-2 min-w-[120px]">🌐 Website Price</th>
                                <th className="p-2 min-w-[120px]">📘 F.Market Price</th>
                                <th className="p-2 min-w-[200px]">Master Title &amp; Category</th>
                                <th className="p-2 min-w-[210px]">Description (FB / HTML)</th>
                                <th className="p-2 w-32">Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {rows.length === 0 && (
                                <tr>
                                    <td colSpan={11} className="p-10 text-center text-slate-400">
                                        {loading ? 'Loading Master Products...' : 'No products found for this filter.'}
                                    </td>
                                </tr>
                            )}
                            {rows.map((r) => {
                                const done = r.ai_status === 'done'
                                const g = done ? 'text-green-700 dark:text-green-400' : ''
                                const open = expanded.has(r.productId)
                                const lastChg = r.last_purchase_change
                                const stk = r.stock || {}
                                return (
                                    <tr key={r.productId} className="border-t dark:border-zinc-800 align-top hover:bg-slate-50/40 dark:hover:bg-zinc-800/30">
                                        <td className="p-2">
                                            <input
                                                type="checkbox"
                                                checked={selected.has(r.productId)}
                                                onChange={() => toggle(r.productId)}
                                            />
                                        </td>
                                        <td className="p-2">
                                            {r.images && r.images.length > 0 ? (
                                                <button
                                                    type="button"
                                                    onClick={() => setGalleryRow(r)}
                                                    className="group relative block focus:outline-none cursor-pointer"
                                                    title={`Click to view all ${r.images.length} image(s) in full size`}
                                                >
                                                    <img
                                                        src={r.images[0]}
                                                        alt={r.name || ''}
                                                        className="w-14 h-14 object-cover rounded border group-hover:ring-2 group-hover:ring-indigo-500 transition-all"
                                                    />
                                                    <span className="mt-0.5 block text-[10px] text-indigo-600 dark:text-indigo-400 font-medium text-center group-hover:underline">
                                                        {r.images.length} img
                                                    </span>
                                                </button>
                                            ) : (
                                                <div>
                                                    <div className="w-14 h-14 bg-slate-100 dark:bg-zinc-800 rounded" />
                                                    <div className="text-[10px] text-slate-400 text-center mt-0.5">0 img</div>
                                                </div>
                                            )}
                                        </td>
                                        <td className="p-2">
                                            <div className="flex flex-wrap items-center gap-1">
                                                <span className="font-semibold text-slate-900 dark:text-zinc-100">{r.name}</span>
                                                {r.source === 'qc_pass' && (
                                                    <span className="px-1.5 py-0.5 rounded bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-200 text-[10px] font-bold">
                                                        QC Pass Draft
                                                    </span>
                                                )}
                                            </div>
                                            <div className="text-slate-500 mt-0.5">
                                                ID: <span className="font-mono">{r.code || '-'}</span>
                                            </div>
                                            {r.skus.length > 0 && (
                                                <div className="text-slate-400 text-[11px] mt-0.5 break-all">
                                                    {r.skus.slice(0, 3).join(', ')}
                                                </div>
                                            )}
                                        </td>

                                        {/* Real-Time Warehouse Stock (Single vs Shared-Pool Variation) */}
                                        <td className="p-2">
                                            {stk.source === 'draft' ? (
                                                <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-500 text-[10px] font-medium">
                                                    Pre-Push Draft
                                                </span>
                                            ) : stk.source === 'unavailable' ? (
                                                <span className="text-slate-400 text-[11px]" title="Stock ledger temporarily busy">
                                                    {stk.daraz_live_stock != null ? `Daraz: ${stk.daraz_live_stock}` : '—'}
                                                </span>
                                            ) : stk.is_shared_pool ? (
                                                <div
                                                    title={
                                                        stk.base_product_name
                                                            ? `Shared variation pool from "${stk.base_product_name}"`
                                                            : 'Shared variation pool stock'
                                                    }
                                                >
                                                    <span
                                                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-bold ${
                                                            stk.in_stock
                                                                ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300'
                                                                : 'bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300'
                                                        }`}
                                                    >
                                                        <Link2 size={10} /> {stk.qty ?? 0} Shared
                                                    </span>
                                                    {stk.daraz_live_stock != null && (
                                                        <div className="text-[10px] text-slate-400 mt-0.5">
                                                            Daraz: {stk.daraz_live_stock}
                                                        </div>
                                                    )}
                                                </div>
                                            ) : (
                                                <div>
                                                    <span
                                                        className={`inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-bold ${
                                                            stk.in_stock
                                                                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                                                                : 'bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300'
                                                        }`}
                                                    >
                                                        {stk.qty ?? 0} {stk.in_stock ? 'in stock' : 'Out'}
                                                    </span>
                                                    {stk.daraz_live_stock != null && (
                                                        <div className="text-[10px] text-slate-400 mt-0.5">
                                                            Daraz: {stk.daraz_live_stock}
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </td>

                                        {/* Purchase Price + Clickable Change Log Badge */}
                                        <td className="p-2">
                                            <div className="font-semibold text-slate-800 dark:text-zinc-200">
                                                {r.purchase_price ? `Rs. ${Math.round(r.purchase_price).toLocaleString()}` : '—'}
                                            </div>
                                            {r.purchase_price && (
                                                <div className="text-[10px] text-slate-400">{r.purchase_price_source}</div>
                                            )}
                                            {lastChg && lastChg.diff_rs != null && lastChg.diff_rs !== 0 && (
                                                <button
                                                    type="button"
                                                    onClick={() => setHistoryRow(r)}
                                                    className={`mt-1 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold cursor-pointer ${
                                                        lastChg.diff_rs > 0
                                                            ? 'bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100'
                                                            : 'bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100'
                                                    }`}
                                                    title="Click to view full purchase price change history"
                                                >
                                                    {lastChg.diff_rs > 0 ? <TrendingUp size={10} /> : <TrendingDown size={10} />}
                                                    {lastChg.diff_rs > 0 ? '+' : ''}
                                                    {Math.round(lastChg.diff_rs)}
                                                    {lastChg.diff_pct != null ? ` (${lastChg.diff_pct > 0 ? '+' : ''}${lastChg.diff_pct}%)` : ''}
                                                </button>
                                            )}
                                            {(!lastChg || !lastChg.diff_rs) && (r.purchase_price_history || []).length > 0 && (
                                                <button
                                                    type="button"
                                                    onClick={() => setHistoryRow(r)}
                                                    className="mt-0.5 text-[10px] text-slate-500 hover:text-indigo-600 inline-flex items-center gap-0.5 cursor-pointer"
                                                >
                                                    <History size={10} /> Log
                                                </button>
                                            )}
                                        </td>

                                        {/* Daraz Price */}
                                        <td className="p-2 font-medium text-slate-700 dark:text-zinc-200">
                                            {r.daraz_price ? `Rs. ${Math.round(r.daraz_price).toLocaleString()}` : '—'}
                                        </td>

                                        {/* Website Price (2-way synced with Average Sales Price) */}
                                        <td className="p-2">
                                            <div className="flex items-center gap-1">
                                                {r.is_price_locked && (
                                                    <span title="Website price locked">
                                                        <Lock size={11} className="text-rose-500 shrink-0" />
                                                    </span>
                                                )}
                                                <span className="font-semibold text-teal-700 dark:text-teal-300">
                                                    {r.website_price ? (
                                                        `Rs. ${Math.round(r.website_price).toLocaleString()}`
                                                    ) : (
                                                        <span className="text-slate-400 font-normal">
                                                            {r.website_suggested_price ? `(${r.website_suggested_price})` : '—'}
                                                        </span>
                                                    )}
                                                </span>
                                                <button
                                                    type="button"
                                                    disabled={inlineSavingId === `${r.productId}:website`}
                                                    onClick={() => quickEditPrice(r, 'website')}
                                                    className="p-0.5 rounded hover:bg-teal-50 text-slate-400 hover:text-teal-600 cursor-pointer"
                                                    title="Edit Website Price (2-way synced with Average Sales Price)"
                                                >
                                                    {inlineSavingId === `${r.productId}:website` ? (
                                                        <Loader2 size={11} className="animate-spin" />
                                                    ) : (
                                                        <Edit2 size={11} />
                                                    )}
                                                </button>
                                            </div>
                                            <ProfitBadge rs={r.website_profit_rs} pct={r.website_profit_pct} />
                                        </td>

                                        {/* F.Market Price (2-way synced with Average Sales Price) */}
                                        <td className="p-2">
                                            <div className="flex items-center gap-1">
                                                <span className={`font-semibold ${g || 'text-blue-700 dark:text-blue-300'}`}>
                                                    {r.fmarket_price ? (
                                                        `Rs. ${Math.round(r.fmarket_price).toLocaleString()}`
                                                    ) : (
                                                        <span className="text-slate-400 font-normal">
                                                            {r.suggested_price ? `(${r.suggested_price})` : '—'}
                                                        </span>
                                                    )}
                                                </span>
                                                <button
                                                    type="button"
                                                    disabled={inlineSavingId === `${r.productId}:fmarket`}
                                                    onClick={() => quickEditPrice(r, 'fmarket')}
                                                    className="p-0.5 rounded hover:bg-blue-50 text-slate-400 hover:text-blue-600 cursor-pointer"
                                                    title="Edit F.Market Price (2-way synced with Average Sales Price)"
                                                >
                                                    {inlineSavingId === `${r.productId}:fmarket` ? (
                                                        <Loader2 size={11} className="animate-spin" />
                                                    ) : (
                                                        <Edit2 size={11} />
                                                    )}
                                                </button>
                                            </div>
                                            <ProfitBadge rs={r.fmarket_profit_rs} pct={r.fmarket_profit_pct} />
                                        </td>

                                        {/* Master Title & Category */}
                                        <td className="p-2">
                                            <div className={`font-medium ${g}`}>
                                                {r.title || <span className="text-slate-400 italic">Not generated (Daraz: {r.daraz_title?.slice(0, 50)})</span>}
                                            </div>
                                            {r.category && (
                                                <div className="mt-1 inline-block px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-[10px] text-slate-600 dark:text-zinc-300">
                                                    {r.category}
                                                </div>
                                            )}
                                        </td>

                                        {/* Description (FB Plain Text / Daraz Rich HTML) */}
                                        <td className={`p-2 ${g}`}>
                                            <div className={open ? 'whitespace-pre-line' : 'line-clamp-3 whitespace-pre-line'}>
                                                {r.mp_description || r.description || <span className="text-slate-300">-</span>}
                                            </div>
                                            <div className="flex items-center gap-2 mt-0.5">
                                                <button
                                                    className="text-orange-600 text-[11px] cursor-pointer"
                                                    onClick={() =>
                                                        setExpanded((prev) => {
                                                            const n = new Set(prev)
                                                            n.has(r.productId) ? n.delete(r.productId) : n.add(r.productId)
                                                            return n
                                                        })
                                                    }
                                                >
                                                    {open ? 'less' : 'more'}
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => setPreviewRow(r)}
                                                    className="text-indigo-600 hover:underline text-[11px] inline-flex items-center gap-0.5 cursor-pointer"
                                                    title="Compare Website Rich HTML vs Facebook Plain Text"
                                                >
                                                    <Eye size={10} /> HTML / FB
                                                </button>
                                            </div>
                                        </td>

                                        {/* Actions */}
                                        <td className="p-2 space-y-1">
                                            {r.ai_status === 'queued' || r.ai_status === 'generating' ? (
                                                <span className="inline-flex items-center gap-1 text-purple-600">
                                                    <Loader2 size={12} className="animate-spin" />{' '}
                                                    {r.ai_status === 'queued' ? 'Queued' : 'Generating'}
                                                </span>
                                            ) : (
                                                <button
                                                    onClick={() => generate([r.productId])}
                                                    className="px-2 py-1 rounded border border-purple-300 text-purple-700 dark:text-purple-300 font-semibold flex items-center gap-1 cursor-pointer"
                                                >
                                                    <Sparkles size={11} /> {done ? 'Redo AI' : 'Generate AI'}
                                                </button>
                                            )}
                                            {done && (
                                                <div className="text-green-600 flex items-center gap-1">
                                                    <Check size={11} /> AI done
                                                </div>
                                            )}
                                            {r.ai_status === 'failed' && (
                                                <div className="text-red-600" title={r.ai_error || ''}>
                                                    Failed
                                                </div>
                                            )}
                                            {r.ai_error && r.ai_status !== 'failed' && (
                                                <div className="text-amber-600" title={r.ai_error}>
                                                    Note
                                                </div>
                                            )}
                                            <div className="flex items-center gap-1">
                                                <button
                                                    onClick={() => setEditRow(r)}
                                                    className="px-2 py-1 rounded border text-slate-600 dark:text-zinc-300 cursor-pointer"
                                                >
                                                    Edit
                                                </button>
                                                {(r.purchase_price_history || []).length > 0 && (
                                                    <button
                                                        onClick={() => setHistoryRow(r)}
                                                        className="px-1.5 py-1 rounded border text-slate-500 hover:text-indigo-600 cursor-pointer"
                                                        title="Purchase Price History"
                                                    >
                                                        <History size={11} />
                                                    </button>
                                                )}
                                            </div>
                                        </td>
                                    </tr>
                                )
                            })}
                        </tbody>
                    </table>
                </div>

                {/* Pagination */}
                <div className="flex items-center justify-between text-xs text-slate-500 pb-4">
                    <span>{total} product(s)</span>
                    <div className="flex items-center gap-2">
                        <button
                            disabled={page <= 1}
                            onClick={() => setPage((p) => p - 1)}
                            className="px-2 py-1 border rounded disabled:opacity-40 bg-white dark:bg-zinc-900"
                        >
                            Prev
                        </button>
                        <span>
                            {page} / {pages}
                        </span>
                        <button
                            disabled={page >= pages}
                            onClick={() => setPage((p) => p + 1)}
                            className="px-2 py-1 border rounded disabled:opacity-40 bg-white dark:bg-zinc-900"
                        >
                            Next
                        </button>
                    </div>
                </div>
            </div>

            {showSettings && (
                <SettingsModal
                    platform={platform}
                    onOpenApi={() => {
                        setShowSettings(false)
                        setShowApiModal(true)
                    }}
                    onClose={() => {
                        setShowSettings(false)
                        fetchData(true)
                    }}
                />
            )}
            {showApiModal && <ApiAndWebhooksModal platform={platform} onClose={() => setShowApiModal(false)} />}
            {panel && (
                <AnalysisModal
                    platform={platform}
                    kind={panel}
                    onClose={() => {
                        setPanel(null)
                        fetchData(true)
                    }}
                />
            )}
            {editRow && (
                <EditModal
                    platform={platform}
                    row={editRow}
                    onClose={() => setEditRow(null)}
                    onSaved={() => {
                        setEditRow(null)
                        fetchData(true)
                    }}
                />
            )}
            {historyRow && <CostHistoryModal row={historyRow} onClose={() => setHistoryRow(null)} />}
            {previewRow && <ChannelPreviewModal row={previewRow} onClose={() => setPreviewRow(null)} />}
            {galleryRow && <ImageGalleryLightbox row={galleryRow} onClose={() => setGalleryRow(null)} />}
        </div>
    )
}

function ImageGalleryLightbox({ row, onClose }: { row: Row; onClose: () => void }) {
    const images: string[] = Array.isArray(row.images) ? row.images.filter(Boolean) : []
    const [idx, setIdx] = useState(0)

    const prev = useCallback(() => {
        if (images.length <= 1) return
        setIdx((i) => (i - 1 + images.length) % images.length)
    }, [images.length])

    const next = useCallback(() => {
        if (images.length <= 1) return
        setIdx((i) => (i + 1) % images.length)
    }, [images.length])

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onClose()
            else if (e.key === 'ArrowLeft') prev()
            else if (e.key === 'ArrowRight') next()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [onClose, prev, next])

    if (images.length === 0) return null
    const activeUrl = images[idx] || images[0]

    return (
        <div
            className="fixed inset-0 z-50 bg-black/85 backdrop-blur-xs flex flex-col items-center justify-between p-4 select-none"
            onClick={onClose}
        >
            {/* Top Bar */}
            <div
                className="w-full max-w-5xl flex items-center justify-between gap-3 text-white"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="min-w-0">
                    <div className="text-sm font-semibold truncate">{row.name}</div>
                    <div className="text-xs text-white/70">
                        Image {idx + 1} of {images.length}
                        {idx === 0 ? ' (Main Image)' : ''}
                    </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                    <a
                        href={activeUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-3 py-1.5 rounded-lg bg-white/15 hover:bg-white/25 text-xs font-medium inline-flex items-center gap-1.5"
                    >
                        <ExternalLink size={13} /> Open Original
                    </a>
                    <button
                        type="button"
                        onClick={onClose}
                        className="p-2 rounded-lg bg-white/15 hover:bg-white/25 cursor-pointer"
                        title="Close (Esc)"
                    >
                        <X size={18} />
                    </button>
                </div>
            </div>

            {/* Main Full-Size Image + Arrows */}
            <div
                className="relative flex-1 w-full max-w-5xl flex items-center justify-center my-3 min-h-0"
                onClick={(e) => e.stopPropagation()}
            >
                {images.length > 1 && (
                    <button
                        type="button"
                        onClick={prev}
                        className="absolute left-2 z-10 p-2.5 rounded-full bg-black/60 hover:bg-black/80 text-white border border-white/20 cursor-pointer"
                        title="Previous image (←)"
                    >
                        <ChevronLeft size={22} />
                    </button>
                )}

                <img
                    src={activeUrl}
                    alt={`${row.name || 'Product'} ${idx + 1}`}
                    className="max-h-[70vh] max-w-full object-contain rounded-lg shadow-2xl bg-white/5"
                />

                {images.length > 1 && (
                    <button
                        type="button"
                        onClick={next}
                        className="absolute right-2 z-10 p-2.5 rounded-full bg-black/60 hover:bg-black/80 text-white border border-white/20 cursor-pointer"
                        title="Next image (→)"
                    >
                        <ChevronRight size={22} />
                    </button>
                )}
            </div>

            {/* All Product Images Thumbnail Strip */}
            <div
                className="w-full max-w-5xl flex items-center justify-center gap-2 overflow-x-auto py-2 px-1"
                onClick={(e) => e.stopPropagation()}
            >
                {images.map((url, i) => (
                    <button
                        key={`${url}-${i}`}
                        type="button"
                        onClick={() => setIdx(i)}
                        className={`relative shrink-0 rounded-lg overflow-hidden border-2 transition-all cursor-pointer ${
                            i === idx
                                ? 'border-white ring-2 ring-indigo-400 scale-105'
                                : 'border-white/20 opacity-65 hover:opacity-100'
                        }`}
                        title={`View image ${i + 1}`}
                    >
                        <img src={url} alt={`Thumb ${i + 1}`} className="w-16 h-16 object-cover bg-white" />
                        <span className="absolute bottom-0.5 right-0.5 px-1 rounded bg-black/70 text-[10px] text-white font-mono">
                            {i + 1}
                        </span>
                    </button>
                ))}
            </div>
        </div>
    )
}

function Modal({
    title,
    onClose,
    children,
    wide,
}: {
    title: string
    onClose: () => void
    children: React.ReactNode
    wide?: boolean
}) {
    return (
        <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1px] flex items-center justify-center p-4" onClick={onClose}>
            <div
                className={`bg-white dark:bg-zinc-900 rounded-xl shadow-2xl w-full ${
                    wide ? 'max-w-4xl' : 'max-w-2xl'
                } max-h-[90vh] flex flex-col border dark:border-zinc-800`}
                onClick={(e) => e.stopPropagation()}
            >
                <div className="flex items-center justify-between px-4 py-3 border-b dark:border-zinc-800">
                    <h3 className="font-semibold text-sm">{title}</h3>
                    <button onClick={onClose} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer">
                        <X size={16} />
                    </button>
                </div>
                <div className="p-4 overflow-y-auto text-sm">{children}</div>
            </div>
        </div>
    )
}

function CostHistoryModal({ row, onClose }: { row: Row; onClose: () => void }) {
    const history: any[] = row.purchase_price_history || []
    return (
        <Modal title={`Purchase Price History — ${row.name}`} onClose={onClose}>
            <div className="space-y-3 text-xs">
                <div className="p-3 rounded-lg bg-slate-50 dark:bg-zinc-800 flex flex-wrap items-center justify-between gap-2">
                    <div>
                        <span className="text-slate-500">Current Purchase Price:</span>{' '}
                        <strong className="text-sm text-slate-900 dark:text-zinc-100">
                            {row.purchase_price ? `Rs. ${Math.round(row.purchase_price).toLocaleString()}` : 'Not set'}
                        </strong>{' '}
                        <span className="text-slate-400">({row.purchase_price_source})</span>
                    </div>
                    <div className="flex items-center gap-3">
                        <span>Website: <b>{row.website_price ? `Rs. ${row.website_price}` : '—'}</b></span>
                        <span>F.Market: <b>{row.fmarket_price ? `Rs. ${row.fmarket_price}` : '—'}</b></span>
                    </div>
                </div>

                {history.length === 0 ? (
                    <div className="py-8 text-center text-slate-400">
                        No purchase price changes recorded yet for this product.
                    </div>
                ) : (
                    <table className="w-full border rounded-lg overflow-hidden">
                        <thead className="bg-slate-50 dark:bg-zinc-800 text-left text-slate-600 dark:text-zinc-300">
                            <tr>
                                <th className="p-2">Date</th>
                                <th className="p-2">Old Cost</th>
                                <th className="p-2">New Cost</th>
                                <th className="p-2">Change</th>
                                <th className="p-2">Source</th>
                            </tr>
                        </thead>
                        <tbody>
                            {history.map((h, i) => (
                                <tr key={i} className="border-t dark:border-zinc-800">
                                    <td className="p-2 font-mono text-[11px]">{String(h.changed_at || '').slice(0, 10)}</td>
                                    <td className="p-2">{h.old_price != null ? `Rs. ${h.old_price}` : 'Initial'}</td>
                                    <td className="p-2 font-bold">Rs. {h.new_price}</td>
                                    <td className="p-2">
                                        {h.diff_rs != null ? (
                                            <span className={`font-bold ${h.diff_rs > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                                                {h.diff_rs > 0 ? '+' : ''}Rs. {h.diff_rs}
                                                {h.diff_pct != null ? ` (${h.diff_pct > 0 ? '+' : ''}${h.diff_pct}%)` : ''}
                                            </span>
                                        ) : (
                                            '—'
                                        )}
                                    </td>
                                    <td className="p-2 text-slate-500">{h.source}{h.changed_by ? ` · ${h.changed_by}` : ''}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </div>
        </Modal>
    )
}

function ChannelPreviewModal({ row, onClose }: { row: Row; onClose: () => void }) {
    return (
        <Modal title={`Channel Content Preview — ${row.name}`} onClose={onClose} wide>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                {/* Website Rich HTML Preview */}
                <div className="border rounded-lg p-3.5 space-y-2 bg-slate-50/50 dark:bg-zinc-800/40">
                    <div className="flex items-center justify-between border-b pb-2">
                        <span className="font-bold text-teal-700 dark:text-teal-300 flex items-center gap-1.5">
                            <Globe size={14} /> Website Format (Rich HTML)
                        </span>
                        <span className="font-bold text-slate-900 dark:text-zinc-100">
                            {row.website_price ? `Rs. ${row.website_price}` : 'Price not set'}
                        </span>
                    </div>
                    <div className="font-semibold text-sm text-slate-900 dark:text-zinc-100">
                        {row.daraz_title || row.title || row.name}
                    </div>
                    {row.daraz_highlights_html && (
                        <div>
                            <div className="text-[11px] font-bold text-slate-500 uppercase mb-1">Highlights (HTML)</div>
                            <div
                                className="prose prose-xs dark:prose-invert max-w-none bg-white dark:bg-zinc-900 p-2.5 rounded border"
                                dangerouslySetInnerHTML={{ __html: row.daraz_highlights_html }}
                            />
                        </div>
                    )}
                    <div>
                        <div className="text-[11px] font-bold text-slate-500 uppercase mb-1">Description (Rich HTML)</div>
                        {row.daraz_description_html ? (
                            <div
                                className="prose prose-xs dark:prose-invert max-w-none bg-white dark:bg-zinc-900 p-2.5 rounded border max-h-72 overflow-y-auto"
                                dangerouslySetInnerHTML={{ __html: row.daraz_description_html }}
                            />
                        ) : (
                            <div className="text-slate-400 italic">No HTML description available.</div>
                        )}
                    </div>
                </div>

                {/* Facebook Marketplace Plain Text Preview */}
                <div className="border rounded-lg p-3.5 space-y-2 bg-blue-50/30 dark:bg-blue-950/20">
                    <div className="flex items-center justify-between border-b pb-2">
                        <span className="font-bold text-blue-700 dark:text-blue-300">
                            📘 Facebook Marketplace (Plain Text)
                        </span>
                        <span className="font-bold text-slate-900 dark:text-zinc-100">
                            {row.fmarket_price ? `Rs. ${row.fmarket_price}` : 'Price not set'}
                        </span>
                    </div>
                    <div className="font-semibold text-sm text-slate-900 dark:text-zinc-100">
                        {row.title || <span className="text-slate-400 italic">Not AI-generated yet</span>}
                    </div>
                    {row.category && (
                        <div className="text-[11px] text-slate-500">
                            Category: <b>{row.category}</b>
                        </div>
                    )}
                    <div className="bg-white dark:bg-zinc-900 p-2.5 rounded border whitespace-pre-line max-h-80 overflow-y-auto text-slate-700 dark:text-zinc-200">
                        {row.mp_description || 'Run Generate AI to create plain-text Facebook Marketplace copy.'}
                    </div>
                </div>
            </div>
        </Modal>
    )
}

function SettingsModal({
    platform,
    onOpenApi,
    onClose,
}: {
    platform: string
    onOpenApi: () => void
    onClose: () => void
}) {
    const [s, setS] = useState<any>(null)
    const [catText, setCatText] = useState('')
    const [saving, setSaving] = useState(false)
    const [applyingRule, setApplyingRule] = useState(false)
    const [info, setInfo] = useState('')
    const [err, setErr] = useState('')

    useEffect(() => {
        fetch(`/api/marketplace/settings?platform=${platform}`)
            .then((r) => r.json())
            .then((res) => {
                if (res.success) {
                    setS(res.settings)
                    setCatText((res.settings.categories || []).join('\n'))
                } else {
                    setErr(res.error || 'Failed to load')
                }
            })
    }, [platform])

    const save = async () => {
        setSaving(true)
        setErr('')
        const settings = {
            ...s,
            categories: catText
                .split('\n')
                .map((c: string) => c.trim())
                .filter(Boolean),
        }
        const res = await fetch('/api/marketplace/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ platform, settings }),
        }).then((r) => r.json())
        setSaving(false)
        if (res.success) onClose()
        else setErr(res.error || 'Save failed')
    }

    const applyWebsiteRuleNow = async () => {
        if (!confirm('Save settings and apply Website Price Auto-Rule to all unlocked products? (Locked products will stay untouched)')) {
            return
        }
        setApplyingRule(true)
        setErr('')
        setInfo('')
        try {
            const settings = {
                ...s,
                categories: catText
                    .split('\n')
                    .map((c: string) => c.trim())
                    .filter(Boolean),
            }
            await fetch('/api/marketplace/settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ platform, settings }),
            })
            const res = await fetch('/api/marketplace/apply-website-rule', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ platform }),
            }).then((r) => r.json())
            if (!res.success) throw new Error(res.error || 'Failed to apply website rule')
            setInfo(
                `Updated Website Price for ${res.updated} product(s). Skipped ${res.skippedLocked} locked and ${res.skippedNoBase} without base price.`
            )
        } catch (e: any) {
            setErr(e.message)
        } finally {
            setApplyingRule(false)
        }
    }

    const lbl = 'block text-xs font-semibold text-slate-600 dark:text-zinc-300 mb-1'
    const inp = 'w-full border rounded-md px-3 py-2 text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700'
    const wr = s?.website_rule || { enabled: true, mode: 'daraz_discount', percent: 5, round_step: 5 }

    return (
        <Modal title="Master Products Settings & Auto-Pricing Rules" onClose={onClose} wide>
            {!s ? (
                <div className="p-6 text-center text-slate-400">{err || 'Loading...'}</div>
            ) : (
                <div className="space-y-4">
                    <div className="flex justify-end">
                        <button
                            type="button"
                            onClick={onOpenApi}
                            className="px-3 py-1.5 border border-blue-300 text-blue-700 dark:text-blue-300 rounded-md text-xs font-semibold cursor-pointer"
                        >
                            Open API Keys &amp; Webhooks
                        </button>
                    </div>

                    {/* Website Price Auto-Rule Box */}
                    <div className="p-3.5 rounded-lg border border-teal-200 dark:border-teal-900 bg-teal-50/40 dark:bg-teal-950/20 space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="text-xs font-bold text-teal-800 dark:text-teal-200 flex items-center gap-1.5">
                                <Globe size={14} /> Website Price Auto-Rule (respects 🔒 Price Lock)
                            </div>
                            <label className="text-xs flex items-center gap-1.5 font-medium cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={wr.enabled}
                                    onChange={(e) => setS({ ...s, website_rule: { ...wr, enabled: e.target.checked } })}
                                />
                                Enabled
                            </label>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                            <div>
                                <label className={lbl}>Formula Mode</label>
                                <select
                                    value={wr.mode}
                                    onChange={(e) => setS({ ...s, website_rule: { ...wr, mode: e.target.value } })}
                                    className={inp}
                                >
                                    <option value="daraz_discount">Daraz Price − Discount %</option>
                                    <option value="cost_margin">Purchase Cost + Margin %</option>
                                </select>
                            </div>
                            <div>
                                <label className={lbl}>
                                    {wr.mode === 'cost_margin' ? 'Profit Margin above Cost (%)' : 'Discount from Daraz Price (%)'}
                                </label>
                                <input
                                    type="number"
                                    min={0}
                                    max={300}
                                    value={wr.percent}
                                    onChange={(e) =>
                                        setS({ ...s, website_rule: { ...wr, percent: Number(e.target.value) } })
                                    }
                                    className={inp}
                                />
                            </div>
                            <div>
                                <label className={lbl}>Round to nearest (NPR)</label>
                                <input
                                    type="number"
                                    min={1}
                                    value={wr.round_step}
                                    onChange={(e) =>
                                        setS({ ...s, website_rule: { ...wr, round_step: Number(e.target.value) } })
                                    }
                                    className={inp}
                                />
                            </div>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] text-teal-700/80 dark:text-teal-300/80">
                                Updates ERP Master Products, Average Sales Price &amp; external website (skips 🔒 locked products).
                            </span>
                            <button
                                type="button"
                                disabled={applyingRule || !wr.enabled}
                                onClick={applyWebsiteRuleNow}
                                className="px-3 py-1.5 rounded-md bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold disabled:opacity-40 cursor-pointer shrink-0"
                            >
                                {applyingRule ? 'Applying...' : 'Apply Website Rule to All Unlocked'}
                            </button>
                        </div>
                    </div>

                    {/* F.Market Price Rule */}
                    <div className="p-3.5 rounded-lg border border-blue-200 dark:border-blue-900 bg-blue-50/30 dark:bg-blue-950/20 space-y-2">
                        <div className="text-xs font-bold text-blue-800 dark:text-blue-200">
                            📘 F.Market (Facebook Marketplace) Price Rule
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                            <div>
                                <label className={lbl}>Discount from Daraz sales price (%)</label>
                                <input
                                    type="number"
                                    min={0}
                                    max={95}
                                    value={s.discount_percent}
                                    onChange={(e) => setS({ ...s, discount_percent: Number(e.target.value) })}
                                    className={inp}
                                />
                            </div>
                            <div>
                                <label className={lbl}>Round price to nearest</label>
                                <input
                                    type="number"
                                    min={1}
                                    value={s.round_step}
                                    onChange={(e) => setS({ ...s, round_step: Number(e.target.value) })}
                                    className={inp}
                                />
                            </div>
                        </div>
                    </div>

                    <div>
                        <label className={lbl}>Master Categories (one per line - AI may only use these)</label>
                        <textarea
                            rows={5}
                            value={catText}
                            onChange={(e) => setCatText(e.target.value)}
                            className={inp}
                            placeholder={'Toys & Games\nHome & Garden\nHome Decor'}
                        />
                    </div>
                    <div>
                        <label className={lbl}>AI Instruction for Facebook Marketplace Copy (Plain Text)</label>
                        <textarea
                            rows={10}
                            value={s.ai_instruction}
                            onChange={(e) => setS({ ...s, ai_instruction: e.target.value })}
                            className={inp + ' font-mono text-xs'}
                        />
                    </div>
                    <div>
                        <label className={lbl}>Description End (added at the end of every FB description: location, phone...)</label>
                        <textarea
                            rows={3}
                            value={s.description_end}
                            onChange={(e) => setS({ ...s, description_end: e.target.value })}
                            className={inp}
                            placeholder={'Location: Kathmandu\nCall/WhatsApp: 98XXXXXXXX'}
                        />
                    </div>
                    {info && <div className="text-emerald-700 bg-emerald-50 border border-emerald-200 rounded p-2 text-xs">{info}</div>}
                    {err && <div className="text-red-600 text-xs">{err}</div>}
                    <div className="flex justify-end gap-2">
                        <button onClick={onClose} className="px-3 py-2 border rounded-md text-xs cursor-pointer">
                            Cancel
                        </button>
                        <button
                            onClick={save}
                            disabled={saving}
                            className="px-4 py-2 rounded-md bg-orange-500 text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
                        >
                            {saving ? 'Saving...' : 'Save Settings'}
                        </button>
                    </div>
                </div>
            )}
        </Modal>
    )
}

function EditModal({
    platform,
    row,
    onClose,
    onSaved,
}: {
    platform: string
    row: Row
    onClose: () => void
    onSaved: () => void
}) {
    const [title, setTitle] = useState(row.title || '')
    const [description, setDescription] = useState(row.mp_description || '')
    const [category, setCategory] = useState(row.category || '')
    const [price, setPrice] = useState(row.fmarket_price ?? row.suggested_price ?? '')
    const [websitePrice, setWebsitePrice] = useState(row.website_price ?? row.website_suggested_price ?? '')
    const [cats, setCats] = useState<string[]>([])
    const [saving, setSaving] = useState(false)
    const [err, setErr] = useState('')

    useEffect(() => {
        fetch(`/api/marketplace/settings?platform=${platform}`)
            .then((r) => r.json())
            .then((res) => {
                if (res.success) setCats(res.settings.categories || [])
            })
    }, [platform])

    const save = async () => {
        setSaving(true)
        setErr('')
        const res = await fetch('/api/marketplace/update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                platform,
                productId: row.productId,
                fields: {
                    title,
                    description,
                    category,
                    price: price === '' ? null : Number(price),
                    website_price: websitePrice === '' ? null : Number(websitePrice),
                },
            }),
        }).then((r) => r.json())
        setSaving(false)
        if (res.success) onSaved()
        else setErr(res.error || 'Save failed')
    }

    const cost = Number(row.purchase_price || 0)
    const webNum = websitePrice !== '' ? Number(websitePrice) : 0
    const fmNum = price !== '' ? Number(price) : 0
    const inp = 'w-full border rounded-md px-3 py-2 text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700'

    return (
        <Modal title={`Edit Master Product: ${row.name}`} onClose={onClose}>
            <div className="space-y-3">
                {cost > 0 && (
                    <div className="px-3 py-2 rounded-lg bg-slate-50 dark:bg-zinc-800 text-xs flex flex-wrap gap-4">
                        <span>Purchase Cost: <b>Rs. {Math.round(cost)}</b></span>
                        <span>Daraz Price: <b>{row.daraz_price ? `Rs. ${row.daraz_price}` : '—'}</b></span>
                    </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                        <label className="text-xs font-semibold text-teal-700 dark:text-teal-300">
                            🌐 Website Price (2-way synced)
                        </label>
                        <input
                            type="number"
                            value={websitePrice}
                            onChange={(e) => setWebsitePrice(e.target.value)}
                            className={inp}
                            placeholder={row.website_suggested_price ? `Suggested: ${row.website_suggested_price}` : ''}
                        />
                        {cost > 0 && webNum > 0 && (
                            <ProfitBadge rs={webNum - cost} pct={Number((((webNum - cost) / cost) * 100).toFixed(1))} />
                        )}
                    </div>
                    <div>
                        <label className="text-xs font-semibold text-blue-700 dark:text-blue-300">
                            📘 F.Market Price (2-way synced)
                        </label>
                        <input
                            type="number"
                            value={price}
                            onChange={(e) => setPrice(e.target.value)}
                            className={inp}
                            placeholder={row.suggested_price ? `Suggested: ${row.suggested_price}` : ''}
                        />
                        {cost > 0 && fmNum > 0 && (
                            <ProfitBadge rs={fmNum - cost} pct={Number((((fmNum - cost) / cost) * 100).toFixed(1))} />
                        )}
                    </div>
                </div>
                <div>
                    <label className="text-xs font-semibold">Master / Facebook Title</label>
                    <input value={title} onChange={(e) => setTitle(e.target.value)} className={inp} />
                </div>
                <div>
                    <label className="text-xs font-semibold">Facebook Plain-Text Description</label>
                    <textarea rows={8} value={description} onChange={(e) => setDescription(e.target.value)} className={inp} />
                </div>
                <div>
                    <label className="text-xs font-semibold">Category</label>
                    <select value={category} onChange={(e) => setCategory(e.target.value)} className={inp}>
                        <option value="">-</option>
                        {cats.map((c) => (
                            <option key={c} value={c}>
                                {c}
                            </option>
                        ))}
                    </select>
                </div>
                <p className="text-[11px] text-slate-400">
                    Price changes automatically sync with Average Sales Price and notify configured Webhooks.
                </p>
                {err && <div className="text-red-600 text-xs">{err}</div>}
                <div className="flex justify-end gap-2">
                    <button onClick={onClose} className="px-3 py-2 border rounded-md text-xs cursor-pointer">
                        Cancel
                    </button>
                    <button
                        onClick={save}
                        disabled={saving}
                        className="px-4 py-2 rounded-md bg-orange-500 text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
                    >
                        {saving ? 'Saving...' : 'Save'}
                    </button>
                </div>
            </div>
        </Modal>
    )
}

function AnalysisModal({
    platform,
    kind,
    onClose,
}: {
    platform: string
    kind: 'duplicates' | 'issues'
    onClose: () => void
}) {
    const [loading, setLoading] = useState(true)
    const [data, setData] = useState<any>(null)
    const [err, setErr] = useState('')
    const [busyKey, setBusyKey] = useState('')
    const [fixed, setFixed] = useState<Set<string>>(new Set())

    useEffect(() => {
        setLoading(true)
        fetch(`/api/marketplace/${kind}?platform=${platform}`)
            .then((r) => r.json())
            .then((res) => {
                if (res.success) setData(res)
                else setErr(res.error || 'Analysis failed')
            })
            .catch((e) => setErr(e.message))
            .finally(() => setLoading(false))
    }, [platform, kind])

    const decide = async (a: any, b: any, decision: 'duplicate' | 'not_duplicate') => {
        const key = `${a.productId}|${b.productId}`
        setBusyKey(key)
        const res = await fetch('/api/marketplace/decide', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ platform, a: a.productId, b: b.productId, decision }),
        }).then((r) => r.json())
        setBusyKey('')
        if (res.success) {
            setData((d: any) => ({
                ...d,
                pairs: d.pairs.filter((p: any) => !(p.a.productId === a.productId && p.b.productId === b.productId)),
            }))
        } else {
            setErr(res.error || 'Failed')
        }
    }

    const fix = async (issue: any) => {
        setBusyKey(issue.id)
        const res = await fetch('/api/marketplace/fix', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ platform, productId: issue.productId, fix: issue.fix }),
        }).then((r) => r.json())
        setBusyKey('')
        if (res.success) setFixed((prev) => new Set(prev).add(issue.id))
        else setErr(res.error || 'Fix failed')
    }

    const fixAll = async () => {
        for (const i of (data?.issues || []).filter((x: any) => !fixed.has(x.id))) {
            await fix(i)
        }
    }

    return (
        <Modal title={kind === 'duplicates' ? 'Duplicate Products Analysis' : 'All Products Analysis'} onClose={onClose} wide>
            {loading ? (
                <div className="p-8 text-center text-slate-400 flex items-center justify-center gap-2">
                    <Loader2 className="animate-spin" size={16} /> Analysing products...
                </div>
            ) : err && !data ? (
                <div className="text-red-600">{err}</div>
            ) : kind === 'duplicates' ? (
                <div className="space-y-3">
                    <p className="text-xs text-slate-500">
                        Scanned {data.scanned} products. Mark as Duplicate hides the right-hand product permanently.
                    </p>
                    {err && <div className="text-red-600 text-xs">{err}</div>}
                    {data.pairs.length === 0 && <div className="p-8 text-center text-green-600">No duplicate products found.</div>}
                    {data.pairs.map((p: any) => {
                        const key = `${p.a.productId}|${p.b.productId}`
                        return (
                            <div key={key} className="border rounded-md p-3 flex flex-col md:flex-row gap-3 md:items-center">
                                {[p.a, p.b].map((x: any, i: number) => (
                                    <div key={x.productId} className="flex-1 flex gap-2 items-start">
                                        {x.image ? (
                                            <img src={x.image} alt="" className="w-12 h-12 rounded border object-cover" />
                                        ) : (
                                            <div className="w-12 h-12 bg-slate-100 rounded" />
                                        )}
                                        <div className="min-w-0">
                                            <div className="text-xs font-medium">{x.name}</div>
                                            <div className="text-[11px] text-slate-500">
                                                ID {x.code} {i === 1 ? '(will be hidden)' : '(kept)'}
                                            </div>
                                            <div className="text-[11px] text-slate-400">{x.skus.join(', ')}</div>
                                        </div>
                                    </div>
                                ))}
                                <div className="text-xs font-semibold text-orange-600">{p.similarity}% match</div>
                                <div className="flex gap-2">
                                    <button
                                        disabled={busyKey === key}
                                        onClick={() => decide(p.a, p.b, 'duplicate')}
                                        className="px-3 py-1.5 rounded bg-red-600 text-white text-xs font-semibold disabled:opacity-50"
                                    >
                                        Mark as Duplicate
                                    </button>
                                    <button
                                        disabled={busyKey === key}
                                        onClick={() => decide(p.a, p.b, 'not_duplicate')}
                                        className="px-3 py-1.5 rounded border text-xs font-semibold disabled:opacity-50"
                                    >
                                        Not Duplicate
                                    </button>
                                </div>
                            </div>
                        )
                    })}
                </div>
            ) : (
                <div className="space-y-3">
                    <div className="flex items-center justify-between">
                        <p className="text-xs text-slate-500">
                            Scanned {data.scanned} products - {data.issues.length} issue(s).
                        </p>
                        {data.issues.length > 0 && (
                            <button onClick={fixAll} className="px-3 py-1.5 rounded bg-green-600 text-white text-xs font-semibold">
                                Fix all
                            </button>
                        )}
                    </div>
                    {err && <div className="text-red-600 text-xs">{err}</div>}
                    {data.issues.length === 0 && <div className="p-8 text-center text-green-600">No problems found.</div>}
                    {data.issues.map((i: any) => (
                        <div
                            key={i.id}
                            className={`border rounded-md p-3 text-xs flex flex-col md:flex-row gap-3 md:items-center ${
                                fixed.has(i.id) ? 'opacity-50' : ''
                            }`}
                        >
                            <div className="flex-1 min-w-0">
                                <div className="font-medium text-slate-900 dark:text-zinc-100">
                                    {i.name} <span className="text-slate-400">(ID {i.code})</span>
                                </div>
                                <div className={i.severity === 'error' ? 'text-red-600' : 'text-amber-600'}>
                                    <b>{i.field}:</b> {i.problem}
                                </div>
                                <div className="text-slate-600 dark:text-zinc-300">
                                    <b>Solution:</b> {i.solution}
                                </div>
                            </div>
                            <button
                                disabled={fixed.has(i.id) || busyKey === i.id}
                                onClick={() => fix(i)}
                                className="px-3 py-1.5 rounded bg-green-600 text-white font-semibold disabled:opacity-50"
                            >
                                {fixed.has(i.id) ? (i.fix === 'regenerate' ? 'Queued' : 'Fixed') : busyKey === i.id ? '...' : 'Fix'}
                            </button>
                        </div>
                    ))}
                </div>
            )}
        </Modal>
    )
}

function buildApiDoc(origin: string, apiKey?: string, secret?: string) {
    return `# Master Products API & Webhooks

Read-only REST API + Real-Time Webhooks to distribute your Master Products
to your own Website (rich HTML), Facebook Marketplace (plain text), and internal tools.

## Base URL
${origin}/api/public/marketplace/products

## Authentication
Send both headers on every request:
  X-API-Key: ${apiKey || '<YOUR_API_KEY>'}
  X-API-Secret: ${secret || '<YOUR_API_SECRET>'}
(Alternative: "Authorization: Bearer <secret>" together with X-API-Key.)
Keep the secret on your server. Do not put it in public browser code.

## Query Parameters (all optional)
  scope          "complete" (default: FB AI-ready products only)
                 "all"      (RECOMMENDED for your Website: ALL active Daraz + QC Pass products)
                 "qc_pass"  (only QC Pass drafts)
  limit          1-100, default 50
  offset         default 0 (paginate until offset >= total)
  product_id     filter by inventory Product ID or UUID
  updated_since  ISO timestamp; returns only products updated on/after this time

## Example Request (Website Sync)
GET ${origin}/api/public/marketplace/products?scope=all&limit=50&offset=0

## Response (200)
{
  "success": true,
  "scope": "all",
  "permissions": { "include_purchase_price": false, "include_stock": true },
  "total": 450,
  "products": [
    {
      "product_id": "15261",
      "inventory_uuid": "uuid-or-draft:uuid",
      "source": "daraz_active | qc_pass",
      "name": "Product Name",
      "images": ["https://.../1.jpg", "https://.../2.jpg"],
      "skus": ["SKU-1"],
      "currency": "NPR",
      "updated_at": "2026-12-29T05:00:00.000Z",

      "website": {
        "title": "SEO Daraz Title",
        "highlights_html": "<ul><li>...</li></ul>",
        "description_html": "<p>Rich HTML description...</p>",
        "category": "Home & Garden",
        "price": 1150,
        "suggested_price": 1150,
        "is_price_locked": false
      },
      "facebook_marketplace": {
        "ready": true,
        "title": "Plain Facebook Title",
        "description": "Plain text description + contact footer",
        "category": "Home & Garden",
        "price": 1100
      },
      "daraz": {
        "title": "Daraz Title",
        "highlights_html": "...",
        "highlights_text": "...",
        "description_html": "...",
        "description_text": "...",
        "price": 1200,
        "accounts": ["Bagmati Traders"]
      },
      "pricing": {
        "daraz_price": 1200,
        "website_price": 1150,
        "fmarket_price": 1100,
        "purchase_price": 750 // ONLY included when key has "Include Purchase Price" ON
      },
      "stock": { // ONLY included when key has "Include Stock" ON
        "qty": 42,
        "in_stock": true,
        "is_shared_pool": false, // true for shared variation pools (show In Stock/Out of Stock only, not exact count)
        "source": "ledger | shared_combo | draft",
        "base_product_name": null,
        "daraz_live_stock": 98
      },
      "purchase_price_history": [ // ONLY included when key has "Include Purchase Price" ON
        { "old_price": 700, "new_price": 750, "diff_rs": 50, "diff_pct": 7.1, "source": "purchase_entry", "changed_at": "2026-12-28" }
      ]
    }
  ]
}

## Real-Time Webhooks (Configure in the Webhooks tab)
When prices, purchase cost, or products update, ERP sends an HTTP POST to your URL:
  Headers:
    X-Webhook-Event: price.updated | purchase_price.changed | product.updated | product.created
    X-Webhook-Timestamp: <ISO>
    X-Webhook-Signature: sha256=<HMAC_SHA256(raw_body, webhook_secret)>
  Body:
    { "event": "price.updated", "timestamp": "...", "data": { "product_id": "...", "website_price": 1150 } }
`
}

function ApiAndWebhooksModal({ platform, onClose }: { platform: string; onClose: () => void }) {
    const [tab, setTab] = useState<'keys' | 'webhooks'>('keys')
    const [keys, setKeys] = useState<any[]>([])
    const [name, setName] = useState('')
    const [incCost, setIncCost] = useState(false)
    const [incStock, setIncStock] = useState(true)
    const [fresh, setFresh] = useState<{ api_key: string; secret: string } | null>(null)
    const [busy, setBusy] = useState(false)
    const [err, setErr] = useState('')
    const [copied, setCopied] = useState('')

    // Webhooks state
    const [webhooks, setWebhooks] = useState<any[]>([])
    const [whName, setWhName] = useState('')
    const [whUrl, setWhUrl] = useState('')
    const [whEvents, setWhEvents] = useState<string[]>([
        'price.updated',
        'purchase_price.changed',
        'product.updated',
        'product.created',
    ])
    const [freshWh, setFreshWh] = useState<any>(null)
    const [whTestMsg, setWhTestMsg] = useState<string | null>(null)

    const origin = typeof window !== 'undefined' ? window.location.origin : ''

    const loadKeys = useCallback(() => {
        fetch(`/api/marketplace/keys?platform=${platform}`)
            .then((r) => r.json())
            .then((res) => {
                if (res.success) setKeys(res.keys)
                else setErr(res.error || 'Failed')
            })
    }, [platform])

    const loadWebhooks = useCallback(() => {
        fetch(`/api/marketplace/webhooks?platform=${platform}`)
            .then((r) => r.json())
            .then((res) => {
                if (res.success) setWebhooks(res.webhooks || [])
            })
    }, [platform])

    useEffect(() => {
        loadKeys()
        loadWebhooks()
    }, [loadKeys, loadWebhooks])

    const post = (action: string, body: any) =>
        fetch(`/api/marketplace/${action}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ platform, ...body }),
        }).then((r) => r.json())

    const createKey = async () => {
        setBusy(true)
        setErr('')
        const res = await post('key-create', {
            name,
            include_purchase_price: incCost,
            include_stock: incStock,
        })
        setBusy(false)
        if (res.success) {
            setFresh({ api_key: res.api_key, secret: res.secret })
            setName('')
            loadKeys()
        } else {
            setErr(res.error || 'Failed')
        }
    }

    const toggleKeyPerm = async (id: string, field: 'include_purchase_price' | 'include_stock', nextVal: boolean) => {
        const res = await post('key-perms', { id, [field]: nextVal })
        if (res.success) loadKeys()
        else setErr(res.error || 'Failed to update permission')
    }

    const revoke = async (id: string) => {
        if (!confirm('Revoke this key? Websites using it will stop working immediately.')) return
        const res = await post('key-revoke', { id })
        if (res.success) loadKeys()
        else setErr(res.error || 'Failed')
    }

    const createWh = async () => {
        setBusy(true)
        setErr('')
        setWhTestMsg(null)
        const res = await post('webhook-create', { name: whName, url: whUrl, events: whEvents })
        setBusy(false)
        if (res.success) {
            setFreshWh(res.webhook)
            setWhName('')
            setWhUrl('')
            loadWebhooks()
        } else {
            setErr(res.error || 'Failed to add webhook')
        }
    }

    const toggleWh = async (id: string, enabled: boolean) => {
        const res = await post('webhook-toggle', { id, enabled })
        if (res.success) setWebhooks(res.webhooks || [])
    }

    const deleteWh = async (id: string) => {
        if (!confirm('Delete this webhook?')) return
        const res = await post('webhook-delete', { id })
        if (res.success) setWebhooks(res.webhooks || [])
    }

    const runTestWh = async (id: string) => {
        setWhTestMsg('Sending test webhook...')
        const res = await post('webhook-test', { id })
        loadWebhooks()
        if (res.success && res.delivery?.ok) {
            setWhTestMsg(`✅ Webhook delivered (HTTP ${res.delivery.status})!`)
        } else {
            setWhTestMsg(`❌ Test failed: ${res.delivery?.error || res.error || 'Unknown error'}`)
        }
    }

    const copy = (label: string, text: string) => {
        navigator.clipboard.writeText(text)
        setCopied(label)
        setTimeout(() => setCopied(''), 1500)
    }

    const doc = buildApiDoc(origin, fresh?.api_key, fresh?.secret)

    return (
        <Modal title="Master Products API Keys & Real-Time Webhooks" onClose={onClose} wide>
            <div className="space-y-4">
                <div className="flex items-center gap-2 border-b pb-2">
                    <button
                        type="button"
                        onClick={() => setTab('keys')}
                        className={`px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer ${
                            tab === 'keys' ? 'bg-blue-600 text-white' : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300'
                        }`}
                    >
                        🔑 API Keys &amp; Docs ({keys.length})
                    </button>
                    <button
                        type="button"
                        onClick={() => setTab('webhooks')}
                        className={`px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer ${
                            tab === 'webhooks' ? 'bg-blue-600 text-white' : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300'
                        }`}
                    >
                        ⚡ Real-Time Webhooks ({webhooks.length})
                    </button>
                </div>

                {err && (
                    <div className="p-2.5 rounded-md bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center gap-1.5">
                        <AlertTriangle size={13} /> {err}
                    </div>
                )}

                {tab === 'keys' ? (
                    <>
                        <div className="p-3 rounded-lg border bg-slate-50/70 dark:bg-zinc-800/50 space-y-2.5">
                            <div className="flex flex-wrap gap-2">
                                <input
                                    value={name}
                                    onChange={(e) => setName(e.target.value)}
                                    placeholder="Key name (e.g. My Storefront Website, Internal Cost Sync)"
                                    className="flex-1 min-w-[200px] border rounded-md px-3 py-2 text-sm bg-white dark:bg-zinc-900 dark:border-zinc-700"
                                />
                                <button
                                    onClick={createKey}
                                    disabled={busy}
                                    className="px-4 py-2 rounded-md bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
                                >
                                    {busy ? 'Generating...' : 'Generate API Key & Secret'}
                                </button>
                            </div>
                            <div className="flex flex-wrap items-center gap-4 text-xs">
                                <label className="flex items-center gap-1.5 cursor-pointer font-medium">
                                    <input type="checkbox" checked={incStock} onChange={(e) => setIncStock(e.target.checked)} />
                                    Include Real-Time Stock Qty
                                </label>
                                <label className="flex items-center gap-1.5 cursor-pointer font-medium text-amber-800 dark:text-amber-300">
                                    <input type="checkbox" checked={incCost} onChange={(e) => setIncCost(e.target.checked)} />
                                    Include Purchase Price &amp; Cost History (keep OFF for public storefront keys!)
                                </label>
                            </div>
                        </div>

                        {fresh && (
                            <div className="border border-green-300 bg-green-50 dark:bg-green-950/30 rounded-md p-3 text-xs space-y-2">
                                <div className="font-semibold text-green-800 dark:text-green-300">
                                    Copy the secret now — it will not be shown again.
                                </div>
                                <div className="flex items-center gap-2">
                                    <span className="w-20 font-semibold">API Key</span>
                                    <code className="flex-1 break-all">{fresh.api_key}</code>
                                    <button onClick={() => copy('key', fresh.api_key)} className="px-2 py-1 border rounded cursor-pointer">
                                        {copied === 'key' ? 'Copied' : 'Copy'}
                                    </button>
                                </div>
                                <div className="flex items-center gap-2">
                                    <span className="w-20 font-semibold">Secret</span>
                                    <code className="flex-1 break-all">{fresh.secret}</code>
                                    <button onClick={() => copy('secret', fresh.secret)} className="px-2 py-1 border rounded cursor-pointer">
                                        {copied === 'secret' ? 'Copied' : 'Copy'}
                                    </button>
                                </div>
                            </div>
                        )}

                        <div>
                            <div className="text-xs font-semibold mb-1">Existing API Keys (Per-Key Permissions)</div>
                            {keys.length === 0 ? (
                                <div className="text-xs text-slate-400">No keys yet.</div>
                            ) : (
                                <table className="w-full text-xs border rounded">
                                    <thead className="bg-slate-50 dark:bg-zinc-800 text-left">
                                        <tr>
                                            <th className="p-2">Name</th>
                                            <th className="p-2">API Key</th>
                                            <th className="p-2">Stock</th>
                                            <th className="p-2">Purchase Cost</th>
                                            <th className="p-2">Last Used</th>
                                            <th className="p-2"></th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {keys.map((k) => (
                                            <tr key={k.id} className="border-t dark:border-zinc-800">
                                                <td className="p-2 font-medium">{k.name}</td>
                                                <td className="p-2 font-mono text-[11px]">{k.api_key}</td>
                                                <td className="p-2">
                                                    <input
                                                        type="checkbox"
                                                        disabled={!!k.revoked_at}
                                                        checked={k.include_stock !== false}
                                                        onChange={(e) => toggleKeyPerm(k.id, 'include_stock', e.target.checked)}
                                                        title="Allow this key to read warehouse stock qty"
                                                    />
                                                </td>
                                                <td className="p-2">
                                                    <input
                                                        type="checkbox"
                                                        disabled={!!k.revoked_at}
                                                        checked={Boolean(k.include_purchase_price)}
                                                        onChange={(e) =>
                                                            toggleKeyPerm(k.id, 'include_purchase_price', e.target.checked)
                                                        }
                                                        title="Allow this key to read private purchase price & cost change history"
                                                    />
                                                </td>
                                                <td className="p-2 text-[11px]">
                                                    {k.last_used_at ? new Date(k.last_used_at).toLocaleString() : '-'}
                                                </td>
                                                <td className="p-2">
                                                    {k.revoked_at ? (
                                                        <span className="text-red-600">Revoked</span>
                                                    ) : (
                                                        <button onClick={() => revoke(k.id)} className="text-red-600 underline cursor-pointer">
                                                            Revoke
                                                        </button>
                                                    )}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            )}
                        </div>

                        <div>
                            <div className="flex items-center justify-between mb-1">
                                <div className="text-xs font-semibold">
                                    Master Products API Document (give this to your Website / AI Developer)
                                </div>
                                <button onClick={() => copy('doc', doc)} className="px-2 py-1 border rounded text-xs cursor-pointer">
                                    {copied === 'doc' ? 'Copied' : 'Copy document'}
                                </button>
                            </div>
                            <pre className="text-[11px] bg-slate-50 dark:bg-zinc-800 border rounded-md p-3 overflow-auto max-h-72 whitespace-pre-wrap">
                                {doc}
                            </pre>
                        </div>
                    </>
                ) : (
                    <div className="space-y-4">
                        <div className="p-3 rounded-lg border bg-slate-50/70 dark:bg-zinc-800/50 space-y-2.5 text-xs">
                            <div className="font-semibold">Add Real-Time Price &amp; Product Webhook</div>
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                <input
                                    value={whName}
                                    onChange={(e) => setWhName(e.target.value)}
                                    placeholder="Name (e.g. Sajha Cart Website)"
                                    className="border rounded-md px-3 py-2 bg-white dark:bg-zinc-900 dark:border-zinc-700"
                                />
                                <input
                                    value={whUrl}
                                    onChange={(e) => setWhUrl(e.target.value)}
                                    placeholder="https://yourwebsite.com/api/webhooks/erp"
                                    className="sm:col-span-2 border rounded-md px-3 py-2 bg-white dark:bg-zinc-900 dark:border-zinc-700 font-mono"
                                />
                            </div>
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-3">
                                    {['price.updated', 'purchase_price.changed', 'product.updated', 'product.created'].map((ev) => (
                                        <label key={ev} className="flex items-center gap-1 cursor-pointer">
                                            <input
                                                type="checkbox"
                                                checked={whEvents.includes(ev)}
                                                onChange={(e) =>
                                                    setWhEvents((prev) =>
                                                        e.target.checked ? [...prev, ev] : prev.filter((x) => x !== ev)
                                                    )
                                                }
                                            />
                                            <code className="text-[11px]">{ev}</code>
                                        </label>
                                    ))}
                                </div>
                                <button
                                    type="button"
                                    disabled={busy || !whUrl.trim()}
                                    onClick={createWh}
                                    className="px-4 py-1.5 rounded-md bg-blue-600 hover:bg-blue-700 text-white font-semibold disabled:opacity-40 cursor-pointer"
                                >
                                    Add Webhook
                                </button>
                            </div>
                        </div>

                        {freshWh && (
                            <div className="border border-green-300 bg-green-50 dark:bg-green-950/30 rounded-md p-3 text-xs space-y-1">
                                <div className="font-semibold text-green-800 dark:text-green-300">
                                    Webhook created! Copy HMAC Signing Secret (X-Webhook-Signature):
                                </div>
                                <div className="flex items-center gap-2">
                                    <code className="flex-1 break-all">{freshWh.secret}</code>
                                    <button onClick={() => copy('whsec', freshWh.secret)} className="px-2 py-1 border rounded cursor-pointer">
                                        {copied === 'whsec' ? 'Copied' : 'Copy'}
                                    </button>
                                </div>
                            </div>
                        )}

                        {whTestMsg && (
                            <div className="text-xs px-3 py-2 rounded-md bg-slate-100 dark:bg-zinc-800 border">{whTestMsg}</div>
                        )}

                        {webhooks.length === 0 ? (
                            <div className="py-6 text-center text-xs text-slate-400">
                                No webhooks configured yet. Add your future website&apos;s webhook URL here to receive real-time price &amp; product updates!
                            </div>
                        ) : (
                            <div className="space-y-2">
                                {webhooks.map((w) => (
                                    <div key={w.id} className="border rounded-lg p-3 text-xs flex flex-wrap items-center justify-between gap-2">
                                        <div className="min-w-0 flex-1">
                                            <div className="font-semibold flex items-center gap-2">
                                                <span>{w.name}</span>
                                                <span className={`px-1.5 py-0.5 rounded text-[10px] ${w.enabled ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'}`}>
                                                    {w.enabled ? 'Active' : 'Paused'}
                                                </span>
                                            </div>
                                            <div className="font-mono text-[11px] text-slate-500 break-all">{w.url}</div>
                                            <div className="text-[10px] text-slate-400 mt-0.5">
                                                Events: {(w.events || []).join(', ')}
                                                {w.last_triggered_at && (
                                                    <> · Last: {new Date(w.last_triggered_at).toLocaleString()} ({w.last_error || `HTTP ${w.last_status}`})</>
                                                )}
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-1.5">
                                            <button
                                                type="button"
                                                onClick={() => runTestWh(w.id)}
                                                className="px-2.5 py-1 rounded border text-blue-600 hover:bg-blue-50 inline-flex items-center gap-1 cursor-pointer"
                                            >
                                                <Send size={11} /> Test
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => toggleWh(w.id, !w.enabled)}
                                                className="px-2.5 py-1 rounded border cursor-pointer"
                                            >
                                                {w.enabled ? 'Pause' : 'Enable'}
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => deleteWh(w.id)}
                                                className="p-1.5 rounded border text-rose-600 hover:bg-rose-50 cursor-pointer"
                                                title="Delete webhook"
                                            >
                                                <Trash2 size={12} />
                                            </button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                )}
            </div>
        </Modal>
    )
}
