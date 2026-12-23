'use client'

import React, { useMemo, useState } from 'react'
import {
    AlertTriangle,
    ArrowDownRight,
    ArrowUpRight,
    CheckCircle2,
    Eye,
    FileText,
    Flame,
    ImageOff,
    Loader2,
    Lock,
    PackageX,
    RefreshCw,
    Send,
    Sparkles,
    TrendingDown,
    TrendingUp,
    XCircle,
    Wallet,
    Clock,
    Lightbulb,
    ArrowRight,
} from 'lucide-react'
import { Chip, EmptyState, PaginationBar, PillTabs, PrimaryButton, ScoreRing, ShowMore, Thumb, fmtDateTime, fmtNum, fmtRs, timeAgo } from './ui'

export type RowResults = Record<string, { success: boolean; message: string }>

interface SubmitProps {
    search: string
    results: RowResults
    pushing: boolean
    onSubmit: (rows: any[], label: string) => Promise<void>
}

export const rowKey = (storeId: string, sku: string) => `${storeId}|${String(sku || '').toLowerCase()}`

const PAGE_STEP = 100
const th = 'p-3 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-zinc-400'
const matches = (r: any, q: string) => {
    if (!q.trim()) return true
    const s = q.trim().toLowerCase()
    return [r.product_name, r.title, r.seller_sku, r.store_name].some((v) => String(v || '').toLowerCase().includes(s))
}

function ResultChip({ res }: { res?: { success: boolean; message: string } }) {
    if (!res) return null
    return res.success ? (
        <Chip tone="green" title={res.message}>
            <CheckCircle2 size={11} /> Done
        </Chip>
    ) : (
        <span title={res.message}>
            <Chip tone="red">
                <XCircle size={11} /> Failed
            </Chip>
        </span>
    )
}

function Card({ children }: { children: React.ReactNode }) {
    return (
        <div className="bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 rounded-2xl shadow-sm overflow-hidden">
            {children}
        </div>
    )
}

function Toolbar({ left, right }: { left: React.ReactNode; right?: React.ReactNode }) {
    return (
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-slate-100 dark:border-zinc-800 bg-slate-50/60 dark:bg-zinc-900">
            <div className="flex flex-wrap items-center gap-2">{left}</div>
            <div className="flex flex-wrap items-center gap-2">{right}</div>
        </div>
    )
}

function ProductCell({ r }: { r: any }) {
    return (
        <div className="flex items-center gap-3 min-w-0">
            <Thumb src={r.image_url} />
            <div className="min-w-0">
                <div className="font-semibold text-slate-900 dark:text-zinc-100 text-[13px] line-clamp-2 max-w-[300px]" title={r.product_name || r.title}>
                    {r.product_name || r.title || '(No title)'}
                </div>
                {r.seller_sku && <div className="text-[11px] font-mono text-slate-500 truncate max-w-[300px]">{r.seller_sku}</div>}
            </div>
        </div>
    )
}

// ───────────────────────── STOCK ─────────────────────────

export function StockPanel({ findings, search, results, pushing, onSubmit }: SubmitProps & { findings: any }) {
    const [sub, setSub] = useState<'out' | 'low'>('out')
    const [selected, setSelected] = useState<Set<string>>(new Set())
    const [edits, setEdits] = useState<Record<string, string>>({})
    const [limit, setLimit] = useState(PAGE_STEP)

    const out: any[] = findings?.stock?.out || []
    const low: any[] = findings?.stock?.low || []
    const rows = useMemo(() => (sub === 'out' ? out : low).filter((r) => matches(r, search)), [sub, out, low, search])
    const shown = rows.slice(0, limit)

    const qtyFor = (r: any) => edits[rowKey(r.store_id, r.seller_sku)] ?? String(r.suggested_restock_qty ?? 50)

    const toRow = (r: any) => ({
        seller_sku: r.seller_sku,
        store_id: r.store_id,
        store: r.store_name,
        product_id: r.product_id,
        action: 'restock',
        restock_qty: Number(qtyFor(r)),
    })

    const pushSelected = async () => {
        const list = rows.filter((r) => selected.has(rowKey(r.store_id, r.seller_sku)))
        if (list.length === 0) return
        if (!window.confirm(`Push new stock quantity to Daraz for ${list.length} SKU(s) and verify read-back?`)) return
        await onSubmit(list.map(toRow), 'Daraz stock updates')
        setSelected(new Set())
    }

    return (
        <Card>
            <Toolbar
                left={
                    <PillTabs
                        value={sub}
                        onChange={(v) => {
                            setSub(v)
                            setSelected(new Set())
                            setLimit(PAGE_STEP)
                        }}
                        items={[
                            { key: 'out', label: 'Out of Stock', count: out.length },
                            { key: 'low', label: 'Low Stock', count: low.length },
                        ]}
                    />
                }
                right={
                    <PrimaryButton tone="orange" loading={pushing} disabled={selected.size === 0} onClick={pushSelected}>
                        <Send size={13} /> Push {selected.size || ''} to Daraz
                    </PrimaryButton>
                }
            />
            {rows.length === 0 ? (
                <EmptyState icon={<PackageX size={26} />} title="No stock problems here" hint="Products marked out-of-stock or low on Daraz will appear in this list." />
            ) : (
                <div className="overflow-x-auto">
                    <table className="w-full text-left">
                        <thead className="bg-slate-50 dark:bg-zinc-800/60">
                            <tr>
                                <th className={`${th} w-10`}>
                                    <input
                                        type="checkbox"
                                        checked={rows.length > 0 && rows.every((r) => selected.has(rowKey(r.store_id, r.seller_sku)))}
                                        onChange={(e) =>
                                            setSelected(e.target.checked ? new Set(rows.map((r) => rowKey(r.store_id, r.seller_sku))) : new Set())
                                        }
                                    />
                                </th>
                                <th className={th}>Product</th>
                                <th className={th}>Store</th>
                                <th className={`${th} text-center`}>Daraz Stock</th>
                                <th className={`${th} text-center`}>Sold 60d</th>
                                <th className={`${th} text-center`}>Days Left</th>
                                <th className={`${th} text-right`}>New Qty</th>
                                <th className={`${th} text-right`}>Status</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                            {shown.map((r) => {
                                const k = rowKey(r.store_id, r.seller_sku)
                                return (
                                    <tr key={k} className="hover:bg-indigo-50/30 dark:hover:bg-zinc-800/40 transition-colors">
                                        <td className="p-3">
                                            <input
                                                type="checkbox"
                                                checked={selected.has(k)}
                                                onChange={() =>
                                                    setSelected((p) => {
                                                        const n = new Set(p)
                                                        n.has(k) ? n.delete(k) : n.add(k)
                                                        return n
                                                    })
                                                }
                                            />
                                        </td>
                                        <td className="p-3">
                                            <ProductCell r={r} />
                                        </td>
                                        <td className="p-3 text-xs font-medium text-slate-700 dark:text-zinc-300">{r.store_name}</td>
                                        <td className="p-3 text-center">
                                            <Chip tone={r.stock === 0 ? 'red' : 'amber'}>{r.stock === 0 ? 'Out (0)' : `${r.stock} left`}</Chip>
                                            {r.is_final_stock_locked && (
                                                <div className="mt-1 text-[10px] text-slate-500 inline-flex items-center gap-1">
                                                    <Lock size={10} /> Stock lock
                                                </div>
                                            )}
                                        </td>
                                        <td className="p-3 text-center text-sm font-semibold tabular-nums">{fmtNum(r.sold_60d)}</td>
                                        <td className="p-3 text-center text-xs tabular-nums text-slate-600">
                                            {r.days_left === null || r.days_left === undefined ? '-' : `${r.days_left}d`}
                                        </td>
                                        <td className="p-3 text-right">
                                            <input
                                                type="number"
                                                min={0}
                                                value={qtyFor(r)}
                                                onChange={(e) => setEdits((p) => ({ ...p, [k]: e.target.value }))}
                                                className="w-20 h-8 px-2 text-right text-sm font-bold rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 tabular-nums focus:ring-2 focus:ring-indigo-300 outline-none"
                                            />
                                        </td>
                                        <td className="p-3 text-right">
                                            {results[k] ? (
                                                <ResultChip res={results[k]} />
                                            ) : (
                                                <button
                                                    type="button"
                                                    disabled={pushing}
                                                    onClick={async () => {
                                                        if (!window.confirm(`Set Daraz stock of ${r.seller_sku} to ${qtyFor(r)}?`)) return
                                                        await onSubmit([toRow(r)], 'Daraz stock update')
                                                    }}
                                                    className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-orange-700 bg-orange-50 hover:bg-orange-100 dark:bg-orange-950/40 dark:text-orange-300 disabled:opacity-40"
                                                >
                                                    Push
                                                </button>
                                            )}
                                        </td>
                                    </tr>
                                )
                            })}
                        </tbody>
                    </table>
                    <ShowMore shown={shown.length} total={rows.length} onMore={() => setLimit((l) => l + PAGE_STEP)} />
                </div>
            )}
        </Card>
    )
}

