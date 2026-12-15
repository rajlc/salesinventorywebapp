'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import * as XLSX from 'xlsx'
import { Search, RefreshCw, Settings, Sparkles, Download, ScanSearch, Loader2, X, Check } from 'lucide-react'
import { PLATFORMS } from '@/lib/marketplace/common'

const PAGE_SIZE = 50

type Row = any

export default function MarketplaceTab() {
    const [platform, setPlatform] = useState<string | null>(null)
    const platformLabel = PLATFORMS.find(p => p.key === platform)?.label || ''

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
    const [showAnalysisMenu, setShowAnalysisMenu] = useState(false)
    const [panel, setPanel] = useState<null | 'duplicates' | 'issues'>(null)
    const [editRow, setEditRow] = useState<Row | null>(null)
    const [expanded, setExpanded] = useState<Set<string>>(new Set())

    const fetchData = useCallback(async (silent = false) => {
        if (!platform) return
        if (!silent) setLoading(true)
        try {
            const params = new URLSearchParams({ platform, search, status, offset: String((page - 1) * PAGE_SIZE), limit: String(PAGE_SIZE) })
            const res = await fetch(`/api/marketplace/products?${params}`).then(r => r.json())
            if (res.success) { setRows(res.products); setTotal(res.total); setCounts(res.counts) }
            else setMsg(res.error || 'Failed to load')
        } catch (e: any) { setMsg(e.message) } finally { if (!silent) setLoading(false) }
    }, [platform, search, status, page])

    useEffect(() => { fetchData() }, [fetchData])
    useEffect(() => { setPage(1); setSelected(new Set()) }, [platform, search, status])

    // While AI jobs run: poll, and nudge the server worker (safe: jobs are claimed atomically)
    const running = (counts.queued || 0) > 0
    const nudge = useRef(0)
    useEffect(() => {
        if (!running || !platform) return
        const t = setInterval(async () => {
            nudge.current++
            if (nudge.current % 3 === 0) fetch('/api/marketplace/process', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ platform }) }).catch(() => { })
            fetchData(true)
        }, 6000)
        return () => clearInterval(t)
    }, [running, platform, fetchData])

    const generate = async (ids: string[], allPending = false) => {
        if (!platform) return
        setBusy('generate'); setMsg(null)
        try {
            const res = await fetch('/api/marketplace/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ platform, ids, allPending }) }).then(r => r.json())
            if (res.success) { setMsg(`${res.queuedCount} product(s) queued. AI runs in the background - you can close this page.`); setSelected(new Set()); fetchData(true) }
            else setMsg(res.error || 'Failed to queue')
        } finally { setBusy('') }
    }

    const doExport = async () => {
        if (!platform) return
        setBusy('export'); setMsg(null)
        try {
            const res = await fetch(`/api/marketplace/export?platform=${platform}`).then(r => r.json())
            if (!res.success) { setMsg(res.error || 'Export failed'); return }
            if (res.rows.length === 0) { setMsg('Nothing to export: no product has finished AI generation with all fields filled.'); return }
            const data = res.rows.map((r: any) => ({
                'S.N': r.sn, 'Image 1': r.images[0] || '', 'Image 2': r.images[1] || '', 'Image 3': r.images[2] || '', 'Facebook Title': r.title, 'Product ID': r.code,
                'Marketplace Category': r.category, 'Description': r.description, 'Marketplace Price': r.price
            }))
            const ws = XLSX.utils.json_to_sheet(data)
            ws['!cols'] = [{ wch: 6 }, { wch: 50 }, { wch: 50 }, { wch: 50 }, { wch: 50 }, { wch: 14 }, { wch: 28 }, { wch: 80 }, { wch: 16 }]
            const wb = XLSX.utils.book_new()
            XLSX.utils.book_append_sheet(wb, ws, 'Products')
            XLSX.writeFile(wb, `${platform}-marketplace-${new Date().toISOString().slice(0, 10)}.xlsx`)
            setMsg(`Exported ${res.rows.length} product(s). Skipped ${res.skipped} (not AI-complete, empty fields or duplicate).`)
        } finally { setBusy('') }
    }

    const toggle = (id: string) => setSelected(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))

    if (!platform) {
        return (
            <div className="space-y-3">
                <p className="text-sm text-slate-500">Choose a marketplace:</p>
                <div className="flex gap-2 flex-wrap">
                    {PLATFORMS.map(p => (
                        <button key={p.key} onClick={() => setPlatform(p.key)} className="px-4 py-2 rounded-lg border bg-white dark:bg-zinc-900 text-sm font-semibold hover:border-orange-400 hover:text-orange-600">
                            {p.label}
                        </button>
                    ))}
                </div>
            </div>
        )
    }

    return (
        <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
                <button onClick={() => setPlatform(null)} className="text-xs text-slate-500 underline">Marketplaces</button>
                <span className="text-slate-400">/</span>
                <span className="text-sm font-semibold">{platformLabel}</span>
                <div className="ml-auto flex flex-wrap items-center gap-2">
                    <button onClick={() => setShowSettings(true)} className="h-8 px-3 rounded-md border text-xs font-medium flex items-center gap-1.5 bg-white dark:bg-zinc-900"><Settings size={13} /> Settings</button>
                    <div className="relative">
                        <button onClick={() => setShowAnalysisMenu(v => !v)} className="h-8 px-3 rounded-md border text-xs font-medium flex items-center gap-1.5 bg-white dark:bg-zinc-900"><ScanSearch size={13} /> AI Analysis</button>
                        {showAnalysisMenu && (
                            <div className="absolute right-0 mt-1 w-52 bg-white dark:bg-zinc-900 border rounded-md shadow-lg z-20 text-xs">
                                <button className="w-full text-left px-3 py-2 hover:bg-slate-50 dark:hover:bg-zinc-800" onClick={() => { setPanel('duplicates'); setShowAnalysisMenu(false) }}>Duplicate Products</button>
                                <button className="w-full text-left px-3 py-2 hover:bg-slate-50 dark:hover:bg-zinc-800" onClick={() => { setPanel('issues'); setShowAnalysisMenu(false) }}>All Products Analysis</button>
                            </div>
                        )}
                    </div>
                    <button onClick={doExport} disabled={busy === 'export'} className="h-8 px-3 rounded-md border text-xs font-medium flex items-center gap-1.5 bg-white dark:bg-zinc-900 disabled:opacity-50">
                        {busy === 'export' ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />} Export
                    </button>
                </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex-1 min-w-[220px]">
                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input
                        value={searchInput} onChange={e => setSearchInput(e.target.value)}
                        onKeyDown={e => e.key === 'Enter' && setSearch(searchInput)} onBlur={() => setSearch(searchInput)}
                        placeholder="Search name, Product ID or SKU (comma for many)"
                        className="w-full pl-9 pr-3 py-2 border rounded-md text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700"
                    />
                </div>
                <select value={status} onChange={e => setStatus(e.target.value)} className="py-2 px-3 border rounded-md text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700">
                    <option value="all">All ({counts.total || 0})</option>
                    <option value="pending">Not generated ({counts.pending || 0})</option>
                    <option value="queued">AI running ({counts.queued || 0})</option>
                    <option value="done">AI done ({counts.done || 0})</option>
                    <option value="failed">Failed ({counts.failed || 0})</option>
                </select>
                <button onClick={() => fetchData()} className="p-2 border rounded-md text-slate-600" title="Refresh"><RefreshCw size={16} className={loading ? 'animate-spin' : ''} /></button>
                <button
                    onClick={() => generate(Array.from(selected))}
                    disabled={selected.size === 0 || busy === 'generate'}
                    className="h-9 px-3 rounded-md bg-purple-600 hover:bg-purple-700 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-40"
                >
                    <Sparkles size={13} /> Generate AI{selected.size > 0 ? ` (${selected.size})` : ''}
                </button>
                <button
                    onClick={() => { if (confirm(`Queue AI for all ${counts.pending || 0} products that are not generated yet?`)) generate([], true) }}
                    disabled={!counts.pending || busy === 'generate'}
                    className="h-9 px-3 rounded-md border border-purple-300 text-purple-700 text-xs font-semibold disabled:opacity-40"
                >Generate all pending</button>
            </div>

            {running && (
                <div className="text-xs px-3 py-2 rounded-md bg-purple-50 text-purple-800 border border-purple-200 flex items-center gap-2">
                    <Loader2 size={12} className="animate-spin" /> AI is generating {counts.queued} product(s) in the background. It continues even if you close this tab.
                </div>
            )}
            {msg && <div className="text-xs px-3 py-2 rounded-md bg-blue-50 text-blue-800 border border-blue-200 flex justify-between"><span>{msg}</span><button onClick={() => setMsg(null)}><X size={12} /></button></div>}

            <div className="bg-white dark:bg-zinc-900 border rounded-lg overflow-x-auto">
                <table className="w-full text-xs">
                    <thead className="bg-slate-50 dark:bg-zinc-800 text-slate-600 text-left">
                        <tr>
                            <th className="p-2 w-8"><input type="checkbox" checked={rows.length > 0 && rows.every(r => selected.has(r.productId))} onChange={e => setSelected(e.target.checked ? new Set(rows.map(r => r.productId)) : new Set())} /></th>
                            <th className="p-2">Image</th>
                            <th className="p-2 min-w-[180px]">Product</th>
                            <th className="p-2 min-w-[220px]">Highlights / Description (Daraz)</th>
                            <th className="p-2 w-24">Daraz Price</th>
                            <th className="p-2 min-w-[200px]">Facebook Title</th>
                            <th className="p-2 min-w-[240px]">Description</th>
                            <th className="p-2 min-w-[130px]">Category</th>
                            <th className="p-2 w-24">Mkt Price</th>
                            <th className="p-2 w-28">Action</th>
                        </tr>
                    </thead>
                    <tbody>
                        {rows.length === 0 && (
                            <tr><td colSpan={10} className="p-10 text-center text-slate-400">{loading ? 'Loading...' : 'No active Daraz products found.'}</td></tr>
                        )}
                        {rows.map(r => {
                            const done = r.ai_status === 'done'
                            const g = done ? 'text-green-700 dark:text-green-400' : ''
                            const open = expanded.has(r.productId)
                            return (
                                <tr key={r.productId} className="border-t align-top">
                                    <td className="p-2"><input type="checkbox" checked={selected.has(r.productId)} onChange={() => toggle(r.productId)} /></td>
                                    <td className="p-2">{r.images[0] ? <img src={r.images[0]} alt="" className="w-14 h-14 object-cover rounded border" /> : <div className="w-14 h-14 bg-slate-100 rounded" />}</td>
                                    <td className="p-2">
                                        <div className="font-medium text-slate-900 dark:text-zinc-100">{r.name}</div>
                                        <div className="text-slate-500 mt-0.5">ID: <span className="font-mono">{r.code || '-'}</span></div>
                                        <div className="text-slate-400 mt-0.5">{r.skus.slice(0, 4).join(', ')}</div>
                                    </td>
                                    <td className="p-2 text-slate-600">
                                        <div className={open ? '' : 'line-clamp-3'}>
                                            {r.highlights && <div className="mb-1"><b>Highlights:</b> {r.highlights}</div>}
                                            <div>{r.description}</div>
                                        </div>
                                        <button className="text-orange-600 mt-0.5" onClick={() => setExpanded(prev => { const n = new Set(prev); n.has(r.productId) ? n.delete(r.productId) : n.add(r.productId); return n })}>{open ? 'less' : 'more'}</button>
                                    </td>
                                    <td className="p-2 font-medium">{r.daraz_price ? `Rs. ${r.daraz_price}` : '-'}</td>
                                    <td className={`p-2 font-medium ${g}`}>{r.title || <span className="text-slate-300">-</span>}</td>
                                    <td className={`p-2 ${g}`}><div className={open ? 'whitespace-pre-line' : 'line-clamp-4 whitespace-pre-line'}>{r.mp_description || <span className="text-slate-300">-</span>}</div></td>
                                    <td className={`p-2 ${g}`}>{r.category || <span className="text-slate-300">-</span>}</td>
                                    <td className={`p-2 font-semibold ${g}`}>{r.price ? `Rs. ${r.price}` : <span className="text-slate-300">{r.suggested_price ? `(${r.suggested_price})` : '-'}</span>}</td>
                                    <td className="p-2 space-y-1">
                                        {r.ai_status === 'queued' || r.ai_status === 'generating' ? (
                                            <span className="inline-flex items-center gap-1 text-purple-600"><Loader2 size={12} className="animate-spin" /> {r.ai_status === 'queued' ? 'Queued' : 'Generating'}</span>
                                        ) : (
                                            <button onClick={() => generate([r.productId])} className="px-2 py-1 rounded border border-purple-300 text-purple-700 font-semibold flex items-center gap-1"><Sparkles size={11} /> {done ? 'Redo AI' : 'Generate AI'}</button>
                                        )}
                                        {done && <div className="text-green-600 flex items-center gap-1"><Check size={11} /> AI done</div>}
                                        {r.ai_status === 'failed' && <div className="text-red-600" title={r.ai_error || ''}>Failed</div>}
                                        {r.ai_error && r.ai_status !== 'failed' && <div className="text-amber-600" title={r.ai_error}>Note</div>}
                                        <button onClick={() => setEditRow(r)} className="px-2 py-1 rounded border text-slate-600">Edit</button>
                                    </td>
                                </tr>
                            )
                        })}
                    </tbody>
                </table>
            </div>

            <div className="flex items-center justify-between text-xs text-slate-500">
                <span>{total} product(s)</span>
                <div className="flex items-center gap-2">
                    <button disabled={page <= 1} onClick={() => setPage(p => p - 1)} className="px-2 py-1 border rounded disabled:opacity-40">Prev</button>
                    <span>{page} / {pages}</span>
                    <button disabled={page >= pages} onClick={() => setPage(p => p + 1)} className="px-2 py-1 border rounded disabled:opacity-40">Next</button>
                </div>
            </div>

            {showSettings && <SettingsModal platform={platform} onClose={() => { setShowSettings(false); fetchData(true) }} />}
            {panel && <AnalysisModal platform={platform} kind={panel} onClose={() => { setPanel(null); fetchData(true) }} />}
            {editRow && <EditModal platform={platform} row={editRow} onClose={() => setEditRow(null)} onSaved={() => { setEditRow(null); fetchData(true) }} />}
        </div>
    )
}

