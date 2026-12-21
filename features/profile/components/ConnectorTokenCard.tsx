'use client'

import React, { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Check, Copy, KeyRound, Plus, RefreshCw, ShieldCheck, Trash2, Lock } from 'lucide-react'
import { usePermissions } from '@/lib/permissions/PermissionContext'

type TokenScope = 'read' | 'write' | 'qc'

const ALL_SCOPES: Array<{ id: TokenScope; label: string; desc: string }> = [
    { id: 'read', label: 'read', desc: 'Read counts, queues, details, pricing, stores & suppliers' },
    { id: 'write', label: 'write', desc: 'Create drafts, upload/reorder images, edit fields, AI & flags' },
    { id: 'qc', label: 'qc', desc: 'Mark listings as QC Pass (never publishes to Daraz)' },
]

export function ConnectorTokenCard() {
    const { userRole, hasPermission } = usePermissions()
    const canUseConnector = userRole === 'admin' || hasPermission('Daraz Listing')
    const [busy, setBusy] = useState(false)
    const [copiedKey, setCopiedKey] = useState<string | null>(null)
    const [tokenLabel, setTokenLabel] = useState('Muse AI Automation')
    const [selectedScopes, setSelectedScopes] = useState<TokenScope[]>(['read', 'write', 'qc'])
    const [newlyGeneratedToken, setNewlyGeneratedToken] = useState<{ token: string; label: string } | null>(null)

    const { data, isLoading, refetch } = useQuery({
        queryKey: ['my-connector-tokens'],
        enabled: canUseConnector,
        queryFn: async () => {
            const res = await fetch('/api/connector-tokens')
            if (!res.ok) return { tokens: [], scope: null }
            return await res.json()
        }
    })

    if (!canUseConnector) return null

    const tokens = data?.tokens || []
    const scope = data?.scope || null
    const appOrigin = typeof window !== 'undefined' ? window.location.origin : ''
    const connectorV1BaseUrl = appOrigin ? `${appOrigin}/api/connector/v1` : '/api/connector/v1'

    const toggleScope = (s: TokenScope) => {
        setSelectedScopes(prev => {
            if (prev.includes(s)) {
                const next = prev.filter(x => x !== s)
                return next.length > 0 ? next : ['read']
            }
            return [...prev, s]
        })
    }

    const handleGenerate = async () => {
        setBusy(true)
        try {
            const labelToUse = tokenLabel.trim() || 'AI Connector Token'
            const res = await fetch('/api/connector-tokens', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    label: labelToUse,
                    scopes: selectedScopes,
                })
            })
            const json = await res.json()
            if (!res.ok) throw new Error(json.error || 'Failed to generate token')
            if (json.token) {
                setNewlyGeneratedToken({ token: json.token, label: labelToUse })
            }
            await refetch()
        } catch (err: any) {
            alert(err.message || 'Failed to generate token')
        } finally {
            setBusy(false)
        }
    }

    const handleRevoke = async (id: string) => {
        if (!window.confirm('Revoke this AI Connector token? Connected Muse AI / ChatGPT / Claude sessions using it will stop working immediately.')) return
        setBusy(true)
        try {
            await fetch(`/api/connector-tokens?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
            await refetch()
        } finally {
            setBusy(false)
        }
    }

    const copyText = (value: string, key: string) => {
        navigator.clipboard.writeText(value)
        setCopiedKey(key)
        setTimeout(() => setCopiedKey(null), 2000)
    }

    return (
        <div className="bg-white dark:bg-zinc-800 rounded-xl border border-gray-200 dark:border-zinc-700 p-5 mb-6 shadow-xs">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
                <div className="flex items-center gap-2.5">
                    <div className="p-2 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400">
                        <KeyRound size={18} />
                    </div>
                    <div>
                        <h3 className="text-base font-bold text-gray-900 dark:text-gray-100">
                            AI Connector Token (Muse AI / ChatGPT / Claude / Gemini)
                        </h3>
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                            Personal token scoped strictly to your account &amp; permitted Daraz store(s). Publish/Push is disabled on automation tokens.
                        </p>
                    </div>
                </div>
            </div>

            {scope && (
                <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/30 dark:text-emerald-300 dark:border-emerald-800 font-medium">
                        <ShieldCheck size={12} />
                        Allowed Stores: {scope.allowAllStores ? 'All Active Stores' : (scope.allowedStoreNames?.length ? scope.allowedStoreNames.join(', ') : 'None')}
                    </span>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200 dark:bg-zinc-900 dark:text-zinc-300 dark:border-zinc-700 font-medium">
                        <Lock size={11} />
                        No Publish Scope
                    </span>
                </div>
            )}

            {/* REST Connector API v1 Base URL */}
            <div className="mb-4 p-2.5 rounded-lg bg-indigo-50/60 dark:bg-indigo-950/20 border border-indigo-200/70 dark:border-indigo-900/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                    <span className="font-semibold text-indigo-800 dark:text-indigo-300 mr-1.5">Muse AI REST API Base URL:</span>
                    <code className="font-mono text-indigo-700 dark:text-indigo-200 break-all">{connectorV1BaseUrl}</code>
                </div>
                <button
                    type="button"
                    onClick={() => copyText(connectorV1BaseUrl, 'v1-base-url')}
                    className="px-2.5 py-1 rounded bg-white dark:bg-zinc-800 hover:bg-indigo-100 dark:hover:bg-zinc-700 border border-indigo-200 dark:border-zinc-700 text-indigo-700 dark:text-indigo-300 flex items-center gap-1 shrink-0 font-semibold self-start sm:self-auto"
                >
                    {copiedKey === 'v1-base-url' ? <Check size={11} className="text-green-600" /> : <Copy size={11} />}
                    {copiedKey === 'v1-base-url' ? 'Copied' : 'Copy Base URL'}
                </button>
            </div>

            {/* New Token Generator Form */}
            <div className="mb-4 p-3 rounded-lg bg-gray-50 dark:bg-zinc-900/70 border border-gray-200 dark:border-zinc-700 space-y-2.5">
                <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <input
                        type="text"
                        value={tokenLabel}
                        onChange={(e) => setTokenLabel(e.target.value)}
                        placeholder="Token name (e.g. Muse AI Automation)"
                        className="flex-1 h-8 px-2.5 rounded-md border border-gray-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs text-gray-800 dark:text-gray-100 focus:outline-none focus:border-indigo-500"
                    />
                    <div className="flex items-center gap-1.5 flex-wrap">
                        {ALL_SCOPES.map(sc => {
                            const active = selectedScopes.includes(sc.id)
                            return (
                                <button
                                    key={sc.id}
                                    type="button"
                                    title={sc.desc}
                                    onClick={() => toggleScope(sc.id)}
                                    className={`px-2 py-1 rounded text-[11px] font-semibold border transition-colors ${
                                        active
                                            ? 'bg-indigo-600 text-white border-indigo-600'
                                            : 'bg-white dark:bg-zinc-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-zinc-700 hover:border-indigo-400'
                                    }`}
                                >
                                    {sc.label}
                                </button>
                            )
                        })}
                    </div>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={handleGenerate}
                        className="inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold disabled:opacity-50 transition-colors shrink-0"
                    >
                        {tokens.length > 0 ? <RefreshCw size={12} /> : <Plus size={12} />}
                        {busy ? 'Generating...' : 'Generate Token'}
                    </button>
                </div>
            </div>

            {/* Highlighted banner right after generating a token */}
            {newlyGeneratedToken && (
                <div className="mb-4 p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-300 dark:border-emerald-800 space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-emerald-800 dark:text-emerald-300">
                            New Token Created ({newlyGeneratedToken.label}) — Copy and paste into Muse AI&apos;s secure secret entry:
                        </span>
                        <button
                            type="button"
                            onClick={() => setNewlyGeneratedToken(null)}
                            className="text-emerald-700 dark:text-emerald-400 hover:underline text-[11px]"
                        >
                            Dismiss
                        </button>
                    </div>
                    <div className="flex items-center justify-between gap-2 bg-white dark:bg-zinc-900 px-2.5 py-2 rounded border border-emerald-200 dark:border-emerald-800">
                        <code className="font-mono text-emerald-700 dark:text-emerald-300 break-all">{newlyGeneratedToken.token}</code>
                        <button
                            type="button"
                            onClick={() => copyText(newlyGeneratedToken.token, 'newly-generated')}
                            className="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white flex items-center gap-1 shrink-0 font-semibold"
                        >
                            {copiedKey === 'newly-generated' ? <Check size={11} /> : <Copy size={11} />}
                            {copiedKey === 'newly-generated' ? 'Copied' : 'Copy Token'}
                        </button>
                    </div>
                </div>
            )}

            {isLoading ? (
                <p className="text-xs text-gray-500">Loading connector tokens...</p>
            ) : tokens.length === 0 ? (
                <p className="text-xs text-gray-500 dark:text-gray-400">
                    No personal connector token yet. Click &ldquo;Generate Token&rdquo; above to connect Muse AI, ChatGPT, Claude, or Gemini with your account&apos;s store permissions.
                </p>
            ) : (
                <div className="space-y-2">
                    {tokens.map((tok: any) => {
                        const tokScopes: string[] = Array.isArray(tok.scopes) && tok.scopes.length > 0
                            ? tok.scopes
                            : ['read', 'write', 'qc']
                        return (
                            <div
                                key={tok.id}
                                className="p-3 rounded-lg bg-gray-50 dark:bg-zinc-900 border border-gray-200 dark:border-zinc-700 space-y-2 text-xs"
                            >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="font-semibold text-gray-700 dark:text-gray-200">
                                            {tok.label} <span className="font-normal text-gray-400">({tok.token_preview})</span>
                                        </span>
                                        {tokScopes.map((sc) => (
                                            <span
                                                key={sc}
                                                className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200/80 dark:border-indigo-800 text-[10px] font-semibold"
                                            >
                                                {sc}
                                            </span>
                                        ))}
                                        {tok.last_used_at && (
                                            <span className="text-[10px] text-gray-400">
                                                Last used: {new Date(tok.last_used_at).toLocaleString()}
                                            </span>
                                        )}
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => handleRevoke(tok.id)}
                                        className="inline-flex items-center gap-1 text-red-500 hover:text-red-600 font-medium"
                                    >
                                        <Trash2 size={12} />
                                        Revoke
                                    </button>
                                </div>

                                {tok.raw_token && (
                                    <>
                                        <div className="flex items-center justify-between gap-2 bg-white dark:bg-zinc-800 px-2.5 py-1.5 rounded border dark:border-zinc-700">
                                            <div className="truncate">
                                                <span className="text-gray-400 mr-1.5">Bearer Token:</span>
                                                <code className="font-mono text-indigo-600 dark:text-indigo-400">{tok.raw_token}</code>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => copyText(tok.raw_token, `tok-${tok.id}`)}
                                                className="px-2 py-0.5 rounded bg-gray-100 hover:bg-gray-200 dark:bg-zinc-700 text-gray-700 dark:text-gray-200 flex items-center gap-1 shrink-0"
                                            >
                                                {copiedKey === `tok-${tok.id}` ? <Check size={11} className="text-green-600" /> : <Copy size={11} />}
                                                {copiedKey === `tok-${tok.id}` ? 'Copied' : 'Copy'}
                                            </button>
                                        </div>
                                        <div className="flex items-center justify-between gap-2 bg-white dark:bg-zinc-800 px-2.5 py-1.5 rounded border dark:border-zinc-700">
                                            <div className="truncate">
                                                <span className="text-gray-400 mr-1.5">MCP / Action URL:</span>
                                                <code className="font-mono text-emerald-600 dark:text-emerald-400">
                                                    {`${appOrigin}/api/claude-connector?key=${tok.raw_token}`}
                                                </code>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => copyText(`${appOrigin}/api/claude-connector?key=${tok.raw_token}`, `url-${tok.id}`)}
                                                className="px-2 py-0.5 rounded bg-gray-100 hover:bg-gray-200 dark:bg-zinc-700 text-gray-700 dark:text-gray-200 flex items-center gap-1 shrink-0"
                                            >
                                                {copiedKey === `url-${tok.id}` ? <Check size={11} className="text-green-600" /> : <Copy size={11} />}
                                                {copiedKey === `url-${tok.id}` ? 'Copied' : 'Copy URL'}
                                            </button>
                                        </div>
                                    </>
                                )}
                            </div>
                        )
                    })}
                </div>
            )}
        </div>
    )
}