// ───────────────────────── CONTENT ─────────────────────────

const CONTENT_PAGE_SIZE = 50
const CORE_SEO_REGEX = /short title|missing title|missing description|short description|missing highlights|weak seo|highlight bullets/i

function contentPriorityRank(r: any, isDraft: boolean): number {
    // 0: Draft Saved / Preview Ready always at the VERY TOP
    if (isDraft) return 0
    // 1: Actively generating / queued background AI jobs right below drafts
    if (r.ai_job_status === 'generating' || r.ai_job_status === 'queued') return 1
    // 2: Core SEO text issues (short/missing title, missing/short description, missing highlights, weak SEO keywords)
    const issues: string[] = Array.isArray(r.issues) ? r.issues : []
    const coreSeoCount = issues.filter((i) => CORE_SEO_REGEX.test(String(i))).length
    if (coreSeoCount > 0) return 2
    // 3: Other improvements (content score to be improved, 1 img / low images, outdated 90d+, missing specs)
    return 3
}

function coreSeoIssueCount(r: any): number {
    const issues: string[] = Array.isArray(r.issues) ? r.issues : []
    return issues.filter((i) => CORE_SEO_REGEX.test(String(i))).length
}

export function ContentPanel({
    findings,
    search,
    results,
    liveMissingSpecs,
    doneIds,
    aiBgActiveCount,
    bulkPushBusy,
    bulkPushProgress,
    onStopBulkPush,
    onOpen,
    onQueueBackgroundAi,
    onBulkPush,
    onQuickPushRow,
    queueingIds,
}: {
    findings: any
    search: string
    results: RowResults
    liveMissingSpecs?: Record<string, string[]>
    doneIds?: Set<string>
    aiBgActiveCount?: number
    bulkPushBusy?: boolean
    bulkPushProgress?: { done: number; total: number }
    onStopBulkPush?: () => void
    onOpen: (row: any, autoGenerate: boolean) => void
    onQueueBackgroundAi: (listingIds: string[]) => Promise<void>
    onBulkPush: (rows: any[]) => Promise<void>
    onQuickPushRow: (row: any) => Promise<void>
    queueingIds?: Set<string>
}) {
    const [filter, setFilter] = useState<'all' | 'drafts' | 'specs' | 'images' | 'outdated' | 'weak' | 'done'>('all')
    const [page, setPage] = useState(1)
    const [selected, setSelected] = useState<Set<string>>(new Set())
    const all: any[] = findings?.content?.rows || []

    const specsFor = (r: any): string[] => {
        if (liveMissingSpecs && r.listing_id in liveMissingSpecs) return liveMissingSpecs[r.listing_id]
        if (Array.isArray(r.missing_specs) && r.missing_specs.length > 0) return r.missing_specs
        return (r.issues || [])
            .filter((i: string) => /^Missing spec:/i.test(String(i)))
            .map((i: string) => String(i).replace(/^Missing spec:\s*/i, '').trim())
            .filter(Boolean)
    }

    const isRowDone = (r: any): boolean => {
        if (doneIds?.has(r.listing_id)) return true
        if (results[r.listing_id]?.success) return true
        return Boolean(r.is_done || r.seo_status === 'pushed')
    }

    const isRowDraft = (r: any): boolean => {
        if (isRowDone(r)) return false
        return Boolean(r.has_draft || r.seo_status === 'preview_ready')
    }

    const activeItems = useMemo(() => all.filter((r) => !isRowDone(r)), [all, doneIds, results])
    const doneItems = useMemo(() => all.filter((r) => isRowDone(r)), [all, doneIds, results])

    const counts = useMemo(
        () => ({
            all: activeItems.length,
            drafts: activeItems.filter((r) => isRowDraft(r)).length,
            specs: activeItems.filter((r) => specsFor(r).length > 0).length,
            images: activeItems.filter((r) => Number(r.image_count) < 3).length,
            outdated: activeItems.filter((r) => r.is_outdated).length,
            weak: activeItems.filter((r) => coreSeoIssueCount(r) > 0).length,
            done: doneItems.length,
        }),
        [activeItems, doneItems, liveMissingSpecs, doneIds, results]
    )

    const rows = useMemo(() => {
        const source = filter === 'done' ? doneItems : activeItems
        const filtered = source.filter((r) => {
            if (!matches(r, search)) return false
            if (filter === 'drafts') return isRowDraft(r)
            if (filter === 'specs') return specsFor(r).length > 0
            if (filter === 'images') return Number(r.image_count) < 3
            if (filter === 'outdated') return r.is_outdated
            if (filter === 'weak') return coreSeoIssueCount(r) > 0
            return true
        })

        // Priority sort: Drafts -> Background AI running -> Core SEO missing (short title/desc/highlights/weak SEO) -> Other improvements
        return [...filtered].sort((a, b) => {
            const ra = contentPriorityRank(a, isRowDraft(a))
            const rb = contentPriorityRank(b, isRowDraft(b))
            if (ra !== rb) return ra - rb
            if (ra === 2) {
                const ca = coreSeoIssueCount(a)
                const cb = coreSeoIssueCount(b)
                if (ca !== cb) return cb - ca
            }
            return (b.issues?.length || 0) - (a.issues?.length || 0)
        })
    }, [activeItems, doneItems, filter, search, liveMissingSpecs, doneIds, results])

    const totalPages = Math.max(1, Math.ceil(rows.length / CONTENT_PAGE_SIZE))
    const safePage = Math.min(page, totalPages)
    const pageRows = useMemo(
        () => rows.slice((safePage - 1) * CONTENT_PAGE_SIZE, safePage * CONTENT_PAGE_SIZE),
        [rows, safePage]
    )

    const allPageSelected = pageRows.length > 0 && pageRows.every((r) => selected.has(r.listing_id))
    const selectedRows = useMemo(() => rows.filter((r) => selected.has(r.listing_id)), [rows, selected])
    const selectedDraftCount = useMemo(() => selectedRows.filter((r) => isRowDraft(r)).length, [selectedRows])

    const togglePageAll = (checked: boolean) => {
        setSelected((prev) => {
            const next = new Set(prev)
            for (const r of pageRows) {
                if (checked) next.add(r.listing_id)
                else next.delete(r.listing_id)
            }
            return next
        })
    }

    const handleBulkGenerateClick = async () => {
        if (selectedRows.length === 0) return
        const ids = selectedRows.map((r) => r.listing_id)
        await onQueueBackgroundAi(ids)
        setSelected(new Set())
    }

    const handleBulkPushClick = async () => {
        if (selectedRows.length === 0) return
        await onBulkPush(selectedRows)
        setSelected(new Set())
    }

    return (
        <Card>
            <Toolbar
                left={
                    <PillTabs
                        value={filter}
                        onChange={(v) => {
                            setFilter(v)
                            setPage(1)
                            setSelected(new Set())
                        }}
                        items={[
                            { key: 'all', label: 'All Issues', count: counts.all },
                            { key: 'drafts', label: 'Draft Saved', count: counts.drafts },
                            { key: 'weak', label: 'SEO Missing', count: counts.weak },
                            { key: 'specs', label: 'Missing Specs', count: counts.specs },
                            { key: 'images', label: 'Low Images (<3)', count: counts.images },
                            { key: 'outdated', label: 'Outdated 90d+', count: counts.outdated },
                            { key: 'done', label: 'Done', count: counts.done },
                        ]}
                    />
                }
                right={
                    <span className="text-[11px] text-slate-500">
                        Sorted: <strong>Drafts</strong> → <strong>SEO Missing</strong> → <strong>Other</strong> · Page {safePage}/{totalPages}
                    </span>
                }
            />

            {/* Background AI running banner (PC-off / tab-close safe) */}
            {(aiBgActiveCount || 0) > 0 && (
                <div className="px-4 py-2.5 bg-purple-50 dark:bg-purple-950/30 border-b border-purple-200 dark:border-purple-900 text-xs text-purple-800 dark:text-purple-200 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                        <RefreshCw size={13} className="animate-spin shrink-0 text-purple-600" />
                        <span>
                            <strong>Background AI running on server:</strong> {aiBgActiveCount} listing(s) generating — safe to close this tab or turn off your PC. Completed drafts automatically appear at the top as <strong>Draft Saved</strong>.
                        </span>
                    </div>
                </div>
            )}

            {/* Select-all header & Bulk action bar */}
            {filter !== 'done' && rows.length > 0 && (
                <div className="px-4 py-2.5 border-b border-slate-100 dark:border-zinc-800 bg-white dark:bg-zinc-900 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <label className="inline-flex items-center gap-2 cursor-pointer select-none font-semibold text-slate-700 dark:text-zinc-200">
                        <input
                            type="checkbox"
                            checked={allPageSelected}
                            onChange={(e) => togglePageAll(e.target.checked)}
                            className="w-4 h-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                        />
                        Select all on this page ({pageRows.length})
                    </label>

                    {(selected.size > 0 || bulkPushBusy) && (
                        <div className="flex flex-wrap items-center gap-2 bg-indigo-50/80 dark:bg-indigo-950/40 px-3 py-1.5 rounded-xl border border-indigo-200 dark:border-indigo-800">
                            <span className="font-bold text-indigo-700 dark:text-indigo-300">
                                {selected.size} selected
                            </span>
                            <button
                                type="button"
                                disabled={Boolean(bulkPushBusy) || selected.size === 0}
                                onClick={handleBulkGenerateClick}
                                className="h-7 px-3 rounded-lg bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-700 hover:to-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 shadow-sm"
                                title="Runs in server background (safe to close tab or turn off PC) and saves each result as Draft"
                            >
                                <Sparkles size={12} /> Bulk AI Generate
                            </button>
                            <button
                                type="button"
                                disabled={Boolean(bulkPushBusy) || selected.size === 0}
                                onClick={handleBulkPushClick}
                                className="h-7 px-3 rounded-lg bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 shadow-sm"
                                title={
                                    selectedDraftCount > 0
                                        ? `Push ${selectedDraftCount} drafted listing(s) to Daraz`
                                        : 'Run Bulk AI Generate first so listings have saved drafts to push'
                                }
                            >
                                <Send size={12} /> Bulk Push to Daraz{selectedDraftCount > 0 ? ` (${selectedDraftCount} drafts)` : ''}
                            </button>
                            {!bulkPushBusy && (
                                <button
                                    type="button"
                                    onClick={() => setSelected(new Set())}
                                    className="px-2 py-1 text-slate-600 dark:text-zinc-400 hover:underline font-medium"
                                >
                                    Clear
                                </button>
                            )}
                            {bulkPushBusy && bulkPushProgress && (
                                <div className="inline-flex items-center gap-2 text-orange-700 dark:text-orange-300 font-semibold ml-1">
                                    <Loader2 size={12} className="animate-spin" />
                                    Pushing {bulkPushProgress.done}/{bulkPushProgress.total}
                                    {onStopBulkPush && (
                                        <button type="button" onClick={onStopBulkPush} className="text-rose-600 hover:underline ml-1">
                                            Stop
                                        </button>
                                    )}
                                </div>
                            )}
                        </div>
                    )}
                </div>
            )}

            {rows.length === 0 ? (
                <EmptyState
                    icon={<Sparkles size={26} />}
                    title={filter === 'done' ? 'No completed products yet' : 'All listings look great'}
                    hint={
                        filter === 'done'
                            ? 'Products you push to Daraz move here out of your active work list.'
                            : 'Listings with missing specs, weak SEO, few images or outdated content will show up here.'
                    }
                />
            ) : (
                <>
                    <div className="divide-y divide-slate-100 dark:divide-zinc-800">
                        {pageRows.map((r) => {
                            const res = results[r.listing_id]
                            const missingSpecs = specsFor(r)
                            const nonSpecIssues = (r.issues || []).filter((iss: string) => !/^Missing spec:/i.test(String(iss)))
                            const imgTone = Number(r.image_count) <= 1 ? 'red' : Number(r.image_count) < 3 ? 'amber' : 'green'
                            const hasDraft = isRowDraft(r)
                            const isDone = isRowDone(r)
                            const isBgRunning = r.ai_job_status === 'queued' || r.ai_job_status === 'generating'
                            const isQueueing = queueingIds?.has(r.listing_id) || false

                            return (
                                <div
                                    key={r.listing_id}
                                    className={`p-4 flex flex-col lg:flex-row lg:items-center gap-3 transition-colors ${
                                        hasDraft
                                            ? 'bg-amber-50/40 dark:bg-amber-950/10 hover:bg-amber-50/70'
                                            : 'hover:bg-indigo-50/30 dark:hover:bg-zinc-800/40'
                                    }`}
                                >
                                    <div className="flex items-start lg:items-center gap-3 min-w-0 lg:w-[35%]">
                                        {!isDone && (
                                            <input
                                                type="checkbox"
                                                checked={selected.has(r.listing_id)}
                                                onChange={() =>
                                                    setSelected((prev) => {
                                                        const next = new Set(prev)
                                                        next.has(r.listing_id) ? next.delete(r.listing_id) : next.add(r.listing_id)
                                                        return next
                                                    })
                                                }
                                                className="mt-1 lg:mt-0 w-4 h-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 shrink-0"
                                            />
                                        )}
                                        <Thumb src={r.image_url} />
                                        <div className="min-w-0">
                                            <div className="font-semibold text-[13px] text-slate-900 dark:text-zinc-100 line-clamp-2">
                                                {hasDraft && r.draft_title ? r.draft_title : r.title || '(Missing title)'}
                                            </div>
                                            {hasDraft && r.draft_title && r.draft_title !== r.title && (
                                                <div className="text-[11px] text-slate-400 line-clamp-1">Live: {r.title}</div>
                                            )}
                                            <div className="text-[11px] font-mono text-slate-500 truncate">
                                                {r.seller_sku} · {r.store_name}
                                            </div>
                                        </div>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1.5 lg:flex-1">
                                        {hasDraft && (
                                            <Chip tone="amber">
                                                <FileText size={11} /> Draft Saved{r.draft_source === 'ai' ? ' (AI)' : ''}
                                            </Chip>
                                        )}
                                        {r.ai_job_status === 'queued' && (
                                            <Chip tone="blue">
                                                <Clock size={11} /> AI Queued
                                            </Chip>
                                        )}
                                        {r.ai_job_status === 'generating' && (
                                            <Chip tone="violet">
                                                <RefreshCw size={11} className="animate-spin" /> Generating AI...
                                            </Chip>
                                        )}
                                        {r.ai_job_status === 'failed' && (
                                            <Chip tone="red" title={r.ai_job_error || 'AI generation failed'}>
                                                <AlertTriangle size={11} /> AI Error
                                            </Chip>
                                        )}
                                        {missingSpecs.length > 0 && (
                                            <Chip tone="red" title={`Required Daraz specification(s) empty: ${missingSpecs.join(', ')}`}>
                                                <AlertTriangle size={11} /> Missing Spec: {missingSpecs.slice(0, 2).join(', ')}
                                                {missingSpecs.length > 2 ? ` +${missingSpecs.length - 2}` : ''}
                                            </Chip>
                                        )}
                                        <Chip tone={imgTone as any}>
                                            <ImageOff size={11} /> {r.image_count} img
                                        </Chip>
                                        <Chip tone={r.content_score === 'excellent' ? 'green' : r.content_score === 'to_be_improved' ? 'amber' : 'red'}>
                                            {String(r.content_score || '').replace(/_/g, ' ')}
                                        </Chip>
                                        {r.days_since_update !== null && r.days_since_update !== undefined && (
                                            <Chip tone={r.is_outdated ? 'orange' : 'slate'}>
                                                <Clock size={11} /> {r.days_since_update}d
                                            </Chip>
                                        )}
                                        {nonSpecIssues.slice(0, 4).map((iss: string, i: number) => (
                                            <Chip key={i} tone="slate">
                                                {iss}
                                            </Chip>
                                        ))}
                                        {nonSpecIssues.length > 4 && <Chip tone="slate">+{nonSpecIssues.length - 4}</Chip>}
                                        {isDone && (
                                            <Chip tone="green">
                                                <CheckCircle2 size={11} /> Pushed
                                            </Chip>
                                        )}
                                    </div>
                                    <div className="flex items-center gap-2 shrink-0">
                                        <ResultChip res={res} />
                                        <button
                                            type="button"
                                            onClick={() => onOpen(r, false)}
                                            className="h-8 px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 border border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-800"
                                        >
                                            <Eye size={13} /> {hasDraft ? 'Preview Draft' : 'Preview'}
                                        </button>
                                        <button
                                            type="button"
                                            disabled={isBgRunning || isQueueing || Boolean(bulkPushBusy)}
                                            onClick={() => onQueueBackgroundAi([r.listing_id])}
                                            className="h-8 px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 text-white bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-700 hover:to-indigo-700 disabled:opacity-50 shadow-sm"
                                            title="Generate SEO content in background (PC-off safe) and save as Draft"
                                        >
                                            {isBgRunning || isQueueing ? (
                                                <RefreshCw size={13} className="animate-spin" />
                                            ) : (
                                                <Sparkles size={13} />
                                            )}
                                            {isBgRunning ? 'In Queue' : isQueueing ? 'Queueing...' : 'AI Generate'}
                                        </button>
                                        <button
                                            type="button"
                                            disabled={Boolean(bulkPushBusy)}
                                            onClick={() =>
                                                hasDraft && missingSpecs.length === 0
                                                    ? onQuickPushRow(r)
                                                    : onOpen(r, false)
                                            }
                                            className="h-8 px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 text-white bg-orange-500 hover:bg-orange-600 disabled:opacity-50 shadow-sm"
                                            title={
                                                hasDraft && missingSpecs.length === 0
                                                    ? 'Push saved draft directly to Daraz'
                                                    : 'Open editor to review/fill specs and push to Daraz'
                                            }
                                        >
                                            <Send size={13} /> Push
                                        </button>
                                    </div>
                                </div>
                            )
                        })}
                    </div>
                    <PaginationBar
                        page={safePage}
                        pageSize={CONTENT_PAGE_SIZE}
                        total={rows.length}
                        onPageChange={(p) => {
                            setPage(p)
                            setSelected(new Set())
                        }}
                    />
                </>
            )}
        </Card>
    )
}