function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
    return (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
            <div className={`bg-white dark:bg-zinc-900 rounded-lg shadow-xl w-full ${wide ? 'max-w-4xl' : 'max-w-2xl'} max-h-[90vh] flex flex-col`}>
                <div className="flex items-center justify-between px-4 py-3 border-b">
                    <h3 className="font-semibold text-sm">{title}</h3>
                    <button onClick={onClose}><X size={16} /></button>
                </div>
                <div className="p-4 overflow-y-auto text-sm">{children}</div>
            </div>
        </div>
    )
}

function SettingsModal({ platform, onClose }: { platform: string; onClose: () => void }) {
    const [s, setS] = useState<any>(null)
    const [catText, setCatText] = useState('')
    const [saving, setSaving] = useState(false)
    const [err, setErr] = useState('')
    const [showApi, setShowApi] = useState(false)

    useEffect(() => {
        fetch(`/api/marketplace/settings?platform=${platform}`).then(r => r.json()).then(res => {
            if (res.success) { setS(res.settings); setCatText((res.settings.categories || []).join('\n')) }
            else setErr(res.error || 'Failed to load')
        })
    }, [platform])

    const save = async () => {
        setSaving(true); setErr('')
        const settings = { ...s, categories: catText.split('\n').map((c: string) => c.trim()).filter(Boolean) }
        const res = await fetch('/api/marketplace/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ platform, settings }) }).then(r => r.json())
        setSaving(false)
        if (res.success) onClose(); else setErr(res.error || 'Save failed')
    }

    const lbl = 'block text-xs font-semibold text-slate-600 mb-1'
    const inp = 'w-full border rounded-md px-3 py-2 text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700'
    return (
        <Modal title="Facebook Marketplace Settings" onClose={onClose} wide>
            {!s ? <div className="p-6 text-center text-slate-400">{err || 'Loading...'}</div> : (
                <div className="space-y-4">
                    <div>
                        <div className="flex justify-end"><button type="button" onClick={() => setShowApi(true)} className="px-3 py-1.5 border border-blue-300 text-blue-700 rounded-md text-xs font-semibold">API & Instruction</button></div>
                        {showApi && <ApiModal platform={platform} onClose={() => setShowApi(false)} />}
                        <label className={lbl}>Facebook Categories (one per line - AI may only use these)</label>
                        <textarea rows={6} value={catText} onChange={e => setCatText(e.target.value)} className={inp} placeholder={'Toys & Games\nHome & Garden\nHome Decor'} />
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                        <div>
                            <label className={lbl}>Discount from Daraz sales price (%)</label>
                            <input type="number" min={0} max={95} value={s.discount_percent} onChange={e => setS({ ...s, discount_percent: Number(e.target.value) })} className={inp} />
                        </div>
                        <div>
                            <label className={lbl}>Round price to nearest</label>
                            <input type="number" min={1} value={s.round_step} onChange={e => setS({ ...s, round_step: Number(e.target.value) })} className={inp} />
                        </div>
                    </div>
                    <div>
                        <label className={lbl}>AI Instruction for this marketplace</label>
                        <textarea rows={12} value={s.ai_instruction} onChange={e => setS({ ...s, ai_instruction: e.target.value })} className={inp + ' font-mono text-xs'} />
                    </div>
                    <div>
                        <label className={lbl}>Description End (added at the end of every description: location, phone...)</label>
                        <textarea rows={4} value={s.description_end} onChange={e => setS({ ...s, description_end: e.target.value })} className={inp} placeholder={'Location: Kathmandu\nCall/WhatsApp: 98XXXXXXXX'} />
                    </div>
                    {err && <div className="text-red-600 text-xs">{err}</div>}
                    <div className="flex justify-end gap-2">
                        <button onClick={onClose} className="px-3 py-2 border rounded-md text-xs">Cancel</button>
                        <button onClick={save} disabled={saving} className="px-4 py-2 rounded-md bg-orange-500 text-white text-xs font-semibold disabled:opacity-50">{saving ? 'Saving...' : 'Save Settings'}</button>
                    </div>
                </div>
            )}
        </Modal>
    )
}

function EditModal({ platform, row, onClose, onSaved }: { platform: string; row: Row; onClose: () => void; onSaved: () => void }) {
    const [title, setTitle] = useState(row.title || '')
    const [description, setDescription] = useState(row.mp_description || '')
    const [category, setCategory] = useState(row.category || '')
    const [price, setPrice] = useState(row.price ?? row.suggested_price ?? '')
    const [cats, setCats] = useState<string[]>([])
    const [saving, setSaving] = useState(false)
    const [err, setErr] = useState('')

    useEffect(() => {
        fetch(`/api/marketplace/settings?platform=${platform}`).then(r => r.json()).then(res => { if (res.success) setCats(res.settings.categories || []) })
    }, [platform])

    const save = async () => {
        setSaving(true); setErr('')
        const res = await fetch('/api/marketplace/update', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ platform, productId: row.productId, fields: { title, description, category, price: price === '' ? null : Number(price) } })
        }).then(r => r.json())
        setSaving(false)
        if (res.success) onSaved(); else setErr(res.error || 'Save failed')
    }
    const inp = 'w-full border rounded-md px-3 py-2 text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700'
    return (
        <Modal title={`Edit: ${row.name}`} onClose={onClose}>
            <div className="space-y-3">
                <div><label className="text-xs font-semibold">Facebook Title</label><input value={title} onChange={e => setTitle(e.target.value)} className={inp} /></div>
                <div><label className="text-xs font-semibold">Description</label><textarea rows={10} value={description} onChange={e => setDescription(e.target.value)} className={inp} /></div>
                <div className="grid grid-cols-2 gap-3">
                    <div>
                        <label className="text-xs font-semibold">Marketplace Category</label>
                        <select value={category} onChange={e => setCategory(e.target.value)} className={inp}>
                            <option value="">-</option>
                            {cats.map(c => <option key={c} value={c}>{c}</option>)}
                        </select>
                    </div>
                    <div><label className="text-xs font-semibold">Marketplace Price</label><input type="number" value={price} onChange={e => setPrice(e.target.value)} className={inp} /></div>
                </div>
                <p className="text-[11px] text-slate-400">Saving edits does not mark the product as AI-complete; use Generate AI for that.</p>
                {err && <div className="text-red-600 text-xs">{err}</div>}
                <div className="flex justify-end gap-2">
                    <button onClick={onClose} className="px-3 py-2 border rounded-md text-xs">Cancel</button>
                    <button onClick={save} disabled={saving} className="px-4 py-2 rounded-md bg-orange-500 text-white text-xs font-semibold disabled:opacity-50">{saving ? 'Saving...' : 'Save'}</button>
                </div>
            </div>
        </Modal>
    )
}

