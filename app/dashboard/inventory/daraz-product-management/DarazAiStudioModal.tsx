'use client'

import { useState, useEffect } from 'react'
import {
    Sparkles, X, Loader2, Download, RefreshCw,
    Wand2, Camera, CheckCircle2, AlertCircle, Maximize2,
    ShieldCheck
} from 'lucide-react'
import {
    DEFAULT_CLOUDFLARE_IMAGE_MODEL,
    DEFAULT_GEMINI_IMAGE_MODEL,
    DEFAULT_IMAGE_PROMPTS,
    DEFAULT_SLOT_MODES,
    getCloudflareModelMeta,
    getGeminiImageModelMeta,
    normalizeSlotModes,
    type SlotModesConfig,
} from '@/lib/daraz/image-studio-constants'

export interface DarazAiStudioModalProps {
    isOpen: boolean
    onClose: () => void
    rawImages: string[]
    productName: string
    categoryPath?: string
    price?: number | string
    onApplyImages: (appliedUrls: string[], mode: 'replace' | 'append') => Promise<void> | void
}

interface SlotInfo {
    id: number
    title: string
    badge: string
    badgeColor: string
    isFree: boolean
    desc: string
    previewTip: string
}

const STUDIO_SLOTS: SlotInfo[] = [
    {
        id: 1,
        title: 'Main Studio Cover Image',
        badge: '100% Free · Daraz SEO',
        badgeColor: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
        isFree: true,
        desc: 'Pure #FFFFFF 1000×1000 studio white canvas with balanced lighting & soft contact shadow. Highest CTR and 0% risk of search suppression.',
        previewTip: 'Daraz Catalog Compliant (1:1 Square)'
    },
    {
        id: 2,
        title: 'Side-by-Side / Multi-Angle View',
        badge: 'AI Studio Scene',
        badgeColor: 'bg-purple-100 text-purple-800 dark:bg-purple-950/40 dark:text-purple-300 border-purple-200 dark:border-purple-800',
        isFree: false,
        desc: 'Product + packaging or 45° angle perspective showing item dimensions and profile view to build customer confidence.',
        previewTip: 'Perspective & Packaging Layout'
    },
    {
        id: 3,
        title: 'Refined Texture & Micro-Detail',
        badge: '100% Free · Enhanced Detail',
        badgeColor: 'bg-blue-100 text-blue-800 dark:bg-blue-950/40 dark:text-blue-300 border-blue-200 dark:border-blue-800',
        isFree: true,
        desc: 'Ultra-sharp unsharp mask filter, micro-texture clarity, and balanced contrast so customers can verify build quality.',
        previewTip: 'High-Clarity Material Detail'
    },
    {
        id: 4,
        title: 'Lifestyle & In-Context Scene',
        badge: 'AI Studio Scene',
        badgeColor: 'bg-amber-100 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300 border-amber-200 dark:border-amber-800',
        isFree: false,
        desc: 'Photorealistic real-world placement (desk, kitchen counter, shelf, living room) demonstrating product scale and aesthetic.',
        previewTip: 'Real-World Atmosphere'
    }
]