// ───────────────────────── PRICE ─────────────────────────

export function PricePanel({ findings, search, results, pushing, onSubmit }: SubmitProps & { findings: any }) {
    const [sub, setSub] = useState<'variance' | 'below' | 'competitor'>('variance')
    const [selected, setSelected] = useState<Set<string>>(new Set())
    const [edits, setEdits] = useState<Record<string, string>>({})
    const [limit, setLimit] = useState(PAGE_STEP)

    const variance: any[] = findings?.price?.variance || []
    const below: any[] = findings?.price?.below_breakeven || []
    const competitor: any[] = findings?.price?.competitor_alerts || []

    const list = sub === 'variance' ? variance : sub === 'below' ? below : competitor
    const rows = useMemo(() => list.filter((r) => matches(r, search)), [list, search])
    const shown = rows.slice(0, limit)

    const priceFor = (r: any) => edits[rowKey(r.store_id, r.seller_sku)] ?? String(r.suggested_price ?? r.regular_price ?? '')
    const toRow = (r: any) => ({
        seller_sku: r.seller_sku,
        store_id: r.store_id,
        store: r.store_name,
        product_id: r.product_id,
        slot: r.slot,
        action: 'price_update',
        approved_price: Number(priceFor(r)),
    })

    const pushSelected = async () => {
        const chosen = rows.filter((r) => selected.has(rowKey(r.store_id, r.seller_sku)))
        if (chosen.length === 0) return
        if (!window.confirm(`Push the approved selling price to Daraz for ${chosen.length} SKU(s) and verify the live price?`)) return
        await onSubmit(chosen.map(toRow), 'Daraz price updates')
        setSelected(new Set())
    }

    return (
        <Card>
            <Toolbar
                left={
                    <PillTabs
                        value={sub}
                        onChange={(v) => {
                            setSub(v)
                            setSelected(new Set())
                            setLimit(PAGE_STEP)
                        }}
                        items={[
                            { key: 'variance', label: 'Price Variance', count: variance.length },
                            { key: 'below', label: 'Below Breakeven', count: below.length },
                            { key: 'competitor', label: 'Competitor Undercut', count: competitor.length },
                        ]}
                    />
                }
                right={
                    sub !== 'competitor' && (
                        <PrimaryButton tone="orange" loading={pushing} disabled={selected.size === 0} onClick={pushSelected}>
                            <Send size={13} /> Push {selected.size || ''} price{selected.size === 1 ? '' : 's'}
                        </PrimaryButton>
                    )
                }
            />
            <div className="px-4 py-2 text-[11px] text-indigo-800 dark:text-indigo-300 bg-indigo-50/70 dark:bg-indigo-950/20 border-b border-indigo-100 dark:border-indigo-900/40">
                Regular price = Breakeven + <strong>20%</strong> net profit (rounded to Rs. 5). Alerts fire when the live Daraz price differs from it by more than the allowed %.
            </div>
            {rows.length === 0 ? (
                <EmptyState icon={<Wallet size={26} />} title="Nothing to review" hint="Prices that drift from the 20% profit rule will be listed here." />
            ) : sub === 'competitor' ? (
                <div className="overflow-x-auto">
                    <table className="w-full text-left">
                        <thead className="bg-slate-50 dark:bg-zinc-800/60">
                            <tr>
                                <th className={th}>Product</th>
                                <th className={`${th} text-right`}>Sold 60d</th>
                                <th className={`${th} text-right`}>Competitor Weekly Sold</th>
                                <th className={`${th} text-right`}>Cheapest Competitor</th>
                                <th className={`${th} text-right`}>Our Regular</th>
                                <th className={th}>Suggestion</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                            {shown.map((r) => (
                                <tr key={r.product_id} className="hover:bg-indigo-50/30 dark:hover:bg-zinc-800/40">
                                    <td className="p-3"><ProductCell r={r} /></td>
                                    <td className="p-3 text-right font-semibold tabular-nums">{fmtNum(r.sold_60)}</td>
                                    <td className="p-3 text-right tabular-nums">{fmtNum(r.weekly_competitor_sold)}</td>
                                    <td className="p-3 text-right font-semibold text-rose-600 tabular-nums">{fmtRs(r.cheapest_competitor_price)}</td>
                                    <td className="p-3 text-right tabular-nums">{fmtRs(r.regular_price)}</td>
                                    <td className="p-3 text-xs text-slate-600 dark:text-zinc-400 max-w-[260px]">{r.suggestion}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    <ShowMore shown={shown.length} total={rows.length} onMore={() => setLimit((l) => l + PAGE_STEP)} />
                </div>
            ) : (
                <div className="overflow-x-auto">
                    <table className="w-full text-left">
                        <thead className="bg-slate-50 dark:bg-zinc-800/60">
                            <tr>
                                <th className={`${th} w-10`}>
                                    <input
                                        type="checkbox"
                                        checked={rows.length > 0 && rows.every((r) => selected.has(rowKey(r.store_id, r.seller_sku)))}
                                        onChange={(e) =>
                                            setSelected(e.target.checked ? new Set(rows.map((r) => rowKey(r.store_id, r.seller_sku))) : new Set())
                                        }
                                    />
                                </th>
                                <th className={th}>Product</th>
                                <th className={th}>Store</th>
                                <th className={`${th} text-right`}>Purchase Cost</th>
                                <th className={`${th} text-right`}>Daraz Price &amp; Comm</th>
                                <th className={`${th} text-right`}>Regular (20%)</th>
                                <th className={`${th} text-center`}>Gap</th>
                                <th className={`${th} text-right`}>Breakeven</th>
                                <th className={`${th} text-right`}>Profit</th>
                                <th className={`${th} text-right`}>New Price</th>
                                <th className={`${th} text-right`}>Status</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                            {shown.map((r) => {
                                const k = rowKey(r.store_id, r.seller_sku)
                                const up = Number(r.variance_percent) > 0
                                return (
                                    <tr key={k} className="hover:bg-indigo-50/30 dark:hover:bg-zinc-800/40 transition-colors">
                                        <td className="p-3">
                                            <input
                                                type="checkbox"
                                                checked={selected.has(k)}
                                                onChange={() =>
                                                    setSelected((p) => {
                                                        const n = new Set(p)
                                                        n.has(k) ? n.delete(k) : n.add(k)
                                                        return n
                                                    })
                                                }
                                            />
                                        </td>
                                        <td className="p-3"><ProductCell r={r} /></td>
                                        <td className="p-3 text-xs font-medium">{r.store_name}</td>
                                        <td className="p-3 text-right tabular-nums">
                                            <div className="font-bold text-slate-900 dark:text-zinc-100">
                                                {Number(r.purchasing_price) > 0 ? fmtRs(r.purchasing_price) : (
                                                    <span className="text-rose-500 font-semibold text-xs">Missing</span>
                                                )}
                                            </div>
                                            <div className="text-[10px] text-slate-400">Avg Sales Cost</div>
                                        </td>
                                        <td className="p-3 text-right tabular-nums">
                                            <div className="font-bold text-slate-900 dark:text-zinc-100">{fmtRs(r.live_price)}</div>
                                            <div
                                                className="text-[10px] font-semibold text-indigo-600 dark:text-indigo-400 mt-0.5"
                                                title={`Category commission: ${r.commission_percent ?? '-'}% | Total Daraz deduction (incl. VAT, handling & fees): ${r.total_commission_percent ?? '-'}%`}
                                            >
                                                Comm: {r.commission_percent != null ? `${r.commission_percent}%` : '-'}
                                                {r.total_commission_percent != null && (
                                                    <span className="text-slate-400 font-normal"> ({r.total_commission_percent}% tot)</span>
                                                )}
                                            </div>
                                        </td>
                                        <td className="p-3 text-right tabular-nums text-slate-600 dark:text-zinc-300">
                                            {fmtRs(r.regular_price)}
                                            <div className="text-[10px] text-slate-400">{r.comparison_base === 'saved_daraz_price' ? 'Saved Daraz' : 'Regular 20%'}</div>
                                        </td>
                                        <td className="p-3 text-center">
                                            {r.variance_percent !== undefined ? (
                                                <Chip tone={up ? 'amber' : 'rose'}>
                                                    {up ? <ArrowUpRight size={11} /> : <ArrowDownRight size={11} />}
                                                    {up ? '+' : ''}
                                                    {r.variance_percent}%
                                                </Chip>
                                            ) : (
                                                <Chip tone="red">
                                                    <AlertTriangle size={11} /> Loss
                                                </Chip>
                                            )}
                                        </td>
                                        <td className="p-3 text-right text-xs font-semibold tabular-nums text-slate-700 dark:text-zinc-300">
                                            {fmtRs(r.breakeven_price)}
                                        </td>
                                        <td className="p-3 text-right tabular-nums">
                                            {r.profit_rs === null || r.profit_rs === undefined ? (
                                                '-'
                                            ) : (
                                                <span className={`font-bold ${r.profit_rs < 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                                                    {r.profit_rs >= 0 ? '+' : ''}
                                                    {fmtRs(r.profit_rs)}
                                                    <span className="block text-[10px] font-medium">({r.profit_percent}%)</span>
                                                </span>
                                            )}
                                        </td>
                                        <td className="p-3 text-right">
                                            <input
                                                type="number"
                                                value={priceFor(r)}
                                                onChange={(e) => setEdits((p) => ({ ...p, [k]: e.target.value }))}
                                                className="w-24 h-8 px-2 text-right text-sm font-bold rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 tabular-nums focus:ring-2 focus:ring-indigo-300 outline-none"
                                            />
                                        </td>
                                        <td className="p-3 text-right">
                                            {results[k] ? (
                                                <ResultChip res={results[k]} />
                                            ) : (
                                                <button
                                                    type="button"
                                                    disabled={pushing}
                                                    onClick={async () => {
                                                        if (!window.confirm(`Set Daraz price of ${r.seller_sku} to Rs. ${priceFor(r)}?`)) return
                                                        await onSubmit([toRow(r)], 'Daraz price update')
                                                    }}
                                                    className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-orange-700 bg-orange-50 hover:bg-orange-100 dark:bg-orange-950/40 dark:text-orange-300 disabled:opacity-40"
                                                >
                                                    Push
                                                </button>
                                            )}
                                        </td>
                                    </tr>
                                )
                            })}
                        </tbody>
                    </table>
                    <ShowMore shown={shown.length} total={rows.length} onMore={() => setLimit((l) => l + PAGE_STEP)} />
                </div>
            )}
        </Card>
    )
}

// ───────────────────────── DEAD STOCK ─────────────────────────

export function DeadStockPanel({ findings, search, metrics }: { findings: any; search: string; metrics: any }) {
    const [sub, setSub] = useState<'dead' | 'over' | 'reorder'>('dead')
    const [limit, setLimit] = useState(PAGE_STEP)
    const dead: any[] = findings?.dead?.dead_stock || []
    const over: any[] = findings?.dead?.overstock || []
    const reorder: any[] = findings?.dead?.reorder_risk || []
    const list = sub === 'dead' ? dead : sub === 'over' ? over : reorder
    const rows = useMemo(() => list.filter((r) => matches(r, search)), [list, search])
    const shown = rows.slice(0, limit)

    return (
        <div className="space-y-4">
            {sub === 'dead' && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="rounded-2xl p-4 bg-gradient-to-br from-rose-500 to-orange-500 text-white shadow-sm">
                        <div className="text-[11px] uppercase font-semibold opacity-80">Idle capital</div>
                        <div className="text-2xl font-extrabold mt-1">{fmtRs(metrics?.dead_stock_value)}</div>
                        <div className="text-[11px] opacity-80 mt-0.5">stock value with no sale in 30 days</div>
                    </div>
                    <div className="rounded-2xl p-4 bg-gradient-to-br from-violet-600 to-indigo-600 text-white shadow-sm">
                        <div className="text-[11px] uppercase font-semibold opacity-80">Idle units</div>
                        <div className="text-2xl font-extrabold mt-1">{fmtNum(metrics?.dead_stock_units)}</div>
                        <div className="text-[11px] opacity-80 mt-0.5">across {fmtNum(metrics?.dead_stock)} products</div>
                    </div>
                    <div className="rounded-2xl p-4 bg-gradient-to-br from-slate-700 to-slate-900 text-white shadow-sm">
                        <div className="text-[11px] uppercase font-semibold opacity-80">No sale in 60 days</div>
                        <div className="text-2xl font-extrabold mt-1">{fmtNum(metrics?.dead_stock_60)}</div>
                        <div className="text-[11px] opacity-80 mt-0.5">highest priority to clear</div>
                    </div>
                </div>
            )}
            <Card>
                <Toolbar
                    left={
                        <PillTabs
                            value={sub}
                            onChange={(v) => {
                                setSub(v)
                                setLimit(PAGE_STEP)
                            }}
                            items={[
                                { key: 'dead', label: 'Dead Stock', count: dead.length },
                                { key: 'over', label: 'Overstock', count: over.length },
                                { key: 'reorder', label: 'Reorder Risk', count: reorder.length },
                            ]}
                        />
                    }
                    right={<span className="text-[11px] text-slate-500">ERP Stock Ledger stock × Daraz sales (all accounts)</span>}
                />
                {rows.length === 0 ? (
                    <EmptyState icon={<Flame size={26} />} title="Nothing here" hint="No products match this inventory risk right now." />
                ) : (
                    <div className="overflow-x-auto">
                        <table className="w-full text-left">
                            <thead className="bg-slate-50 dark:bg-zinc-800/60">
                                <tr>
                                    <th className={`${th} w-10`}>#</th>
                                    <th className={th}>Product</th>
                                    <th className={`${th} text-right`}>Ledger Stock</th>
                                    {sub !== 'reorder' && <th className={`${th} text-right`}>Stock Value</th>}
                                    <th className={`${th} text-center`}>Sold 30 / 60 / 90d</th>
                                    {sub !== 'dead' && <th className={`${th} text-center`}>Days of Stock</th>}
                                    <th className={th}>{sub === 'dead' ? 'Status & Action' : 'Suggestion'}</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                                {shown.map((r, i) => (
                                    <tr key={r.product_id} className="hover:bg-indigo-50/30 dark:hover:bg-zinc-800/40 transition-colors">
                                        <td className="p-3 text-xs text-slate-400 tabular-nums">{i + 1}</td>
                                        <td className="p-3"><ProductCell r={r} /></td>
                                        <td className="p-3 text-right">
                                            <span className="text-lg font-extrabold tabular-nums text-slate-900 dark:text-white">{fmtNum(r.stock)}</span>
                                        </td>
                                        {sub !== 'reorder' && <td className="p-3 text-right font-semibold tabular-nums">{fmtRs(r.stock_value)}</td>}
                                        <td className="p-3 text-center">
                                            <div className="inline-flex items-center gap-1">
                                                <Chip tone={r.sold_30 === 0 ? 'red' : 'green'}>{fmtNum(r.sold_30)}</Chip>
                                                <Chip tone={r.sold_60 === 0 ? 'red' : 'slate'}>{fmtNum(r.sold_60)}</Chip>
                                                <Chip tone={r.sold_90 === 0 ? 'red' : 'slate'}>{r.sold_90 === undefined ? '-' : fmtNum(r.sold_90)}</Chip>
                                            </div>
                                        </td>
                                        {sub !== 'dead' && (
                                            <td className="p-3 text-center">
                                                <Chip tone={sub === 'over' ? 'amber' : 'red'}>{r.days_of_stock}d</Chip>
                                            </td>
                                        )}
                                        <td className="p-3 max-w-[320px]">
                                            {sub === 'dead' && (
                                                <div className="mb-1">
                                                    {r.tier === 'dead_60' ? <Chip tone="red"><Flame size={11} /> No sale 60d+</Chip> : <Chip tone="amber">No sale 30d</Chip>}
                                                </div>
                                            )}
                                            <div className="text-xs text-slate-600 dark:text-zinc-400">{r.suggestion}</div>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                        <ShowMore shown={shown.length} total={rows.length} onMore={() => setLimit((l) => l + PAGE_STEP)} />
                    </div>
                )}
            </Card>
        </div>
    )
}

// ───────────────────────── AI SUMMARY ─────────────────────────

const SEV_STYLE: Record<string, { bar: string; chip: any; label: string }> = {
    high: { bar: 'bg-rose-500', chip: 'red', label: 'High' },
    medium: { bar: 'bg-amber-400', chip: 'amber', label: 'Medium' },
    low: { bar: 'bg-sky-400', chip: 'blue', label: 'Low' },
    good: { bar: 'bg-emerald-500', chip: 'green', label: 'Good' },
}

const TAB_LABEL: Record<string, string> = {
    stock: 'Stock Analysis',
    content: 'Product Content',
    price: 'Price Variance',
    dead: 'Dead Stock',
    general: 'General',
}

const CHANGE_LABEL: Record<string, string> = {
    stock_out: 'Stock out',
    content: 'Content issues',
    variance: 'Price variance',
    below_breakeven: 'Below breakeven',
    dead_stock: 'Dead stock',
}

export function SummaryPanel({ report, onJump }: { report: any; onJump: (tab: 'stock' | 'content' | 'price' | 'dead') => void }) {
    const s = report?.ai_summary || {}
    const cmp = report?.comparison || {}
    const changes = cmp.changes || {}
    const points: any[] = s.points || []
    const suggestions: any[] = s.suggestions || []
    const differences: string[] = s.differences || []
    const jump = (t: string) => (['stock', 'content', 'price', 'dead'].includes(t) ? onJump(t as any) : undefined)
    const scoreChange = cmp.score_change as number | undefined

    return (
        <div className="space-y-5">
            {/* Hero */}
            <div className="relative overflow-hidden rounded-2xl p-6 bg-gradient-to-br from-indigo-600 via-violet-600 to-fuchsia-600 text-white shadow-lg">
                <div className="absolute -right-10 -top-10 w-48 h-48 rounded-full bg-white/10 blur-2xl" />
                <div className="absolute -left-6 -bottom-12 w-40 h-40 rounded-full bg-fuchsia-300/20 blur-2xl" />
                <div className="relative flex flex-col md:flex-row md:items-center gap-5">
                    <ScoreRing score={report?.health_score} light />
                    <div className="flex-1 min-w-0">
                        <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-white/80">
                            <Sparkles size={13} /> AI Summary · {report?.store_name}
                        </div>
                        <h2 className="text-lg md:text-xl font-bold leading-snug mt-1">{s.headline || 'Report summary'}</h2>
                        <div className="flex flex-wrap items-center gap-2 mt-3 text-[11px]">
                            <span className="px-2 py-1 rounded-full bg-white/15">Model: {report?.ai_model || '-'}</span>
                            <span className="px-2 py-1 rounded-full bg-white/15">{fmtDateTime(report?.run_at)} ({timeAgo(report?.run_at)})</span>
                            {report?.synced && <span className="px-2 py-1 rounded-full bg-white/15">Live Daraz synced</span>}
                            {report?.ai_status === 'fallback' && <span className="px-2 py-1 rounded-full bg-amber-400/90 text-amber-950 font-semibold">Rule-based fallback</span>}
                            {scoreChange !== undefined && scoreChange !== 0 && (
                                <span className={`px-2 py-1 rounded-full font-semibold ${scoreChange > 0 ? 'bg-emerald-400/90 text-emerald-950' : 'bg-rose-300/90 text-rose-950'}`}>
                                    {scoreChange > 0 ? '▲' : '▼'} {Math.abs(scoreChange)} pts vs last report
                                </span>
                            )}
                        </div>
                    </div>
                </div>
            </div>

            {/* Compare vs previous */}
            <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200/80 dark:border-zinc-800 shadow-sm p-5">
                <div className="flex items-center justify-between mb-3">
                    <h3 className="text-sm font-bold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                        <TrendingUp size={16} className="text-indigo-600" /> Compared with previous report
                    </h3>
                    {cmp.has_previous && <span className="text-[11px] text-slate-500">Previous: {fmtDateTime(cmp.previous_run_at)}</span>}
                </div>
                {cmp.has_previous ? (
                    <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                        {Object.entries(CHANGE_LABEL).map(([key, label]) => {
                            const c = changes[key] || {}
                            const delta = (cmp.deltas || {})[key === 'content' ? 'content_issues' : key === 'variance' ? 'price_variance' : key] ?? 0
                            const better = delta < 0
                            return (
                                <div key={key} className="rounded-xl border border-slate-200 dark:border-zinc-800 p-3 bg-slate-50/60 dark:bg-zinc-800/40">
                                    <div className="text-[11px] font-semibold text-slate-500">{label}</div>
                                    <div className={`text-xl font-extrabold flex items-center gap-1 ${delta === 0 ? 'text-slate-700 dark:text-zinc-200' : better ? 'text-emerald-600' : 'text-rose-600'}`}>
                                        {delta === 0 ? '=' : better ? <TrendingDown size={16} /> : <TrendingUp size={16} />}
                                        {delta > 0 ? '+' : ''}
                                        {delta}
                                    </div>
                                    <div className="text-[11px] text-slate-500 mt-1">
                                        <span className="text-emerald-600 font-semibold">{c.resolved_count || 0} fixed</span> ·{' '}
                                        <span className="text-rose-600 font-semibold">{c.new_count || 0} new</span>
                                    </div>
                                </div>
                            )
                        })}
                    </div>
                ) : (
                    <p className="text-xs text-slate-500">This is the first saved report for this account. Run AI Analysis again later to see what improved.</p>
                )}
                {differences.length > 0 && (
                    <ul className="mt-4 space-y-1.5">
                        {differences.map((d, i) => (
                            <li key={i} className="text-xs text-slate-700 dark:text-zinc-300 flex gap-2">
                                <ArrowRight size={13} className="text-indigo-500 shrink-0 mt-0.5" /> {d}
                            </li>
                        ))}
                    </ul>
                )}
            </div>

            <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
                {/* Key findings */}
                <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200/80 dark:border-zinc-800 shadow-sm p-5">
                    <h3 className="text-sm font-bold text-slate-900 dark:text-zinc-100 flex items-center gap-2 mb-3">
                        <AlertTriangle size={16} className="text-amber-500" /> Key findings
                    </h3>
                    <div className="space-y-2.5">
                        {points.map((p, i) => {
                            const st = SEV_STYLE[p.severity] || SEV_STYLE.medium
                            return (
                                <button
                                    key={i}
                                    type="button"
                                    onClick={() => jump(p.tab)}
                                    className="w-full text-left flex gap-3 rounded-xl border border-slate-200 dark:border-zinc-800 p-3 hover:border-indigo-300 hover:bg-indigo-50/40 dark:hover:bg-zinc-800/50 transition-colors"
                                >
                                    <span className={`w-1.5 rounded-full shrink-0 ${st.bar}`} />
                                    <span className="min-w-0 flex-1">
                                        <span className="flex items-center gap-2 flex-wrap">
                                            <span className="text-[13px] font-semibold text-slate-900 dark:text-zinc-100">{p.title}</span>
                                            <Chip tone={st.chip}>{st.label}</Chip>
                                            <Chip tone="slate">{TAB_LABEL[p.tab] || p.tab}</Chip>
                                        </span>
                                        <span className="block text-xs text-slate-600 dark:text-zinc-400 mt-1">{p.detail}</span>
                                    </span>
                                </button>
                            )
                        })}
                        {points.length === 0 && <p className="text-xs text-slate-500">No findings.</p>}
                    </div>
                </div>

                {/* Suggestions */}
                <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-slate-200/80 dark:border-zinc-800 shadow-sm p-5">
                    <h3 className="text-sm font-bold text-slate-900 dark:text-zinc-100 flex items-center gap-2 mb-3">
                        <Lightbulb size={16} className="text-yellow-500" /> Suggested actions
                    </h3>
                    <ol className="space-y-2.5">
                        {suggestions.map((sg, i) => {
                            const st = SEV_STYLE[sg.priority] || SEV_STYLE.medium
                            return (
                                <li key={i} className="flex gap-3 rounded-xl bg-slate-50 dark:bg-zinc-800/50 p-3">
                                    <span className="w-6 h-6 rounded-full bg-indigo-600 text-white text-[11px] font-bold flex items-center justify-center shrink-0">{i + 1}</span>
                                    <div className="min-w-0 flex-1">
                                        <div className="text-[13px] text-slate-800 dark:text-zinc-100">{sg.action}</div>
                                        <div className="flex items-center gap-2 mt-1.5">
                                            <Chip tone={st.chip}>{st.label} priority</Chip>
                                            {['stock', 'content', 'price', 'dead'].includes(sg.tab) && (
                                                <button type="button" onClick={() => jump(sg.tab)} className="text-[11px] font-semibold text-indigo-600 hover:underline">
                                                    Open {TAB_LABEL[sg.tab]} →
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                </li>
                            )
                        })}
                        {suggestions.length === 0 && <p className="text-xs text-slate-500">No suggestions.</p>}
                    </ol>
                </div>
            </div>
        </div>
    )
}