function AnalysisModal({ platform, kind, onClose }: { platform: string; kind: 'duplicates' | 'issues'; onClose: () => void }) {
    const [loading, setLoading] = useState(true)
    const [data, setData] = useState<any>(null)
    const [err, setErr] = useState('')
    const [busyKey, setBusyKey] = useState('')
    const [fixed, setFixed] = useState<Set<string>>(new Set())

    useEffect(() => {
        setLoading(true)
        fetch(`/api/marketplace/${kind}?platform=${platform}`).then(r => r.json()).then(res => {
            if (res.success) setData(res); else setErr(res.error || 'Analysis failed')
        }).catch(e => setErr(e.message)).finally(() => setLoading(false))
    }, [platform, kind])

    const decide = async (a: any, b: any, decision: 'duplicate' | 'not_duplicate') => {
        const key = `${a.productId}|${b.productId}`
        setBusyKey(key)
        const res = await fetch('/api/marketplace/decide', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ platform, a: a.productId, b: b.productId, decision }) }).then(r => r.json())
        setBusyKey('')
        if (res.success) setData((d: any) => ({ ...d, pairs: d.pairs.filter((p: any) => !(p.a.productId === a.productId && p.b.productId === b.productId)) }))
        else setErr(res.error || 'Failed')
    }

    const fix = async (issue: any) => {
        setBusyKey(issue.id)
        const res = await fetch('/api/marketplace/fix', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ platform, productId: issue.productId, fix: issue.fix }) }).then(r => r.json())
        setBusyKey('')
        if (res.success) setFixed(prev => new Set(prev).add(issue.id)); else setErr(res.error || 'Fix failed')
    }

    const fixAll = async () => {
        for (const i of (data?.issues || []).filter((x: any) => !fixed.has(x.id))) { await fix(i) }
    }

    return (
        <Modal title={kind === 'duplicates' ? 'Duplicate Products Analysis' : 'All Products Analysis'} onClose={onClose} wide>
            {loading ? <div className="p-8 text-center text-slate-400 flex items-center justify-center gap-2"><Loader2 className="animate-spin" size={16} /> Analysing products...</div> : err && !data ? <div className="text-red-600">{err}</div> : kind === 'duplicates' ? (
                <div className="space-y-3">
                    <p className="text-xs text-slate-500">Scanned {data.scanned} products. Mark as Duplicate hides the right-hand product from the list and export permanently. Not Duplicate is remembered, so it is not flagged again.</p>
                    {err && <div className="text-red-600 text-xs">{err}</div>}
                    {data.pairs.length === 0 && <div className="p-8 text-center text-green-600">No duplicate products found.</div>}
                    {data.pairs.map((p: any) => {
                        const key = `${p.a.productId}|${p.b.productId}`
                        return (
                            <div key={key} className="border rounded-md p-3 flex flex-col md:flex-row gap-3 md:items-center">
                                {[p.a, p.b].map((x: any, i: number) => (
                                    <div key={x.productId} className="flex-1 flex gap-2 items-start">
                                        {x.image ? <img src={x.image} alt="" className="w-12 h-12 rounded border object-cover" /> : <div className="w-12 h-12 bg-slate-100 rounded" />}
                                        <div className="min-w-0">
                                            <div className="text-xs font-medium">{x.name}</div>
                                            <div className="text-[11px] text-slate-500">ID {x.code} {i === 1 ? '(will be hidden)' : '(kept)'}</div>
                                            <div className="text-[11px] text-slate-400">{x.skus.join(', ')}</div>
                                        </div>
                                    </div>
                                ))}
                                <div className="text-xs font-semibold text-orange-600">{p.similarity}% match</div>
                                <div className="flex gap-2">
                                    <button disabled={busyKey === key} onClick={() => decide(p.a, p.b, 'duplicate')} className="px-3 py-1.5 rounded bg-red-600 text-white text-xs font-semibold disabled:opacity-50">Mark as Duplicate</button>
                                    <button disabled={busyKey === key} onClick={() => decide(p.a, p.b, 'not_duplicate')} className="px-3 py-1.5 rounded border text-xs font-semibold disabled:opacity-50">Not Duplicate</button>
                                </div>
                            </div>
                        )
                    })}
                    {data.truncated && <p className="text-xs text-slate-400">Showing the first 300 matches. Resolve these and run again.</p>}
                </div>
            ) : (
                <div className="space-y-3">
                    <div className="flex items-center justify-between">
                        <p className="text-xs text-slate-500">Scanned {data.scanned} products - {data.issues.length} issue(s).</p>
                        {data.issues.length > 0 && <button onClick={fixAll} className="px-3 py-1.5 rounded bg-green-600 text-white text-xs font-semibold">Fix all</button>}
                    </div>
                    {err && <div className="text-red-600 text-xs">{err}</div>}
                    {data.issues.length === 0 && <div className="p-8 text-center text-green-600">No problems found.</div>}
                    {data.issues.map((i: any) => (
                        <div key={i.id} className={`border rounded-md p-3 text-xs flex flex-col md:flex-row gap-3 md:items-center ${fixed.has(i.id) ? 'opacity-50' : ''}`}>
                            <div className="flex-1 min-w-0">
                                <div className="font-medium text-slate-900 dark:text-zinc-100">{i.name} <span className="text-slate-400">(ID {i.code})</span></div>
                                <div className={i.severity === 'error' ? 'text-red-600' : 'text-amber-600'}><b>{i.field}:</b> {i.problem}</div>
                                <div className="text-slate-600"><b>Solution:</b> {i.solution}</div>
                            </div>
                            <button disabled={fixed.has(i.id) || busyKey === i.id} onClick={() => fix(i)} className="px-3 py-1.5 rounded bg-green-600 text-white font-semibold disabled:opacity-50">
                                {fixed.has(i.id) ? (i.fix === 'regenerate' ? 'Queued' : 'Fixed') : busyKey === i.id ? '...' : 'Fix'}
                            </button>
                        </div>
                    ))}
                </div>
            )}
        </Modal>
    )
}

