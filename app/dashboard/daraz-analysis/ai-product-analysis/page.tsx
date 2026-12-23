'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import {
    AlertTriangle,
    BrainCircuit,
    Calendar,
    CheckCircle2,
    ChevronDown,
    History,
    Loader2,
    PackageX,
    RefreshCw,
    Search,
    Send,
    Settings,
    Skull,
    Sparkles,
    Store,
    Wallet,
    FileText,
    X,
    ArrowLeft,
} from 'lucide-react'
import { ContentPanel, DeadStockPanel, PricePanel, RowResults, StockPanel, SummaryPanel, rowKey } from './panels'
import { Chip, EmptyState, ScoreRing, fmtDateTime, timeAgo } from './ui'

type TabKey = 'stock' | 'content' | 'price' | 'dead' | 'summary'

const RUN_STEPS = [
    'Syncing live Daraz prices & stock...',
    'Reading Average Sales Price & Stock Ledger...',
    'Checking content, pricing and dead stock...',
    'Comparing with the previous report...',
    'AI is writing the summary...',
    'Saving the report...',
]

const bulletsToLines = (raw: string) =>
    String(raw || '')
        .replace(/<li[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .split(/\r?\n/)
        .map((l) => l.replace(/^[•\-*\s]+/, '').trim())
        .filter(Boolean)
        .join('\n')

export default function AiProductAnalysisPage() {
    const [stores, setStores] = useState<Array<{ id: string; name: string }>>([])
    const [storeKey, setStoreKey] = useState<string>('')
    const [settings, setSettings] = useState<any>(null)
    const [models, setModels] = useState<Array<{ value: string; label: string }>>([])
    const [report, setReport] = useState<any>(null)
    const [history, setHistory] = useState<any[]>([])
    const [loading, setLoading] = useState(true)
    const [running, setRunning] = useState(false)
    const [runStep, setRunStep] = useState(0)
    const [error, setError] = useState<string | null>(null)
    const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
    const [tab, setTab] = useState<TabKey>('summary')
    const [search, setSearch] = useState('')
    const [results, setResults] = useState<RowResults>({})
    const [pushing, setPushing] = useState(false)
    const [historyOpen, setHistoryOpen] = useState(false)
    const [settingsOpen, setSettingsOpen] = useState(false)
    const [draftSettings, setDraftSettings] = useState<any>(null)
    const [savingSettings, setSavingSettings] = useState(false)

    // Content preview modal
    const [cRow, setCRow] = useState<any>(null)
    const [cDetail, setCDetail] = useState<any>(null)
    const [cLoading, setCLoading] = useState(false)
    const [cGenerating, setCGenerating] = useState(false)
    const [cPushing, setCPushing] = useState(false)
    const [cError, setCError] = useState<string | null>(null)
    const [cTitle, setCTitle] = useState('')
    const [cDesc, setCDesc] = useState('')
    const [cHl, setCHl] = useState('')
    const [cMissingSpecs, setCMissingSpecs] = useState<Array<{ name: string; label: string; input_type: string; options: string[] }>>([])
    const [cSpecValues, setCSpecValues] = useState<Record<string, string>>({})
    const [liveMissingSpecs, setLiveMissingSpecs] = useState<Record<string, string[]>>({})
    const [cView, setCView] = useState<'edit' | 'preview'>('edit')
    const [cSource, setCSource] = useState<string>('')
    const [aiBgActiveCount, setAiBgActiveCount] = useState<number>(0)
    const [queueingIds, setQueueingIds] = useState<Set<string>>(new Set())
    const [doneIds, setDoneIds] = useState<Set<string>>(new Set())
    const [bulkPushBusy, setBulkPushBusy] = useState<boolean>(false)
    const [bulkPushProgress, setBulkPushProgress] = useState<{ done: number; total: number }>({ done: 0, total: 0 })
    const bulkCancelRef = useRef<boolean>(false)

    const stepTimer = useRef<any>(null)
    const todayStr = useMemo(() => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kathmandu' }), [])
    const todayLabel = useMemo(
        () =>
            new Date().toLocaleDateString('en-US', {
                weekday: 'long',
                year: 'numeric',
                month: 'long',
                day: 'numeric',
                timeZone: 'Asia/Kathmandu',
            }),
        []
    )

    const loadData = useCallback(async (store?: string, reportId?: string, opts?: { silent?: boolean }) => {
        if (!opts?.silent) {
            setLoading(true)
            setError(null)
        }
        try {
            const params = new URLSearchParams()
            if (store) params.set('store', store)
            if (reportId) params.set('reportId', reportId)
            const res = await fetch(`/api/daraz/ai-analysis?${params.toString()}`, { cache: 'no-store' })
            const json = await res.json()
            if (!res.ok || !json.success) throw new Error(json.error || 'Failed to load')
            const d = json.data
            setStores(d.stores || [])
            setSettings(d.settings)
            setModels(d.models || [])
            setReport(d.report || null)
            setAiBgActiveCount(Number(d.ai_bg_active_count || 0))
            setHistory(d.history || [])
            setStoreKey(d.store_key)
            if (!opts?.silent) {
                setResults({})
                setDoneIds(new Set())
            }
        } catch (e: any) {
            if (!opts?.silent) setError(e?.message || 'Failed to load')
        } finally {
            if (!opts?.silent) setLoading(false)
        }
    }, [])

    useEffect(() => {
        loadData()
    }, [loadData])

    // Poll every 6s silently while server-side background AI jobs are running
    useEffect(() => {
        if (aiBgActiveCount <= 0 || running) return
        const timer = setInterval(() => {
            loadData(storeKey || undefined, report?.id || undefined, { silent: true })
        }, 6000)
        return () => clearInterval(timer)
    }, [aiBgActiveCount, running, storeKey, report?.id, loadData])

    useEffect(() => () => clearInterval(stepTimer.current), [])

    const runAnalysis = async () => {
        if (running) return
        setRunning(true)
        setRunStep(0)
        setBanner(null)
        setError(null)
        stepTimer.current = setInterval(() => setRunStep((s) => Math.min(s + 1, RUN_STEPS.length - 1)), 12000)
        try {
            const res = await fetch('/api/daraz/ai-analysis', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'run', store: storeKey || 'all' }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) throw new Error(json.error || 'AI analysis failed')
            setReport(json.data.report)
            setAiBgActiveCount(Number(json.data.ai_bg_active_count || 0))
            setHistory(json.data.history || [])
            setResults({})
            setDoneIds(new Set())
            setTab('summary')
            const warn: string[] = json.data.sync_warnings || []
            setBanner(
                warn.length
                    ? { type: 'error', text: `Analysis saved, but: ${warn.join(' | ')}` }
                    : { type: 'success', text: 'AI analysis finished and the report was saved.' }
            )
        } catch (e: any) {
            setBanner({ type: 'error', text: e?.message || 'AI analysis failed' })
        } finally {
            clearInterval(stepTimer.current)
            setRunning(false)
        }
    }

    const submitRows = useCallback(
        async (rows: any[], label: string): Promise<{ ok: boolean; error?: string }> => {
            setPushing(true)
            try {
                const res = await fetch('/api/daraz/daily-analysis/submit', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ reportId: `${todayStr}_ai_${storeKey || 'all'}`, rows }),
                })
                const json = await res.json()
                if (!res.ok || !json.success) throw new Error(json.error || 'Submission failed')
                const list: any[] = json.data?.results || []
                const next: RowResults = {}
                const errors: string[] = []
                rows.forEach((r, i) => {
                    const item = list[i] || {}
                    const key = r.listing_id || rowKey(r.store_id, r.seller_sku)
                    next[key] = {
                        success: Boolean(item.success),
                        message: item.success ? item.verification_note || 'Applied on Daraz' : item.error || 'Failed',
                    }
                    if (!item.success) errors.push(`${r.seller_sku}: ${item.error || 'Failed'}`)
                })
                setResults((p) => ({ ...p, ...next }))
                setBanner({
                    type: errors.length ? 'error' : 'success',
                    text: errors.length
                        ? `${label}: ${rows.length - errors.length} succeeded, ${errors.length} failed - ${errors.slice(0, 2).join(' | ')}`
                        : `${label}: ${rows.length} succeeded.`,
                })
                return { ok: errors.length === 0, error: errors[0] }
            } catch (e: any) {
                setBanner({ type: 'error', text: e?.message || 'Submission failed' })
                return { ok: false, error: e?.message || 'Submission failed' }
            } finally {
                setPushing(false)
            }
        },
        [storeKey, todayStr]
    )

    const onSubmit = useCallback(async (rows: any[], label: string) => {
        await submitRows(rows, label)
    }, [submitRows])

    // ── Content modal ──
    const openContent = async (row: any, autoGenerate: boolean) => {
        setCRow(row)
        setCDetail(null)
        setCError(null)
        setCView('edit')
        setCSource('')
        setCMissingSpecs([])
        setCSpecValues({})
        setCLoading(true)
        try {
            const res = await fetch(`/api/daraz/ai-analysis?listing=${encodeURIComponent(row.listing_id)}`, { cache: 'no-store' })
            const json = await res.json()
            if (!res.ok || !json.success) throw new Error(json.error || 'Failed to load listing')
            const l = json.listing
            setCDetail(l)
            const t = l.preview_title || (l.has_draft ? l.draft_title : '') || l.title
            const d = l.preview_description || (l.has_draft ? l.draft_description : '') || l.description
            const h = l.preview_highlights || (l.has_draft ? l.draft_highlights : '') || l.highlights
            setCTitle(t || '')
            setCDesc(d || '')
            setCHl(bulletsToLines(h || ''))
            setCSource(l.preview_title ? 'Muse preview' : l.has_draft ? 'Saved draft' : 'Current Daraz content')
            const missingSpecs = Array.isArray(l.missing_required_specs) ? l.missing_required_specs : []
            setCMissingSpecs(missingSpecs)
            const seedSpecs: Record<string, string> = {}
            for (const s of missingSpecs) {
                seedSpecs[s.name] = s.name.toLowerCase() === 'brand' ? 'No Brand' : ''
            }
            setCSpecValues(seedSpecs)
            // Reflect newly checked missing specs right on the Content list row
            setLiveMissingSpecs((prev) => ({
                ...prev,
                [row.listing_id]: missingSpecs.map((s: any) => s.label),
            }))
            if (autoGenerate) await generateContent(row)
        } catch (e: any) {
            setCError(e?.message || 'Failed to load listing')
        } finally {
            setCLoading(false)
        }
    }

    const generateContent = async (row: any) => {
        setCGenerating(true)
        setCError(null)
        try {
            const res = await fetch('/api/daraz/listings/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: [row.listing_id], save: true }),
            })
            const json = await res.json()
            if (!res.ok || json.success === false) throw new Error(json.error || 'AI generation failed')
            const out = (json.results || json.data?.results || [])[0]
            if (!out) throw new Error('AI returned no content')
            setCTitle(out.title || '')
            setCDesc(out.description || '')
            setCHl(bulletsToLines(out.highlights || ''))
            setCSource('AI generated (saved as draft)')
            // Refresh report silently so Draft Saved moves this item to the top of Product Content
            loadData(storeKey || undefined, report?.id || undefined, { silent: true })
        } catch (e: any) {
            setCError(e?.message || 'AI generation failed')
        } finally {
            setCGenerating(false)
        }
    }

    // Server-side background AI generation (PC-off & tab-close safe, saves every result as Draft)
    const queueBackgroundAi = useCallback(
        async (listingIds: string[]) => {
            if (!listingIds.length) return
            setQueueingIds((prev) => {
                const next = new Set(prev)
                listingIds.forEach((id) => next.add(id))
                return next
            })
            setBanner(null)
            try {
                const res = await fetch('/api/daraz/listings/generate', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ids: listingIds, background: true }),
                })
                const json = await res.json()
                if (!res.ok || json.success === false) throw new Error(json.error || 'Failed to queue background AI')
                const queuedCount = json.queuedCount || json.data?.queuedCount || listingIds.length
                setBanner({
                    type: 'success',
                    text: `Queued background AI generation for ${queuedCount} listing(s). Safe to close this tab or turn off your PC — completed drafts will appear at the top as "Draft Saved".`,
                })
                setAiBgActiveCount((c) => Math.max(c, queuedCount))
                await loadData(storeKey || undefined, report?.id || undefined, { silent: true })
            } catch (e: any) {
                setBanner({ type: 'error', text: e?.message || 'Failed to queue background AI generation' })
            } finally {
                setQueueingIds((prev) => {
                    const next = new Set(prev)
                    listingIds.forEach((id) => next.delete(id))
                    return next
                })
            }
        },
        [storeKey, report?.id, loadData]
    )

    // Quick push a single drafted row directly to Daraz
    const quickPushRow = useCallback(
        async (row: any) => {
            if (!window.confirm(`Push saved draft (Title, Description & Highlights) to Daraz for ${row.seller_sku} (${row.store_name})?`)) {
                return
            }
            const out = await submitRows(
                [
                    {
                        seller_sku: row.seller_sku,
                        store_id: row.store_id,
                        store: row.store_name,
                        product_id: row.product_id,
                        listing_id: row.listing_id,
                        action: 'seo_approve_push',
                    },
                ],
                'Push draft to Daraz'
            )
            if (out.ok) {
                setDoneIds((prev) => new Set(prev).add(row.listing_id))
                loadData(storeKey || undefined, report?.id || undefined, { silent: true })
            }
        },
        [submitRows, storeKey, report?.id, loadData]
    )

    // Bulk push drafted selected listings to Daraz with live progress & stop button
    const bulkPushContent = useCallback(
        async (rows: any[]) => {
            const drafted = rows.filter((r) => Boolean(r.has_draft || r.seo_status === 'preview_ready'))
            const skipped = rows.length - drafted.length
            if (drafted.length === 0) {
                setBanner({
                    type: 'error',
                    text: 'None of the selected listings has a saved draft yet. Click "Bulk AI Generate" first, wait for "Draft Saved", then Bulk Push.',
                })
                return
            }
            const confirmMsg =
                `Push ${drafted.length} drafted listing(s) (Title, Description & Highlights) live to Daraz?` +
                (skipped > 0 ? `\n${skipped} selected listing(s) without a draft will be skipped.` : '')
            if (!window.confirm(confirmMsg)) return

            bulkCancelRef.current = false
            setBulkPushBusy(true)
            setBulkPushProgress({ done: 0, total: drafted.length })
            setBanner(null)

            let succeeded = 0
            let failed = 0
            const errors: string[] = []

            for (let i = 0; i < drafted.length; i++) {
                if (bulkCancelRef.current) break
                const r = drafted[i]
                try {
                    const res = await fetch('/api/daraz/daily-analysis/submit', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            reportId: `${todayStr}_ai_${storeKey || 'all'}`,
                            rows: [
                                {
                                    seller_sku: r.seller_sku,
                                    store_id: r.store_id,
                                    store: r.store_name,
                                    product_id: r.product_id,
                                    listing_id: r.listing_id,
                                    action: 'seo_approve_push',
                                },
                            ],
                        }),
                    })
                    const json = await res.json()
                    const item = json?.data?.results?.[0]
                    if (res.ok && json.success && item?.success) {
                        succeeded++
                        setDoneIds((prev) => new Set(prev).add(r.listing_id))
                        setResults((prev) => ({
                            ...prev,
                            [r.listing_id]: { success: true, message: item.verification_note || 'Pushed to Daraz' },
                        }))
                    } else {
                        failed++
                        const errMsg = item?.error || json?.error || 'Push failed'
                        errors.push(`${r.seller_sku}: ${errMsg}`)
                        setResults((prev) => ({
                            ...prev,
                            [r.listing_id]: { success: false, message: errMsg },
                        }))
                    }
                } catch (err: any) {
                    failed++
                    const errMsg = err?.message || 'Push failed'
                    errors.push(`${r.seller_sku}: ${errMsg}`)
                    setResults((prev) => ({
                        ...prev,
                        [r.listing_id]: { success: false, message: errMsg },
                    }))
                }
                setBulkPushProgress({ done: i + 1, total: drafted.length })
                if (i < drafted.length - 1) await new Promise((resolve) => setTimeout(resolve, 400))
            }

            setBulkPushBusy(false)
            setBanner({
                type: failed === 0 ? 'success' : 'error',
                text:
                    errors.length > 0
                        ? `Bulk Push: ${succeeded} succeeded, ${failed} failed — ${errors.slice(0, 2).join(' | ')}`
                        : `Bulk Push complete: ${succeeded} listing(s) pushed to Daraz and moved to Done.`,
            })
            await loadData(storeKey || undefined, report?.id || undefined, { silent: true })
        },
        [todayStr, storeKey, report?.id, loadData]
    )

    const pushContent = async () => {
        if (!cRow) return
        setCError(null)
        const title = cTitle.trim()
        if (!title) return setCError('Title is required.')
        if (title.length > 255) return setCError('Title cannot exceed 255 characters.')
        if (!cDesc.trim()) return setCError('Description is required.')

        // Validate any required Daraz specifications that were detected as empty
        const unfilledSpecs = cMissingSpecs.filter((s) => !(cSpecValues[s.name] || '').trim())
        if (unfilledSpecs.length > 0) {
            return setCError(
                `Please fill required Daraz specification(s) before pushing: ${unfilledSpecs.map((s) => s.label).join(', ')}`
            )
        }

        const filledAttributes: Record<string, string> = {}
        for (const s of cMissingSpecs) {
            const v = (cSpecValues[s.name] || '').trim()
            if (v) filledAttributes[s.name] = v
        }

        if (
            !window.confirm(
                `Push Title, Description, Highlights${Object.keys(filledAttributes).length > 0 ? ` & ${Object.keys(filledAttributes).length} required specification(s)` : ''} live to Daraz for ${cRow.seller_sku} (${cRow.store_name})?`
            )
        )
            return
        setCPushing(true)
        try {
            const out = await submitRows(
                [
                    {
                        seller_sku: cRow.seller_sku,
                        store_id: cRow.store_id,
                        store: cRow.store_name,
                        product_id: cRow.product_id,
                        listing_id: cRow.listing_id,
                        action: 'seo_approve_push',
                        title,
                        description: cDesc.trim(),
                        highlights: cHl.trim(),
                        attributes: Object.keys(filledAttributes).length > 0 ? filledAttributes : undefined,
                    },
                ],
                'Push to Daraz (content)'
            )
            if (out.ok) {
                setLiveMissingSpecs((prev) => ({ ...prev, [cRow.listing_id]: [] }))
                setDoneIds((prev) => new Set(prev).add(cRow.listing_id))
                setCRow(null)
                loadData(storeKey || undefined, report?.id || undefined, { silent: true })
            } else {
                setCError(out.error || 'Push to Daraz failed')
            }
        } finally {
            setCPushing(false)
        }
    }

    const saveSettings = async () => {
        if (!draftSettings) return
        setSavingSettings(true)
        try {
            const res = await fetch('/api/daraz/ai-analysis', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'save_settings', settings: draftSettings }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) throw new Error(json.error || 'Failed to save')
            setSettings(json.settings)
            setSettingsOpen(false)
            setBanner({ type: 'success', text: 'AI analysis settings saved.' })
        } catch (e: any) {
            setBanner({ type: 'error', text: e?.message || 'Failed to save settings' })
        } finally {
            setSavingSettings(false)
        }
    }

    const m = report?.metrics || {}
    const findings = report?.findings
    const viewingPast = Boolean(report && history[0] && history[0].id !== report.id)
    const contentRowsAll: any[] = findings?.content?.rows || []
    const activeContentCount = contentRowsAll.filter(
        (r) => !doneIds.has(r.listing_id) && !results[r.listing_id]?.success && !r.is_done && r.seo_status !== 'pushed'
    ).length
    const draftContentCount = contentRowsAll.filter(
        (r) =>
            !doneIds.has(r.listing_id) &&
            !results[r.listing_id]?.success &&
            !r.is_done &&
            r.seo_status !== 'pushed' &&
            Boolean(r.has_draft || r.seo_status === 'preview_ready')
    ).length

    const tabs: Array<{ key: TabKey; label: string; icon: React.ReactNode; count: React.ReactNode; grad: string }> = [
        { key: 'stock', label: 'Stock Analysis', icon: <PackageX size={16} />, count: (m.stock_out || 0) + (m.low_stock || 0), grad: 'from-rose-500 to-orange-500' },
        { key: 'content', label: 'Product Content', icon: <FileText size={16} />, count: report ? activeContentCount : 0, grad: 'from-sky-500 to-indigo-500' },
        { key: 'price', label: 'Price Variance', icon: <Wallet size={16} />, count: (m.price_variance || 0) + (m.below_breakeven || 0), grad: 'from-amber-500 to-orange-500' },
        { key: 'dead', label: 'Dead Stock', icon: <Skull size={16} />, count: m.dead_stock || 0, grad: 'from-slate-600 to-slate-800' },
        { key: 'summary', label: 'AI Summary', icon: <BrainCircuit size={16} />, count: report ? `${report.health_score ?? '-'}` : '-', grad: 'from-violet-600 to-fuchsia-600' },
    ]

    return (
        <div className="min-h-full bg-gradient-to-b from-slate-50 to-indigo-50/40 dark:from-zinc-950 dark:to-zinc-950 pb-10">
            <div className="max-w-[1500px] mx-auto px-4 md:px-6 pt-4 space-y-5">
                {/* ── Header ── */}
                <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-slate-900 via-indigo-950 to-violet-900 text-white shadow-xl">
                    <div className="absolute -right-16 -top-20 w-72 h-72 rounded-full bg-violet-500/30 blur-3xl" />
                    <div className="absolute left-1/3 -bottom-24 w-72 h-72 rounded-full bg-indigo-500/20 blur-3xl" />
                    <div className="relative p-5 md:p-6 flex flex-col lg:flex-row lg:items-center gap-5">
                        <div className="flex-1 min-w-0">
                            <Link href="/dashboard/daraz-analysis" className="inline-flex items-center gap-1 text-[11px] text-white/60 hover:text-white mb-2">
                                <ArrowLeft size={12} /> Daraz Analysis
                            </Link>
                            <div className="flex items-center gap-3">
                                <div className="w-11 h-11 rounded-2xl bg-white/10 backdrop-blur flex items-center justify-center ring-1 ring-white/20">
                                    <BrainCircuit size={22} />
                                </div>
                                <div>
                                    <h1 className="text-xl md:text-2xl font-extrabold tracking-tight">AI Product Analysis</h1>
                                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-white/70 mt-0.5">
                                        <span className="inline-flex items-center gap-1"><Calendar size={12} /> {todayLabel}</span>
                                        {report && (
                                            <span className="inline-flex items-center gap-1">
                                                <History size={12} /> Last run {timeAgo(report.run_at)}
                                            </span>
                                        )}
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2.5">
                            <div className="relative">
                                <Store size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-white/60" />
                                <select
                                    value={storeKey}
                                    disabled={running || loading}
                                    onChange={(e) => {
                                        setStoreKey(e.target.value)
                                        loadData(e.target.value)
                                    }}
                                    className="h-10 pl-8 pr-8 rounded-xl bg-white/10 hover:bg-white/15 ring-1 ring-white/20 text-sm font-semibold text-white outline-none appearance-none cursor-pointer"
                                >
                                    <option className="text-slate-900" value="all">All Seller Accounts</option>
                                    {stores.map((s) => (
                                        <option className="text-slate-900" key={s.id} value={s.id}>
                                            {s.name}
                                        </option>
                                    ))}
                                </select>
                                <ChevronDown size={14} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-white/60 pointer-events-none" />
                            </div>

                            <div className="relative">
                                <button
                                    type="button"
                                    onClick={() => setHistoryOpen((o) => !o)}
                                    className="h-10 px-3.5 rounded-xl bg-white/10 hover:bg-white/15 ring-1 ring-white/20 text-sm font-semibold inline-flex items-center gap-2"
                                >
                                    <History size={15} /> History
                                    <span className="px-1.5 rounded-full bg-white/20 text-[10px] tabular-nums">{history.length}</span>
                                </button>
                                {historyOpen && (
                                    <div className="absolute right-0 mt-2 w-80 max-h-96 overflow-y-auto rounded-2xl bg-white dark:bg-zinc-900 text-slate-900 dark:text-zinc-100 shadow-2xl ring-1 ring-slate-200 dark:ring-zinc-700 z-30">
                                        <div className="px-4 py-2.5 text-[11px] font-bold uppercase tracking-wide text-slate-500 border-b border-slate-100 dark:border-zinc-800">
                                            Saved reports
                                        </div>
                                        {history.length === 0 && <div className="p-4 text-xs text-slate-500">No reports yet.</div>}
                                        {history.map((h, i) => (
                                            <button
                                                key={h.id}
                                                type="button"
                                                onClick={() => {
                                                    setHistoryOpen(false)
                                                    loadData(storeKey, h.id)
                                                }}
                                                className={`w-full text-left px-4 py-2.5 flex items-center gap-3 hover:bg-indigo-50 dark:hover:bg-zinc-800 ${report?.id === h.id ? 'bg-indigo-50/70 dark:bg-zinc-800' : ''}`}
                                            >
                                                <span className="w-9 h-9 rounded-full bg-gradient-to-br from-indigo-500 to-violet-600 text-white text-xs font-bold flex items-center justify-center shrink-0">
                                                    {h.health_score ?? '-'}
                                                </span>
                                                <span className="min-w-0">
                                                    <span className="block text-xs font-semibold">{fmtDateTime(h.run_at)} {i === 0 && <span className="text-emerald-600">(latest)</span>}</span>
                                                    <span className="block text-[11px] text-slate-500 truncate">
                                                        {h.created_by || 'ERP'} · {h.ai_model || 'rule-based'}
                                                    </span>
                                                </span>
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </div>

                            <button
                                type="button"
                                title="AI model & analysis settings"
                                onClick={() => {
                                    setDraftSettings({ ...(settings || {}) })
                                    setSettingsOpen(true)
                                }}
                                className="h-10 w-10 rounded-xl bg-white/10 hover:bg-white/15 ring-1 ring-white/20 inline-flex items-center justify-center"
                            >
                                <Settings size={17} />
                            </button>

                            <button
                                type="button"
                                onClick={runAnalysis}
                                disabled={running || loading}
                                className="h-10 px-5 rounded-xl bg-gradient-to-r from-fuchsia-500 to-orange-400 hover:from-fuchsia-400 hover:to-orange-300 text-white text-sm font-bold inline-flex items-center gap-2 shadow-lg shadow-fuchsia-900/40 disabled:opacity-60 transition-all"
                            >
                                {running ? <Loader2 size={16} className="animate-spin" /> : <Sparkles size={16} />}
                                {running ? 'Analyzing...' : 'AI Analysis'}
                            </button>
                        </div>
                    </div>

                    {running && (
                        <div className="relative px-5 md:px-6 pb-5">
                            <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
                                <div
                                    className="h-full rounded-full bg-gradient-to-r from-fuchsia-400 to-orange-300 transition-all duration-1000"
                                    style={{ width: `${((runStep + 1) / RUN_STEPS.length) * 100}%` }}
                                />
                            </div>
                            <div className="text-xs text-white/80 mt-2 flex items-center gap-2">
                                <Loader2 size={12} className="animate-spin" /> {RUN_STEPS[runStep]}
                                <span className="text-white/50">(large accounts can take 1-3 minutes)</span>
                            </div>
                        </div>
                    )}
                </div>

                {banner && (
                    <div
                        className={`flex items-start justify-between gap-3 rounded-xl px-4 py-3 text-xs font-medium ring-1 ${
                            banner.type === 'success'
                                ? 'bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-950/30 dark:text-emerald-300 dark:ring-emerald-900'
                                : 'bg-rose-50 text-rose-800 ring-rose-200 dark:bg-rose-950/30 dark:text-rose-300 dark:ring-rose-900'
                        }`}
                    >
                        <span className="flex items-start gap-2">
                            {banner.type === 'success' ? <CheckCircle2 size={15} className="shrink-0" /> : <AlertTriangle size={15} className="shrink-0" />}
                            {banner.text}
                        </span>
                        <button type="button" onClick={() => setBanner(null)}><X size={14} /></button>
                    </div>
                )}

                {viewingPast && (
                    <div className="flex items-center justify-between gap-3 rounded-xl px-4 py-3 text-xs bg-amber-50 text-amber-900 ring-1 ring-amber-200 dark:bg-amber-950/20 dark:text-amber-200 dark:ring-amber-900">
                        <span className="flex items-center gap-2">
                            <History size={14} /> You are viewing an older report from {fmtDateTime(report.run_at)}. Prices and stock may have changed since.
                        </span>
                        <button type="button" onClick={() => loadData(storeKey)} className="font-bold underline">Back to latest</button>
                    </div>
                )}

                {/* ── Tabs ── */}
                <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
                    {tabs.map((t) => {
                        const active = tab === t.key
                        return (
                            <button
                                key={t.key}
                                type="button"
                                onClick={() => setTab(t.key)}
                                className={`group relative text-left rounded-2xl p-4 transition-all border ${
                                    active
                                        ? 'bg-white dark:bg-zinc-900 border-indigo-300 dark:border-indigo-700 shadow-lg shadow-indigo-200/50 dark:shadow-none -translate-y-0.5'
                                        : 'bg-white/70 dark:bg-zinc-900/70 border-slate-200/80 dark:border-zinc-800 hover:bg-white hover:shadow-md'
                                }`}
                            >
                                <div className="flex items-center justify-between">
                                    <span className={`w-9 h-9 rounded-xl bg-gradient-to-br ${t.grad} text-white flex items-center justify-center shadow-sm`}>{t.icon}</span>
                                    <span className="text-2xl font-extrabold tabular-nums text-slate-900 dark:text-white">{t.count}</span>
                                </div>
                                <div className="mt-3 text-[13px] font-bold text-slate-800 dark:text-zinc-100">{t.label}</div>
                                <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                                    {t.key === 'stock' && `${m.stock_out || 0} out · ${m.low_stock || 0} low`}
                                    {t.key === 'content' && `${draftContentCount} drafts · ${m.content_low_images || 0} low imgs`}
                                    {t.key === 'price' && `${m.price_variance || 0} variance · ${m.below_breakeven || 0} loss`}
                                    {t.key === 'dead' && `${m.dead_stock_units || 0} idle units`}
                                    {t.key === 'summary' && 'Health score & insights'}
                                </div>
                                {active && <span className={`absolute bottom-0 left-4 right-4 h-1 rounded-t-full bg-gradient-to-r ${t.grad}`} />}
                            </button>
                        )
                    })}
                </div>

                {/* ── Search ── */}
                {tab !== 'summary' && report && (
                    <div className="relative max-w-md">
                        <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                        <input
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            placeholder="Search product, SKU or store..."
                            className="w-full h-10 pl-9 pr-3 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-sm outline-none focus:ring-2 focus:ring-indigo-300"
                        />
                    </div>
                )}

                {/* ── Body ── */}
                {loading ? (
                    <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 p-16 flex flex-col items-center text-slate-500">
                        <Loader2 size={28} className="animate-spin text-indigo-600 mb-3" />
                        <p className="text-sm font-medium">Loading saved analysis...</p>
                    </div>
                ) : error ? (
                    <div className="rounded-2xl bg-rose-50 dark:bg-rose-950/20 ring-1 ring-rose-200 p-8 text-center text-rose-700">
                        <AlertTriangle className="mx-auto mb-2" />
                        <p className="text-sm font-semibold">{error}</p>
                        <button type="button" onClick={() => loadData(storeKey)} className="mt-3 px-4 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-semibold">Retry</button>
                    </div>
                ) : !report ? (
                    <div className="rounded-3xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-sm">
                        <EmptyState
                            icon={<BrainCircuit size={30} />}
                            title="No analysis yet for this seller account"
                            hint="Click AI Analysis to sync Daraz, check stock, content, prices and dead stock, and save your first report."
                        />
                        <div className="flex justify-center pb-10">
                            <button
                                type="button"
                                onClick={runAnalysis}
                                disabled={running}
                                className="h-11 px-6 rounded-xl bg-gradient-to-r from-indigo-600 to-fuchsia-600 text-white text-sm font-bold inline-flex items-center gap-2 shadow-lg disabled:opacity-60"
                            >
                                {running ? <Loader2 size={16} className="animate-spin" /> : <Sparkles size={16} />} Run first AI Analysis
                            </button>
                        </div>
                    </div>
                ) : (
                    <>
                        {tab === 'stock' && <StockPanel findings={findings} search={search} results={results} pushing={pushing} onSubmit={onSubmit} />}
                        {tab === 'content' && (
                            <ContentPanel
                                findings={findings}
                                search={search}
                                results={results}
                                liveMissingSpecs={liveMissingSpecs}
                                doneIds={doneIds}
                                aiBgActiveCount={aiBgActiveCount}
                                bulkPushBusy={bulkPushBusy}
                                bulkPushProgress={bulkPushProgress}
                                onStopBulkPush={() => {
                                    bulkCancelRef.current = true
                                }}
                                onOpen={openContent}
                                onQueueBackgroundAi={queueBackgroundAi}
                                onBulkPush={bulkPushContent}
                                onQuickPushRow={quickPushRow}
                                queueingIds={queueingIds}
                            />
                        )}
                        {tab === 'price' && <PricePanel findings={findings} search={search} results={results} pushing={pushing} onSubmit={onSubmit} />}
                        {tab === 'dead' && <DeadStockPanel findings={findings} search={search} metrics={m} />}
                        {tab === 'summary' && <SummaryPanel report={report} onJump={(t) => setTab(t)} />}
                    </>
                )}
            </div>

            {/* ── Settings modal ── */}
            {settingsOpen && draftSettings && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4" onClick={() => !savingSettings && setSettingsOpen(false)}>
                    <div className="bg-white dark:bg-zinc-900 rounded-2xl shadow-2xl w-full max-w-md overflow-hidden" onClick={(e) => e.stopPropagation()}>
                        <div className="px-5 py-4 bg-gradient-to-r from-indigo-600 to-violet-600 text-white flex items-center justify-between">
                            <div>
                                <h3 className="text-sm font-bold flex items-center gap-2"><Settings size={15} /> AI Analysis Settings</h3>
                                <p className="text-[11px] text-white/70">Choose the AI model for the summary and the alert thresholds.</p>
                            </div>
                            <button type="button" onClick={() => setSettingsOpen(false)}><X size={16} /></button>
                        </div>
                        <div className="p-5 space-y-4 text-xs">
                            <label className="block">
                                <span className="font-bold text-slate-700 dark:text-zinc-200">AI model for summary</span>
                                <select
                                    value={draftSettings.model || ''}
                                    onChange={(e) => setDraftSettings({ ...draftSettings, model: e.target.value })}
                                    className="mt-1 w-full h-10 px-3 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-sm"
                                >
                                    {models.map((o) => (
                                        <option key={o.value} value={o.value}>{o.label}</option>
                                    ))}
                                </select>
                                <span className="text-[11px] text-slate-500">API keys come from Settings → AI Integration. If the AI fails, a rule-based summary is saved instead.</span>
                            </label>
                            <div className="grid grid-cols-2 gap-3">
                                <label className="block">
                                    <span className="font-bold text-slate-700 dark:text-zinc-200">Price variance alert (%)</span>
                                    <input type="number" min={1} value={draftSettings.variance_threshold ?? 5}
                                        onChange={(e) => setDraftSettings({ ...draftSettings, variance_threshold: Number(e.target.value) })}
                                        className="mt-1 w-full h-10 px-3 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-sm" />
                                </label>
                                <label className="block">
                                    <span className="font-bold text-slate-700 dark:text-zinc-200">Low stock below</span>
                                    <input type="number" min={1} value={draftSettings.low_stock_threshold ?? 15}
                                        onChange={(e) => setDraftSettings({ ...draftSettings, low_stock_threshold: Number(e.target.value) })}
                                        className="mt-1 w-full h-10 px-3 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-sm" />
                                </label>
                            </div>
                            <label className="flex items-center justify-between rounded-xl bg-slate-50 dark:bg-zinc-800 p-3 cursor-pointer">
                                <span>
                                    <span className="block font-bold text-slate-700 dark:text-zinc-200">Sync live Daraz data first</span>
                                    <span className="text-[11px] text-slate-500">Recommended: refreshes prices, stock and listings before analyzing.</span>
                                </span>
                                <input type="checkbox" className="w-4 h-4" checked={draftSettings.auto_sync !== false}
                                    onChange={(e) => setDraftSettings({ ...draftSettings, auto_sync: e.target.checked })} />
                            </label>
                        </div>
                        <div className="px-5 py-3 bg-slate-50 dark:bg-zinc-900 border-t border-slate-100 dark:border-zinc-800 flex justify-end gap-2">
                            <button type="button" onClick={() => setSettingsOpen(false)} className="px-3.5 py-2 rounded-lg text-xs font-semibold text-slate-600 hover:bg-slate-200">Cancel</button>
                            <button type="button" disabled={savingSettings} onClick={saveSettings}
                                className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50">
                                {savingSettings && <Loader2 size={13} className="animate-spin" />} Save settings
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* ── Content preview / AI generate / push modal ── */}
            {cRow && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-3" onClick={() => !cPushing && setCRow(null)}>
                    <div className="bg-white dark:bg-zinc-900 rounded-2xl shadow-2xl w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
                        <div className="px-5 py-4 bg-gradient-to-r from-slate-900 to-indigo-900 text-white flex items-center justify-between gap-3">
                            <div className="min-w-0">
                                <h3 className="text-sm font-bold truncate">Product Content - {cRow.seller_sku}</h3>
                                <p className="text-[11px] text-white/70 truncate">
                                    {cRow.store_name} · Source: {cSource || '...'} · Review, edit or AI Generate, then Push to Daraz.
                                </p>
                            </div>
                            <button type="button" disabled={cPushing} onClick={() => setCRow(null)}><X size={16} /></button>
                        </div>

                        <div className="flex-1 overflow-y-auto p-5">
                            {cLoading ? (
                                <div className="py-20 flex flex-col items-center text-slate-500">
                                    <Loader2 className="animate-spin text-indigo-600 mb-2" /> Loading listing...
                                </div>
                            ) : (
                                <div className="grid grid-cols-1 lg:grid-cols-5 gap-5 text-xs">
                                    {/* Current on Daraz */}
                                    <div className="lg:col-span-2 space-y-3">
                                        <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Currently on Daraz</div>
                                        {cDetail?.images?.length > 0 && (
                                            <div className="flex gap-1.5 overflow-x-auto pb-1">
                                                {cDetail.images.slice(0, 8).map((u: string, i: number) => (
                                                    // eslint-disable-next-line @next/next/no-img-element
                                                    <img key={i} src={u} alt="" className="w-14 h-14 rounded-lg object-cover border border-slate-200 dark:border-zinc-700 shrink-0" />
                                                ))}
                                            </div>
                                        )}
                                        <div className="rounded-xl bg-slate-50 dark:bg-zinc-800 p-3 ring-1 ring-slate-200 dark:ring-zinc-700">
                                            <div className="text-[10px] font-bold uppercase text-slate-400 mb-1">Title</div>
                                            <div className="text-slate-800 dark:text-zinc-200">{cDetail?.title || '(empty)'}</div>
                                        </div>
                                        <div className="rounded-xl bg-slate-50 dark:bg-zinc-800 p-3 ring-1 ring-slate-200 dark:ring-zinc-700">
                                            <div className="text-[10px] font-bold uppercase text-slate-400 mb-1">Highlights</div>
                                            <div className="text-slate-700 dark:text-zinc-300 whitespace-pre-line">{bulletsToLines(cDetail?.highlights || '') || '(empty)'}</div>
                                        </div>
                                        <div className="rounded-xl bg-slate-50 dark:bg-zinc-800 p-3 ring-1 ring-slate-200 dark:ring-zinc-700 max-h-48 overflow-y-auto">
                                            <div className="text-[10px] font-bold uppercase text-slate-400 mb-1">Description</div>
                                            <div className="text-slate-700 dark:text-zinc-300 prose prose-xs max-w-none" dangerouslySetInnerHTML={{ __html: cDetail?.description || '<em>(empty)</em>' }} />
                                        </div>
                                    </div>

                                    {/* Editable */}
                                    <div className="lg:col-span-3 space-y-3">
                                        <div className="flex items-center justify-between">
                                            <div className="text-[11px] font-bold uppercase tracking-wide text-emerald-700">New content to push</div>
                                            <button
                                                type="button"
                                                disabled={cGenerating || cPushing}
                                                onClick={() => generateContent(cRow)}
                                                className="h-8 px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 text-white bg-gradient-to-r from-violet-600 to-indigo-600 disabled:opacity-50"
                                            >
                                                {cGenerating ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                                                {cGenerating ? 'Generating...' : 'AI Generate'}
                                            </button>
                                        </div>

                                        {cError && (
                                            <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 ring-1 ring-rose-200 dark:ring-rose-900 text-rose-800 dark:text-rose-200 flex gap-2">
                                                <AlertTriangle size={15} className="shrink-0 mt-0.5" />
                                                <div className="break-words">{cError}</div>
                                            </div>
                                        )}

                                        {cMissingSpecs.length > 0 && (
                                            <div className="p-3.5 rounded-xl bg-amber-50/90 dark:bg-amber-950/25 ring-1 ring-amber-300 dark:ring-amber-800 space-y-2.5">
                                                <div className="flex items-center justify-between gap-2">
                                                    <div className="font-bold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                                                        <AlertTriangle size={14} className="text-amber-600 shrink-0" />
                                                        Required Specifications Empty on Daraz ({cMissingSpecs.length})
                                                    </div>
                                                    <span className="text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                                                        Required to Push
                                                    </span>
                                                </div>
                                                <p className="text-[11px] text-amber-800/90 dark:text-amber-300/90">
                                                    Daraz requires these category specifications before accepting an update. Fill them below — they will be pushed together with your content.
                                                </p>
                                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                                                    {cMissingSpecs.map((spec) => {
                                                        const val = cSpecValues[spec.name] || ''
                                                        const hasOptions = Array.isArray(spec.options) && spec.options.length > 0
                                                        const isStrictSelect = hasOptions && /select/i.test(spec.input_type || '') && !/enum/i.test(spec.input_type || '')
                                                        return (
                                                            <div key={spec.name} className="space-y-1">
                                                                <label className="block text-[11px] font-bold text-slate-800 dark:text-zinc-200">
                                                                    {spec.label} <span className="text-rose-600">*</span>
                                                                </label>
                                                                {isStrictSelect ? (
                                                                    <select
                                                                        value={val}
                                                                        onChange={(e) =>
                                                                            setCSpecValues((p) => ({ ...p, [spec.name]: e.target.value }))
                                                                        }
                                                                        className="w-full h-9 px-2.5 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-zinc-900 text-xs font-medium outline-none focus:ring-2 focus:ring-amber-300"
                                                                    >
                                                                        <option value="">-- Select {spec.label} --</option>
                                                                        {spec.options.map((opt) => (
                                                                            <option key={opt} value={opt}>
                                                                                {opt}
                                                                            </option>
                                                                        ))}
                                                                    </select>
                                                                ) : hasOptions ? (
                                                                    <>
                                                                        <input
                                                                            list={`spec-opts-${spec.name}`}
                                                                            value={val}
                                                                            onChange={(e) =>
                                                                                setCSpecValues((p) => ({ ...p, [spec.name]: e.target.value }))
                                                                            }
                                                                            placeholder={`Select or enter ${spec.label}...`}
                                                                            className="w-full h-9 px-2.5 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-zinc-900 text-xs font-medium outline-none focus:ring-2 focus:ring-amber-300"
                                                                        />
                                                                        <datalist id={`spec-opts-${spec.name}`}>
                                                                            {spec.options.map((opt) => (
                                                                                <option key={opt} value={opt} />
                                                                            ))}
                                                                        </datalist>
                                                                    </>
                                                                ) : (
                                                                    <input
                                                                        type={spec.input_type === 'numeric' ? 'number' : 'text'}
                                                                        value={val}
                                                                        onChange={(e) =>
                                                                            setCSpecValues((p) => ({ ...p, [spec.name]: e.target.value }))
                                                                        }
                                                                        placeholder={`Enter ${spec.label}...`}
                                                                        className="w-full h-9 px-2.5 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-zinc-900 text-xs font-medium outline-none focus:ring-2 focus:ring-amber-300"
                                                                    />
                                                                )}
                                                            </div>
                                                        )
                                                    })}
                                                </div>
                                            </div>
                                        )}

                                        <div>
                                            <div className="flex justify-between mb-1">
                                                <span className="font-bold text-slate-700 dark:text-zinc-200">Title</span>
                                                <span className={`font-mono text-[10px] ${cTitle.length > 255 ? 'text-rose-600 font-bold' : 'text-slate-400'}`}>{cTitle.length}/255</span>
                                            </div>
                                            <input value={cTitle} onChange={(e) => setCTitle(e.target.value)}
                                                className="w-full h-10 px-3 rounded-lg border border-emerald-300 dark:border-emerald-800 bg-white dark:bg-zinc-800 text-sm font-medium outline-none focus:ring-2 focus:ring-emerald-200" />
                                        </div>
                                        <div>
                                            <div className="flex justify-between mb-1">
                                                <span className="font-bold text-slate-700 dark:text-zinc-200">Highlights (one per line)</span>
                                                <span className="text-[10px] text-slate-400">{cHl.split(/\r?\n/).filter((l) => l.trim()).length} bullets</span>
                                            </div>
                                            <textarea rows={5} value={cHl} onChange={(e) => setCHl(e.target.value)}
                                                className="w-full p-3 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs font-mono outline-none focus:ring-2 focus:ring-indigo-200" />
                                        </div>
                                        <div>
                                            <div className="flex justify-between items-center mb-1">
                                                <span className="font-bold text-slate-700 dark:text-zinc-200">Description (HTML)</span>
                                                <div className="inline-flex rounded-lg overflow-hidden ring-1 ring-slate-200 dark:ring-zinc-700 text-[10px] font-semibold">
                                                    <button type="button" onClick={() => setCView('edit')} className={`px-2.5 py-1 ${cView === 'edit' ? 'bg-slate-800 text-white' : 'bg-white dark:bg-zinc-800 text-slate-500'}`}>Edit</button>
                                                    <button type="button" onClick={() => setCView('preview')} className={`px-2.5 py-1 ${cView === 'preview' ? 'bg-slate-800 text-white' : 'bg-white dark:bg-zinc-800 text-slate-500'}`}>Preview</button>
                                                </div>
                                            </div>
                                            {cView === 'edit' ? (
                                                <textarea rows={8} value={cDesc} onChange={(e) => setCDesc(e.target.value)}
                                                    className="w-full p-3 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs font-mono outline-none focus:ring-2 focus:ring-indigo-200" />
                                            ) : (
                                                <div className="min-h-[180px] max-h-64 overflow-y-auto p-3 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 prose prose-xs max-w-none"
                                                    dangerouslySetInnerHTML={{ __html: cDesc || '<em>(empty)</em>' }} />
                                            )}
                                        </div>
                                    </div>
                                </div>
                            )}
                        </div>

                        <div className="px-5 py-3 border-t border-slate-100 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-900 flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] text-slate-500">Pushes <strong>Title, Description &amp; Highlights</strong> to Daraz and logs it in the audit history.</span>
                            <div className="flex items-center gap-2">
                                <button type="button" disabled={cPushing} onClick={() => setCRow(null)} className="px-3.5 py-2 rounded-lg text-xs font-semibold text-slate-600 hover:bg-slate-200 dark:hover:bg-zinc-800">Cancel</button>
                                <button type="button" disabled={cPushing || cLoading || cGenerating} onClick={pushContent}
                                    className="px-4 py-2 rounded-lg bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 shadow-sm">
                                    {cPushing ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
                                    {cPushing ? 'Pushing to Daraz...' : 'Push to Daraz'}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
