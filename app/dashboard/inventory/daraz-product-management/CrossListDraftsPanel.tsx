'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import {
    RefreshCw, UploadCloud, FileText, Trash2, RotateCcw, ChevronDown, ChevronUp,
    CheckCircle2, XCircle, AlertTriangle, Clock, Sparkles, Save, X, Eye, Code
} from 'lucide-react'
import { timeAgo } from './timeAgo'

interface Props {
    stores: Array<{ id: string; seller_account: string }>
    onCountsChanged?: () => void
}

const sanitizePreview = (html: string) =>
    (html || '').replace(/<script[\s\S]*?<\/script>/gi, '').replace(/\son\w+="[^"]*"/gi, '').replace(/javascript:/gi, '')

type BulkOutcome = { id: string; label: string; ok: boolean; message: string }

export default function CrossListDraftsPanel({ stores, onCountsChanged }: Props) {
    const [items, setItems] = useState<any[]>([])
    const [counts, setCounts] = useState<any>({})
    const [statusFilter, setStatusFilter] = useState<string>('all')
    const [loading, setLoading] = useState(true)
    const [selected, setSelected] = useState<Set<string>>(new Set())
    const [expandedId, setExpandedId] = useState<string | null>(null)
    const [activeStoreTab, setActiveStoreTab] = useState<Record<string, string>>({})
    const [editBuffers, setEditBuffers] = useState<Record<string, any>>({})
    const [showHtmlPreview, setShowHtmlPreview] = useState(true)
    const [rowBusy, setRowBusy] = useState<Record<string, string>>({})
    const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)

    const [bulkBusy, setBulkBusy] = useState<null | 'save' | 'push'>(null)
    const [bulkProgress, setBulkProgress] = useState({ done: 0, total: 0 })
    const [bulkResults, setBulkResults] = useState<BulkOutcome[] | null>(null)
    const cancelRef = useRef(false)

    const storeMap = new Map(stores.map(s => [s.id, s.seller_account]))

    const loadDrafts = useCallback(async (silent = false) => {
        if (!silent) setLoading(true)
        try {
            const res = await fetch(`/api/daraz/cross-list?status=${statusFilter}`).then(r => r.json())
            if (res.success) {
                setItems(res.items || [])
                setCounts(res.counts || {})
            }
        } catch (err) {
            console.error('Failed to load cross-list drafts:', err)
        } finally {
            if (!silent) setLoading(false)
        }
    }, [statusFilter])

    useEffect(() => { loadDrafts() }, [loadDrafts])

    // Auto-refresh every 5 seconds while any job is queued or generating
    const hasActiveJobs = (counts.queued || 0) + (counts.generating || 0) > 0
    useEffect(() => {
        if (!hasActiveJobs) return
        const timer = setInterval(() => {
            loadDrafts(true)
            onCountsChanged?.()
        }, 5000)
        return () => clearInterval(timer)
    }, [hasActiveJobs, loadDrafts, onCountsChanged])

    const toggleOne = (id: string, checked: boolean) => {
        setSelected(prev => { const n = new Set(prev); checked ? n.add(id) : n.delete(id); return n })
    }
    const readyItems = items.filter(i => i.status === 'ready')
    const toggleAllReady = (checked: boolean) => {
        setSelected(checked ? new Set(readyItems.map(i => i.id)) : new Set())
    }

    const startExpand = (item: any) => {
        if (expandedId === item.id) {
            setExpandedId(null)
            return
        }
        setExpandedId(item.id)
        const targets: string[] = Array.isArray(item.target_stores) ? item.target_stores : []
        if (targets.length > 0 && !activeStoreTab[item.id]) {
            setActiveStoreTab(p => ({ ...p, [item.id]: targets[0] }))
        }
        setEditBuffers(p => ({
            ...p,
            [item.id]: {
                titles_per_store: { ...(item.titles_per_store || {}) },
                descriptions_per_store: { ...(item.descriptions_per_store || {}) },
                highlights_per_store: Object.fromEntries(
                    Object.entries(item.highlights_per_store || {}).map(([k, v]) => [
                        k,
                        Array.isArray(v) ? v.join('\n') : String(v || '')
                    ])
                )
            }
        }))
    }

    const saveEdits = async (itemId: string) => {
        const buf = editBuffers[itemId]
        if (!buf) return
        setRowBusy(p => ({ ...p, [itemId]: 'edit' }))
        try {
            const hlParsed: Record<string, string[]> = {}
            for (const [sid, txt] of Object.entries(buf.highlights_per_store || {})) {
                hlParsed[sid] = String(txt || '')
                    .split(/\n+/)
                    .map(l => l.trim())
                    .filter(Boolean)
                    .map(l => (l.startsWith('•') ? l : `• ${l.replace(/^[-*•\s]+/, '')}`))
            }
            const res = await fetch('/api/daraz/cross-list', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: itemId,
                    titles_per_store: buf.titles_per_store,
                    descriptions_per_store: buf.descriptions_per_store,
                    highlights_per_store: hlParsed
                })
            }).then(r => r.json())
            if (!res.success) throw new Error(res.error || 'Failed to save edits')
            setToast({ type: 'ok', text: 'Edits saved.' })
            loadDrafts(true)
        } catch (e: any) {
            setToast({ type: 'err', text: e.message })
        } finally {
            setRowBusy(p => { const n = { ...p }; delete n[itemId]; return n })
        }
    }

    const saveToNewListing = async (item: any) => {
        setRowBusy(p => ({ ...p, [item.id]: 'save' }))
        try {
            const res = await fetch('/api/daraz/cross-list/save-draft', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: item.id })
            }).then(r => r.json())
            if (!res.success || res.failed > 0) {
                throw new Error(res.results?.[0]?.error || res.error || 'Failed to save to New Listing')
            }
            setToast({ type: 'ok', text: `Saved "${item.product_name}" into New Listing tab as a Ready Draft!` })
            loadDrafts(true)
            onCountsChanged?.()
        } catch (e: any) {
            setToast({ type: 'err', text: e.message })
        } finally {
            setRowBusy(p => { const n = { ...p }; delete n[item.id]; return n })
        }
    }

    const directPush = async (item: any) => {
        const targets = (item.target_stores || []).map((id: string) => storeMap.get(id) || id).join(', ')
        const comboWarn = item.inventory_slots?.full
            ? '\n⚠ All 4 Inventory SKU slots are full — a linked Combo product (qty 1) will be auto-created in Inventory List.'
            : '\nThe new Seller SKU will be linked into the next empty slot of this Inventory product.'
        if (!confirm(`Direct Push "${item.product_name}" to: ${targets}?${comboWarn}`)) return

        setRowBusy(p => ({ ...p, [item.id]: 'push' }))
        try {
            const res = await fetch('/api/daraz/cross-list/push', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: item.id })
            }).then(r => r.json())
            if (!res.success) throw new Error(res.error || 'Direct push failed')
            const summary = (res.results || [])
                .map((r: any) =>
                    r.success
                        ? `${r.sellerAccount}: OK (SKU ${r.sellerSku}${r.createdCombo ? ', created linked Combo' : r.linkedSlot ? `, Slot ${r.linkedSlot}` : ''})`
                        : `${r.sellerAccount}: ${r.error}`
                )
                .join(' | ')
            setToast({ type: res.partialFailure ? 'err' : 'ok', text: `Push finished — ${summary}` })
            loadDrafts(true)
            onCountsChanged?.()
        } catch (e: any) {
            setToast({ type: 'err', text: `Push failed: ${e.message}` })
        } finally {
            setRowBusy(p => { const n = { ...p }; delete n[item.id]; return n })
        }
    }

    const retryItem = async (id: string) => {
        setRowBusy(p => ({ ...p, [id]: 'retry' }))
        try {
            const res = await fetch('/api/daraz/cross-list/retry', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id })
            }).then(r => r.json())
            if (!res.success) throw new Error(res.error)
            setToast({ type: 'ok', text: 'Re-queued for AI generation.' })
            loadDrafts(true)
            onCountsChanged?.()
        } catch (e: any) {
            setToast({ type: 'err', text: e.message })
        } finally {
            setRowBusy(p => { const n = { ...p }; delete n[id]; return n })
        }
    }

    const deleteItem = async (id: string) => {
        if (!confirm('Remove this draft from Add to Store Drafts?')) return
        setRowBusy(p => ({ ...p, [id]: 'delete' }))
        try {
            await fetch(`/api/daraz/cross-list?id=${id}`, { method: 'DELETE' })
            setSelected(prev => { const n = new Set(prev); n.delete(id); return n })
            loadDrafts(true)
            onCountsChanged?.()
        } finally {
            setRowBusy(p => { const n = { ...p }; delete n[id]; return n })
        }
    }

    // ── Bulk actions ──
    const selectedItems = items.filter(i => selected.has(i.id))

    const bulkSaveToNewListing = async () => {
        const eligible = selectedItems.filter(i => i.status === 'ready')
        if (eligible.length === 0) { alert('Select at least one Ready draft.'); return }
        setBulkBusy('save')
        setBulkResults(null)
        setBulkProgress({ done: 0, total: eligible.length })
        try {
            const res = await fetch('/api/daraz/cross-list/save-draft', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: eligible.map(e => e.id) })
            }).then(r => r.json())
            const mapped: BulkOutcome[] = (res.results || []).map((r: any) => {
                const it = eligible.find(e => e.id === r.id)
                return {
                    id: r.id,
                    label: it?.product_name || r.id,
                    ok: r.ok,
                    message: r.ok ? 'Saved to New Listing' : (r.error || 'Failed')
                }
            })
            setBulkResults(mapped)
            setSelected(new Set())
            loadDrafts(true)
            onCountsChanged?.()
        } catch (e: any) {
            setToast({ type: 'err', text: e.message })
        } finally {
            setBulkBusy(null)
        }
    }

    const bulkDirectPush = async () => {
        const eligible = selectedItems.filter(i => i.status === 'ready')
        if (eligible.length === 0) { alert('Select at least one Ready draft.'); return }
        const comboCount = eligible.filter(i => i.inventory_slots?.full).length
        const msg = `Direct Push ${eligible.length} ready product(s) to their target Daraz seller accounts?` +
            (comboCount > 0 ? `\n⚠ ${comboCount} product(s) have 4/4 Inventory slots full and will auto-create linked Combo products.` : '')
        if (!confirm(msg)) return

        cancelRef.current = false
        setBulkBusy('push')
        setBulkResults(null)
        setBulkProgress({ done: 0, total: eligible.length })
        const outcomes: BulkOutcome[] = []
        let done = 0
        for (const it of eligible) {
            if (cancelRef.current) break
            try {
                const res = await fetch('/api/daraz/cross-list/push', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: it.id })
                }).then(r => r.json())
                if (!res.success) throw new Error(res.error || 'Push failed')
                const detail = (res.results || [])
                    .map((r: any) => r.success ? `${r.sellerAccount} (${r.sellerSku}${r.createdCombo ? ', Combo' : ''})` : `${r.sellerAccount}: ${r.error}`)
                    .join('; ')
                outcomes.push({ id: it.id, label: it.product_name, ok: !res.partialFailure, message: detail || 'Pushed' })
            } catch (e: any) {
                outcomes.push({ id: it.id, label: it.product_name, ok: false, message: e.message })
            }
            done++
            setBulkProgress({ done, total: eligible.length })
            await new Promise(r => setTimeout(r, 500))
        }
        setBulkResults(outcomes)
        setBulkBusy(null)
        setSelected(new Set())
        loadDrafts(true)
        onCountsChanged?.()
    }

    const statusBadge = (status: string) => {
        switch (status) {
            case 'queued':
                return <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-blue-50 text-blue-700 border border-blue-200 flex items-center gap-1"><Clock size={11} /> Queued (Background)</span>
            case 'generating':
                return <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-purple-50 text-purple-700 border border-purple-200 flex items-center gap-1"><RefreshCw size={11} className="animate-spin" /> Generating AI...</span>
            case 'ready':
                return <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center gap-1"><Sparkles size={11} /> Ready</span>
            case 'saved_to_new_listing':
                return <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-700 border border-amber-200 flex items-center gap-1"><FileText size={11} /> Saved in New Listing</span>
            case 'pushed':
                return <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-green-100 text-green-800 border border-green-200 flex items-center gap-1"><CheckCircle2 size={11} /> Pushed</span>
            case 'failed':
                return <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-red-50 text-red-700 border border-red-200 flex items-center gap-1"><XCircle size={11} /> Failed</span>
            default:
                return <span className="px-2 py-0.5 rounded-full text-[11px] bg-gray-100 text-gray-600">{status}</span>
        }
    }

    const filters = [
        { key: 'all', label: 'All', count: counts.all || 0 },
        { key: 'ready', label: 'Ready', count: counts.ready || 0 },
        { key: 'queued', label: 'Queued', count: counts.queued || 0 },
        { key: 'generating', label: 'Generating', count: counts.generating || 0 },
        { key: 'saved_to_new_listing', label: 'In New Listing', count: counts.saved_to_new_listing || 0 },
        { key: 'pushed', label: 'Pushed', count: counts.pushed || 0 },
        { key: 'failed', label: 'Failed', count: counts.failed || 0 }
    ]

    return (
        <div className="space-y-3">
            {/* Sub-filter + Refresh bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3">
                <div className="flex flex-wrap items-center gap-1.5">
                    {filters.map(f => (
                        <button
                            key={f.key}
                            onClick={() => { setStatusFilter(f.key); setSelected(new Set()) }}
                            className={`px-2.5 py-1 rounded-full text-xs font-semibold border transition-all ${
                                statusFilter === f.key
                                    ? 'bg-orange-500 text-white border-orange-500'
                                    : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-200 dark:border-zinc-700 hover:bg-gray-50'
                            }`}
                        >
                            {f.label} <span className="opacity-80">({f.count})</span>
                        </button>
                    ))}
                </div>
                <button
                    onClick={() => loadDrafts()}
                    disabled={loading}
                    className="px-2.5 py-1 rounded-md border text-xs font-medium text-gray-600 hover:bg-gray-50 flex items-center gap-1"
                >
                    <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> Refresh
                </button>
            </div>

            {hasActiveJobs && (
                <div className="mx-4 text-xs bg-purple-50 border border-purple-200 text-purple-800 rounded-md px-3 py-2 flex items-center gap-2">
                    <RefreshCw size={13} className="animate-spin shrink-0" />
                    <span>
                        <b>{(counts.queued || 0) + (counts.generating || 0)} product(s)</b> are generating in the background on the server.
                        You can safely close this tab or power off your PC — results auto-refresh every 5s when open.
                    </span>
                </div>
            )}

            {toast && (
                <div className={`mx-4 text-xs rounded-md px-3 py-2 border flex items-start justify-between gap-2 ${
                    toast.type === 'ok' ? 'bg-green-50 border-green-200 text-green-800' : 'bg-red-50 border-red-200 text-red-800'
                }`}>
                    <span>{toast.text}</span>
                    <button onClick={() => setToast(null)}><X size={14} /></button>
                </div>
            )}

            {/* Bulk bar */}
            {selected.size > 0 && (
                <div className="mx-4 flex flex-wrap items-center gap-2 bg-orange-50 border border-orange-200 rounded-lg px-3 py-2">
                    <span className="text-xs font-semibold text-orange-700">{selected.size} Ready Selected</span>
                    <button
                        disabled={!!bulkBusy}
                        onClick={bulkSaveToNewListing}
                        className="px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold flex items-center gap-1 disabled:opacity-50"
                    >
                        <FileText size={12} /> Bulk Save to New Listing
                    </button>
                    <button
                        disabled={!!bulkBusy}
                        onClick={bulkDirectPush}
                        className="px-2.5 py-1 rounded bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold flex items-center gap-1 disabled:opacity-50"
                    >
                        <UploadCloud size={12} /> Bulk Direct Push
                    </button>
                    <button disabled={!!bulkBusy} onClick={() => setSelected(new Set())} className="text-xs text-gray-600 hover:underline px-1">
                        Clear
                    </button>
                    {bulkBusy && (
                        <span className="text-xs text-gray-700 flex items-center gap-1.5 ml-2">
                            <RefreshCw size={12} className="animate-spin" />
                            {bulkBusy === 'save' ? 'Saving' : 'Pushing'} {bulkProgress.done}/{bulkProgress.total}
                            {bulkBusy === 'push' && (
                                <button onClick={() => { cancelRef.current = true }} className="text-red-600 hover:underline">Stop</button>
                            )}
                        </span>
                    )}
                </div>
            )}

            {bulkResults && (
                <div className="mx-4 border rounded-md p-3 text-xs space-y-1 bg-gray-50 max-h-48 overflow-y-auto">
                    <div className="flex justify-between font-semibold">
                        <span>Done: {bulkResults.filter(r => r.ok).length} succeeded, {bulkResults.filter(r => !r.ok).length} failed</span>
                        <button onClick={() => setBulkResults(null)}><X size={14} /></button>
                    </div>
                    {bulkResults.map(r => (
                        <div key={r.id} className={`flex items-start gap-1.5 ${r.ok ? 'text-green-700' : 'text-red-600'}`}>
                            {r.ok ? <CheckCircle2 size={12} className="mt-0.5 shrink-0" /> : <XCircle size={12} className="mt-0.5 shrink-0" />}
                            <span className="font-semibold">{r.label}</span> <span>— {r.message}</span>
                        </div>
                    ))}
                </div>
            )}

            {/* Select-all Ready header */}
            {readyItems.length > 0 && (
                <div className="flex items-center gap-2 px-4 py-2 border-y dark:border-zinc-800 text-xs text-gray-500">
                    <input
                        type="checkbox"
                        checked={readyItems.length > 0 && readyItems.every(i => selected.has(i.id))}
                        onChange={e => toggleAllReady(e.target.checked)}
                    />
                    Select all Ready drafts ({readyItems.length}) for bulk Save to New Listing or bulk Direct Push
                </div>
            )}

            {loading ? (
                <div className="p-10 text-center text-gray-500 flex items-center justify-center gap-2 text-sm">
                    <RefreshCw size={16} className="animate-spin text-orange-500" /> Loading Add to Store Drafts...
                </div>
            ) : items.length === 0 ? (
                <div className="p-12 text-center text-gray-400 text-sm">
                    No Add to Store drafts yet. Click <b>Add to Store</b> on any product card (or select multiple cards for bulk) to generate listings for other seller accounts.
                </div>
            ) : (
                <div className="divide-y divide-gray-100 dark:divide-zinc-800">
                    {items.map(item => {
                        const targets: string[] = Array.isArray(item.target_stores) ? item.target_stores : []
                        const isExpanded = expandedId === item.id
                        const busy = rowBusy[item.id]
                        const buf = editBuffers[item.id]
                        const currentStoreId = activeStoreTab[item.id] || targets[0]
                        const firstTitle = item.titles_per_store?.[targets[0]] || Object.values(item.titles_per_store || {})[0]

                        return (
                            <div key={item.id} className="p-3.5 hover:bg-gray-50/40 dark:hover:bg-zinc-800/30">
                                <div className="flex gap-3">
                                    <div className="pt-1">
                                        <input
                                            type="checkbox"
                                            disabled={item.status !== 'ready'}
                                            checked={selected.has(item.id)}
                                            onChange={e => toggleOne(item.id, e.target.checked)}
                                        />
                                    </div>
                                    <img
                                        src={item.images?.[0] || '/placeholder.png'}
                                        alt=""
                                        className="w-14 h-14 rounded object-cover border dark:border-zinc-700 shrink-0"
                                    />
                                    <div className="min-w-0 flex-1 space-y-1">
                                        <div className="font-semibold text-sm text-gray-900 dark:text-zinc-100 line-clamp-2">
                                            {firstTitle || item.product_name}
                                        </div>
                                        <div className="text-xs text-gray-500 flex flex-wrap gap-x-3 gap-y-0.5">
                                            <span>Inventory: <b className="text-gray-700 dark:text-gray-300">{item.product_name}</b>{item.inventory_product_code ? ` (#${item.inventory_product_code})` : ''}</span>
                                            <span>From: <b>{item.source_seller_account}</b> ({item.source_seller_sku})</span>
                                            {item.special_price ? (
                                                <span>Sales Price: <b className="text-orange-600">Rs. {item.special_price}</b>{item.price ? <span className="line-through text-gray-400 ml-1">Rs. {item.price}</span> : null}</span>
                                            ) : item.price ? (
                                                <span>Price: <b>Rs. {item.price}</b></span>
                                            ) : null}
                                        </div>
                                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                            {statusBadge(item.status)}
                                            <span className="text-gray-400">Target:</span>
                                            {targets.map(sid => (
                                                <span key={sid} className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 font-semibold">
                                                    {storeMap.get(sid) || sid}
                                                </span>
                                            ))}
                                            <span className="text-gray-400">· {timeAgo(item.updated_at || item.created_at)}</span>
                                        </div>

                                        {item.inventory_slots?.full && item.status !== 'pushed' && (
                                            <div className="flex items-start gap-1 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                                                <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                                                4/4 Inventory SKU slots full — Direct Push will automatically create a linked Combo product (qty 1).
                                            </div>
                                        )}

                                        {item.error && (
                                            <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1">
                                                {item.error}
                                            </div>
                                        )}

                                        {Array.isArray(item.push_results) && item.push_results.length > 0 && (
                                            <div className="flex flex-wrap gap-1.5 text-[11px]">
                                                {item.push_results.map((pr: any, idx: number) => (
                                                    <span
                                                        key={idx}
                                                        className={`px-2 py-0.5 rounded border ${
                                                            pr.success
                                                                ? 'bg-green-50 text-green-800 border-green-200'
                                                                : 'bg-red-50 text-red-700 border-red-200'
                                                        }`}
                                                    >
                                                        {pr.sellerAccount}: {pr.success
                                                            ? `SKU ${pr.sellerSku}${pr.createdCombo ? ` (Created Combo${pr.linkedProductCode ? ` #${pr.linkedProductCode}` : ''})` : pr.linkedSlot ? ` (Slot ${pr.linkedSlot})` : ''}`
                                                            : pr.error}
                                                    </span>
                                                ))}
                                            </div>
                                        )}
                                    </div>

                                    {/* Card Actions */}
                                    <div className="flex flex-col items-end gap-1.5 shrink-0">
                                        <div className="flex items-center gap-1.5">
                                            {item.status === 'ready' && (
                                                <>
                                                    <button
                                                        onClick={() => startExpand(item)}
                                                        className="px-2 py-1 rounded text-xs font-semibold border bg-white hover:bg-gray-50 flex items-center gap-1"
                                                    >
                                                        {isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                                                        Review / Edit
                                                    </button>
                                                    <button
                                                        disabled={!!busy}
                                                        onClick={() => saveToNewListing(item)}
                                                        className="px-2 py-1 rounded text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-300 hover:bg-amber-100 flex items-center gap-1 disabled:opacity-50"
                                                    >
                                                        {busy === 'save' ? <RefreshCw size={11} className="animate-spin" /> : <FileText size={11} />}
                                                        Save to New Listing
                                                    </button>
                                                    <button
                                                        disabled={!!busy}
                                                        onClick={() => directPush(item)}
                                                        className="px-2.5 py-1 rounded text-xs font-semibold bg-orange-500 hover:bg-orange-600 text-white flex items-center gap-1 disabled:opacity-50"
                                                    >
                                                        {busy === 'push' ? <RefreshCw size={11} className="animate-spin" /> : <UploadCloud size={11} />}
                                                        Direct Push
                                                    </button>
                                                </>
                                            )}
                                            {item.status === 'failed' && (
                                                <button
                                                    disabled={!!busy}
                                                    onClick={() => retryItem(item.id)}
                                                    className="px-2.5 py-1 rounded text-xs font-semibold bg-purple-600 hover:bg-purple-700 text-white flex items-center gap-1 disabled:opacity-50"
                                                >
                                                    <RotateCcw size={11} /> Retry AI
                                                </button>
                                            )}
                                            <button
                                                disabled={!!busy}
                                                onClick={() => deleteItem(item.id)}
                                                className="p-1.5 rounded border text-gray-400 hover:text-red-600 hover:border-red-200"
                                                title="Delete draft"
                                            >
                                                <Trash2 size={12} />
                                            </button>
                                        </div>
                                    </div>
                                </div>

                                {/* Expandable per-store review/edit editor */}
                                {isExpanded && buf && currentStoreId && (
                                    <div className="mt-3 ml-7 p-3.5 rounded-lg border bg-gray-50/80 dark:bg-zinc-800/50 space-y-3">
                                        {targets.length > 1 && (
                                            <div className="flex flex-wrap gap-1.5 border-b pb-2">
                                                {targets.map(sid => (
                                                    <button
                                                        key={sid}
                                                        onClick={() => setActiveStoreTab(p => ({ ...p, [item.id]: sid }))}
                                                        className={`px-2.5 py-1 rounded text-xs font-semibold ${
                                                            currentStoreId === sid
                                                                ? 'bg-orange-500 text-white'
                                                                : 'bg-white border text-gray-600 hover:bg-gray-100'
                                                        }`}
                                                    >
                                                        {storeMap.get(sid) || sid}
                                                    </button>
                                                ))}
                                            </div>
                                        )}

                                        <div>
                                            <div className="flex justify-between text-xs font-semibold mb-1">
                                                <label>Generated Title ({storeMap.get(currentStoreId) || currentStoreId})</label>
                                                <span className="text-gray-400">{(buf.titles_per_store[currentStoreId] || '').length}/255</span>
                                            </div>
                                            <input
                                                value={buf.titles_per_store[currentStoreId] || ''}
                                                onChange={e =>
                                                    setEditBuffers(p => ({
                                                        ...p,
                                                        [item.id]: {
                                                            ...p[item.id],
                                                            titles_per_store: { ...p[item.id].titles_per_store, [currentStoreId]: e.target.value }
                                                        }
                                                    }))
                                                }
                                                className="w-full border rounded px-2.5 py-1.5 text-sm bg-white dark:bg-zinc-900"
                                            />
                                        </div>

                                        <div>
                                            <label className="text-xs font-semibold block mb-1">Generated Highlights (one bullet per line)</label>
                                            <textarea
                                                rows={5}
                                                value={buf.highlights_per_store[currentStoreId] || ''}
                                                onChange={e =>
                                                    setEditBuffers(p => ({
                                                        ...p,
                                                        [item.id]: {
                                                            ...p[item.id],
                                                            highlights_per_store: { ...p[item.id].highlights_per_store, [currentStoreId]: e.target.value }
                                                        }
                                                    }))
                                                }
                                                className="w-full border rounded px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-zinc-900"
                                            />
                                        </div>

                                        <div>
                                            <div className="flex items-center justify-between mb-1">
                                                <label className="text-xs font-semibold">Generated Description (HTML)</label>
                                                <button
                                                    onClick={() => setShowHtmlPreview(v => !v)}
                                                    className="text-xs text-gray-500 hover:text-orange-500 flex items-center gap-1"
                                                >
                                                    {showHtmlPreview ? <><Code size={12} /> Hide preview</> : <><Eye size={12} /> Show preview</>}
                                                </button>
                                            </div>
                                            <textarea
                                                rows={6}
                                                value={buf.descriptions_per_store[currentStoreId] || ''}
                                                onChange={e =>
                                                    setEditBuffers(p => ({
                                                        ...p,
                                                        [item.id]: {
                                                            ...p[item.id],
                                                            descriptions_per_store: { ...p[item.id].descriptions_per_store, [currentStoreId]: e.target.value }
                                                        }
                                                    }))
                                                }
                                                className="w-full border rounded px-2.5 py-1.5 text-xs font-mono bg-white dark:bg-zinc-900"
                                            />
                                            {showHtmlPreview && (
                                                <div
                                                    className="mt-2 border rounded p-3 text-xs bg-white prose prose-sm max-w-none max-h-56 overflow-y-auto"
                                                    dangerouslySetInnerHTML={{ __html: sanitizePreview(buf.descriptions_per_store[currentStoreId] || '') }}
                                                />
                                            )}
                                        </div>

                                        <div className="flex justify-end gap-2">
                                            <button
                                                disabled={!!busy}
                                                onClick={() => saveEdits(item.id)}
                                                className="px-3 py-1.5 rounded bg-gray-900 text-white text-xs font-semibold hover:bg-gray-800 flex items-center gap-1 disabled:opacity-50"
                                            >
                                                {busy === 'edit' ? <RefreshCw size={12} className="animate-spin" /> : <Save size={12} />}
                                                Save Edits
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        )
                    })}
                </div>
            )}
        </div>
    )
}