function buildApiDoc(origin: string, platform: string, apiKey?: string, secret?: string) {
    return `# Marketplace Products API (${platform})

Read-only REST API that returns products that are fully generated for the marketplace
(Marketplace Title, Description, Category and Price all present, with at least one image).

## Base URL
${origin}/api/public/marketplace/products

## Authentication
Send both headers on every request:
  X-API-Key: ${apiKey || '<YOUR_API_KEY>'}
  X-API-Secret: ${secret || '<YOUR_API_SECRET>'}
(Alternative: "Authorization: Bearer <secret>" together with X-API-Key.)
Keep the secret on your server. Do not put it in public browser code.

## Request
GET ${origin}/api/public/marketplace/products?limit=50&offset=0

Query parameters (all optional):
  limit          1-100, default 50
  offset         default 0 (use for pagination: offset += limit until offset >= total)
  product_id     return only the product with this inventory Product ID
  updated_since  ISO date/time; only products generated/updated on or after it

## Response (200)
{
  "success": true,
  "platform": "${platform}",
  "total": 120,
  "offset": 0,
  "limit": 50,
  "products": [
    {
      "product_id": "P-1001",
      "title": "Marketplace title",
      "description": "Marketplace description (plain text, includes seller contact end text)",
      "category": "Marketplace category",
      "price": 1250,
      "currency": "NPR",
      "images": ["https://.../1.jpg", "https://.../2.jpg"],
      "updated_at": "2026-12-15T05:00:00.000Z"
    }
  ]
}

## Errors
  401 {"success": false, "error": "Invalid or revoked API key / secret"}
  500 {"success": false, "error": "Server error"}

## Example (curl)
curl "${origin}/api/public/marketplace/products?limit=20" \\
  -H "X-API-Key: ${apiKey || '<YOUR_API_KEY>'}" \\
  -H "X-API-Secret: ${secret || '<YOUR_API_SECRET>'}"

## Example (JavaScript, server side)
const res = await fetch("${origin}/api/public/marketplace/products?limit=100", {
  headers: { "X-API-Key": process.env.MP_API_KEY, "X-API-Secret": process.env.MP_API_SECRET }
});
const { products, total } = await res.json();

## Notes for the AI / developer using this document
- Show every image in "images" (the first one is the main image).
- Only products that are completely generated are returned; products still being prepared never appear.
- Prices are final marketplace prices in NPR; do not apply any further discount.
- Cache results for a short time (30-60 s) and paginate with limit/offset.
`
}