export default function DarazAiStudioModal({
    isOpen,
    onClose,
    rawImages,
    productName,
    categoryPath = 'General Merchandise',
    price = '',
    onApplyImages
}: DarazAiStudioModalProps) {
    // ── State ────────────────────────────────────────────────────────────────
    const [selectedSlots, setSelectedSlots] = useState<number[]>([1, 2, 3, 4])
    const [selectedRawImageIdx, setSelectedRawImageIdx] = useState<number>(0)
    const [step, setStep] = useState<'select' | 'generating' | 'preview'>('select')
    const [statusMessage, setStatusMessage] = useState<string>('Preparing studio environment...')
    const [generatedResults, setGeneratedResults] = useState<Record<number, string>>({})
    const [approvedSlots, setApprovedSlots] = useState<Set<number>>(new Set([1, 2, 3, 4]))
    const [applyMode, setApplyMode] = useState<'append' | 'replace'>('append')
    const [regeneratingSlot, setRegeneratingSlot] = useState<number | null>(null)
    const [isApplying, setIsApplying] = useState<boolean>(false)
    const [lightboxUrl, setLightboxUrl] = useState<string | null>(null)
    const [cachedCutoutBase64, setCachedCutoutBase64] = useState<string | null>(null)
    const [activeProvider, setActiveProvider] = useState<'gemini-imagen' | 'cloudflare' | 'zero-cost'>('gemini-imagen')
    const [cloudflareModel, setCloudflareModel] = useState<string>(DEFAULT_CLOUDFLARE_IMAGE_MODEL)
    const [geminiImageModel, setGeminiImageModel] = useState<string>(DEFAULT_GEMINI_IMAGE_MODEL)
    const [slotModes, setSlotModes] = useState<SlotModesConfig>(DEFAULT_SLOT_MODES)
    const [slotPrompts, setSlotPrompts] = useState<Record<number, string>>({
        1: DEFAULT_IMAGE_PROMPTS.slot1,
        2: DEFAULT_IMAGE_PROMPTS.slot2,
        3: DEFAULT_IMAGE_PROMPTS.slot3,
        4: DEFAULT_IMAGE_PROMPTS.slot4,
    })
    const [slotEngines, setSlotEngines] = useState<Record<number, string>>({})
    const [generationWarnings, setGenerationWarnings] = useState<Record<number, string>>({})

    useEffect(() => {
        if (!isOpen) return
        let cancelled = false
        fetch('/api/settings/ai-integration')
            .then(r => r.json())
            .then(data => {
                if (cancelled || !data?.imageSettings) return
                const img = data.imageSettings
                if (img.provider) setActiveProvider(img.provider)
                if (img.cloudflareModel) setCloudflareModel(img.cloudflareModel)
                if (img.geminiImageModel) setGeminiImageModel(img.geminiImageModel)
                if (img.slotModes) {
                    setSlotModes(normalizeSlotModes(img.slotModes))
                }
                if (img.prompts) {
                    setSlotPrompts({
                        1: img.prompts.slot1 || DEFAULT_IMAGE_PROMPTS.slot1,
                        2: img.prompts.slot2 || DEFAULT_IMAGE_PROMPTS.slot2,
                        3: img.prompts.slot3 || DEFAULT_IMAGE_PROMPTS.slot3,
                        4: img.prompts.slot4 || DEFAULT_IMAGE_PROMPTS.slot4,
                    })
                }
            })
            .catch(() => {})
        return () => { cancelled = true }
    }, [isOpen])

    if (!isOpen) return null

    const currentRawUrl = rawImages[selectedRawImageIdx] || rawImages[0] || '/placeholder.png'

    const isSlotConfiguredFree = (slotId: number) => {
        const key = `slot${slotId}` as keyof SlotModesConfig
        return activeProvider === 'zero-cost' || slotModes[key] === 'free'
    }

    const activeEngineDisplayName =
        activeProvider === 'cloudflare'
            ? 'Cloudflare AI'
            : activeProvider === 'gemini-imagen'
                ? 'Google Imagen 3'
                : 'Zero-Cost Only'

    const activeModelShortLabel =
        activeProvider === 'cloudflare'
            ? getCloudflareModelMeta(cloudflareModel).shortLabel
            : activeProvider === 'gemini-imagen'
                ? getGeminiImageModelMeta(geminiImageModel).shortLabel
                : 'Local Studio'

    const configuredFreeIds = [1, 2, 3, 4].filter(id => isSlotConfiguredFree(id))

    const getPreviewBadgeInfo = (slotId: number) => {
        const engine = slotEngines[slotId]
        if (engine === 'free-fallback') {
            return {
                label: 'Fallback · Local',
                className: 'bg-amber-100 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300 border-amber-300 dark:border-amber-700',
                isFallback: true,
            }
        }
        if (engine === 'free') {
            return {
                label: 'Free · Local',
                className: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
                isFallback: false,
            }
        }
        if (typeof engine === 'string' && engine.startsWith('cloudflare:')) {
            const cfId = engine.slice('cloudflare:'.length)
            return {
                label: `AI · ${getCloudflareModelMeta(cfId).shortLabel}`,
                className: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
                isFallback: false,
            }
        }
        if (typeof engine === 'string' && engine.startsWith('gemini-imagen')) {
            const gmId = engine.includes(':') ? engine.split(':')[1] : geminiImageModel
            return {
                label: `AI · ${getGeminiImageModelMeta(gmId).shortLabel}`,
                className: 'bg-purple-100 text-purple-800 dark:bg-purple-950/40 dark:text-purple-300 border-purple-200 dark:border-purple-800',
                isFallback: false,
            }
        }
        const isFree = isSlotConfiguredFree(slotId)
        return {
            label: isFree ? 'Free · Local' : `AI · ${activeModelShortLabel}`,
            className: isFree
                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                : 'bg-purple-100 text-purple-800 dark:bg-purple-950/40 dark:text-purple-300 border-purple-200 dark:border-purple-800',
            isFallback: false,
        }
    }

    // ── Selection helpers ────────────────────────────────────────────────────
    const toggleSlot = (id: number) => {
        setSelectedSlots(prev =>
            prev.includes(id) ? prev.filter(s => s !== id) : [...prev, id].sort((a, b) => a - b)
        )
    }

    const selectPreset = (type: 'all' | 'free' | 'cover') => {
        if (type === 'all') setSelectedSlots([1, 2, 3, 4])
        else if (type === 'free') {
            const freeIds = [1, 2, 3, 4].filter(id => isSlotConfiguredFree(id))
            setSelectedSlots(freeIds.length > 0 ? freeIds : [1, 3])
        } else if (type === 'cover') setSelectedSlots([1])
    }

    // ── Main Generation ──────────────────────────────────────────────────────
    const handleGenerate = async () => {
        if (selectedSlots.length === 0) {
            alert('Please select at least one image slot to generate.')
            return
        }

        if (!currentRawUrl || currentRawUrl === '/placeholder.png') {
            alert('Please ensure your product has at least one raw image before generating.')
            return
        }

        setStep('generating')
        const hasFreeSlotSelected = selectedSlots.some(id => isSlotConfiguredFree(id))
        const hasAiSlotSelected = selectedSlots.some(id => !isSlotConfiguredFree(id))

        let activeCutout = cachedCutoutBase64
        if (hasFreeSlotSelected && !activeCutout) {
            setStatusMessage('Isolating product & removing background clutter...')
            try {
                let bgInput: string | Blob = currentRawUrl
                if (currentRawUrl.startsWith('http://') || currentRawUrl.startsWith('https://')) {
                    try {
                        const directRes = await fetch(currentRawUrl)
                        if (!directRes.ok) throw new Error(`HTTP ${directRes.status}`)
                        bgInput = await directRes.blob()
                    } catch {
                        const proxyRes = await fetch(`/api/daraz/image-proxy?url=${encodeURIComponent(currentRawUrl)}`)
                        if (proxyRes.ok) {
                            bgInput = await proxyRes.blob()
                        }
                    }
                }

                const { removeBackground } = await import('@imgly/background-removal')
                const blob = await removeBackground(bgInput, {
                    progress: (key: string) => {
                        if (key.includes('fetch')) {
                            setStatusMessage('Loading AI isolation model (first run)...')
                        } else {
                            setStatusMessage('Separating product from hand & shop shelves...')
                        }
                    }
                })
                activeCutout = await new Promise<string>((resolve) => {
                    const reader = new FileReader()
                    reader.onloadend = () => resolve(reader.result as string)
                    reader.readAsDataURL(blob)
                })
                setCachedCutoutBase64(activeCutout)
            } catch (bgErr) {
                console.warn('[AIStudio] Client background removal notice:', bgErr)
            }
        }

        setStatusMessage(
            hasAiSlotSelected
                ? `Generating via ${activeEngineDisplayName} (${activeModelShortLabel})...`
                : 'Compositing 1000×1000 studio white cover & scenes...'
        )

        try {
            const res = await fetch('/api/daraz/products/ai-image-generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    rawImageUrl: currentRawUrl,
                    rawImages,
                    cutoutBase64: activeCutout,
                    productName,
                    categoryPath,
                    price,
                    selectedSlots
                })
            })

            const data = await res.json()
            if (!res.ok || !data.success) {
                throw new Error(data.error || 'Failed to generate studio images')
            }

            setGeneratedResults(data.results || {})
            setSlotEngines(data.slotEngines || {})
            setGenerationWarnings(data.warnings || {})
            // Pre-select slots that succeeded in their configured mode (do not auto-approve silent fallbacks)
            const returnedSlots = Object.keys(data.results || {})
                .map(Number)
                .filter(id => data.slotEngines?.[id] !== 'free-fallback')
            setApprovedSlots(new Set(returnedSlots))
            setStep('preview')
        } catch (err: any) {
            console.error('[AIStudio] Generation error:', err)
            alert('Image generation failed: ' + (err.message || 'Unknown error'))
            setStep('select')
        }
    }

    // ── Regenerate Individual Slot ───────────────────────────────────────────
    const handleRegenerateSlot = async (slotId: number) => {
        setRegeneratingSlot(slotId)
        try {
            const res = await fetch('/api/daraz/products/ai-image-generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    rawImageUrl: currentRawUrl,
                    rawImages,
                    cutoutBase64: cachedCutoutBase64,
                    productName,
                    categoryPath,
                    price,
                    selectedSlots: [slotId]
                })
            })

            const data = await res.json()
            if (!res.ok || !data.success) {
                throw new Error(data.error || `Failed to regenerate Slot ${slotId}`)
            }

            if (data.results && data.results[slotId]) {
                setGeneratedResults(prev => ({
                    ...prev,
                    [slotId]: data.results[slotId]
                }))
                setSlotEngines(prev => ({
                    ...prev,
                    ...(data.slotEngines || {})
                }))
                setGenerationWarnings(prev => {
                    const next = { ...prev }
                    if (data.warnings?.[slotId]) next[slotId] = data.warnings[slotId]
                    else delete next[slotId]
                    return next
                })
                if (data.slotEngines?.[slotId] !== 'free-fallback') {
                    setApprovedSlots(prev => new Set(prev).add(slotId))
                } else {
                    setApprovedSlots(prev => {
                        const next = new Set(prev)
                        next.delete(slotId)
                        return next
                    })
                }
            }
        } catch (err: any) {
            alert(`Regeneration failed for Slot ${slotId}: ` + err.message)
        } finally {
            setRegeneratingSlot(null)
        }
    }

    // ── Toggle Approved Slot in Preview ──────────────────────────────────────
    const toggleApprovedSlot = (slotId: number) => {
        setApprovedSlots(prev => {
            const next = new Set(prev)
            if (next.has(slotId)) next.delete(slotId)
            else next.add(slotId)
            return next
        })
    }

    // ── Download Generated Image ─────────────────────────────────────────────
    const handleDownloadImage = async (url: string, slotId: number) => {
        try {
            const res = await fetch(url, { mode: 'cors' })
            const blob = await res.blob()
            const objectUrl = window.URL.createObjectURL(blob)
            const safeName = productName.replace(/[/\\?%*:|"<>]/g, '_').slice(0, 35) || 'daraz_product'
            const a = document.createElement('a')
            a.href = objectUrl
            a.download = `${safeName}_slot${slotId}.jpg`
            document.body.appendChild(a)
            a.click()
            document.body.removeChild(a)
            setTimeout(() => window.URL.revokeObjectURL(objectUrl), 1500)
        } catch {
            window.open(url, '_blank')
        }
    }

    // ── Apply Selected Images to Listing ─────────────────────────────────────
    const handleApply = async () => {
        const approvedUrls: string[] = []
        // Maintain slot order 1, 2, 3, 4
        ;[1, 2, 3, 4].forEach(slotId => {
            if (approvedSlots.has(slotId) && generatedResults[slotId]) {
                approvedUrls.push(generatedResults[slotId])
            }
        })

        if (approvedUrls.length === 0) {
            alert('Please select at least one generated image to apply to your listing.')
            return
        }

        setIsApplying(true)
        try {
            await onApplyImages(approvedUrls, applyMode)
            onClose()
        } catch (err: any) {
            alert('Failed to apply images: ' + err.message)
        } finally {
            setIsApplying(false)
        }
    }

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-3 sm:p-5 animate-in fade-in duration-150">
            <div className="bg-white dark:bg-zinc-900 border border-gray-200 dark:border-zinc-800 rounded-2xl shadow-2xl max-w-5xl w-full flex flex-col max-h-[92vh] overflow-hidden">
                {/* ── Modal Header ─────────────────────────────────────────── */}
                <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-zinc-800 bg-gradient-to-r from-orange-50/70 via-amber-50/30 to-transparent dark:from-orange-950/20 dark:via-amber-950/10">
                    <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-orange-500 to-amber-500 flex items-center justify-center text-white shadow-md shadow-orange-500/20">
                            <Sparkles size={20} />
                        </div>
                        <div>
                            <div className="flex items-center gap-2">
                                <h3 className="text-base sm:text-lg font-bold text-gray-900 dark:text-zinc-100">
                                    AI Product Image Studio
                                </h3>
                                <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-orange-100 text-orange-700 dark:bg-orange-950/40 dark:text-orange-300 border border-orange-200 dark:border-orange-800">
                                    Daraz Nepal Ready
                                </span>
                            </div>
                            <p className="text-xs text-gray-500 dark:text-zinc-400">
                                Transform raw camera photos into 1000×1000 studio white covers & AI lifestyle scenes
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="p-1.5 text-gray-400 hover:text-gray-700 dark:hover:text-zinc-200 hover:bg-gray-100 dark:hover:bg-zinc-800 rounded-lg transition-colors"
                    >
                        <X size={20} />
                    </button>
                </div>

                {/* ── Product Summary Strip ─────────────────────────────────── */}
                <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-2.5 bg-gray-50 dark:bg-zinc-800/50 border-b border-gray-200 dark:border-zinc-800 text-xs">
                    <div className="flex items-center gap-3 min-w-0">
                        <img
                            src={currentRawUrl}
                            alt="Reference"
                            className="w-10 h-10 rounded-lg object-cover border border-gray-200 dark:border-zinc-700 bg-white"
                        />
                        <div className="min-w-0">
                            <p className="font-bold text-gray-800 dark:text-zinc-200 truncate max-w-md" title={productName}>
                                {productName}
                            </p>
                            <p className="text-gray-400 truncate text-[11px]">
                                {categoryPath} {price ? `· Rs. ${price}` : ''}
                            </p>
                        </div>
                    </div>

                    {/* Multi-raw image selector if product has > 1 raw photos */}
                    {rawImages.length > 1 && (
                        <div className="flex items-center gap-1.5">
                            <span className="text-[11px] text-gray-500 font-medium">Base Photo:</span>
                            <div className="flex gap-1">
                                {rawImages.map((img, idx) => (
                                    <button
                                        key={idx}
                                        type="button"
                                        onClick={() => {
                                            setSelectedRawImageIdx(idx)
                                            setCachedCutoutBase64(null)
                                        }}
                                        className={`relative w-7 h-7 rounded border-2 overflow-hidden transition-all ${
                                            selectedRawImageIdx === idx
                                                ? 'border-orange-500 scale-105 shadow-xs'
                                                : 'border-transparent opacity-60 hover:opacity-100'
                                        }`}
                                    >
                                        <img src={img} className="w-full h-full object-cover" alt="" />
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}
                </div>

                {/* ── Content Area ─────────────────────────────────────────── */}
                <div className="flex-1 overflow-y-auto p-5 sm:p-6">
                    {/* ══ STEP 1: SELECT SLOTS ══ */}
                    {step === 'select' && (
                        <div className="space-y-6">
                            {/* Preset Buttons & Helper */}
                            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-gradient-to-r from-orange-50/50 to-amber-50/30 dark:from-zinc-800/60 dark:to-zinc-800/30 p-3.5 rounded-xl border border-orange-100 dark:border-zinc-700">
                                <div>
                                    <div className="flex flex-wrap items-center gap-2">
                                        <h4 className="text-xs font-bold text-gray-800 dark:text-zinc-200">
                                            Choose Images to Generate (1 to 4 Slots)
                                        </h4>
                                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                                            Engine: {activeEngineDisplayName}{activeProvider !== 'zero-cost' ? ` · ${activeModelShortLabel}` : ''}
                                        </span>
                                    </div>
                                    <p className="text-[11px] text-gray-500 dark:text-zinc-400 mt-0.5">
                                        Slot modes (Free vs AI), active model, and custom instructions are synced from Settings &gt; AI Integration.
                                    </p>
                                </div>
                                <div className="flex items-center gap-1.5 flex-wrap">
                                    <button
                                        type="button"
                                        onClick={() => selectPreset('all')}
                                        className={`px-2.5 py-1 text-xs font-semibold rounded-lg border transition-all ${
                                            selectedSlots.length === 4
                                                ? 'bg-orange-500 text-white border-orange-500 shadow-xs'
                                                : 'bg-white dark:bg-zinc-800 text-gray-700 dark:text-zinc-300 border-gray-200 dark:border-zinc-700 hover:border-orange-400'
                                        }`}
                                    >
                                        Select All (4)
                                    </button>
                                    {configuredFreeIds.length > 0 && (
                                        <button
                                            type="button"
                                            onClick={() => selectPreset('free')}
                                            className={`px-2.5 py-1 text-xs font-semibold rounded-lg border transition-all ${
                                                selectedSlots.length === configuredFreeIds.length &&
                                                configuredFreeIds.every(id => selectedSlots.includes(id))
                                                    ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                                                    : 'bg-white dark:bg-zinc-800 text-gray-700 dark:text-zinc-300 border-gray-200 dark:border-zinc-700 hover:border-emerald-400'
                                            }`}
                                        >
                                            Free Only ({configuredFreeIds.join(' & ')})
                                        </button>
                                    )}
                                    <button
                                        type="button"
                                        onClick={() => selectPreset('cover')}
                                        className={`px-2.5 py-1 text-xs font-semibold rounded-lg border transition-all ${
                                            selectedSlots.length === 1 && selectedSlots.includes(1)
                                                ? 'bg-orange-500 text-white border-orange-500 shadow-xs'
                                                : 'bg-white dark:bg-zinc-800 text-gray-700 dark:text-zinc-300 border-gray-200 dark:border-zinc-700 hover:border-orange-400'
                                        }`}
                                    >
                                        Cover Only (1)
                                    </button>
                                </div>
                            </div>

                            {/* 4 Slot Cards */}
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                {STUDIO_SLOTS.map(slot => {
                                    const isSelected = selectedSlots.includes(slot.id)
                                    const slotIsFree = isSlotConfiguredFree(slot.id)
                                    const slotBadge = slotIsFree ? 'Free · Local Studio' : `AI · ${activeEngineDisplayName}`
                                    const slotBadgeColor = slotIsFree
                                        ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                        : 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950/40 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800'
                                    const promptPreview = (slotPrompts[slot.id] || '').trim()

                                    return (
                                        <div
                                            key={slot.id}
                                            onClick={() => toggleSlot(slot.id)}
                                            className={`relative p-4 rounded-xl border-2 transition-all cursor-pointer select-none flex flex-col justify-between ${
                                                isSelected
                                                    ? 'border-orange-500 bg-orange-50/30 dark:bg-orange-950/10 shadow-sm'
                                                    : 'border-gray-200 dark:border-zinc-800 hover:border-gray-300 dark:hover:border-zinc-700 bg-white dark:bg-zinc-900'
                                            }`}
                                        >
                                            <div>
                                                <div className="flex items-start justify-between gap-2 mb-2">
                                                    <div className="flex items-center gap-2">
                                                        <input
                                                            type="checkbox"
                                                            checked={isSelected}
                                                            onChange={() => {}}
                                                            className="w-4 h-4 rounded text-orange-500 focus:ring-orange-400 cursor-pointer"
                                                        />
                                                        <span className="text-xs font-bold text-gray-900 dark:text-zinc-100">
                                                            Slot {slot.id}: {slot.title}
                                                        </span>
                                                    </div>
                                                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border shrink-0 ${slotBadgeColor}`}>
                                                        {slotBadge}
                                                    </span>
                                                </div>

                                                <p className="text-xs text-gray-600 dark:text-zinc-400 leading-relaxed pl-6">
                                                    {slot.desc}
                                                </p>

                                                {!slotIsFree && promptPreview && (
                                                    <p className="mt-2 ml-6 text-[10px] font-mono text-indigo-700 dark:text-indigo-300 bg-indigo-50/60 dark:bg-indigo-950/30 border border-indigo-100 dark:border-indigo-900/40 rounded px-2 py-1 line-clamp-2">
                                                        Instruction: {promptPreview}
                                                    </p>
                                                )}
                                            </div>

                                            <div className="mt-3 pt-2.5 border-t border-gray-100 dark:border-zinc-800/80 flex items-center justify-between text-[11px] pl-6 text-gray-400">
                                                <span>{slot.previewTip}</span>
                                                {slotIsFree ? (
                                                    <span className="font-semibold text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                                                        <ShieldCheck size={12} /> 0 Cost
                                                    </span>
                                                ) : (
                                                    <span className="font-semibold text-indigo-600 dark:text-indigo-400 flex items-center gap-1">
                                                        <Wand2 size={12} /> {activeModelShortLabel}
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                    )
                                })}
                            </div>

                            {/* Informational Callout */}
                            <div className="flex items-start gap-2.5 p-3 rounded-xl bg-blue-50 dark:bg-blue-950/20 border border-blue-200 dark:border-blue-900/40 text-xs text-blue-800 dark:text-blue-300">
                                <Sparkles size={16} className="text-blue-500 shrink-0 mt-0.5" />
                                <div>
                                    <span className="font-bold">Daraz Best Practice:</span> Slot 1 delivers a clean pure white background required by Daraz search algorithms. You can customize the image generation model and custom prompt instructions anytime in <strong>Settings &gt; AI Integration</strong>.
                                </div>
                            </div>
                        </div>
                    )}

                    {/* ══ STEP 2: GENERATING STATE ══ */}
                    {step === 'generating' && (
                        <div className="py-16 flex flex-col items-center justify-center text-center space-y-5 animate-in fade-in duration-200">
                            <div className="relative">
                                <div className="w-20 h-20 rounded-2xl bg-gradient-to-tr from-orange-500 to-amber-500 flex items-center justify-center text-white shadow-xl shadow-orange-500/30 animate-pulse">
                                    <Sparkles size={36} />
                                </div>
                                <div className="absolute -bottom-1 -right-1 w-7 h-7 rounded-full bg-white dark:bg-zinc-900 border-2 border-orange-500 flex items-center justify-center">
                                    <Loader2 size={15} className="animate-spin text-orange-500" />
                                </div>
                            </div>

                            <div className="space-y-2 max-w-md">
                                <h4 className="text-base font-bold text-gray-900 dark:text-zinc-100">
                                    Generating Studio Product Photos
                                </h4>
                                <p className="text-xs text-orange-600 dark:text-orange-400 font-semibold animate-pulse">
                                    {statusMessage}
                                </p>
                                <p className="text-[11px] text-gray-400">
                                    Processing {selectedSlots.length} requested image slots with 1000×1000 square resolution...
                                </p>
                            </div>

                            <div className="flex gap-2">
                                {selectedSlots.map(s => (
                                    <span key={s} className="px-2 py-1 text-[11px] rounded bg-gray-100 dark:bg-zinc-800 text-gray-600 dark:text-zinc-300 font-medium">
                                        Slot {s}
                                    </span>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* ══ STEP 3: SIDE-BY-SIDE PREVIEW & APPROVAL ══ */}
                    {step === 'preview' && (
                        <div className="space-y-6">
                            {Object.keys(generationWarnings).length > 0 && (
                                <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200 space-y-1.5">
                                    <div className="flex items-center gap-2 font-bold">
                                        <AlertCircle size={16} className="text-amber-600 dark:text-amber-400 shrink-0" />
                                        <span>
                                            AI Image Generation fell back to Local Studio for {Object.keys(generationWarnings).length} slot(s)
                                        </span>
                                    </div>
                                    <ul className="list-disc pl-6 space-y-0.5 text-[11px]">
                                        {Object.entries(generationWarnings).map(([sId, msg]) => (
                                            <li key={sId}>
                                                <strong>Slot {sId}:</strong> {msg}
                                            </li>
                                        ))}
                                    </ul>
                                    <p className="text-[11px] text-amber-800 dark:text-amber-300 pl-6">
                                        Fallback images are unchecked by default so they aren&apos;t applied accidentally. Fix your API quota/model in <strong>Settings &gt; AI Integration</strong> and click <strong>Regenerate</strong>, or click <strong>+ Include</strong> if you want the local studio version.
                                    </p>
                                </div>
                            )}

                            {/* Layout: Left = Raw Image, Right = Generated Studio Slots */}
                            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                                {/* Left Column: Raw Capture (4 of 12 cols on desktop) */}
                                <div className="lg:col-span-4 space-y-3">
                                    <div className="flex items-center justify-between">
                                        <label className="text-xs font-bold text-gray-700 dark:text-zinc-300 flex items-center gap-1.5">
                                            <Camera size={14} className="text-gray-500" /> Original Camera Photo
                                        </label>
                                        <span className="text-[10px] bg-gray-100 dark:bg-zinc-800 text-gray-600 dark:text-zinc-300 px-2 py-0.5 rounded font-medium">
                                            Raw Capture
                                        </span>
                                    </div>

                                    <div className="relative rounded-xl border border-gray-200 dark:border-zinc-700 overflow-hidden bg-gray-50 dark:bg-zinc-800 aspect-square group shadow-xs">
                                        <img
                                            src={currentRawUrl}
                                            alt="Raw Camera Capture"
                                            className="w-full h-full object-cover"
                                        />
                                        <button
                                            type="button"
                                            onClick={() => setLightboxUrl(currentRawUrl)}
                                            className="absolute bottom-2 right-2 p-1.5 rounded-lg bg-black/60 text-white opacity-0 group-hover:opacity-100 transition-opacity hover:bg-black/80"
                                            title="View Full Size"
                                        >
                                            <Maximize2 size={14} />
                                        </button>
                                    </div>
                                    <p className="text-[11px] text-gray-400">
                                        Base reference photograph captured from mobile camera.
                                    </p>
                                </div>

                                {/* Right Column: Generated Studio Slots (8 of 12 cols) */}
                                <div className="lg:col-span-8 space-y-3">
                                    <div className="flex items-center justify-between">
                                        <label className="text-xs font-bold text-gray-700 dark:text-zinc-300 flex items-center gap-1.5">
                                            <Wand2 size={14} className="text-orange-500" /> AI Studio Results ({Object.keys(generatedResults).length} Generated)
                                        </label>
                                        <div className="flex items-center gap-2 text-xs">
                                            <span className="text-gray-400 text-[11px]">
                                                {approvedSlots.size} selected to apply
                                            </span>
                                        </div>
                                    </div>

                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                                        {[1, 2, 3, 4].map(slotId => {
                                            const url = generatedResults[slotId]
                                            const slotMeta = STUDIO_SLOTS.find(s => s.id === slotId)
                                            if (!url) return null

                                            const isApproved = approvedSlots.has(slotId)
                                            const isRegenerating = regeneratingSlot === slotId
                                            const badgeInfo = getPreviewBadgeInfo(slotId)
                                            const slotWarning = generationWarnings[slotId]

                                            return (
                                                <div
                                                    key={slotId}
                                                    className={`relative rounded-xl border-2 transition-all p-3 flex flex-col justify-between bg-white dark:bg-zinc-900 ${
                                                        isApproved
                                                            ? 'border-orange-500 shadow-md ring-1 ring-orange-500/20'
                                                            : badgeInfo.isFallback
                                                                ? 'border-amber-300 dark:border-amber-800'
                                                                : 'border-gray-200 dark:border-zinc-800 opacity-75'
                                                    }`}
                                                >
                                                    <div>
                                                        {/* Slot Header */}
                                                        <div className="flex items-center justify-between gap-1 mb-2">
                                                            <div className="flex items-center gap-2">
                                                                <input
                                                                    type="checkbox"
                                                                    id={`approve-slot-${slotId}`}
                                                                    checked={isApproved}
                                                                    onChange={() => toggleApprovedSlot(slotId)}
                                                                    className="w-4 h-4 rounded text-orange-500 focus:ring-orange-400 cursor-pointer"
                                                                />
                                                                <label
                                                                    htmlFor={`approve-slot-${slotId}`}
                                                                    className="text-xs font-bold text-gray-800 dark:text-zinc-200 cursor-pointer truncate max-w-[130px]"
                                                                >
                                                                    Slot {slotId}: {slotMeta?.title.split(' ')[0]}
                                                                </label>
                                                            </div>
                                                            <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded border shrink-0 ${badgeInfo.className}`}>
                                                                {badgeInfo.label}
                                                            </span>
                                                        </div>

                                                        {slotWarning && (
                                                            <div className="mb-2 p-1.5 rounded bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-[10px] text-amber-800 dark:text-amber-300 leading-snug">
                                                                {slotWarning}
                                                            </div>
                                                        )}

                                                        {/* Generated Image Preview */}
                                                        <div className="relative rounded-lg overflow-hidden border border-gray-100 dark:border-zinc-800 aspect-square group bg-gray-50 dark:bg-zinc-800">
                                                            <img
                                                                src={url}
                                                                alt={`Studio View ${slotId}`}
                                                                className="w-full h-full object-cover"
                                                                onError={(e) => {
                                                                    const target = e.currentTarget
                                                                    if (!target.src.includes('/api/daraz/image-proxy')) {
                                                                        target.src = `/api/daraz/image-proxy?url=${encodeURIComponent(url)}`
                                                                    }
                                                                }}
                                                            />
                                                            {isRegenerating && (
                                                                <div className="absolute inset-0 bg-black/60 flex flex-col items-center justify-center text-white text-xs gap-1">
                                                                    <Loader2 size={20} className="animate-spin text-orange-400" />
                                                                    <span>Regenerating...</span>
                                                                </div>
                                                            )}
                                                            <div className="absolute top-2 right-2 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                                                                <button
                                                                    type="button"
                                                                    onClick={() => setLightboxUrl(url)}
                                                                    className="p-1 rounded bg-black/70 text-white hover:bg-black"
                                                                    title="View Large"
                                                                >
                                                                    <Maximize2 size={12} />
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    onClick={() => handleDownloadImage(url, slotId)}
                                                                    className="p-1 rounded bg-black/70 text-white hover:bg-black"
                                                                    title="Download Photo"
                                                                >
                                                                    <Download size={12} />
                                                                </button>
                                                            </div>
                                                        </div>
                                                    </div>

                                                    {/* Slot Action Controls */}
                                                    <div className="mt-2.5 pt-2 border-t border-gray-100 dark:border-zinc-800/80 flex items-center justify-between text-[11px]">
                                                        <button
                                                            type="button"
                                                            onClick={() => toggleApprovedSlot(slotId)}
                                                            className={`font-semibold cursor-pointer ${
                                                                isApproved
                                                                    ? 'text-orange-600 dark:text-orange-400'
                                                                    : 'text-gray-400 hover:text-gray-600'
                                                            }`}
                                                        >
                                                            {isApproved ? '✓ Included' : '+ Include'}
                                                        </button>

                                                        <button
                                                            type="button"
                                                            onClick={() => handleRegenerateSlot(slotId)}
                                                            disabled={isRegenerating}
                                                            className="inline-flex items-center gap-1 text-gray-500 hover:text-orange-600 dark:hover:text-orange-400 font-medium transition-colors disabled:opacity-50"
                                                            title="Regenerate only this slot"
                                                        >
                                                            <RefreshCw size={11} className={isRegenerating ? 'animate-spin' : ''} />
                                                            <span>Regenerate</span>
                                                        </button>
                                                    </div>
                                                </div>
                                            )
                                        })}
                                    </div>
                                </div>
                            </div>
                        </div>
                    )}
                </div>

                {/* ── Modal Footer ─────────────────────────────────────────── */}
                <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-6 py-3.5 border-t border-gray-200 dark:border-zinc-800 bg-gray-50 dark:bg-zinc-900/50">
                    {step === 'select' ? (
                        <>
                            <div className="text-xs text-gray-500 dark:text-zinc-400">
                                {selectedSlots.length} of 4 images selected for generation
                            </div>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={onClose}
                                    className="px-4 py-2 text-xs font-semibold text-gray-700 dark:text-zinc-300 hover:bg-gray-200 dark:hover:bg-zinc-800 rounded-lg transition-colors"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    onClick={handleGenerate}
                                    disabled={selectedSlots.length === 0}
                                    className="px-5 py-2 text-xs font-bold rounded-lg bg-gradient-to-r from-orange-500 to-amber-500 hover:from-orange-600 hover:to-amber-600 text-white shadow-md shadow-orange-500/20 flex items-center gap-2 disabled:opacity-50 transition-all cursor-pointer"
                                >
                                    <Sparkles size={14} />
                                    Generate {selectedSlots.length} Image{selectedSlots.length !== 1 ? 's' : ''}
                                </button>
                            </div>
                        </>
                    ) : step === 'generating' ? (
                        <div className="w-full flex justify-end">
                            <span className="text-xs text-gray-400 italic">
                                Please wait while studio images are prepared...
                            </span>
                        </div>
                    ) : (
                        <>
                            {/* In Preview: Option to replace or append */}
                            <div className="flex items-center gap-4 text-xs">
                                <span className="font-semibold text-gray-700 dark:text-zinc-300">
                                    Placement:
                                </span>
                                <label className="flex items-center gap-1.5 cursor-pointer text-gray-600 dark:text-zinc-400">
                                    <input
                                        type="radio"
                                        name="studio-apply-mode"
                                        checked={applyMode === 'append'}
                                        onChange={() => setApplyMode('append')}
                                        className="text-orange-500 focus:ring-orange-400"
                                    />
                                    Append to existing photos
                                </label>
                                <label className="flex items-center gap-1.5 cursor-pointer text-gray-600 dark:text-zinc-400">
                                    <input
                                        type="radio"
                                        name="studio-apply-mode"
                                        checked={applyMode === 'replace'}
                                        onChange={() => setApplyMode('replace')}
                                        className="text-orange-500 focus:ring-orange-400"
                                    />
                                    Replace current photos
                                </label>
                            </div>

                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={() => setStep('select')}
                                    className="px-3.5 py-2 text-xs font-semibold text-gray-700 dark:text-zinc-300 hover:bg-gray-200 dark:hover:bg-zinc-800 rounded-lg transition-colors"
                                >
                                    ← Back to Selection
                                </button>
                                <button
                                    type="button"
                                    onClick={handleApply}
                                    disabled={approvedSlots.size === 0 || isApplying}
                                    className="px-5 py-2 text-xs font-bold rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white shadow-md shadow-emerald-600/20 flex items-center gap-2 disabled:opacity-50 transition-all cursor-pointer"
                                >
                                    {isApplying ? (
                                        <Loader2 size={14} className="animate-spin" />
                                    ) : (
                                        <CheckCircle2 size={14} />
                                    )}
                                    Apply {approvedSlots.size} Photo{approvedSlots.size !== 1 ? 's' : ''} to Listing
                                </button>
                            </div>
                        </>
                    )}
                </div>
            </div>

            {/* ── Lightbox Overlay for Fullscreen Preview ─────────────────── */}
            {lightboxUrl && (
                <div
                    onClick={() => setLightboxUrl(null)}
                    className="fixed inset-0 z-60 bg-black/90 backdrop-blur-md flex items-center justify-center p-4 cursor-zoom-out animate-in fade-in"
                >
                    <div className="relative max-w-4xl max-h-[90vh] flex flex-col items-center">
                        <img
                            src={lightboxUrl}
                            alt="Full preview"
                            className="max-h-[85vh] max-w-full rounded-lg object-contain border border-white/20 shadow-2xl"
                            onError={(e) => {
                                const target = e.currentTarget
                                if (!target.src.includes('/api/daraz/image-proxy')) {
                                    target.src = `/api/daraz/image-proxy?url=${encodeURIComponent(lightboxUrl)}`
                                }
                            }}
                        />
                        <button
                            type="button"
                            onClick={() => setLightboxUrl(null)}
                            className="absolute -top-10 right-0 text-white hover:text-orange-400 p-2 text-sm font-semibold flex items-center gap-1"
                        >
                            <X size={20} /> Close
                        </button>
                    </div>
                </div>
            )}
        </div>
    )
}
