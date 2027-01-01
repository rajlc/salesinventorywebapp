'use client'

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import Link from 'next/link'
import {
    AlertCircle,
    ArrowDownRight,
    ArrowLeft,
    ArrowUpRight,
    BarChart3,
    Calendar,
    CheckCircle2,
    ChevronRight,
    Clock,
    DollarSign,
    Download,
    Loader2,
    Menu,
    Minus,
    Package,
    PackageCheck,
    RefreshCw,
    RotateCcw,
    Save,
    Send,
    ShoppingBag,
    ShoppingCart,
    Sparkles,
    Store,
    TrendingUp,
} from 'lucide-react'
import { toast } from 'sonner'
import { useDashboard } from '../../context'
import type {
    DailyBusinessSummaryRow,
    DailySummaryDashboardPayload,
    MetricDelta,
} from '@/lib/daraz/daily-business-summary-service'

type PresetKey = 'today' | 'yesterday' | 'last7' | 'last30' | 'custom'
type ChartMetricKey = 'sales' | 'orders' | 'profit' | 'purchases'

// ── Formatting Helpers ───────────────────────────────────────────────────────

function fmtRs(val: number, decimals = 0): string {
    const n = Number(val) || 0
    const abs = Math.abs(n).toLocaleString('en-US', {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
    })
    return n < 0 ? `-Rs. ${abs}` : `Rs. ${abs}`
}

function fmtCompactRs(val: number): string {
    const n = Number(val) || 0
    const sign = n < 0 ? '-' : ''
    const abs = Math.abs(n)
    if (abs >= 1_000_000) return `${sign}Rs. ${(abs / 1_000_000).toFixed(1)}M`
    if (abs >= 1_000) return `${sign}Rs. ${(abs / 1_000).toFixed(abs >= 100_000 ? 0 : 1)}k`
    return `${sign}Rs. ${Math.round(abs)}`
}

function fmtNum(val: number, decimals = 0): string {
    return (Number(val) || 0).toLocaleString('en-US', {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
    })
}

function formatShortDate(ymd: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd
    const [y, m, d] = ymd.split('-').map(Number)
    const dt = new Date(Date.UTC(y, m - 1, d, 6, 0, 0))
    return dt.toLocaleDateString('en-US', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
    })
}

function formatAxisDate(ymd: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd
    const [y, m, d] = ymd.split('-').map(Number)
    const dt = new Date(Date.UTC(y, m - 1, d, 6, 0, 0))
    return dt.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
    })
}

function storeDotColor(storeName: string): string {
    const s = storeName.toLowerCase()
    if (s.includes('bagmati')) return 'bg-blue-600'
    if (s.includes('balaju')) return 'bg-amber-500'
    if (s.includes('btas')) return 'bg-indigo-600'
    if (s.includes('cosmetic')) return 'bg-pink-500'
    if (s.includes('sajha')) return 'bg-emerald-600'
    return 'bg-slate-400'
}

/**
 * Division-by-zero safe delta computation for KPI cards & comparisons.
 * Never shows a misleading "+100%" when baseline is 0.
 */
function computeSafeDeltaDisplay(
    delta: MetricDelta | null | undefined,
    opts?: { isCurrency?: boolean; invertGood?: boolean }
) {
    if (!delta) {
        return {
            diffText: '—',
            pctText: null as string | null,
            tone: 'neutral' as 'good' | 'bad' | 'neutral',
            direction: 'flat' as 'up' | 'down' | 'flat',
        }
    }

    const { current, previous, diff } = delta
    const isCurrency = Boolean(opts?.isCurrency)
    const invertGood = Boolean(opts?.invertGood)

    const formatAbs = (v: number) =>
        isCurrency
            ? fmtRs(Math.abs(v))
            : fmtNum(Math.abs(v), Number.isInteger(v) ? 0 : 1)

    if (Math.abs(diff) < 0.005) {
        return {
            diffText: 'No change',
            pctText: '0%',
            tone: 'neutral' as const,
            direction: 'flat' as const,
        }
    }

    const isUp = diff > 0
    const tone: 'good' | 'bad' = (invertGood ? !isUp : isUp) ? 'good' : 'bad'
    const sign = isUp ? '+' : '-'
    const diffText = `${sign}${formatAbs(diff)}`

    if (Math.abs(previous) < 0.005) {
        return {
            diffText,
            pctText: current !== 0 ? 'New' : '0%',
            tone,
            direction: isUp ? ('up' as const) : ('down' as const),
        }
    }

    const pct = ((current - previous) / Math.abs(previous)) * 100
    const pctText = `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`

    return {
        diffText,
        pctText,
        tone,
        direction: isUp ? ('up' as const) : ('down' as const),
    }
}

// ── Reusable Sub-Components ──────────────────────────────────────────────────