function ApiModal({ platform, onClose }: { platform: string; onClose: () => void }) {
    const [keys, setKeys] = useState<any[]>([])
    const [name, setName] = useState('')
    const [fresh, setFresh] = useState<{ api_key: string; secret: string } | null>(null)
    const [busy, setBusy] = useState(false)
    const [err, setErr] = useState('')
    const [copied, setCopied] = useState('')
    const origin = typeof window !== 'undefined' ? window.location.origin : ''

    const load = useCallback(() => {
        fetch(`/api/marketplace/keys?platform=${platform}`).then(r => r.json()).then(res => { if (res.success) setKeys(res.keys); else setErr(res.error || 'Failed') })
    }, [platform])
    useEffect(() => { load() }, [load])

    const post = (action: string, body: any) => fetch(`/api/marketplace/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ platform, ...body }) }).then(r => r.json())

    const create = async () => {
        setBusy(true); setErr('')
        const res = await post('key-create', { name })
        setBusy(false)
        if (res.success) { setFresh({ api_key: res.api_key, secret: res.secret }); setName(''); load() } else setErr(res.error || 'Failed')
    }
    const revoke = async (id: string) => {
        if (!confirm('Revoke this key? Websites using it will stop working immediately.')) return
        const res = await post('key-revoke', { id })
        if (res.success) load(); else setErr(res.error || 'Failed')
    }
    const copy = (label: string, text: string) => { navigator.clipboard.writeText(text); setCopied(label); setTimeout(() => setCopied(''), 1500) }

    const doc = buildApiDoc(origin, platform, fresh?.api_key, fresh?.secret)
    return (
        <Modal title="API & Instruction" onClose={onClose} wide>
            <div className="space-y-4">
                {err && <div className="text-red-600 text-xs">{err}</div>}
                <div className="flex gap-2">
                    <input value={name} onChange={e => setName(e.target.value)} placeholder="Key name (e.g. My Website)" className="flex-1 border rounded-md px-3 py-2 text-sm bg-gray-50 dark:bg-zinc-800 dark:border-zinc-700" />
                    <button onClick={create} disabled={busy} className="px-4 py-2 rounded-md bg-blue-600 text-white text-xs font-semibold disabled:opacity-50">{busy ? 'Generating...' : 'Generate API Key & Secret'}</button>
                </div>

                {fresh && (
                    <div className="border border-green-300 bg-green-50 dark:bg-green-950/30 rounded-md p-3 text-xs space-y-2">
                        <div className="font-semibold text-green-800">Copy the secret now - it will not be shown again.</div>
                        <div className="flex items-center gap-2"><span className="w-20 font-semibold">API Key</span><code className="flex-1 break-all">{fresh.api_key}</code><button onClick={() => copy('key', fresh.api_key)} className="px-2 py-1 border rounded">{copied === 'key' ? 'Copied' : 'Copy'}</button></div>
                        <div className="flex items-center gap-2"><span className="w-20 font-semibold">Secret</span><code className="flex-1 break-all">{fresh.secret}</code><button onClick={() => copy('secret', fresh.secret)} className="px-2 py-1 border rounded">{copied === 'secret' ? 'Copied' : 'Copy'}</button></div>
                    </div>
                )}

                <div>
                    <div className="text-xs font-semibold mb-1">Existing keys</div>
                    {keys.length === 0 ? <div className="text-xs text-slate-400">No keys yet.</div> : (
                        <table className="w-full text-xs border rounded">
                            <thead className="bg-slate-50 dark:bg-zinc-800 text-left"><tr><th className="p-2">Name</th><th className="p-2">API Key</th><th className="p-2">Created</th><th className="p-2">Last used</th><th className="p-2"></th></tr></thead>
                            <tbody>
                                {keys.map(k => (
                                    <tr key={k.id} className="border-t">
                                        <td className="p-2">{k.name}</td>
                                        <td className="p-2 font-mono">{k.api_key}</td>
                                        <td className="p-2">{new Date(k.created_at).toLocaleDateString()}</td>
                                        <td className="p-2">{k.last_used_at ? new Date(k.last_used_at).toLocaleString() : '-'}</td>
                                        <td className="p-2">{k.revoked_at ? <span className="text-red-600">Revoked</span> : <button onClick={() => revoke(k.id)} className="text-red-600 underline">Revoke</button>}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    )}
                </div>

                <div>
                    <div className="flex items-center justify-between mb-1">
                        <div className="text-xs font-semibold">API Document (paste this into your other website / give it to your AI)</div>
                        <button onClick={() => copy('doc', doc)} className="px-2 py-1 border rounded text-xs">{copied === 'doc' ? 'Copied' : 'Copy document'}</button>
                    </div>
                    <pre className="text-[11px] bg-slate-50 dark:bg-zinc-800 border rounded-md p-3 overflow-auto max-h-80 whitespace-pre-wrap">{doc}</pre>
                    {!fresh && <p className="text-[11px] text-slate-400 mt-1">Generate a key to have your key and secret filled into this document automatically.</p>}
                </div>
            </div>
        </Modal>
    )
}

