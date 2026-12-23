'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import {
    Search, RefreshCw, Edit3, FileText, Info, Sparkles, UploadCloud, AlertTriangle, Link2, Store, Clock, X, CheckCircle2, XCircle
} from 'lucide-react'
import { Card } from '@/components/ui-shim'
import ListingEditDrawer from './ListingEditDrawer'
import AddToStoreModal from './AddToStoreModal'
import CrossListDraftsPanel from './CrossListDraftsPanel'
import { timeAgo } from './timeAgo'
import { usePermissions } from '@/lib/permissions/PermissionContext'

const SCORE_STYLE: Record<string, { label: string; cls: string; dot: string }> = {
    excellent: { label: 'Excellent', cls: 'bg-green-50 text-green-700 border border-green-200', dot: 'bg-green-500' },
    to_be_improved: { label: 'To be Improved', cls: 'bg-amber-50 text-amber-700 border border-amber-200', dot: 'bg-amber-500' },
    incomplete: { label: 'Incomplete', cls: 'bg-red-50 text-red-600 border border-red-200', dot: 'bg-red-500' }
}

const PAGE_SIZE = 50

interface Props {
    onPushToAnotherAccount: (product: any) => void
}

type BulkResult = { id: string; label: string; ok: boolean; message: string }

export default function DarazProductsTab({ onPushToAnotherAccount }: Props) {
    const { userRole, hasPermission } = usePermissions()
    const isSingleStoreLocked = userRole !== 'admin' && hasPermission('Daraz Listing') && !hasPermission('Daraz Listing', 'All')

    const [tab, setTab] = useState('all')
    const [listings, setListings] = useState<any[]>([])
    const [unmatched, setUnmatched] = useState<any[]>([])
    const [counts, setCounts] = useState<Record<string, number>>({})
    const [total, setTotal] = useState(0)
    const [page, setPage] = useState(1)
    const [loading, setLoading] = useState(true)
    const [syncing, setSyncing] = useState(false)
    const [syncMessage, setSyncMessage] = useState<string | null>(null)

    const [searchInput, setSearchInput] = useState('')
    const [search, setSearch] = useState('')
    const [storeFilter, setStoreFilter] = useState('')
    const [scoreFilter, setScoreFilter] = useState('all')
    const [sort, setSort] = useState('default')
    const [stores, setStores] = useState<any[]>([])
    const [matchMode, setMatchMode] = useState<'' | 'match' | 'unmatch'>('')
    const [matchStores, setMatchStores] = useState<string[]>([])
    const [showMatch, setShowMatch] = useState(false)
    const matchActive = !!matchMode && matchStores.length >= 2

    const [selected, setSelected] = useState<Set<string>>(new Set())
    const [editId, setEditId] = useState<string | null>(null)
    const [addToStoreTargets, setAddToStoreTargets] = useState<any[] | null>(null)

    // bulk
    const [bulkBusy, setBulkBusy] = useState<null | 'generate' | 'push'>(null)
    const [bulkProgress, setBulkProgress] = useState({ done: 0, total: 0 })
    const [bulkResults, setBulkResults] = useState<BulkResult[] | null>(null)
    const cancelRef = useRef(false)

    // stores
    useEffect(() => {
        fetch('/api/daraz/stores').then(r => r.json()).then(json => {
            if (json.success && json.data) {
                setStores(json.data)
                if (isSingleStoreLocked && json.data.length === 1) setStoreFilter(json.data[0].id)
            }
        }).catch(() => { })
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    const fetchData = useCallback(async (silent = false) => {
        if (!silent) setLoading(true)
        try {
            const offset = (page - 1) * PAGE_SIZE
            const common = new URLSearchParams({ store_id: storeFilter, search, offset: String(offset), limit: String(PAGE_SIZE) })
            if (tab === 'cross_list') {
                const resCounts = await fetch(`/api/daraz/listings?${new URLSearchParams({ store_id: storeFilter, search, score: scoreFilter, limit: '1', counts: '1' })}`).then(r => r.json())
                if (resCounts.success && resCounts.counts) setCounts(resCounts.counts)
            } else if (tab === 'unmatched') {
                const [res, resCounts] = await Promise.all([
                    fetch(`/api/daraz/listings/unmatched?${common}`).then(r => r.json()),
                    fetch(`/api/daraz/listings?${new URLSearchParams({ store_id: storeFilter, search, score: scoreFilter, limit: '1', counts: '1' })}`).then(r => r.json())
                ])
                if (res.success) { setUnmatched(res.unmatched); setTotal(res.total) }
                if (resCounts.success && resCounts.counts) setCounts(resCounts.counts)
            } else {
                const params = new URLSearchParams({ tab, store_id: storeFilter, search, score: scoreFilter, sort, offset: String(offset), limit: String(PAGE_SIZE), counts: '1' })
                if (matchActive) { params.set('match_mode', matchMode); params.set('match_stores', matchStores.join(',')); params.set('store_id', '') }
                const res = await fetch(`/api/daraz/listings?${params}`).then(r => r.json())
                if (res.success) {
                    setListings(res.listings)
                    setTotal(res.total)
                    if (res.counts) setCounts(res.counts)
                }
            }
        } catch (err) {
            console.error('Failed to load Daraz listings:', err)
        } finally {
            if (!silent) setLoading(false)
        }
    }, [tab, storeFilter, search, scoreFilter, sort, page, matchActive, matchMode, matchStores])

    useEffect(() => { fetchData() }, [fetchData])
    useEffect(() => { setPage(1); setSelected(new Set()) }, [tab, storeFilter, search, scoreFilter, sort, matchMode, matchStores])

    // Auto-refresh quietly while any background AI job (listing rewrite or Add to Store) is running
    const hasBgJobs = (counts.ai_queued || 0) + (counts.cross_list_running || 0) > 0
    useEffect(() => {
        if (!hasBgJobs || tab === 'cross_list') return
        const timer = setInterval(() => fetchData(true), 6000)
        return () => clearInterval(timer)
    }, [hasBgJobs, tab, fetchData])

    // ── sync ──
    const handleSync = async () => {
        setSyncing(true)
        setSyncMessage(null)
        try {
            const res = await fetch('/api/daraz/products/sync', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ storeId: storeFilter || undefined })
            }).then(r => r.json())
            setSyncMessage(res.message || res.error || 'Sync finished')
            fetchData()
        } catch (err: any) {
            setSyncMessage('Failed to sync products: ' + err.message)
        } finally {
            setSyncing(false)
        }
    }

    // ── selection ──
    const toggleOne = (id: string, checked: boolean) => {
        setSelected(prev => { const n = new Set(prev); checked ? n.add(id) : n.delete(id); return n })
    }
    const toggleAll = (checked: boolean) => setSelected(checked ? new Set(listings.map(l => l.id)) : new Set())
    const selectedListings = listings.filter(l => selected.has(l.id))
    const labelOf = (l: any) => `${l.seller_account || ''} | ${l.seller_sku}`

    // ── bulk generate (server-side background queue, PC-off safe) ──
    const bulkGenerate = async () => {
        if (selectedListings.length === 0) return
        setBulkBusy('generate')
        setBulkResults(null)
        try {
            const res = await fetch('/api/daraz/listings/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: selectedListings.map(l => l.id), background: true })
            }).then(r => r.json())
            if (!res.success) throw new Error(res.error || 'Failed to queue AI generation')
            setSyncMessage(`Queued AI rewrite for ${res.queuedCount || selectedListings.length} listing(s) in the background. You can close this tab or power off your PC — finished drafts will appear under "Draft Saved".`)
            setSelected(new Set())
            fetchData(true)
        } catch (e: any) {
            alert('Failed to queue Bulk Generate AI: ' + e.message)
        } finally {
            setBulkBusy(null)
        }
    }

    // ── bulk push ──
    const bulkPush = async () => {
        const withDraft = selectedListings.filter(l => l.has_draft)
        const skipped = selectedListings.length - withDraft.length
        if (withDraft.length === 0) {
            alert('None of the selected listings has a saved draft. Use Generate AI or Edit first.')
            return
        }
        const shared = withDraft.filter(l => l.shared_item).length
        const msg = `Push ${withDraft.length} draft(s) to Daraz?` +
            (skipped ? `\n${skipped} selected listing(s) without a draft will be skipped.` : '') +
            (shared ? `\n⚠ ${shared} listing(s) share a Daraz item with other SKUs; the change applies to the whole item.` : '')
        if (!confirm(msg)) return

        cancelRef.current = false
        setBulkBusy('push')
        setBulkResults(null)
        setBulkProgress({ done: 0, total: withDraft.length })
        const results: BulkResult[] = []
        let done = 0
        for (const l of withDraft) {
            if (cancelRef.current) break
            try {
                const res = await fetch('/api/daraz/listings/push', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: l.id })
                }).then(r => r.json())
                if (!res.success) throw new Error(res.error || 'Push failed')
                results.push({ id: l.id, label: labelOf(l), ok: true, message: 'Pushed' })
            } catch (e: any) {
                results.push({ id: l.id, label: labelOf(l), ok: false, message: e.message })
            }
            done++
            setBulkProgress({ done, total: withDraft.length })
            await new Promise(r => setTimeout(r, 500))
        }
        setBulkResults(results)
        setBulkBusy(null)
        setSelected(new Set())
        fetchData()
    }

    // single-card quick actions
    const [cardBusy, setCardBusy] = useState<Record<string, string>>({})
    const quickGenerate = async (l: any) => {
        setCardBusy(p => ({ ...p, [l.id]: 'generate' }))
        try {
            const res = await fetch('/api/daraz/listings/generate', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: [l.id], background: true })
            }).then(r => r.json())
            if (!res.success) throw new Error(res.error)
            setSyncMessage(`Queued AI rewrite for "${l.seller_sku}" (${l.seller_account}) in the background. Safe to close tab/PC — finished draft will appear in "Draft Saved".`)
            fetchData(true)
        } catch (e: any) {
            alert('AI generation failed: ' + e.message)
        } finally {
            setCardBusy(p => { const n = { ...p }; delete n[l.id]; return n })
        }
    }
    const quickPush = async (l: any) => {
        if (!l.has_draft) { setEditId(l.id); return }
        if (!confirm(`Push saved draft for ${l.seller_sku} (${l.seller_account}) to Daraz?` + (l.shared_item ? `\n⚠ Shared Daraz item with: ${(l.shared_with || []).join(', ')}` : ''))) return
        setCardBusy(p => ({ ...p, [l.id]: 'push' }))
        try {
            const res = await fetch('/api/daraz/listings/push', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: l.id })
            }).then(r => r.json())
            if (!res.success) throw new Error(res.error)
            fetchData()
        } catch (e: any) {
            alert('Push failed: ' + e.message)
        } finally {
            setCardBusy(p => { const n = { ...p }; delete n[l.id]; return n })
        }
    }

    const tabs = [
        { label: 'All', value: 'all' },
        { label: 'Active', value: 'active' },
        { label: 'Inactive', value: 'inactive' },
        { label: 'Daraz Draft', value: 'daraz_draft' },
        { label: 'Pending QC', value: 'pending_qc' },
        { label: 'Deleted', value: 'deleted' },
        { label: 'Draft Saved', value: 'draft_saved' },
        { label: 'Add to Store Drafts', value: 'cross_list', countKey: 'cross_list_pending', highlight: true },
        { label: 'Outdated 90d+', value: 'outdated' },
        { label: 'Shared Item', value: 'shared' },
        { label: 'Unmatched', value: 'unmatched' }
    ]

    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
    const editListing = listings.find(l => l.id === editId) || null

    return (
        <div className="space-y-4">
            {/* Tabs */}
            <div className="flex border-b dark:border-zinc-800 overflow-x-auto gap-4 scrollbar-none bg-white dark:bg-zinc-900 p-2 rounded-t-lg shadow-sm">
                {tabs.map(t => {
                    const countVal = counts[(t as any).countKey || t.value] ?? 0
                    const isRunning = t.value === 'cross_list' && (counts.cross_list_running || 0) > 0
                    return (
                        <button
                            key={t.value}
                            onClick={() => setTab(t.value)}
                            className={`pb-2 px-3 text-sm font-semibold transition-all border-b-2 whitespace-nowrap flex items-center gap-1.5 ${
                                tab === t.value
                                    ? 'border-orange-500 text-orange-600'
                                    : (t as any).highlight && countVal > 0
                                        ? 'border-transparent text-indigo-600 hover:text-indigo-800'
                                        : 'border-transparent text-gray-500 hover:text-gray-900 dark:hover:text-zinc-100'
                            }`}
                        >
                            {isRunning && <RefreshCw size={12} className="animate-spin text-purple-600" />}
                            {t.label}
                            <span className={`px-1.5 py-0.5 rounded-full text-xs ${
                                (t as any).highlight && countVal > 0
                                    ? 'bg-indigo-100 text-indigo-700'
                                    : 'bg-gray-100 dark:bg-zinc-800 text-gray-600 dark:text-gray-400'
                            }`}>
                                {countVal}
                            </span>
                        </button>
                    )
                })}
            </div>

            {/* Filter bar (shown on product listing tabs) */}
            {tab !== 'cross_list' && (
            <Card className="p-4 bg-white dark:bg-zinc-900 border dark:border-zinc-800 flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-3">
                    <div className="relative min-w-[260px] flex-1 max-w-xl">
                        <span className="absolute inset-y-0 left-0 flex items-center pl-3 text-gray-400"><Search size={16} /></span>
                        <input
                            type="text"
                            placeholder="Search product name or Seller SKU (comma / new line for many: Sku1, Sku2, Sku3)"
                            value={searchInput}
                            onChange={e => setSearchInput(e.target.value)}
                            onKeyDown={e => e.key === 'Enter' && setSearch(searchInput)}
                            onBlur={() => setSearch(searchInput)}
                            className="w-full pl-9 pr-4 py-2 border rounded-md text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700 focus:outline-none focus:ring-1 focus:ring-orange-500"
                        />
                    </div>

                    <select
                        value={storeFilter}
                        onChange={e => setStoreFilter(e.target.value)}
                        disabled={isSingleStoreLocked && stores.length === 1}
                        className="py-2 px-3 border rounded-md text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700 disabled:opacity-75"
                    >
                        {!(isSingleStoreLocked && stores.length === 1) && (
                            <option value="">{isSingleStoreLocked ? 'All Permitted Accounts' : 'All Seller Accounts'}</option>
                        )}
                        {stores.map(s => <option key={s.id} value={s.id}>{s.seller_account}</option>)}
                    </select>

                    <select value={scoreFilter} onChange={e => setScoreFilter(e.target.value)} className="py-2 px-3 border rounded-md text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700 font-medium">
                        <option value="all">All Content Scores</option>
                        <option value="excellent">● Excellent</option>
                        <option value="to_be_improved">● To be Improved</option>
                        <option value="incomplete">● Incomplete</option>
                    </select>

                    <select value={sort} onChange={e => setSort(e.target.value)} className="py-2 px-3 border rounded-md text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700">
                        <option value="default">Sort: Default</option>
                        <option value="oldest_update">Oldest update first</option>
                        <option value="newest_update">Newest update first</option>
                    </select>

                    <button onClick={() => fetchData()} disabled={loading} className="p-2 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-md border dark:border-zinc-700 text-gray-600" title="Refresh List">
                        <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
                    </button>

                    <button
                        type="button"
                        onClick={handleSync}
                        disabled={syncing}
                        className="py-2 px-3 bg-orange-500 hover:bg-orange-600 text-white rounded-md text-xs font-semibold flex items-center gap-1.5 shadow disabled:opacity-50"
                    >
                        <RefreshCw size={12} className={syncing ? 'animate-spin' : ''} />
                        {syncing ? 'Syncing Daraz...' : storeFilter ? 'Sync This Account from Daraz' : 'Sync Products from Daraz'}
                    </button>
                </div>

                <div className="mt-3">
                    <button type="button" onClick={() => setShowMatch(v => !v)} className={`text-xs font-semibold px-3 py-1.5 border rounded-md ${matchActive ? 'bg-orange-50 border-orange-400 text-orange-700' : 'bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700 text-gray-600'}`}>
                        Advanced Filter: Account Match{matchActive ? ` (${matchMode === 'match' ? 'Match' : 'Unmatch'} · ${matchStores.length} accounts)` : ''}
                    </button>
                    {showMatch && (
                        <div className="mt-2 p-3 border rounded-md bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700 flex flex-wrap items-center gap-4 text-sm">
                            <select value={matchMode} onChange={e => setMatchMode(e.target.value as any)} className="py-1.5 px-2 border rounded-md text-sm dark:bg-zinc-900 dark:border-zinc-700">
                                <option value="">No match filter</option>
                                <option value="match">Match (active in ALL selected)</option>
                                <option value="unmatch">Unmatch (active in 1st account only)</option>
                            </select>
                            <div className="flex flex-wrap items-center gap-3">
                                {stores.map(s => (
                                    <label key={s.id} className="flex items-center gap-1.5 cursor-pointer">
                                        <input type="checkbox" checked={matchStores.includes(s.id)} onChange={e => setMatchStores(prev => e.target.checked ? [...prev, s.id] : prev.filter(x => x !== s.id))} />
                                        {s.seller_account}
                                        {matchStores[0] === s.id && matchMode === 'unmatch' && <span className="text-[10px] font-semibold text-orange-600">(source)</span>}
                                    </label>
                                ))}
                            </div>
                            {(matchMode || matchStores.length > 0) && (
                                <button type="button" onClick={() => { setMatchMode(''); setMatchStores([]) }} className="text-xs text-red-600 underline">Clear</button>
                            )}
                            <p className="w-full text-xs text-gray-500">Compares only ACTIVE listings that share the same Inventory List product. Select at least 2 seller accounts. For Unmatch, the account you tick FIRST is the source: it shows products active there but not active in the other ticked accounts (tick Balaju Shop first for the reverse). Inactive SKUs are not counted.</p>
                        </div>
                    )}
                </div>

                {syncMessage && (
                    <div className="flex items-start justify-between gap-2 text-xs bg-blue-50 border border-blue-200 text-blue-800 rounded-md px-3 py-2">
                        <span>{syncMessage}</span>
                        <button onClick={() => setSyncMessage(null)}><X size={14} /></button>
                    </div>
                )}

                {((counts.ai_queued || 0) > 0 || (counts.cross_list_running || 0) > 0) && tab !== 'cross_list' && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs bg-purple-50 border border-purple-200 text-purple-800 rounded-md px-3 py-2">
                        <div className="flex items-center gap-2">
                            <RefreshCw size={13} className="animate-spin shrink-0" />
                            <span>
                                Background AI running on server:{' '}
                                {(counts.ai_queued || 0) > 0 && <b>{counts.ai_queued} listing rewrite(s)</b>}
                                {(counts.ai_queued || 0) > 0 && (counts.cross_list_running || 0) > 0 && ' · '}
                                {(counts.cross_list_running || 0) > 0 && <b>{counts.cross_list_running} Add to Store draft(s)</b>}
                                {' '}— safe to close this tab or power off your PC.
                            </span>
                        </div>
                        {(counts.cross_list_pending || 0) > 0 && (
                            <button onClick={() => setTab('cross_list')} className="font-semibold underline text-purple-900">
                                View Add to Store Drafts
                            </button>
                        )}
                    </div>
                )}

                {/* Bulk bar */}
                {selected.size > 0 && tab !== 'unmatched' && tab !== 'cross_list' && (
                    <div className="flex flex-wrap items-center gap-2 bg-orange-50 dark:bg-orange-950/20 px-3 py-2 rounded-lg border border-orange-200">
                        <span className="text-xs font-semibold text-orange-700">{selected.size} Selected</span>
                        <button
                            disabled={!!bulkBusy}
                            onClick={() => setAddToStoreTargets(selectedListings)}
                            className="px-2.5 py-1 rounded bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium flex items-center gap-1 disabled:opacity-50"
                        >
                            <Store size={12} /> Bulk Add to Store
                        </button>
                        <button
                            disabled={!!bulkBusy}
                            onClick={bulkGenerate}
                            className="px-2.5 py-1 rounded bg-purple-600 hover:bg-purple-700 text-white text-xs font-medium flex items-center gap-1 disabled:opacity-50"
                        >
                            <Sparkles size={12} /> Bulk Generate AI
                        </button>
                        <button
                            disabled={!!bulkBusy}
                            onClick={bulkPush}
                            className="px-2.5 py-1 rounded bg-orange-500 hover:bg-orange-600 text-white text-xs font-medium flex items-center gap-1 disabled:opacity-50"
                        >
                            <UploadCloud size={12} /> Bulk Push
                        </button>
                        <button disabled={!!bulkBusy} onClick={() => setSelected(new Set())} className="px-2 py-1 text-xs text-gray-600 hover:underline">Clear</button>
                        {bulkBusy && (
                            <div className="flex items-center gap-2 text-xs text-gray-700 ml-2">
                                <RefreshCw size={12} className="animate-spin" />
                                {bulkBusy === 'generate' ? 'Generating' : 'Pushing'} {bulkProgress.done}/{bulkProgress.total}
                                <button onClick={() => { cancelRef.current = true }} className="text-red-600 hover:underline">Stop</button>
                            </div>
                        )}
                    </div>
                )}

                {bulkResults && (
                    <div className="border rounded-md p-3 text-xs space-y-1 bg-gray-50 dark:bg-zinc-800/50 max-h-48 overflow-y-auto">
                        <div className="flex justify-between font-semibold">
                            <span>
                                Done: {bulkResults.filter(r => r.ok).length} succeeded, {bulkResults.filter(r => !r.ok).length} failed
                            </span>
                            <button onClick={() => setBulkResults(null)}><X size={14} /></button>
                        </div>
                        {bulkResults.map(r => (
                            <div key={r.id} className={`flex items-start gap-1.5 ${r.ok ? 'text-green-700' : 'text-red-600'}`}>
                                {r.ok ? <CheckCircle2 size={12} className="mt-0.5" /> : <XCircle size={12} className="mt-0.5" />}
                                <span className="font-mono">{r.label}</span> <span>- {r.message}</span>
                            </div>
                        ))}
                    </div>
                )}
            </Card>
            )}

            {/* List */}
            <div className="bg-white dark:bg-zinc-900 border dark:border-zinc-800 rounded-lg shadow-sm">
                {tab === 'cross_list' ? (
                    <CrossListDraftsPanel stores={stores} onCountsChanged={() => fetchData(true)} />
                ) : (
                <>
                {tab !== 'unmatched' && (
                    <div className="flex items-center gap-2 px-4 py-2 border-b dark:border-zinc-800 text-xs text-gray-500">
                        <input type="checkbox" checked={listings.length > 0 && selected.size === listings.length} onChange={e => toggleAll(e.target.checked)} />
                        Select all on this page
                    </div>
                )}

                {loading ? (
                    <div className="p-8 text-center text-gray-500 flex justify-center items-center gap-2">
                        <RefreshCw className="animate-spin text-orange-500" size={18} /> Loading listings...
                    </div>
                ) : tab === 'unmatched' ? (
                    unmatched.length === 0 ? (
                        <div className="p-12 text-center text-gray-400 text-sm">No unmatched Daraz SKUs. Everything on Daraz exists in your Inventory List (run a sync to refresh).</div>
                    ) : (
                        <div className="divide-y divide-gray-100 dark:divide-zinc-800">
                            <div className="px-4 py-2 text-xs text-amber-700 bg-amber-50">These Daraz SKUs are not in your Inventory List, so they are not listed here. Add the SKU + seller account to an inventory product and sync again.</div>
                            {unmatched.map(u => (
                                <div key={`${u.store_id}-${u.seller_sku}`} className="p-3 flex gap-3">
                                    <img src={u.image_url || '/placeholder.png'} alt="" className="w-12 h-12 rounded object-cover border" />
                                    <div className="min-w-0 text-sm">
                                        <div className="font-semibold line-clamp-2">{u.title || '(no title)'}</div>
                                        <div className="text-xs text-gray-500 flex flex-wrap gap-x-3">
                                            <span>Seller SKU: <span className="font-mono">{u.seller_sku}</span></span>
                                            <span>Seller Account: <span className="font-semibold">{u.seller_account}</span></span>
                                            <span>Item Id: <span className="font-mono">{u.daraz_item_id}</span></span>
                                            <span>{u.status}</span>
                                        </div>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )
                ) : listings.length === 0 ? (
                    <div className="p-12 text-center text-gray-400 text-sm">
                        No listings found. {counts.all === 0 && 'Click "Sync Products from Daraz" to load your listings.'}
                    </div>
                ) : (
                    <div className="divide-y divide-gray-100 dark:divide-zinc-800">
                        {listings.map(l => {
                            const score = SCORE_STYLE[l.content_score] || SCORE_STYLE.incomplete
                            const busy = cardBusy[l.id]
                            const displayTitle = l.has_draft && l.draft_title ? l.draft_title : l.title
                            return (
                                <div key={l.id} className="p-3 flex gap-3 hover:bg-gray-50/55 dark:hover:bg-zinc-800/40">
                                    <div className="pt-1">
                                        <input type="checkbox" checked={selected.has(l.id)} onChange={e => toggleOne(l.id, e.target.checked)} />
                                    </div>
                                    <img src={l.images?.[0] || '/placeholder.png'} alt="" className="w-14 h-14 rounded object-cover border dark:border-zinc-700 shrink-0" />

                                    <div className="min-w-0 flex-1 space-y-1">
                                        <button onClick={() => setEditId(l.id)} className="font-semibold text-sm text-gray-800 dark:text-gray-100 hover:text-orange-500 text-left line-clamp-2">
                                            {displayTitle || l.product_name}
                                        </button>
                                        {l.has_draft && l.draft_title && l.draft_title !== l.title && (
                                            <div className="text-[11px] text-gray-400 line-clamp-1">Live: {l.title}</div>
                                        )}
                                        {/* Seller SKU + Seller Account under the product name */}
                                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600 dark:text-gray-400">
                                            <span>Seller SKU: <span className="font-mono font-semibold text-gray-800 dark:text-gray-200">{l.seller_sku}</span></span>
                                            <span>Seller Account: <span className="font-semibold text-gray-800 dark:text-gray-200">{l.seller_account}</span></span>
                                            <span className="text-gray-400">Item Id: <span className="font-mono">{l.daraz_item_id || '-'}</span></span>
                                        </div>
                                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                            <span className={`px-2 py-0.5 rounded-full font-semibold ${/active|live/i.test(l.status || '') ? 'bg-green-100 text-green-700' : 'bg-yellow-100 text-yellow-700'}`}>{l.removed_from_daraz ? 'Removed from Daraz' : (l.status || 'Unknown')}</span>

                                            <span className={`relative group px-2 py-0.5 rounded-full font-semibold flex items-center gap-1 ${score.cls}`}>
                                                <span className={`w-1.5 h-1.5 rounded-full ${score.dot}`} />{score.label}
                                                {l.content_missing?.length > 0 && <Info size={11} className="opacity-70" />}
                                                {l.content_missing?.length > 0 && (
                                                    <span className="absolute bottom-full left-0 mb-1 hidden group-hover:block z-30 w-52 p-2 bg-gray-900 text-white rounded-lg shadow-xl pointer-events-none font-normal">
                                                        <span className="font-bold text-amber-400 block mb-1">To improve score:</span>
                                                        {l.content_missing.map((m: string, i: number) => <span key={i} className="block">• {m}</span>)}
                                                    </span>
                                                )}
                                            </span>

                                            {l.has_draft && (
                                                <span className="px-2 py-0.5 rounded-full font-bold flex items-center gap-1 text-amber-700 bg-amber-50 border border-amber-200">
                                                    <FileText size={11} /> Draft Saved{l.draft_source === 'ai' ? ' (AI)' : l.draft_source === 'connector' ? ' (Connector)' : ''}
                                                </span>
                                            )}
                                            {l.ai_job_status === 'queued' && (
                                                <span className="px-2 py-0.5 rounded-full font-semibold flex items-center gap-1 text-blue-700 bg-blue-50 border border-blue-200">
                                                    <Clock size={11} /> AI Queued
                                                </span>
                                            )}
                                            {l.ai_job_status === 'generating' && (
                                                <span className="px-2 py-0.5 rounded-full font-semibold flex items-center gap-1 text-purple-700 bg-purple-50 border border-purple-200">
                                                    <RefreshCw size={11} className="animate-spin" /> Generating AI...
                                                </span>
                                            )}
                                            {l.ai_job_status === 'failed' && (
                                                <span className="px-2 py-0.5 rounded-full text-red-700 bg-red-50 border border-red-200 max-w-[240px] truncate" title={l.ai_job_error || 'AI failed'}>
                                                    AI Error: {l.ai_job_error || 'Failed'}
                                                </span>
                                            )}
                                            {l.last_pushed_at ? (
                                                <span className="px-2 py-0.5 rounded-full font-semibold text-green-700 bg-green-50 border border-green-200" title={new Date(l.last_pushed_at).toLocaleString()}>
                                                    Updated: {timeAgo(l.last_pushed_at)}
                                                </span>
                                            ) : l.last_updated_at ? (
                                                <span className="px-2 py-0.5 rounded-full text-gray-600 bg-gray-100" title="Last modified on Daraz">Daraz edit: {timeAgo(l.last_updated_at)}</span>
                                            ) : (
                                                <span className="px-2 py-0.5 rounded-full text-gray-500 bg-gray-100">Never updated</span>
                                            )}
                                            {l.outdated && <span className="px-2 py-0.5 rounded-full font-semibold text-orange-700 bg-orange-50 border border-orange-200">Outdated (90d+)</span>}
                                            {(() => {
                                                const specItems: string[] = (Array.isArray(l.content_missing) ? l.content_missing : [])
                                                    .filter((m: any) => typeof m === 'string' && m.startsWith('Missing spec:'))
                                                    .map((m: string) => m.replace(/^Missing spec:\s*/i, '').trim())
                                                    .filter(Boolean)
                                                if (specItems.length === 0 && l.last_push_error) {
                                                    const m = String(l.last_push_error).match(/"([^"]{2,80})"\s*can'?t\s+be\s+empty/i)
                                                    if (m?.[1]) specItems.push(m[1].trim())
                                                }
                                                if (specItems.length === 0) return null
                                                return (
                                                    <span
                                                        className="px-2 py-0.5 rounded-full font-semibold flex items-center gap-1 text-rose-700 bg-rose-50 border border-rose-200"
                                                        title={`Empty required Daraz specification(s): ${specItems.join(', ')}`}
                                                    >
                                                        <AlertTriangle size={11} /> Missing Spec: {specItems.slice(0, 2).join(', ')}
                                                        {specItems.length > 2 ? ` +${specItems.length - 2}` : ''}
                                                    </span>
                                                )
                                            })()}
                                            {l.conflict && <span className="px-2 py-0.5 rounded-full font-semibold text-red-700 bg-red-50 border border-red-200" title="Daraz text changed after this draft was saved">Changed on Daraz</span>}
                                            {l.inventory_changed && <span className="px-2 py-0.5 rounded-full text-blue-700 bg-blue-50 border border-blue-200" title="Inventory SKU/account changed. Sync to refresh.">Inventory changed - sync</span>}
                                            {l.last_push_error && <span className="px-2 py-0.5 rounded-full text-red-700 bg-red-50 border border-red-200 max-w-[260px] truncate" title={l.last_push_error}>Push error: {l.last_push_error}</span>}
                                        </div>
                                        {l.shared_item && (
                                            <div className="flex items-start gap-1 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                                                <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                                                Shared Daraz item with {(l.shared_with || []).join(', ') || 'other SKUs'}: title/description/highlights apply to ALL SKUs of this item.
                                            </div>
                                        )}
                                        {/* Compact mobile-only Daraz Sales Price & Stock summary */}
                                        <div className="flex md:hidden flex-wrap items-center gap-2 pt-0.5 text-[11px] tabular-nums">
                                            <span className="font-bold text-gray-900 dark:text-gray-100">
                                                {l.current_sales_price != null && Number(l.current_sales_price) > 0
                                                    ? `NPR ${Number(l.current_sales_price).toLocaleString()}`
                                                    : 'Price: N/A'}
                                            </span>
                                            <span
                                                className={`px-1.5 py-0.5 rounded-full font-semibold border ${
                                                    l.live_stock == null
                                                        ? 'bg-gray-100 text-gray-500 border-gray-200'
                                                        : Number(l.live_stock) === 0
                                                            ? 'bg-rose-50 text-rose-700 border-rose-200'
                                                            : Number(l.live_stock) < 15
                                                                ? 'bg-amber-50 text-amber-800 border-amber-200'
                                                                : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                                }`}
                                            >
                                                Stock: {l.live_stock != null ? Number(l.live_stock).toLocaleString() : '—'}
                                            </span>
                                        </div>
                                    </div>

                                    {/* Middle column: Current Daraz Sales Price & Stock Quantity */}
                                    <div className="hidden md:flex flex-col items-end justify-center gap-1.5 px-4 border-l border-r border-gray-100 dark:border-zinc-800/80 min-w-[175px] shrink-0">
                                        <div className="text-right tabular-nums">
                                            <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">
                                                Daraz Sales Price
                                            </div>
                                            {l.current_sales_price != null && Number(l.current_sales_price) > 0 ? (
                                                <div className="flex items-baseline justify-end gap-1.5">
                                                    <span className="text-sm font-bold text-gray-900 dark:text-gray-100">
                                                        NPR {Number(l.current_sales_price).toLocaleString()}
                                                    </span>
                                                    {l.live_mrp_price != null &&
                                                        Number(l.live_mrp_price) > Number(l.current_sales_price) && (
                                                            <span className="text-[11px] text-gray-400 line-through">
                                                                {Number(l.live_mrp_price).toLocaleString()}
                                                            </span>
                                                        )}
                                                </div>
                                            ) : (
                                                <span className="text-xs text-gray-400 italic">Price: N/A</span>
                                            )}
                                        </div>

                                        <div className="flex items-center justify-end gap-1.5">
                                            {l.live_stock !== null && l.live_stock !== undefined ? (
                                                <span
                                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold tabular-nums border ${
                                                        Number(l.live_stock) === 0
                                                            ? 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800'
                                                            : Number(l.live_stock) < 15
                                                                ? 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800'
                                                                : 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
                                                    }`}
                                                    title={
                                                        l.live_synced_at
                                                            ? `Live Daraz stock synced ${timeAgo(l.live_synced_at)}`
                                                            : 'Live Daraz stock quantity'
                                                    }
                                                >
                                                    Stock: {Number(l.live_stock).toLocaleString()}
                                                    {Number(l.live_stock) === 0
                                                        ? ' (Out)'
                                                        : Number(l.live_stock) < 15
                                                            ? ' (Low)'
                                                            : ''}
                                                </span>
                                            ) : (
                                                <span
                                                    className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-gray-100 dark:bg-zinc-800 text-gray-500 border border-gray-200 dark:border-zinc-700"
                                                    title='Click "Sync Products from Daraz" to load live stock quantity'
                                                >
                                                    Stock: —
                                                </span>
                                            )}
                                        </div>
                                    </div>

                                    <div className="flex flex-col items-end gap-1.5 shrink-0">
                                        <div className="flex items-center gap-1.5">
                                            <button onClick={() => setEditId(l.id)} className={`px-2 py-1 rounded text-xs font-semibold flex items-center gap-1 border ${l.has_draft ? 'bg-amber-100 text-amber-900 border-amber-300' : 'bg-white dark:bg-zinc-800 text-gray-700 dark:text-gray-300 border-gray-200 dark:border-zinc-700 hover:bg-gray-100'}`}>
                                                <Edit3 size={11} /> {l.has_draft ? 'Edit Draft' : 'Edit'}
                                            </button>
                                            <button disabled={!!busy} onClick={() => quickGenerate(l)} className="px-2 py-1 rounded text-xs font-semibold flex items-center gap-1 bg-purple-50 text-purple-700 border border-purple-200 hover:bg-purple-100 disabled:opacity-50">
                                                {busy === 'generate' ? <RefreshCw size={11} className="animate-spin" /> : <Sparkles size={11} />} Generate AI
                                            </button>
                                        </div>
                                        <div className="flex items-center gap-1.5">
                                            <button disabled={!!busy} onClick={() => quickPush(l)} className="px-2 py-1 rounded text-xs font-semibold flex items-center gap-1 bg-orange-500 hover:bg-orange-600 text-white disabled:opacity-50" title={l.has_draft ? 'Push saved draft to Daraz' : 'Open editor'}>
                                                {busy === 'push' ? <RefreshCw size={11} className="animate-spin" /> : <UploadCloud size={11} />} Push
                                            </button>
                                            <button onClick={() => setAddToStoreTargets([l])} className="px-2 py-1 rounded text-xs font-semibold bg-indigo-50 text-indigo-700 hover:bg-indigo-100 border border-indigo-200 flex items-center gap-1" title="Add this product to another seller account with AI-rewritten SEO text">
                                                <Store size={11} /> Add to Store
                                            </button>
                                            {l.daraz_url && (
                                                <a href={l.daraz_url} target="_blank" rel="noreferrer" className="p-1 rounded border text-gray-500 hover:text-orange-500" title="Open on Daraz"><Link2 size={12} /></a>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            )
                        })}
                    </div>
                )}

                {total > PAGE_SIZE && (
                    <div className="p-3 bg-gray-50 dark:bg-zinc-800/40 border-t dark:border-zinc-800 flex items-center justify-between text-xs font-semibold text-gray-600">
                        <div>Showing {(page - 1) * PAGE_SIZE + 1}-{Math.min(total, page * PAGE_SIZE)} of {total}</div>
                        <div className="flex items-center gap-2">
                            <button disabled={page === 1} onClick={() => setPage(p => Math.max(1, p - 1))} className="px-2.5 py-1 rounded border bg-white hover:bg-gray-100 disabled:opacity-50">Previous</button>
                            <span className="px-2 font-bold">Page {page} of {totalPages}</span>
                            <button disabled={page >= totalPages} onClick={() => setPage(p => p + 1)} className="px-2.5 py-1 rounded border bg-white hover:bg-gray-100 disabled:opacity-50">Next</button>
                        </div>
                    </div>
                )}
                </>
                )}
            </div>

            {editListing && (
                <ListingEditDrawer
                    listing={editListing}
                    onClose={() => setEditId(null)}
                    onChanged={() => fetchData()}
                />
            )}

            {addToStoreTargets && (
                <AddToStoreModal
                    listings={addToStoreTargets}
                    stores={stores}
                    onClose={() => setAddToStoreTargets(null)}
                    onQueued={count => {
                        setAddToStoreTargets(null)
                        setSelected(new Set())
                        setSyncMessage(`Queued ${count} product(s) for AI generation in Add to Store Drafts. Running in background — safe to close tab/PC!`)
                        setTab('cross_list')
                        fetchData(true)
                    }}
                />
            )}
        </div>
    )
}