function TrendPill({
    delta,
    isCurrency = false,
    invertGood = false,
    compact = false,
}: {
    delta?: MetricDelta | null
    isCurrency?: boolean
    invertGood?: boolean
    compact?: boolean
}) {
    const d = computeSafeDeltaDisplay(delta, { isCurrency, invertGood })

    const toneCls =
        d.tone === 'good'
            ? 'bg-emerald-50 text-emerald-700 border-emerald-200/70 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-900'
            : d.tone === 'bad'
                ? 'bg-rose-50 text-rose-700 border-rose-200/70 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-900'
                : 'bg-slate-100 text-slate-600 border-slate-200/70 dark:bg-zinc-800 dark:text-slate-400 dark:border-zinc-700'

    return (
        <span
            className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md border text-[11px] font-semibold tabular-nums whitespace-nowrap ${toneCls}`}
        >
            {d.direction === 'up' && <ArrowUpRight className="w-3 h-3 shrink-0" />}
            {d.direction === 'down' && <ArrowDownRight className="w-3 h-3 shrink-0" />}
            {d.direction === 'flat' && <Minus className="w-3 h-3 shrink-0" />}
            {compact ? (
                <span>{d.pctText || d.diffText}</span>
            ) : (
                <span>
                    {d.diffText}
                    {d.pctText && d.diffText !== 'No change' ? ` (${d.pctText})` : ''}
                </span>
            )}
        </span>
    )
}

function KpiCard({
    title,
    value,
    subtitle,
    icon: Icon,
    delta,
    compareLabel,
    isCurrency = false,
    invertGood = false,
    valueTone = 'default',
    href,
}: {
    title: string
    value: string
    subtitle: string
    icon: React.ComponentType<{ className?: string }>
    delta: MetricDelta
    compareLabel: string
    isCurrency?: boolean
    invertGood?: boolean
    valueTone?: 'default' | 'positive' | 'negative'
    href?: string
}) {
    const valCls =
        valueTone === 'positive'
            ? 'text-emerald-700 dark:text-emerald-400'
            : valueTone === 'negative'
                ? 'text-rose-600 dark:text-rose-400'
                : 'text-slate-900 dark:text-white'

    const inner = (
        <div className="h-full min-h-[132px] bg-white dark:bg-zinc-900 rounded-xl border border-slate-200/90 dark:border-zinc-800 p-4 shadow-[0_1px_2px_rgba(16,24,40,0.04)] hover:border-slate-300 dark:hover:border-zinc-700 transition-colors flex flex-col justify-between group">
            <div>
                <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-slate-500 dark:text-slate-400 truncate">
                        {title}
                    </span>
                    <div className="flex items-center gap-1 shrink-0">
                        <div className="w-7 h-7 rounded-lg bg-slate-100/90 dark:bg-zinc-800 text-slate-600 dark:text-slate-300 flex items-center justify-center">
                            <Icon className="w-3.5 h-3.5" />
                        </div>
                    </div>
                </div>

                <div className="mt-2 flex items-baseline justify-between gap-2">
                    <p className={`text-[22px] sm:text-2xl font-bold tracking-tight tabular-nums leading-none ${valCls}`}>
                        {value}
                    </p>
                    {href && (
                        <ChevronRight className="w-3.5 h-3.5 text-slate-300 group-hover:text-slate-500 dark:text-zinc-700 dark:group-hover:text-zinc-400 transition-colors shrink-0" />
                    )}
                </div>

                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5 truncate">
                    {subtitle}
                </p>
            </div>

            <div className="mt-3 pt-2.5 border-t border-slate-100 dark:border-zinc-800/80 flex items-center justify-between gap-2">
                <span className="text-[11px] text-slate-400 dark:text-slate-500 truncate">
                    vs {compareLabel}
                </span>
                <TrendPill delta={delta} isCurrency={isCurrency} invertGood={invertGood} />
            </div>
        </div>
    )

    if (href) {
        return (
            <Link href={href} className="block focus:outline-none focus:ring-2 focus:ring-slate-900/15 rounded-xl">
                {inner}
            </Link>
        )
    }

    return inner
}

function ComparisonItemRow({
    title,
    delta,
    prevLabel,
    avg7,
    isCurrency = false,
    invertGood = false,
}: {
    title: string
    delta: MetricDelta
    prevLabel: string
    avg7: MetricDelta | null
    isCurrency?: boolean
    invertGood?: boolean
}) {
    const fmt = (v: number) => (isCurrency ? fmtRs(v) : fmtNum(v, Number.isInteger(v) ? 0 : 1))
    const current = delta.current
    const prev = delta.previous
    const maxScale = Math.max(Math.abs(current), Math.abs(prev), avg7 ? Math.abs(avg7.previous) : 0, 1)
    const curWidth = Math.min(100, Math.max(current !== 0 ? 4 : 0, (Math.abs(current) / maxScale) * 100))
    const prevWidth = Math.min(100, Math.max(prev !== 0 ? 4 : 0, (Math.abs(prev) / maxScale) * 100))
    const avg7Width = avg7
        ? Math.min(100, Math.max(avg7.previous !== 0 ? 4 : 0, (Math.abs(avg7.previous) / maxScale) * 100))
        : 0

    const dInfo = computeSafeDeltaDisplay(delta, { isCurrency, invertGood })
    const barColor =
        dInfo.tone === 'good'
            ? 'bg-emerald-600 dark:bg-emerald-500'
            : dInfo.tone === 'bad'
                ? 'bg-rose-500 dark:bg-rose-500'
                : 'bg-slate-600 dark:bg-slate-400'

    return (
        <div className="p-3.5 rounded-lg border border-slate-200/75 dark:border-zinc-800 bg-slate-50/40 dark:bg-zinc-900/40 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">{title}</span>
                <div className="flex items-center gap-2">
                    <span className="text-sm font-bold text-slate-900 dark:text-white tabular-nums">
                        {fmt(current)}
                    </span>
                    <TrendPill delta={delta} isCurrency={isCurrency} invertGood={invertGood} compact />
                </div>
            </div>

            {/* Clean horizontal comparison bars */}
            <div className="space-y-1.5">
                {/* Current bar */}
                <div className="flex items-center gap-2.5">
                    <span className="w-20 shrink-0 text-[11px] text-slate-500 dark:text-slate-400">Current</span>
                    <div className="flex-1 h-2 rounded-full bg-slate-200/80 dark:bg-zinc-800 overflow-hidden">
                        <div
                            className={`h-full rounded-full transition-all duration-500 ${barColor}`}
                            style={{ width: `${curWidth}%` }}
                        />
                    </div>
                    <span className="w-24 shrink-0 text-right text-[11px] font-semibold text-slate-800 dark:text-slate-200 tabular-nums">
                        {fmt(current)}
                    </span>
                </div>

                {/* Previous Period / Yesterday bar */}
                <div className="flex items-center gap-2.5">
                    <span className="w-20 shrink-0 text-[11px] text-slate-500 dark:text-slate-400 truncate" title={prevLabel}>
                        {prevLabel}
                    </span>
                    <div className="flex-1 h-2 rounded-full bg-slate-200/80 dark:bg-zinc-800 overflow-hidden">
                        <div
                            className="h-full rounded-full bg-slate-400/75 dark:bg-zinc-600 transition-all duration-500"
                            style={{ width: `${prevWidth}%` }}
                        />
                    </div>
                    <span className="w-24 shrink-0 text-right text-[11px] text-slate-600 dark:text-slate-400 tabular-nums">
                        {fmt(prev)}
                    </span>
                </div>

                {/* Optional 7-Day Daily Avg bar on single-day views */}
                {avg7 && (
                    <div className="flex items-center gap-2.5">
                        <span className="w-20 shrink-0 text-[11px] text-slate-500 dark:text-slate-400">7d Avg/day</span>
                        <div className="flex-1 h-1.5 rounded-full bg-slate-200/80 dark:bg-zinc-800 overflow-hidden">
                            <div
                                className="h-full rounded-full bg-indigo-400/80 dark:bg-indigo-500/70 transition-all duration-500"
                                style={{ width: `${avg7Width}%` }}
                            />
                        </div>
                        <span className="w-24 shrink-0 text-right text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                            {fmt(avg7.previous)}
                        </span>
                    </div>
                )}
            </div>

            <div className="flex items-center justify-between text-[11px] pt-1 border-t border-slate-200/60 dark:border-zinc-800/80 text-slate-500 dark:text-slate-400">
                <span>
                    Diff vs {prevLabel}:{' '}
                    <strong className="text-slate-700 dark:text-slate-200 tabular-nums">{dInfo.diffText}</strong>
                </span>
                {avg7 && (
                    <span>
                        vs 7d Avg:{' '}
                        <strong className="text-slate-700 dark:text-slate-200 tabular-nums">
                            {computeSafeDeltaDisplay(avg7, { isCurrency, invertGood }).diffText}
                        </strong>
                    </span>
                )}
            </div>
        </div>
    )
}

function DailyTrendChart({
    series,
    totals,
    vsPrev,
    vsAvg7,
    metric,
    onMetricChange,
}: {
    series: DailyBusinessSummaryRow[]
    totals: DailyBusinessSummaryRow
    vsPrev: DailySummaryDashboardPayload['vs_previous']
    vsAvg7: DailySummaryDashboardPayload['vs_7day_avg']
    metric: ChartMetricKey
    onMetricChange: (m: ChartMetricKey) => void
}) {
    const [hoverIdx, setHoverIdx] = useState<number | null>(null)

    const metricConfig: Record<
        ChartMetricKey,
        { label: string; isCurrency: boolean; stroke: string; fill: string; bar: string }
    > = {
        sales: {
            label: 'Sales',
            isCurrency: true,
            stroke: '#2563eb',
            fill: 'rgba(37, 99, 235, 0.10)',
            bar: '#2563eb',
        },
        orders: {
            label: 'Orders',
            isCurrency: false,
            stroke: '#0f172a',
            fill: 'rgba(15, 23, 42, 0.08)',
            bar: '#334155',
        },
        profit: {
            label: 'Delivered Profit',
            isCurrency: true,
            stroke: '#059669',
            fill: 'rgba(5, 150, 105, 0.11)',
            bar: '#059669',
        },
        purchases: {
            label: 'Purchases',
            isCurrency: true,
            stroke: '#0284c7',
            fill: 'rgba(2, 132, 199, 0.10)',
            bar: '#0284c7',
        },
    }

    const cfg = metricConfig[metric]
    const getRowVal = (r: DailyBusinessSummaryRow) => {
        if (metric === 'sales') return r.total_daraz_sales
        if (metric === 'orders') return r.total_daraz_orders
        if (metric === 'profit') return r.total_delivered_profit
        return r.total_purchase_amount
    }

    const isMultiDay = series.length > 1

    const points = useMemo(() => {
        if (isMultiDay) {
            return series.map((r) => ({
                label: formatAxisDate(r.summary_date),
                fullLabel: formatShortDate(r.summary_date),
                value: getRowVal(r),
            }))
        }
        const curVal = getRowVal(totals)
        const prevVal =
            metric === 'sales'
                ? vsPrev.sales.previous
                : metric === 'orders'
                    ? vsPrev.orders.previous
                    : metric === 'profit'
                        ? vsPrev.delivered_profit.previous
                        : vsPrev.total_purchase.previous
        const avgVal = vsAvg7
            ? metric === 'sales'
                ? vsAvg7.sales.previous
                : metric === 'orders'
                    ? vsAvg7.orders.previous
                    : metric === 'profit'
                        ? vsAvg7.delivered_profit.previous
                        : vsAvg7.total_purchase.previous
            : null

        const items = [
            { label: formatAxisDate(totals.summary_date), fullLabel: `${formatShortDate(totals.summary_date)} (Selected)`, value: curVal },
            { label: vsPrev.label, fullLabel: `${vsPrev.label} (${formatShortDate(vsPrev.start_date)})`, value: prevVal },
        ]
        if (avgVal !== null) {
            items.push({ label: '7-Day Avg', fullLabel: 'Last 7-Day Daily Average', value: avgVal })
        }
        return items
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [series, totals, vsPrev, vsAvg7, metric, isMultiDay])

    const values = points.map((p) => p.value)
    const minVal = Math.min(0, ...values)
    const maxVal = Math.max(0, ...values, 1)
    const rangeVal = Math.max(maxVal - minVal, 1)

    const W = 760
    const H = 220
    const padL = 62
    const padR = 18
    const padT = 18
    const padB = 34
    const innerW = W - padL - padR
    const innerH = H - padT - padB

    const yFor = (v: number) => padT + ((maxVal - v) / rangeVal) * innerH
    const zeroY = yFor(0)

    const ticks = [maxVal, minVal + rangeVal * 0.66, minVal + rangeVal * 0.33, minVal]

    const xForIndex = (idx: number) => {
        if (points.length <= 1) return padL + innerW / 2
        if (!isMultiDay) {
            const step = innerW / points.length
            return padL + step * idx + step / 2
        }
        return padL + (idx / (points.length - 1)) * innerW
    }

    const linePath = points
        .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${xForIndex(idx).toFixed(1)} ${yFor(p.value).toFixed(1)}`)
        .join(' ')

    const areaPath =
        points.length > 1
            ? `${linePath} L ${xForIndex(points.length - 1).toFixed(1)} ${zeroY.toFixed(1)} L ${xForIndex(0).toFixed(1)} ${zeroY.toFixed(1)} Z`
            : ''

    const labelStep = points.length > 14 ? Math.ceil(points.length / 7) : points.length > 8 ? 2 : 1
    const activePoint = hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : null

    return (
        <div className="bg-white dark:bg-zinc-900 rounded-xl border border-slate-200/90 dark:border-zinc-800 p-4 sm:p-5 shadow-[0_1px_2px_rgba(16,24,40,0.04)]">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
                <div>
                    <div className="flex items-center gap-2">
                        <BarChart3 className="w-4 h-4 text-slate-500" />
                        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                            {isMultiDay ? 'Daily Performance Trend' : 'Daily Benchmark Comparison'}
                        </h2>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                        {isMultiDay
                            ? `${cfg.label} across ${points.length} days (Asia/Kathmandu)`
                            : `${cfg.label}: Selected day vs ${vsPrev.label}${vsAvg7 ? ' & 7-day daily average' : ''}`}
                    </p>
                </div>

                <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-zinc-800 border border-slate-200/70 dark:border-zinc-700/70 self-start sm:self-auto flex-wrap">
                    {(
                        [
                            { key: 'sales', label: 'Sales' },
                            { key: 'orders', label: 'Orders' },
                            { key: 'profit', label: 'Profit' },
                            { key: 'purchases', label: 'Purchases' },
                        ] as Array<{ key: ChartMetricKey; label: string }>
                    ).map((tab) => (
                        <button
                            key={tab.key}
                            onClick={() => {
                                onMetricChange(tab.key)
                                setHoverIdx(null)
                            }}
                            className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors ${
                                metric === tab.key
                                    ? 'bg-white dark:bg-zinc-900 text-slate-900 dark:text-white shadow-2xs'
                                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                            }`}
                        >
                            {tab.label}
                        </button>
                    ))}
                </div>
            </div>

            {/* Active hover readout bar */}
            <div className="h-5 mb-1 flex items-center justify-end text-xs">
                {activePoint ? (
                    <span className="inline-flex items-center gap-2 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-slate-200 font-medium tabular-nums">
                        <span className="text-slate-500 dark:text-slate-400">{activePoint.fullLabel}:</span>
                        <strong>{cfg.isCurrency ? fmtRs(activePoint.value) : fmtNum(activePoint.value, Number.isInteger(activePoint.value) ? 0 : 1)}</strong>
                    </span>
                ) : (
                    <span className="text-[11px] text-slate-400">Hover or tap points for exact values</span>
                )}
            </div>

            <div className="w-full overflow-x-auto">
                <svg
                    viewBox={`0 0 ${W} ${H}`}
                    className="w-full h-[210px] min-w-[420px] select-none"
                    onMouseLeave={() => setHoverIdx(null)}
                >
                    {/* Horizontal Gridlines & Y Labels */}
                    {ticks.map((t, i) => {
                        const y = yFor(t)
                        return (
                            <g key={i}>
                                <line
                                    x1={padL}
                                    x2={W - padR}
                                    y1={y}
                                    y2={y}
                                    stroke="currentColor"
                                    className="text-slate-200/80 dark:text-zinc-800"
                                    strokeDasharray={t === 0 ? undefined : '3 3'}
                                    strokeWidth={1}
                                />
                                <text
                                    x={padL - 8}
                                    y={y + 3.5}
                                    textAnchor="end"
                                    className="fill-slate-400 dark:fill-zinc-500 text-[10px]"
                                >
                                    {cfg.isCurrency ? fmtCompactRs(t) : fmtNum(Math.round(t))}
                                </text>
                            </g>
                        )
                    })}

                    {/* Zero baseline if negative profit exists */}
                    {minVal < 0 && (
                        <line
                            x1={padL}
                            x2={W - padR}
                            y1={zeroY}
                            y2={zeroY}
                            stroke="#94a3b8"
                            strokeWidth={1}
                        />
                    )}

                    {isMultiDay ? (
                        <>
                            {/* Smooth Area + Line Chart */}
                            {areaPath && <path d={areaPath} fill={cfg.fill} />}
                            <path
                                d={linePath}
                                fill="none"
                                stroke={cfg.stroke}
                                strokeWidth={2.25}
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            />
                            {/* Interactive Hover Vertical Guide */}
                            {hoverIdx !== null && points[hoverIdx] && (
                                <line
                                    x1={xForIndex(hoverIdx)}
                                    x2={xForIndex(hoverIdx)}
                                    y1={padT}
                                    y2={H - padB}
                                    stroke="#94a3b8"
                                    strokeDasharray="3 3"
                                    strokeWidth={1}
                                />
                            )}
                            {/* Data Points + Hit Targets */}
                            {points.map((p, idx) => {
                                const cx = xForIndex(idx)
                                const cy = yFor(p.value)
                                const isHovered = hoverIdx === idx
                                const hitW = points.length > 1 ? innerW / points.length : innerW
                                return (
                                    <g
                                        key={idx}
                                        onMouseEnter={() => setHoverIdx(idx)}
                                        onClick={() => setHoverIdx(idx)}
                                        className="cursor-pointer"
                                    >
                                        <rect
                                            x={cx - hitW / 2}
                                            y={padT}
                                            width={Math.max(12, hitW)}
                                            height={innerH}
                                            fill="transparent"
                                        />
                                        <circle
                                            cx={cx}
                                            cy={cy}
                                            r={isHovered ? 5 : points.length <= 10 ? 3.5 : 2.5}
                                            fill={p.value < 0 ? '#e11d48' : cfg.stroke}
                                            stroke="#ffffff"
                                            strokeWidth={isHovered ? 2 : 1.5}
                                        />
                                    </g>
                                )
                            })}
                        </>
                    ) : (
                        /* Single-Day Benchmark Bars */
                        points.map((p, idx) => {
                            const cx = xForIndex(idx)
                            const barW = Math.min(72, innerW / (points.length * 2.2))
                            const yTop = p.value >= 0 ? yFor(p.value) : zeroY
                            const barH = Math.max(2, Math.abs(yFor(p.value) - zeroY))
                            const isHovered = hoverIdx === idx
                            const fillBar =
                                idx === 0
                                    ? p.value < 0
                                        ? '#e11d48'
                                        : cfg.bar
                                    : idx === 1
                                        ? '#94a3b8'
                                        : '#818cf8'
                            return (
                                <g
                                    key={idx}
                                    onMouseEnter={() => setHoverIdx(idx)}
                                    onClick={() => setHoverIdx(idx)}
                                    className="cursor-pointer"
                                >
                                    <rect
                                        x={cx - barW / 2}
                                        y={yTop}
                                        width={barW}
                                        height={barH}
                                        rx={6}
                                        fill={fillBar}
                                        opacity={isHovered ? 1 : 0.88}
                                    />
                                    <text
                                        x={cx}
                                        y={Math.max(padT + 10, yTop - 6)}
                                        textAnchor="middle"
                                        className="fill-slate-700 dark:fill-slate-200 text-[11px] font-semibold"
                                    >
                                        {cfg.isCurrency ? fmtCompactRs(p.value) : fmtNum(p.value, Number.isInteger(p.value) ? 0 : 1)}
                                    </text>
                                </g>
                            )
                        })
                    )}

                    {/* X-Axis Labels */}
                    {points.map((p, idx) => {
                        if (isMultiDay && idx % labelStep !== 0 && idx !== points.length - 1) return null
                        return (
                            <text
                                key={idx}
                                x={xForIndex(idx)}
                                y={H - 10}
                                textAnchor="middle"
                                className="fill-slate-500 dark:fill-zinc-400 text-[10px] font-medium"
                            >
                                {p.label}
                            </text>
                        )
                    })}
                </svg>
            </div>
        </div>
    )
}

// ── Main Dashboard Page ──────────────────────────────────────────────────────

export default function DailyBusinessSummaryPage() {
    const { setIsMobileMenuOpen } = useDashboard()

    const [preset, setPreset] = useState<PresetKey>('today')
    const [customStart, setCustomStart] = useState('')
    const [customEnd, setCustomEnd] = useState('')
    const [appliedCustom, setAppliedCustom] = useState<{ start: string; end: string } | null>(null)
    const [chartMetric, setChartMetric] = useState<ChartMetricKey>('sales')

    const [data, setData] = useState<DailySummaryDashboardPayload | null>(null)
    const [loading, setLoading] = useState(true)
    const [refreshing, setRefreshing] = useState(false)
    const [error, setError] = useState<string | null>(null)

    const [sendingTg, setSendingTg] = useState(false)
    const [savingSnapshot, setSavingSnapshot] = useState(false)
    const [syncingFees, setSyncingFees] = useState(false)
    const [lastUpdatedLabel, setLastUpdatedLabel] = useState<string>('')

    // Prevent stale slow responses from overwriting a newer date filter selection
    const reqSeqRef = useRef(0)
    const abortRef = useRef<AbortController | null>(null)

    const fetchSummary = useCallback(
        async (opts?: { silent?: boolean; forceRefresh?: boolean }) => {
            const seq = ++reqSeqRef.current
            if (abortRef.current) {
                abortRef.current.abort()
            }
            const controller = new AbortController()
            abortRef.current = controller

            if (!opts?.silent) {
                if (data) setRefreshing(true)
                else setLoading(true)
            }
            setError(null)
            try {
                const params = new URLSearchParams()
                if (preset === 'custom' && appliedCustom?.start && appliedCustom?.end) {
                    params.set('preset', 'custom')
                    params.set('start', appliedCustom.start)
                    params.set('end', appliedCustom.end)
                } else {
                    params.set('preset', preset === 'custom' ? 'today' : preset)
                }
                if (opts?.forceRefresh) params.set('refresh', 'true')

                const res = await fetch(`/api/daraz/daily-summary?${params.toString()}`, {
                    cache: 'no-store',
                    signal: controller.signal,
                })
                const json = await res.json()
                if (seq !== reqSeqRef.current) return
                if (!res.ok || !json.success) {
                    throw new Error(json.error || `HTTP ${res.status}`)
                }
                setData(json.data)
                if (!customStart && json.data?.range?.start_date) {
                    setCustomStart(json.data.range.start_date)
                }
                if (!customEnd && json.data?.range?.end_date) {
                    setCustomEnd(json.data.range.end_date)
                }
                setLastUpdatedLabel(
                    new Date().toLocaleTimeString('en-US', {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                        hour12: true,
                    })
                )
            } catch (err: any) {
                if (err?.name === 'AbortError' || seq !== reqSeqRef.current) return
                setError(err?.message || 'Failed to load daily summary')
            } finally {
                if (seq === reqSeqRef.current) {
                    setLoading(false)
                    setRefreshing(false)
                }
            }
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [preset, appliedCustom]
    )

    useEffect(() => {
        fetchSummary()
        return () => {
            if (abortRef.current) abortRef.current.abort()
        }
    }, [fetchSummary])

    // Auto-refresh every 60s when viewing Today (live progress mode)
    useEffect(() => {
        if (preset !== 'today') return
        const id = setInterval(() => {
            fetchSummary({ silent: true })
        }, 60_000)
        return () => clearInterval(id)
    }, [preset, fetchSummary])

    const handleSelectPreset = (next: PresetKey) => {
        setPreset(next)
        if (next === 'custom' && data?.range) {
            setCustomStart(data.range.start_date)
            setCustomEnd(data.range.end_date)
            setAppliedCustom({ start: data.range.start_date, end: data.range.end_date })
        }
    }

    const handleApplyCustom = () => {
        if (!customStart || !customEnd) {
            toast.error('Please select both Start Date and End Date')
            return
        }
        setPreset('custom')
        setAppliedCustom({ start: customStart, end: customEnd })
    }

    const handleDrillDownDay = (ymd: string) => {
        setCustomStart(ymd)
        setCustomEnd(ymd)
        setPreset('custom')
        setAppliedCustom({ start: ymd, end: ymd })
    }

    const handleSaveSnapshot = async () => {
        if (!data) return
        const dateToSave = data.range.end_date
        setSavingSnapshot(true)
        try {
            const res = await fetch('/api/daraz/daily-summary', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'finalize', date: dateToSave }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) throw new Error(json.error || 'Save failed')
            toast.success(`Saved & finalized daily snapshot for ${formatShortDate(dateToSave)}`)
            fetchSummary({ forceRefresh: false })
        } catch (err: any) {
            toast.error(err?.message || 'Failed to save snapshot')
        } finally {
            setSavingSnapshot(false)
        }
    }

    const handleSendTelegram = async () => {
        if (!data) return
        const dateToSend = data.range.end_date
        setSendingTg(true)
        try {
            const res = await fetch('/api/daraz/daily-summary', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'send_telegram', date: dateToSend, force: true }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) {
                throw new Error(json.error || 'Failed to send Telegram report')
            }
            toast.success(`Daily Business Report sent to ERP Support Telegram (${json.sent_count} group)`)
            fetchSummary({ silent: true })
        } catch (err: any) {
            toast.error(err?.message || 'Failed to send to Telegram')
        } finally {
            setSendingTg(false)
        }
    }

    const handleSyncTodayFees = async () => {
        if (!data) return
        const dateToSync = data.range.end_date
        setSyncingFees(true)
        toast.info(`Syncing Daraz delivery fees for ${formatShortDate(dateToSync)}...`)
        try {
            const res = await fetch('/api/daraz/daily-summary', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'sync_today_fees', date: dateToSync }),
            })
            const json = await res.json()
            if (!res.ok || !json.success) throw new Error(json.error || 'Fee sync failed')
            if (json.data) setData(json.data)
            toast.success(`Synced fees for ${json.fee_sync?.syncedCount ?? 0} delivered order(s)`)
        } catch (err: any) {
            toast.error(err?.message || 'Failed to sync fees')
        } finally {
            setSyncingFees(false)
        }
    }

    const handleExportCsv = () => {
        if (!data?.daily_series?.length) return
        const headers = [
            'Date (NPT)',
            'Finalized',
            'Daraz Orders (Shipped)',
            'Daraz Sales (NPR)',
            'Returned Orders',
            'New Listings',
            'Buy Purchase (NPR)',
            'Sell Purchase (NPR)',
            'Total Purchase (NPR)',
            'Delivered Qty',
            'Delivered Profit (NPR)',
        ]
        const rows = data.daily_series.map((r) => [
            r.summary_date,
            r.is_finalized ? 'Yes' : 'Live',
            r.total_daraz_orders,
            r.total_daraz_sales,
            r.total_returned_orders,
            r.total_new_listings,
            r.buy_purchase_amount,
            r.sell_purchase_amount,
            r.total_purchase_amount,
            r.total_delivered_qty,
            r.total_delivered_profit,
        ])
        const csv = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n')
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `daily-business-summary_${data.range.start_date}_to_${data.range.end_date}.csv`
        a.click()
        URL.revokeObjectURL(url)
    }

    const totals = data?.totals
    const vsPrev = data?.vs_previous
    const vsAvg7 = data?.vs_7day_avg || null

    // Unified dynamic Store-Wise Performance rows combining orders, listings & delivered metrics
    const unifiedStoreRows = useMemo(() => {
        if (!totals) return []
        const map = new Map<
            string,
            {
                store_name: string
                orders: number
                sales: number
                returned_orders: number
                returned_amount: number
                new_listings: number
                delivered_qty: number
                delivered_revenue: number
                delivered_profit: number
                unsynced_count: number
            }
        >()

        const ensure = (name: string) => {
            const key = name.trim() || 'Unknown Store'
            if (!map.has(key)) {
                map.set(key, {
                    store_name: key,
                    orders: 0,
                    sales: 0,
                    returned_orders: 0,
                    returned_amount: 0,
                    new_listings: 0,
                    delivered_qty: 0,
                    delivered_revenue: 0,
                    delivered_profit: 0,
                    unsynced_count: 0,
                })
            }
            return map.get(key)!
        }

        for (const s of totals.store_orders_breakdown || []) {
            const r = ensure(s.store_name)
            r.orders += s.orders
            r.sales += s.sales
            r.returned_orders += s.returned_orders
            r.returned_amount += s.returned_amount || 0
        }
        for (const l of totals.store_listings_breakdown || []) {
            const r = ensure(l.store_name)
            r.new_listings += l.count
        }
        for (const d of totals.store_delivered_breakdown || []) {
            const r = ensure(d.store_name)
            r.delivered_qty += d.delivered_qty
            r.delivered_revenue += d.delivered_revenue
            r.delivered_profit += d.delivered_profit
            r.unsynced_count += d.unsynced_count
        }

        return Array.from(map.values()).sort(
            (a, b) =>
                b.sales - a.sales ||
                b.orders - a.orders ||
                b.delivered_qty - a.delivered_qty ||
                b.new_listings - a.new_listings ||
                a.store_name.localeCompare(b.store_name)
        )
    }, [totals])

    const totalStoreSales = unifiedStoreRows.reduce((s, r) => s + r.sales, 0)
    const buyPct =
        totals && totals.total_purchase_amount > 0
            ? Math.round((totals.buy_purchase_amount / totals.total_purchase_amount) * 100)
            : 0
    const sellPct = totals && totals.total_purchase_amount > 0 ? 100 - buyPct : 0
    const returnRatePct =
        totals && totals.total_daraz_orders > 0
            ? ((totals.total_returned_orders / totals.total_daraz_orders) * 100).toFixed(1)
            : '0.0'

    // Banner status mode: failed | live | final
    const activityStatus: 'failed' | 'live' | 'final' = error
        ? 'failed'
        : data?.range.includes_today
            ? 'live'
            : 'final'

    return (
        <div className="flex flex-col min-h-full w-full bg-[#F7F8FA] dark:bg-zinc-950 pb-10">
            {/* 1. Compact Sticky Header (Flush with Sidebar — Full Width) */}
            <header className="sticky top-0 z-30 w-full bg-white/95 dark:bg-zinc-900/95 backdrop-blur-xs border-b border-slate-200/90 dark:border-zinc-800 px-4 sm:px-5 lg:px-6 py-2.5">
                <div className="w-full flex flex-wrap items-center justify-between gap-3">
                    {/* Left: Navigation, Title, Status, Timestamp, Timezone */}
                    <div className="flex items-center gap-2.5 min-w-0">
                        <button
                            onClick={() => setIsMobileMenuOpen(true)}
                            className="md:hidden p-1.5 -ml-1 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-zinc-800 rounded-lg"
                            aria-label="Open navigation menu"
                        >
                            <Menu className="w-5 h-5" />
                        </button>
                        <Link
                            href="/dashboard/daraz-analysis"
                            className="p-1.5 rounded-lg border border-slate-200/80 dark:border-zinc-700 hover:bg-slate-50 dark:hover:bg-zinc-800 text-slate-600 dark:text-slate-300 transition-colors shrink-0"
                            title="Back to Daraz Analysis"
                        >
                            <ArrowLeft className="w-4 h-4" />
                        </Link>
                        <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                                <h1 className="text-base sm:text-[17px] font-semibold text-slate-900 dark:text-white tracking-tight truncate">
                                    Daily Business Summary
                                </h1>
                                {activityStatus === 'failed' ? (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-rose-50 text-rose-700 border border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800">
                                        <AlertCircle className="w-3 h-3" />
                                        Update Failed
                                    </span>
                                ) : activityStatus === 'live' ? (
                                    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800">
                                        <span className="relative flex h-1.5 w-1.5">
                                            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                                            <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-emerald-600" />
                                        </span>
                                        Live · In Progress
                                    </span>
                                ) : data ? (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200 dark:bg-zinc-800 dark:text-slate-300 dark:border-zinc-700">
                                        <CheckCircle2 className="w-3 h-3 text-slate-500" />
                                        Final · Saved
                                    </span>
                                ) : null}
                            </div>
                            <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 flex-wrap">
                                <Clock className="w-3 h-3 text-slate-400 shrink-0" />
                                <span>Asia/Kathmandu (NPT)</span>
                                {lastUpdatedLabel && (
                                    <>
                                        <span className="text-slate-300 dark:text-zinc-700">·</span>
                                        <span className="tabular-nums">Updated {lastUpdatedLabel}</span>
                                    </>
                                )}
                            </div>
                        </div>
                    </div>

                    {/* Right: Compact, Consistent Action Buttons (Send to Telegram = Primary) */}
                    <div className="flex items-center gap-2 flex-wrap">
                        <button
                            onClick={() => fetchSummary({ forceRefresh: true })}
                            disabled={refreshing || loading}
                            className="h-8 inline-flex items-center gap-1.5 px-2.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-zinc-700 transition-colors disabled:opacity-50"
                        >
                            <RefreshCw className={`w-3.5 h-3.5 text-slate-500 ${refreshing ? 'animate-spin' : ''}`} />
                            <span>Refresh</span>
                        </button>

                        <button
                            onClick={handleSaveSnapshot}
                            disabled={savingSnapshot || loading || !data}
                            className="h-8 inline-flex items-center gap-1.5 px-2.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-zinc-700 transition-colors disabled:opacity-50"
                            title="Save finalized snapshot into database"
                        >
                            {savingSnapshot ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-500" />
                            ) : (
                                <Save className="w-3.5 h-3.5 text-slate-500" />
                            )}
                            <span className="hidden sm:inline">Save Snapshot</span>
                            <span className="sm:hidden">Save</span>
                        </button>

                        <button
                            onClick={handleExportCsv}
                            disabled={!data?.daily_series?.length}
                            className="h-8 inline-flex items-center gap-1.5 px-2.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-zinc-700 transition-colors disabled:opacity-50"
                        >
                            <Download className="w-3.5 h-3.5 text-slate-500" />
                            <span className="hidden sm:inline">Export CSV</span>
                            <span className="sm:hidden">CSV</span>
                        </button>

                        <button
                            onClick={handleSendTelegram}
                            disabled={sendingTg || loading || !data}
                            className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-semibold rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-slate-100 text-white dark:text-slate-900 shadow-2xs transition-colors disabled:opacity-50"
                        >
                            {sendingTg ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                                <Send className="w-3.5 h-3.5" />
                            )}
                            <span>Send to Telegram</span>
                        </button>
                    </div>
                </div>
            </header>

            {/* Main Content (Full Width, Consistent Spacing) */}
            <main className="w-full px-4 sm:px-5 lg:px-6 pt-4 space-y-4">
                {/* 2. Date Filter Bar + Compact Live/Final Status Strip */}
                <div className="space-y-2.5">
                    <div className="bg-white dark:bg-zinc-900 rounded-xl border border-slate-200/90 dark:border-zinc-800 px-3.5 py-2.5 shadow-[0_1px_2px_rgba(16,24,40,0.04)] flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2.5">
                        {/* Segmented Preset Buttons */}
                        <div className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-slate-100/90 dark:bg-zinc-800/90 border border-slate-200/60 dark:border-zinc-700/60 flex-wrap self-start">
                            {(
                                [
                                    { key: 'today', label: 'Today' },
                                    { key: 'yesterday', label: 'Yesterday' },
                                    { key: 'last7', label: 'Last 7 Days' },
                                    { key: 'last30', label: 'Last 30 Days' },
                                    { key: 'custom', label: 'Custom Range' },
                                ] as Array<{ key: PresetKey; label: string }>
                            ).map((item) => {
                                const isActive = preset === item.key
                                return (
                                    <button
                                        key={item.key}
                                        onClick={() => handleSelectPreset(item.key)}
                                        className={`px-3 py-1 rounded-md text-xs font-medium transition-all ${
                                            isActive
                                                ? 'bg-white dark:bg-zinc-900 text-slate-900 dark:text-white font-semibold shadow-2xs ring-1 ring-slate-200/80 dark:ring-zinc-700'
                                                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                                        }`}
                                    >
                                        {item.label}
                                    </button>
                                )
                            })}
                        </div>

                        {/* Right: Selected Range Pill or Compact Date Picker */}
                        <div className="flex items-center gap-2 flex-wrap">
                            {refreshing && (
                                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500">
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                    Updating…
                                </span>
                            )}
                            {preset === 'custom' ? (
                                <div className="flex items-center gap-1.5 flex-wrap">
                                    <div className="flex items-center gap-1.5 h-8 bg-slate-50 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 rounded-lg px-2.5">
                                        <Calendar className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                        <input
                                            type="date"
                                            value={customStart}
                                            onChange={(e) => setCustomStart(e.target.value)}
                                            className="bg-transparent text-xs font-medium text-slate-800 dark:text-slate-100 focus:outline-none tabular-nums"
                                        />
                                        <span className="text-slate-400 text-xs">–</span>
                                        <input
                                            type="date"
                                            value={customEnd}
                                            onChange={(e) => setCustomEnd(e.target.value)}
                                            className="bg-transparent text-xs font-medium text-slate-800 dark:text-slate-100 focus:outline-none tabular-nums"
                                        />
                                    </div>
                                    <button
                                        onClick={handleApplyCustom}
                                        className="h-8 px-3 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-white dark:text-slate-900 text-white text-xs font-medium transition-colors"
                                    >
                                        Apply
                                    </button>
                                </div>
                            ) : data ? (
                                <div className="h-8 px-2.5 rounded-lg bg-slate-50 dark:bg-zinc-800/80 border border-slate-200/80 dark:border-zinc-700/80 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 tabular-nums">
                                    <Calendar className="w-3.5 h-3.5 text-slate-400" />
                                    {data.range.days === 1
                                        ? `${formatShortDate(data.range.start_date)} · NPT`
                                        : `${formatShortDate(data.range.start_date)} – ${formatShortDate(data.range.end_date)} (${data.range.days}d)`}
                                </div>
                            ) : null}
                        </div>
                    </div>

                    {/* 3. Compact, Subtle Live / Final / Failed Activity Banner */}
                    <div
                        className={`bg-white dark:bg-zinc-900 rounded-xl border border-slate-200/90 dark:border-zinc-800 border-l-[3px] px-4 py-2.5 shadow-[0_1px_2px_rgba(16,24,40,0.03)] flex flex-wrap items-center justify-between gap-3 ${
                            activityStatus === 'failed'
                                ? 'border-l-rose-500'
                                : activityStatus === 'live'
                                    ? 'border-l-emerald-500'
                                    : 'border-l-slate-400 dark:border-l-zinc-500'
                        }`}
                    >
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-slate-600 dark:text-slate-300">
                            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900 dark:text-white">
                                {activityStatus === 'failed' ? (
                                    <>
                                        <AlertCircle className="w-3.5 h-3.5 text-rose-500" />
                                        Update Failed: {error}
                                    </>
                                ) : activityStatus === 'live' ? (
                                    <>
                                        <span className="h-2 w-2 rounded-full bg-emerald-500" />
                                        Live Business Activity
                                    </>
                                ) : (
                                    <>
                                        <CheckCircle2 className="w-3.5 h-3.5 text-slate-500" />
                                        Finalized Historical Snapshot
                                    </>
                                )}
                            </span>

                            <span className="hidden sm:inline text-slate-200 dark:text-zinc-700">|</span>

                            <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                                Auto-refresh:{' '}
                                <strong className="text-slate-700 dark:text-slate-200 font-medium">
                                    {preset === 'today' ? 'Every 60s' : 'Paused (Historical)'}
                                </strong>
                            </span>

                            <span className="hidden md:inline text-slate-200 dark:text-zinc-700">|</span>

                            <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                                Telegram Report:{' '}
                                <strong className="text-slate-700 dark:text-slate-200 font-medium">9:00 PM NPT</strong>
                                {data?.telegram_status.last_sent_at && (
                                    <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                                        (Sent{' '}
                                        {new Date(data.telegram_status.last_sent_at).toLocaleTimeString('en-US', {
                                            hour: '2-digit',
                                            minute: '2-digit',
                                            hour12: true,
                                        })}
                                        )
                                    </span>
                                )}
                            </span>

                            <span className="hidden md:inline text-slate-200 dark:text-zinc-700">|</span>

                            <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                                Final Snapshot:{' '}
                                <strong className="text-slate-700 dark:text-slate-200 font-medium">12:00 AM NPT</strong>
                            </span>
                        </div>

                        {totals && totals.delivered_unsynced_count > 0 && (
                            <button
                                onClick={handleSyncTodayFees}
                                disabled={syncingFees}
                                className="h-7 inline-flex items-center gap-1.5 px-2.5 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200/90 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800 text-[11px] font-semibold transition-colors disabled:opacity-60"
                            >
                                {syncingFees ? (
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                    <RefreshCw className="w-3 h-3" />
                                )}
                                Sync {totals.delivered_unsynced_count} Pending Fee(s)
                            </button>
                        )}
                    </div>
                </div>

                {/* Loading Skeleton */}
                {loading && !data ? (
                    <div className="space-y-4">
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                            {[...Array(8)].map((_, idx) => (
                                <div
                                    key={idx}
                                    className="h-[132px] rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 animate-pulse"
                                />
                            ))}
                        </div>
                        <div className="h-64 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 animate-pulse" />
                    </div>
                ) : totals && vsPrev ? (
                    <div className={`space-y-4 transition-opacity duration-200 ${refreshing ? 'opacity-70' : 'opacity-100'}`}>
                        {/* 4. All 8 KPI Summary Cards (4 Desktop / 2 Tablet / 1-2 Mobile) */}
                        <section aria-label="Key performance indicators">
                            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                                <KpiCard
                                    title="Total Daraz Orders"
                                    value={fmtNum(totals.total_daraz_orders)}
                                    subtitle={
                                        totals.total_returned_orders > 0
                                            ? `Shipped orders · ${fmtNum(totals.total_returned_orders)} returned separately`
                                            : 'Shipped orders in selected period'
                                    }
                                    icon={ShoppingCart}
                                    delta={vsPrev.orders}
                                    compareLabel={vsPrev.label}
                                    href="/dashboard/sales/daraz/sales-entry"
                                />

                                <KpiCard
                                    title="Total Daraz Sales"
                                    value={fmtRs(totals.total_daraz_sales)}
                                    subtitle="Shipped order value (excludes returns)"
                                    icon={DollarSign}
                                    delta={vsPrev.sales}
                                    compareLabel={vsPrev.label}
                                    isCurrency
                                    href="/dashboard/sales/daraz/dashboard?from=sales-entry"
                                />

                                <KpiCard
                                    title="New Product Listings"
                                    value={fmtNum(totals.total_new_listings)}
                                    subtitle={
                                        totals.store_listings_breakdown.length > 0
                                            ? `Published across ${totals.store_listings_breakdown.length} store(s)`
                                            : 'No products published in period'
                                    }
                                    icon={Sparkles}
                                    delta={vsPrev.new_listings}
                                    compareLabel={vsPrev.label}
                                    href="/dashboard/inventory/daraz-product-management"
                                />

                                <KpiCard
                                    title="Total Delivered Profit"
                                    value={fmtRs(totals.total_delivered_profit)}
                                    subtitle={
                                        totals.delivered_unsynced_count > 0
                                            ? `${fmtNum(totals.delivered_synced_count)} synced · ${fmtNum(totals.delivered_unsynced_count)} pending fee`
                                            : `${fmtNum(totals.delivered_synced_count)} synced delivered order(s)`
                                    }
                                    icon={TrendingUp}
                                    delta={vsPrev.delivered_profit}
                                    compareLabel={vsPrev.label}
                                    isCurrency
                                    valueTone={
                                        totals.total_delivered_profit > 0
                                            ? 'positive'
                                            : totals.total_delivered_profit < 0
                                                ? 'negative'
                                                : 'default'
                                    }
                                    href="/dashboard/sales/daraz/dashboard"
                                />

                                <KpiCard
                                    title="Total Delivered Quantity"
                                    value={fmtNum(totals.total_delivered_qty)}
                                    subtitle={`Delivered revenue: ${fmtRs(totals.total_delivered_revenue)}`}
                                    icon={PackageCheck}
                                    delta={vsPrev.delivered_qty}
                                    compareLabel={vsPrev.label}
                                    href="/dashboard/sales/daraz/dashboard"
                                />

                                <KpiCard
                                    title="Buy Purchase Amount"
                                    value={fmtRs(totals.buy_purchase_amount)}
                                    subtitle={`${fmtNum(totals.buy_purchase_count)} Buy transaction(s)`}
                                    icon={ShoppingBag}
                                    delta={vsPrev.buy_purchase}
                                    compareLabel={vsPrev.label}
                                    isCurrency
                                    href="/dashboard/purchase/dashboard"
                                />

                                <KpiCard
                                    title="Sell Purchase Amount"
                                    value={fmtRs(totals.sell_purchase_amount)}
                                    subtitle={`${fmtNum(totals.sell_purchase_count)} Sell entry(s) · Total: ${fmtRs(totals.total_purchase_amount)}`}
                                    icon={Package}
                                    delta={vsPrev.sell_purchase}
                                    compareLabel={vsPrev.label}
                                    isCurrency
                                    href="/dashboard/purchase/dashboard"
                                />

                                <KpiCard
                                    title="Returned Orders"
                                    value={fmtNum(totals.total_returned_orders)}
                                    subtitle={
                                        totals.total_returned_orders > 0
                                            ? `Value: ${fmtRs(totals.total_returned_amount)} · ${returnRatePct}% return ratio`
                                            : 'Customer Return & Returned Delivered'
                                    }
                                    icon={RotateCcw}
                                    delta={vsPrev.returned_orders}
                                    compareLabel={vsPrev.label}
                                    invertGood
                                    valueTone={totals.total_returned_orders > 0 ? 'negative' : 'default'}
                                    href="/dashboard/sales/daraz/sales-entry"
                                />
                            </div>
                        </section>

                        {/* 5. Clean Daily Performance Trend Chart */}
                        <DailyTrendChart
                            series={data.daily_series}
                            totals={totals}
                            vsPrev={vsPrev}
                            vsAvg7={vsAvg7}
                            metric={chartMetric}
                            onMetricChange={setChartMetric}
                        />

                        {/* 6. Unified Store-Wise Performance Table */}
                        <section className="bg-white dark:bg-zinc-900 rounded-xl border border-slate-200/90 dark:border-zinc-800 shadow-[0_1px_2px_rgba(16,24,40,0.04)] overflow-hidden">
                            <div className="px-4 sm:px-5 py-3.5 border-b border-slate-100 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                    <Store className="w-4 h-4 text-slate-500" />
                                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                                        Store-Wise Performance
                                    </h2>
                                </div>
                                <span className="text-xs text-slate-500 dark:text-slate-400">
                                    {unifiedStoreRows.length} active store(s) with activity
                                </span>
                            </div>

                            <div className="overflow-x-auto">
                                <table className="w-full text-left text-xs min-w-[680px]">
                                    <thead className="bg-slate-50/90 dark:bg-zinc-800/60 text-[11px] uppercase tracking-wide font-semibold text-slate-500 dark:text-slate-400 border-b border-slate-200/70 dark:border-zinc-800">
                                        <tr>
                                            <th className="px-4 sm:px-5 py-2.5">Store</th>
                                            <th className="px-3 py-2.5 text-right">Orders</th>
                                            <th className="px-3 py-2.5 text-right">Sales Amount</th>
                                            <th className="px-3 py-2.5 text-right">Returned</th>
                                            <th className="px-3 py-2.5 text-right">New Listings</th>
                                            <th className="px-3 py-2.5 text-right">Delivered Qty</th>
                                            <th className="px-4 sm:px-5 py-2.5 text-right">Delivered Profit</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100 dark:divide-zinc-800/80">
                                        {unifiedStoreRows.length === 0 ? (
                                            <tr>
                                                <td colSpan={7} className="px-5 py-8 text-center text-slate-400">
                                                    No store activity recorded for the selected date range.
                                                </td>
                                            </tr>
                                        ) : (
                                            unifiedStoreRows.map((row) => {
                                                const sharePct =
                                                    totalStoreSales > 0 ? Math.round((row.sales / totalStoreSales) * 100) : 0
                                                return (
                                                    <tr
                                                        key={row.store_name}
                                                        className="hover:bg-slate-50/70 dark:hover:bg-zinc-800/40 transition-colors"
                                                    >
                                                        <td className="px-4 sm:px-5 py-3">
                                                            <div className="flex items-center gap-2">
                                                                <span className={`w-2 h-2 rounded-full shrink-0 ${storeDotColor(row.store_name)}`} />
                                                                <div>
                                                                    <span className="font-semibold text-slate-900 dark:text-white">
                                                                        {row.store_name}
                                                                    </span>
                                                                    {sharePct > 0 && (
                                                                        <div className="flex items-center gap-1.5 mt-1">
                                                                            <div className="w-20 h-1 rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
                                                                                <div
                                                                                    className="h-full bg-slate-400 dark:bg-slate-500 rounded-full"
                                                                                    style={{ width: `${sharePct}%` }}
                                                                                />
                                                                            </div>
                                                                            <span className="text-[10px] text-slate-400 tabular-nums">
                                                                                {sharePct}%
                                                                            </span>
                                                                        </div>
                                                                    )}
                                                                </div>
                                                            </div>
                                                        </td>
                                                        <td className="px-3 py-3 text-right font-semibold text-slate-900 dark:text-white tabular-nums">
                                                            {fmtNum(row.orders)}
                                                        </td>
                                                        <td className="px-3 py-3 text-right font-semibold text-slate-900 dark:text-white tabular-nums">
                                                            {fmtRs(row.sales)}
                                                        </td>
                                                        <td className="px-3 py-3 text-right tabular-nums">
                                                            {row.returned_orders > 0 ? (
                                                                <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300 font-semibold">
                                                                    {fmtNum(row.returned_orders)}
                                                                </span>
                                                            ) : (
                                                                <span className="text-slate-300 dark:text-zinc-600">—</span>
                                                            )}
                                                        </td>
                                                        <td className="px-3 py-3 text-right font-medium text-slate-700 dark:text-slate-300 tabular-nums">
                                                            {row.new_listings > 0 ? fmtNum(row.new_listings) : <span className="text-slate-300 dark:text-zinc-600">—</span>}
                                                        </td>
                                                        <td className="px-3 py-3 text-right font-semibold text-slate-900 dark:text-white tabular-nums">
                                                            <span>{fmtNum(row.delivered_qty)}</span>
                                                            {row.unsynced_count > 0 && (
                                                                <span className="block text-[10px] font-normal text-amber-600 dark:text-amber-400">
                                                                    {row.unsynced_count} pending fee
                                                                </span>
                                                            )}
                                                        </td>
                                                        <td
                                                            className={`px-4 sm:px-5 py-3 text-right font-semibold tabular-nums ${
                                                                row.delivered_profit > 0
                                                                    ? 'text-emerald-700 dark:text-emerald-400'
                                                                    : row.delivered_profit < 0
                                                                        ? 'text-rose-600 dark:text-rose-400'
                                                                        : 'text-slate-500'
                                                            }`}
                                                        >
                                                            {fmtRs(row.delivered_profit)}
                                                        </td>
                                                    </tr>
                                                )
                                            })
                                        )}
                                    </tbody>
                                    {unifiedStoreRows.length > 0 && (
                                        <tfoot className="bg-slate-50 dark:bg-zinc-800/80 border-t border-slate-200 dark:border-zinc-700 font-bold text-slate-900 dark:text-white">
                                            <tr>
                                                <td className="px-4 sm:px-5 py-3">Combined Total</td>
                                                <td className="px-3 py-3 text-right tabular-nums">
                                                    {fmtNum(totals.total_daraz_orders)}
                                                </td>
                                                <td className="px-3 py-3 text-right tabular-nums">
                                                    {fmtRs(totals.total_daraz_sales)}
                                                </td>
                                                <td className="px-3 py-3 text-right tabular-nums text-rose-600 dark:text-rose-400">
                                                    {fmtNum(totals.total_returned_orders)}
                                                </td>
                                                <td className="px-3 py-3 text-right tabular-nums">
                                                    {fmtNum(totals.total_new_listings)}
                                                </td>
                                                <td className="px-3 py-3 text-right tabular-nums">
                                                    {fmtNum(totals.total_delivered_qty)}
                                                </td>
                                                <td
                                                    className={`px-4 sm:px-5 py-3 text-right tabular-nums ${
                                                        totals.total_delivered_profit >= 0
                                                            ? 'text-emerald-700 dark:text-emerald-400'
                                                            : 'text-rose-600 dark:text-rose-400'
                                                    }`}
                                                >
                                                    {fmtRs(totals.total_delivered_profit)}
                                                </td>
                                            </tr>
                                        </tfoot>
                                    )}
                                </table>
                            </div>
                        </section>

                        {/* 7. Performance Comparison Across All 8 Metrics */}
                        <section className="bg-white dark:bg-zinc-900 rounded-xl border border-slate-200/90 dark:border-zinc-800 p-4 sm:p-5 shadow-[0_1px_2px_rgba(16,24,40,0.04)]">
                            <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                                <div>
                                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                                        Performance Comparison
                                    </h2>
                                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                                        Comparing current period against <strong>{vsPrev.label}</strong>
                                        {vsAvg7 ? (
                                            <>
                                                {' '}and <strong>Last 7-Day Daily Average</strong>
                                            </>
                                        ) : null}
                                    </p>
                                </div>
                                <div className="flex items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400">
                                    <span className="inline-flex items-center gap-1.5">
                                        <span className="w-2.5 h-2 rounded-full bg-emerald-600" />
                                        Favorable
                                    </span>
                                    <span className="inline-flex items-center gap-1.5">
                                        <span className="w-2.5 h-2 rounded-full bg-rose-500" />
                                        Down / Higher Returns
                                    </span>
                                    <span className="inline-flex items-center gap-1.5">
                                        <span className="w-2.5 h-2 rounded-full bg-slate-400" />
                                        {vsPrev.label}
                                    </span>
                                </div>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                <ComparisonItemRow
                                    title="Daraz Orders"
                                    delta={vsPrev.orders}
                                    prevLabel={vsPrev.label}
                                    avg7={vsAvg7?.orders || null}
                                />
                                <ComparisonItemRow
                                    title="Daraz Sales"
                                    delta={vsPrev.sales}
                                    prevLabel={vsPrev.label}
                                    avg7={vsAvg7?.sales || null}
                                    isCurrency
                                />
                                <ComparisonItemRow
                                    title="New Listings"
                                    delta={vsPrev.new_listings}
                                    prevLabel={vsPrev.label}
                                    avg7={vsAvg7?.new_listings || null}
                                />
                                <ComparisonItemRow
                                    title="Delivered Profit"
                                    delta={vsPrev.delivered_profit}
                                    prevLabel={vsPrev.label}
                                    avg7={vsAvg7?.delivered_profit || null}
                                    isCurrency
                                />
                                <ComparisonItemRow
                                    title="Delivered Quantity"
                                    delta={vsPrev.delivered_qty}
                                    prevLabel={vsPrev.label}
                                    avg7={vsAvg7?.delivered_qty || null}
                                />
                                <ComparisonItemRow
                                    title="Buy Purchase"
                                    delta={vsPrev.buy_purchase}
                                    prevLabel={vsPrev.label}
                                    avg7={vsAvg7?.buy_purchase || null}
                                    isCurrency
                                />
                                <ComparisonItemRow
                                    title="Sell Purchase"
                                    delta={vsPrev.sell_purchase}
                                    prevLabel={vsPrev.label}
                                    avg7={vsAvg7?.sell_purchase || null}
                                    isCurrency
                                />
                                <ComparisonItemRow
                                    title="Returned Orders"
                                    delta={vsPrev.returned_orders}
                                    prevLabel={vsPrev.label}
                                    avg7={vsAvg7?.returned_orders || null}
                                    invertGood
                                />
                            </div>
                        </section>

                        {/* 8. Purchase Summary & Order/Fulfillment Details (Clean 2-Column) */}
                        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                            {/* Purchase Summary */}
                            <section className="bg-white dark:bg-zinc-900 rounded-xl border border-slate-200/90 dark:border-zinc-800 shadow-[0_1px_2px_rgba(16,24,40,0.04)] overflow-hidden flex flex-col">
                                <div className="px-4 sm:px-5 py-3.5 border-b border-slate-100 dark:border-zinc-800 flex items-center justify-between">
                                    <div className="flex items-center gap-2">
                                        <ShoppingBag className="w-4 h-4 text-slate-500" />
                                        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                                            Purchase Summary
                                        </h2>
                                    </div>
                                    <Link
                                        href="/dashboard/purchase/dashboard"
                                        className="text-xs font-medium text-slate-500 hover:text-slate-900 dark:hover:text-white inline-flex items-center gap-0.5"
                                    >
                                        View Purchases <ChevronRight className="w-3.5 h-3.5" />
                                    </Link>
                                </div>

                                <div className="p-4 sm:p-5 flex-1 flex flex-col justify-between space-y-4">
                                    <div className="overflow-x-auto">
                                        <table className="w-full text-xs">
                                            <thead className="text-[11px] uppercase text-slate-400 border-b border-slate-100 dark:border-zinc-800">
                                                <tr>
                                                    <th className="pb-2 text-left font-semibold">Category</th>
                                                    <th className="pb-2 text-right font-semibold">Entries</th>
                                                    <th className="pb-2 text-right font-semibold">Share</th>
                                                    <th className="pb-2 text-right font-semibold">Amount</th>
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-slate-100 dark:divide-zinc-800/80">
                                                <tr>
                                                    <td className="py-3 font-medium text-slate-800 dark:text-slate-200 flex items-center gap-2">
                                                        <span className="w-2 h-2 rounded-full bg-emerald-600" />
                                                        Buy Purchase
                                                    </td>
                                                    <td className="py-3 text-right text-slate-600 dark:text-slate-400 tabular-nums">
                                                        {fmtNum(totals.buy_purchase_count)}
                                                    </td>
                                                    <td className="py-3 text-right text-slate-500 tabular-nums">
                                                        {buyPct}%
                                                    </td>
                                                    <td className="py-3 text-right font-semibold text-slate-900 dark:text-white tabular-nums">
                                                        {fmtRs(totals.buy_purchase_amount)}
                                                    </td>
                                                </tr>
                                                <tr>
                                                    <td className="py-3 font-medium text-slate-800 dark:text-slate-200 flex items-center gap-2">
                                                        <span className="w-2 h-2 rounded-full bg-sky-600" />
                                                        Sell Purchase
                                                    </td>
                                                    <td className="py-3 text-right text-slate-600 dark:text-slate-400 tabular-nums">
                                                        {fmtNum(totals.sell_purchase_count)}
                                                    </td>
                                                    <td className="py-3 text-right text-slate-500 tabular-nums">
                                                        {sellPct}%
                                                    </td>
                                                    <td className="py-3 text-right font-semibold text-slate-900 dark:text-white tabular-nums">
                                                        {fmtRs(totals.sell_purchase_amount)}
                                                    </td>
                                                </tr>
                                            </tbody>
                                            <tfoot className="border-t border-slate-200 dark:border-zinc-700 font-bold text-slate-900 dark:text-white">
                                                <tr>
                                                    <td className="pt-3">Total Purchase Transactions</td>
                                                    <td className="pt-3 text-right tabular-nums">
                                                        {fmtNum(totals.buy_purchase_count + totals.sell_purchase_count)}
                                                    </td>
                                                    <td className="pt-3 text-right tabular-nums">
                                                        {totals.total_purchase_amount > 0 ? '100%' : '0%'}
                                                    </td>
                                                    <td className="pt-3 text-right tabular-nums">
                                                        {fmtRs(totals.total_purchase_amount)}
                                                    </td>
                                                </tr>
                                            </tfoot>
                                        </table>
                                    </div>

                                    {totals.total_purchase_amount > 0 && (
                                        <div className="space-y-1.5">
                                            <div className="h-2 w-full rounded-full overflow-hidden flex bg-slate-100 dark:bg-zinc-800">
                                                <div className="bg-emerald-600 h-full" style={{ width: `${buyPct}%` }} />
                                                <div className="bg-sky-600 h-full" style={{ width: `${sellPct}%` }} />
                                            </div>
                                            <div className="flex items-center justify-between text-[11px] text-slate-500">
                                                <span>Buy ({buyPct}%)</span>
                                                <span>Sell ({sellPct}%)</span>
                                            </div>
                                        </div>
                                    )}
                                </div>
                            </section>

                            {/* Order, Delivery, Returns & New Listings Overview */}
                            <section className="bg-white dark:bg-zinc-900 rounded-xl border border-slate-200/90 dark:border-zinc-800 shadow-[0_1px_2px_rgba(16,24,40,0.04)] overflow-hidden">
                                <div className="px-4 sm:px-5 py-3.5 border-b border-slate-100 dark:border-zinc-800 flex items-center justify-between">
                                    <div className="flex items-center gap-2">
                                        <PackageCheck className="w-4 h-4 text-slate-500" />
                                        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                                            Order, Delivery &amp; Return Overview
                                        </h2>
                                    </div>
                                    <Link
                                        href="/dashboard/sales/daraz/dashboard"
                                        className="text-xs font-medium text-slate-500 hover:text-slate-900 dark:hover:text-white inline-flex items-center gap-0.5"
                                    >
                                        Profit Tracker <ChevronRight className="w-3.5 h-3.5" />
                                    </Link>
                                </div>

                                <div className="p-4 sm:p-5">
                                    <table className="w-full text-xs">
                                        <thead className="text-[11px] uppercase text-slate-400 border-b border-slate-100 dark:border-zinc-800">
                                            <tr>
                                                <th className="pb-2 text-left font-semibold">Operational Metric</th>
                                                <th className="pb-2 text-right font-semibold">Count</th>
                                                <th className="pb-2 text-right font-semibold">Amount / Value</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100 dark:divide-zinc-800/80">
                                            <tr>
                                                <td className="py-2.5 font-medium text-slate-800 dark:text-slate-200">
                                                    Daraz Shipped Orders
                                                </td>
                                                <td className="py-2.5 text-right font-semibold text-slate-900 dark:text-white tabular-nums">
                                                    {fmtNum(totals.total_daraz_orders)}
                                                </td>
                                                <td className="py-2.5 text-right font-semibold text-slate-900 dark:text-white tabular-nums">
                                                    {fmtRs(totals.total_daraz_sales)}
                                                </td>
                                            </tr>
                                            <tr>
                                                <td className="py-2.5 font-medium text-slate-800 dark:text-slate-200">
                                                    Delivered Orders (Revenue)
                                                    {totals.delivered_unsynced_count > 0 && (
                                                        <span className="ml-1.5 text-[10px] text-amber-600 dark:text-amber-400 font-normal">
                                                            ({totals.delivered_unsynced_count} pending fee)
                                                        </span>
                                                    )}
                                                </td>
                                                <td className="py-2.5 text-right font-semibold text-slate-900 dark:text-white tabular-nums">
                                                    {fmtNum(totals.total_delivered_qty)}
                                                </td>
                                                <td className="py-2.5 text-right font-semibold text-slate-900 dark:text-white tabular-nums">
                                                    {fmtRs(totals.total_delivered_revenue)}
                                                </td>
                                            </tr>
                                            <tr>
                                                <td className="py-2.5 font-medium text-slate-800 dark:text-slate-200">
                                                    Delivered Cost &amp; Daraz Fees
                                                </td>
                                                <td className="py-2.5 text-right text-slate-500 tabular-nums">
                                                    {fmtNum(totals.delivered_synced_count)} synced
                                                </td>
                                                <td className="py-2.5 text-right text-slate-600 dark:text-slate-400 tabular-nums">
                                                    {fmtRs(totals.total_delivered_cost + totals.total_delivered_fees)}
                                                </td>
                                            </tr>
                                            <tr>
                                                <td className="py-2.5 font-medium text-slate-800 dark:text-slate-200">
                                                    Net Delivered Profit
                                                </td>
                                                <td className="py-2.5 text-right text-slate-500 tabular-nums">
                                                    {totals.total_delivered_revenue > 0
                                                        ? `${((totals.total_delivered_profit / totals.total_delivered_revenue) * 100).toFixed(1)}% margin`
                                                        : '—'}
                                                </td>
                                                <td
                                                    className={`py-2.5 text-right font-bold tabular-nums ${
                                                        totals.total_delivered_profit >= 0
                                                            ? 'text-emerald-700 dark:text-emerald-400'
                                                            : 'text-rose-600 dark:text-rose-400'
                                                    }`}
                                                >
                                                    {fmtRs(totals.total_delivered_profit)}
                                                </td>
                                            </tr>
                                            <tr>
                                                <td className="py-2.5 font-medium text-slate-800 dark:text-slate-200">
                                                    Returned Orders (Excluded from Sales)
                                                </td>
                                                <td className="py-2.5 text-right font-semibold text-rose-600 dark:text-rose-400 tabular-nums">
                                                    {fmtNum(totals.total_returned_orders)}
                                                </td>
                                                <td className="py-2.5 text-right text-rose-600 dark:text-rose-400 tabular-nums">
                                                    {fmtRs(totals.total_returned_amount)}
                                                </td>
                                            </tr>
                                            <tr>
                                                <td className="py-2.5 font-medium text-slate-800 dark:text-slate-200">
                                                    New Product Listings Published
                                                </td>
                                                <td className="py-2.5 text-right font-semibold text-slate-900 dark:text-white tabular-nums">
                                                    {fmtNum(totals.total_new_listings)}
                                                </td>
                                                <td className="py-2.5 text-right text-slate-500 tabular-nums">
                                                    {totals.store_listings_breakdown.length} store(s)
                                                </td>
                                            </tr>
                                        </tbody>
                                    </table>
                                </div>
                            </section>
                        </div>

                        {/* 9. Daily Snapshot History Table (Multi-day ranges only) */}
                        {data.daily_series.length > 1 && (
                            <section className="bg-white dark:bg-zinc-900 rounded-xl border border-slate-200/90 dark:border-zinc-800 shadow-[0_1px_2px_rgba(16,24,40,0.04)] overflow-hidden">
                                <div className="px-4 sm:px-5 py-3.5 border-b border-slate-100 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                                            Daily Snapshot History ({data.daily_series.length} Days)
                                        </h2>
                                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                                            Select any date row to view that day&apos;s store breakdown
                                        </p>
                                    </div>
                                </div>
                                <div className="overflow-x-auto">
                                    <table className="w-full text-left text-xs min-w-[820px]">
                                        <thead className="bg-slate-50/90 dark:bg-zinc-800/60 text-[11px] uppercase tracking-wide font-semibold text-slate-500 dark:text-slate-400 border-b border-slate-200/70 dark:border-zinc-800">
                                            <tr>
                                                <th className="px-4 sm:px-5 py-2.5">Date (NPT)</th>
                                                <th className="px-3 py-2.5 text-center">Status</th>
                                                <th className="px-3 py-2.5 text-right">Orders</th>
                                                <th className="px-3 py-2.5 text-right">Sales</th>
                                                <th className="px-3 py-2.5 text-right">Returns</th>
                                                <th className="px-3 py-2.5 text-right">Listings</th>
                                                <th className="px-3 py-2.5 text-right">Buy Pur.</th>
                                                <th className="px-3 py-2.5 text-right">Sell Pur.</th>
                                                <th className="px-3 py-2.5 text-right">Delivered</th>
                                                <th className="px-4 sm:px-5 py-2.5 text-right">Profit</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100 dark:divide-zinc-800/80">
                                            {[...data.daily_series].reverse().map((row) => {
                                                const isTodayRow = row.summary_date === data.range.nepal_today
                                                return (
                                                    <tr
                                                        key={row.summary_date}
                                                        onClick={() => handleDrillDownDay(row.summary_date)}
                                                        className="hover:bg-slate-50 dark:hover:bg-zinc-800/50 cursor-pointer transition-colors"
                                                    >
                                                        <td className="px-4 sm:px-5 py-2.5 font-semibold text-slate-900 dark:text-white whitespace-nowrap tabular-nums">
                                                            {formatShortDate(row.summary_date)}
                                                        </td>
                                                        <td className="px-3 py-2.5 text-center">
                                                            {isTodayRow ? (
                                                                <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300">
                                                                    Live
                                                                </span>
                                                            ) : row.is_finalized ? (
                                                                <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-slate-100 text-slate-700 border border-slate-200 dark:bg-zinc-800 dark:text-slate-300">
                                                                    Final
                                                                </span>
                                                            ) : (
                                                                <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200">
                                                                    Draft
                                                                </span>
                                                            )}
                                                        </td>
                                                        <td className="px-3 py-2.5 text-right font-semibold text-slate-900 dark:text-white tabular-nums">
                                                            {fmtNum(row.total_daraz_orders)}
                                                        </td>
                                                        <td className="px-3 py-2.5 text-right text-slate-800 dark:text-slate-200 tabular-nums">
                                                            {fmtRs(row.total_daraz_sales)}
                                                        </td>
                                                        <td className="px-3 py-2.5 text-right text-rose-600 dark:text-rose-400 tabular-nums">
                                                            {row.total_returned_orders > 0 ? fmtNum(row.total_returned_orders) : <span className="text-slate-300 dark:text-zinc-600">—</span>}
                                                        </td>
                                                        <td className="px-3 py-2.5 text-right text-slate-700 dark:text-slate-300 tabular-nums">
                                                            {row.total_new_listings > 0 ? fmtNum(row.total_new_listings) : <span className="text-slate-300 dark:text-zinc-600">—</span>}
                                                        </td>
                                                        <td className="px-3 py-2.5 text-right text-slate-700 dark:text-slate-300 tabular-nums">
                                                            {row.buy_purchase_amount > 0 ? fmtRs(row.buy_purchase_amount) : <span className="text-slate-300 dark:text-zinc-600">—</span>}
                                                        </td>
                                                        <td className="px-3 py-2.5 text-right text-slate-700 dark:text-slate-300 tabular-nums">
                                                            {row.sell_purchase_amount > 0 ? fmtRs(row.sell_purchase_amount) : <span className="text-slate-300 dark:text-zinc-600">—</span>}
                                                        </td>
                                                        <td className="px-3 py-2.5 text-right font-semibold text-slate-900 dark:text-white tabular-nums">
                                                            {fmtNum(row.total_delivered_qty)}
                                                        </td>
                                                        <td
                                                            className={`px-4 sm:px-5 py-2.5 text-right font-semibold tabular-nums ${
                                                                row.total_delivered_profit >= 0
                                                                    ? 'text-emerald-700 dark:text-emerald-400'
                                                                    : 'text-rose-600 dark:text-rose-400'
                                                            }`}
                                                        >
                                                            {fmtRs(row.total_delivered_profit)}
                                                        </td>
                                                    </tr>
                                                )
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                            </section>
                        )}
                    </div>
                ) : null}
            </main>
        </div>
    )
}
