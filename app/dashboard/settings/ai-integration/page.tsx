'use client'

import { useState, useEffect } from 'react'
import { Button, Card, CardContent, CardHeader, CardTitle, Input } from '@/components/ui-shim'
import { toast } from 'sonner'
import { Save, Brain, Key, Cpu, ShieldCheck, FileText, RefreshCw, Info, Image as ImageIcon, Layers, Check, Plus, Trash2, Clock } from 'lucide-react'

const TEMPLATE_VARIABLES = [
    { key: '{productName}', desc: 'Raw product name entered by user' },
    { key: '{price}', desc: 'Selling price in NPR' },
    { key: '{storeNames}', desc: 'Comma-separated list of selected store account names' },
    { key: '{categoryPath}', desc: 'Selected category breadcrumb path' },
    { key: '{attributesSchema}', desc: 'JSON schema of category attributes to fill' },
    { key: '{hasImage}', desc: '"Yes" or "No" — whether a product image was uploaded' },
    { key: '{imageUrl}', desc: 'URL of the first product image' },
]

const IMAGE_TEMPLATE_VARIABLES = [
    { key: '{productName}', desc: 'Product title / name for subject identification' },
    { key: '{categoryPath}', desc: 'Daraz category path (e.g. Toys, Kitchen, Electronics)' },
    { key: '{price}', desc: 'Product price in NPR' },
]

import {
    CLOUDFLARE_IMAGE_MODELS,
    DEFAULT_CLOUDFLARE_IMAGE_MODEL,
    DEFAULT_GEMINI_IMAGE_MODEL,
    DEFAULT_IMAGE_PROMPTS,
    DEFAULT_SLOT_MODES,
    GEMINI_IMAGE_MODELS,
    getCloudflareModelMeta,
    getGeminiImageModelMeta,
    normalizeSlotModes,
    type SlotModesConfig,
} from '@/lib/daraz/image-studio-constants'

const SLOT_CARD_METADATA: Array<{
    key: keyof SlotModesConfig
    num: number
    title: string
    circleClass: string
    placeholder: string
    freeDesc: string
    aiDesc: string
}> = [
    {
        key: 'slot1',
        num: 1,
        title: 'Image 1: Main Cover Image (Pure White Studio)',
        circleClass: 'bg-blue-100 dark:bg-blue-900/50 text-blue-700 dark:text-blue-300',
        placeholder: 'Instruction for cover image...',
        freeDesc: 'Runs via local background removal + 1000×1000 pure #FFFFFF canvas & contact shadow (0 cost).',
        aiDesc: 'Inspects your product photo(s) first and generates the cover image using the selected AI engine & prompt below.',
    },
    {
        key: 'slot2',
        num: 2,
        title: 'Image 2: Product Side-by-Side / Multi-Angle View',
        circleClass: 'bg-indigo-100 dark:bg-indigo-900/50 text-indigo-700 dark:text-indigo-300',
        placeholder: 'Instruction for side-by-side / angle image...',
        freeDesc: 'Runs locally via Sharp side-by-side layout + zoomed detail frame (0 cost).',
        aiDesc: 'Inspects your product photo(s) first and generates an angle/multi-view shot using the selected AI engine & prompt below.',
    },
    {
        key: 'slot3',
        num: 3,
        title: 'Image 3: Refined Texture & Detail Image',
        circleClass: 'bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300',
        placeholder: 'Instruction for refined detail image...',
        freeDesc: 'Runs locally via Sharp sharpening, contrast, and color clarity filter (0 cost).',
        aiDesc: 'Inspects your product photo(s) first and generates a close-up detail shot using the selected AI engine & prompt below.',
    },
    {
        key: 'slot4',
        num: 4,
        title: 'Image 4: Product Use-Case & Lifestyle Scene',
        circleClass: 'bg-purple-100 dark:bg-purple-900/50 text-purple-700 dark:text-purple-300',
        placeholder: 'Instruction for lifestyle use-case image...',
        freeDesc: 'Runs locally via Sharp studio pedestal podium composition (0 cost).',
        aiDesc: 'Inspects your product photo(s) first and places it into the lifestyle scene described below using the selected AI engine.',
    },
]

export default function AiIntegrationPage() {
    const [loading, setLoading] = useState(false)
    const [provider, setProvider] = useState<'gemini' | 'openai'>('gemini')
    const [model, setModel] = useState('gemini-3.5-flash')
    const [geminiApiKeys, setGeminiApiKeys] = useState<string[]>([''])
    const [openaiApiKey, setOpenaiApiKey] = useState('')
    const [autoAiEnabled, setAutoAiEnabled] = useState(true)
    const [listingPrompt, setListingPrompt] = useState('')
    const [promptLoaded, setPromptLoaded] = useState(false)
    const [testingKeyIdx, setTestingKeyIdx] = useState<number | 'openai' | null>(null)

    // Image Generation Studio state
    const [imageProvider, setImageProvider] = useState<'gemini-imagen' | 'cloudflare' | 'zero-cost'>('gemini-imagen')
    const [imageApiKey, setImageApiKey] = useState('')
    const [geminiImageModel, setGeminiImageModel] = useState(DEFAULT_GEMINI_IMAGE_MODEL)
    const [cloudflareAccountId, setCloudflareAccountId] = useState('')
    const [cloudflareApiToken, setCloudflareApiToken] = useState('')
    const [cloudflareModel, setCloudflareModel] = useState(DEFAULT_CLOUDFLARE_IMAGE_MODEL)
    const [testingCloudflare, setTestingCloudflare] = useState(false)
    const [inheritGeminiKey, setInheritGeminiKey] = useState(true)
    const [slotModes, setSlotModes] = useState<SlotModesConfig>(DEFAULT_SLOT_MODES)
    const [imagePrompts, setImagePrompts] = useState({
        slot1: DEFAULT_IMAGE_PROMPTS.slot1,
        slot2: DEFAULT_IMAGE_PROMPTS.slot2,
        slot3: DEFAULT_IMAGE_PROMPTS.slot3,
        slot4: DEFAULT_IMAGE_PROMPTS.slot4,
    })

    useEffect(() => {
        fetchSettings()
    }, [])

    const fetchSettings = async () => {
        try {
            const res = await fetch('/api/settings/ai-integration')
            const data = await res.json()
            if (data.provider === 'gemini' || data.provider === 'openai') {
                setProvider(data.provider)
            }
            if (data.model) {
                // Normalize legacy model names
                const normalized = ['gemini-1.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash'].includes(data.model)
                    ? 'gemini-3.5-flash'
                    : data.model
                setModel(normalized)
                if (!data.provider) {
                    setProvider(normalized.startsWith('gemini') ? 'gemini' : 'openai')
                }
            }
            if (Array.isArray(data.geminiApiKeys) && data.geminiApiKeys.length > 0) {
                setGeminiApiKeys(data.geminiApiKeys)
            } else if (data.geminiApiKey) {
                setGeminiApiKeys([data.geminiApiKey])
            } else {
                setGeminiApiKeys([''])
            }
            if (data.openaiApiKey) setOpenaiApiKey(data.openaiApiKey)
            if (typeof data.autoAiEnabled === 'boolean') setAutoAiEnabled(data.autoAiEnabled)
            if (data.listingPrompt) {
                setListingPrompt(data.listingPrompt)
                setPromptLoaded(true)
            }
            if (data.imageSettings) {
                if (data.imageSettings.provider) setImageProvider(data.imageSettings.provider)
                if (data.imageSettings.apiKey) setImageApiKey(data.imageSettings.apiKey)
                if (data.imageSettings.geminiImageModel) setGeminiImageModel(data.imageSettings.geminiImageModel)
                if (data.imageSettings.cloudflareAccountId) setCloudflareAccountId(data.imageSettings.cloudflareAccountId)
                if (data.imageSettings.cloudflareApiToken) {
                    setCloudflareApiToken(data.imageSettings.cloudflareApiToken)
                } else if (data.imageSettings.provider === 'cloudflare' && data.imageSettings.apiKey) {
                    setCloudflareApiToken(data.imageSettings.apiKey)
                }
                if (data.imageSettings.cloudflareModel) setCloudflareModel(data.imageSettings.cloudflareModel)
                if (data.imageSettings.inheritGeminiKey !== undefined) setInheritGeminiKey(data.imageSettings.inheritGeminiKey)
                if (data.imageSettings.slotModes) {
                    setSlotModes(normalizeSlotModes(data.imageSettings.slotModes))
                }
                if (data.imageSettings.prompts) {
                    setImagePrompts({
                        slot1: data.imageSettings.prompts.slot1 || DEFAULT_IMAGE_PROMPTS.slot1,
                        slot2: data.imageSettings.prompts.slot2 || DEFAULT_IMAGE_PROMPTS.slot2,
                        slot3: data.imageSettings.prompts.slot3 || DEFAULT_IMAGE_PROMPTS.slot3,
                        slot4: data.imageSettings.prompts.slot4 || DEFAULT_IMAGE_PROMPTS.slot4,
                    })
                }
            }
        } catch (error) {
            console.error('Failed to load AI settings:', error)
        }
    }

    const handleSave = async () => {
        setLoading(true)
        try {
            const cleanedGeminiKeys = geminiApiKeys.map(k => k.trim()).filter(Boolean)
            const primaryGeminiKey = cleanedGeminiKeys[0] || ''

            const res = await fetch('/api/settings/ai-integration', {
                method: 'POST',
                body: JSON.stringify({
                    provider,
                    model,
                    geminiApiKey: primaryGeminiKey,
                    geminiApiKeys: cleanedGeminiKeys,
                    openaiApiKey,
                    apiKey: provider === 'gemini' ? primaryGeminiKey : openaiApiKey,
                    autoAiEnabled,
                    listingPrompt,
                    imageSettings: {
                        provider: imageProvider,
                        apiKey: imageProvider === 'cloudflare' ? cloudflareApiToken.trim() : imageApiKey.trim(),
                        geminiImageModel,
                        cloudflareAccountId: cloudflareAccountId.trim(),
                        cloudflareApiToken: cloudflareApiToken.trim(),
                        cloudflareModel,
                        inheritGeminiKey,
                        slotModes,
                        prompts: imagePrompts
                    }
                }),
                headers: { 'Content-Type': 'application/json' }
            })

            if (!res.ok) throw new Error('Failed to save settings')
            if (cleanedGeminiKeys.length > 0) {
                setGeminiApiKeys(cleanedGeminiKeys)
            }
            toast.success('AI Integration and Image Studio settings saved successfully')
        } catch (error) {
            toast.error('Failed to save settings')
        } finally {
            setLoading(false)
        }
    }

    const handleTestGeminiKey = async (idx: number) => {
        const keyToTest = (geminiApiKeys[idx] || '').trim()
        if (!keyToTest) {
            return toast.error(`Please enter Gemini API Key #${idx + 1} first`)
        }
        setTestingKeyIdx(idx)
        try {
            const targetModel = model.startsWith('gemini') && !model.includes('1.5') ? model : 'gemini-3.5-flash'
            const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': keyToTest
                },
                body: JSON.stringify({
                    contents: [{ role: 'user', parts: [{ text: 'Reply with JSON: {"status":"connected","provider":"gemini"}' }] }],
                    generationConfig: { responseMimeType: 'application/json' }
                })
            })
            const json = await res.json()
            if (res.ok && json.candidates?.[0]?.content?.parts?.[0]?.text) {
                toast.success(`✅ Gemini API Key #${idx + 1} verified successfully!`)
            } else {
                throw new Error(json.error?.message || 'Invalid Gemini API response')
            }
        } catch (err: any) {
            toast.error(`❌ Key #${idx + 1} verification failed: ${err.message}`)
        } finally {
            setTestingKeyIdx(null)
        }
    }

    const handleTestOpenAiKey = async () => {
        const keyToTest = openaiApiKey.trim()
        if (!keyToTest) {
            return toast.error('Please enter your OpenAI API key first')
        }
        setTestingKeyIdx('openai')
        try {
            const res = await fetch('https://api.openai.com/v1/models', {
                headers: { 'Authorization': `Bearer ${keyToTest}` }
            })
            if (res.ok) {
                toast.success('✅ OpenAI API Key verified successfully!')
            } else {
                const err = await res.json()
                throw new Error(err.error?.message || 'OpenAI authentication failed')
            }
        } catch (err: any) {
            toast.error(`❌ Verification failed: ${err.message}`)
        } finally {
            setTestingKeyIdx(null)
        }
    }

    const handleTestCloudflare = async () => {
        if (!cloudflareAccountId.trim()) {
            return toast.error('Please enter your Cloudflare Account ID first')
        }
        if (!cloudflareApiToken.trim()) {
            return toast.error('Please enter your Cloudflare Workers AI API Token first')
        }
        setTestingCloudflare(true)
        try {
            const res = await fetch('/api/settings/ai-integration/test-cloudflare', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    accountId: cloudflareAccountId.trim(),
                    apiToken: cloudflareApiToken.trim(),
                    model: cloudflareModel,
                }),
            })
            const json = await res.json()
            if (res.ok && json.success) {
                toast.success(`✅ ${json.message}`)
            } else {
                throw new Error(json.error || 'Cloudflare verification failed')
            }
        } catch (err: any) {
            toast.error(`❌ ${err.message}`)
        } finally {
            setTestingCloudflare(false)
        }
    }

    return (
        <div className="space-y-6 max-w-4xl pb-12">
            <div>
                <h1 className="text-2xl font-bold tracking-tight">AI Integration</h1>
                <p className="text-sm text-gray-500">Configure your text listing generator and AI Product Image Studio for Daraz.</p>
            </div>

            {/* AI Provider & Model */}
            <Card>
                <CardHeader className="flex flex-row items-center gap-2 pb-2">
                    <Brain size={18} className="text-orange-600" />
                    <CardTitle className="text-base font-semibold">AI Provider &amp; Model (Text &amp; Listing Generation)</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                    {/* Provider Toggle Tabs */}
                    <div className="flex gap-2 p-1 bg-gray-100 dark:bg-zinc-800 rounded-lg max-w-sm">
                        <button
                            type="button"
                            onClick={() => {
                                setProvider('gemini')
                                if (!model.startsWith('gemini')) setModel('gemini-3.6-flash')
                            }}
                            className={`flex-1 py-1.5 px-3 rounded-md text-xs font-semibold transition-all ${
                                provider === 'gemini'
                                    ? 'bg-white dark:bg-zinc-900 text-blue-600 dark:text-blue-400 shadow-sm'
                                    : 'text-gray-600 hover:text-gray-900'
                            }`}
                        >
                            ✨ Google Gemini (Free Tier)
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setProvider('openai')
                                if (model.startsWith('gemini')) setModel('gpt-4o-mini')
                            }}
                            className={`flex-1 py-1.5 px-3 rounded-md text-xs font-semibold transition-all ${
                                provider === 'openai'
                                    ? 'bg-white dark:bg-zinc-900 text-emerald-600 dark:text-emerald-400 shadow-sm'
                                    : 'text-gray-600 hover:text-gray-900'
                            }`}
                        >
                            OpenAI (GPT-4o)
                        </button>
                    </div>

                    <div className="space-y-2">
                        <label className="text-sm font-medium flex items-center gap-1.5">
                            <Cpu size={14} className="text-gray-400" />
                            Default AI Generation Model
                        </label>
                        <div className="text-xs text-gray-500 mb-2">
                            {provider === 'gemini' 
                                ? 'Google Gemini models include native image vision for analyzing raw product photos, extracting variations, and generating listings for free.' 
                                : 'Choose an OpenAI model. GPT-4o supports vision and image analysis.'}
                        </div>
                        <select
                            value={model}
                            onChange={(e) => {
                                setModel(e.target.value)
                                setProvider(e.target.value.startsWith('gemini') ? 'gemini' : 'openai')
                            }}
                            className="w-full sm:w-[420px] p-2 border rounded-md text-sm bg-white dark:bg-zinc-800 dark:border-zinc-700 focus:outline-none focus:ring-1 focus:ring-orange-500"
                        >
                            {provider === 'gemini' ? (
                                <>
                                    <option value="gemini-3.5-flash">Gemini 3.5 Flash (100% Free Tier — Recommended, Fast &amp; Reliable)</option>
                                    <option value="gemini-3.5-flash-lite">Gemini 3.5 Flash Lite (100% Free Tier — Ultra-Fast &amp; High Volume)</option>
                                    <option value="gemini-3.1-flash-lite">Gemini 3.1 Flash Lite (High Availability Free Tier)</option>
                                    <option value="gemini-3.6-flash">Gemini 3.6 Flash (Fast Multimodal Vision)</option>
                                    <option value="gemini-3.7-flash">Gemini 3.7 Flash (Advanced Reasoning &amp; Vision)</option>
                                    <option value="gemini-flash-latest">Gemini Flash Latest (Auto-Updating Latest Free Flash)</option>
                                </>
                            ) : (
                                <>
                                    <option value="gpt-4o-mini">GPT-4o Mini (Fast &amp; Cost Efficient)</option>
                                    <option value="gpt-4o">GPT-4o (High-quality Copy &amp; Vision / Image Reading)</option>
                                    <option value="gpt-4-turbo">GPT-4 Turbo (Balanced Quality)</option>
                                </>
                            )}
                        </select>
                    </div>
                </CardContent>
            </Card>

            {/* API Key(s) */}
            <Card>
                <CardHeader className="flex flex-row items-center gap-2 pb-2">
                    <Key className="text-orange-500" size={20} />
                    <CardTitle className="text-base">
                        {provider === 'gemini' ? 'Google Gemini API Keys (Auto-Fallback)' : 'OpenAI API Key'}
                    </CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                    {provider === 'gemini' ? (
                        <>
                            <div className="bg-emerald-50 dark:bg-emerald-950/20 border border-emerald-200 dark:border-zinc-800 rounded-lg p-3 text-xs text-emerald-800 dark:text-emerald-400 space-y-1.5">
                                <p className="font-semibold flex items-center gap-1.5">
                                    <ShieldCheck size={14} className="text-emerald-600" />
                                    Google Gemini Free Tier — Multi-Key Failover Supported
                                </p>
                                <p>
                                    Add 2 or more free Gemini API keys from different Google accounts. If Key #1 hits its rate limit (429) or daily quota during bulk generation, the system automatically switches to Key #2, Key #3, etc.
                                </p>
                                <a
                                    href="https://aistudio.google.com/app/apikey"
                                    target="_blank"
                                    rel="noreferrer"
                                    className="inline-flex items-center gap-1 font-semibold underline text-emerald-700 dark:text-emerald-300 hover:text-emerald-900 mt-1"
                                >
                                    👉 Click here to get your Free Gemini API Key at Google AI Studio &rarr;
                                </a>
                            </div>

                            <div className="space-y-3">
                                {geminiApiKeys.map((keyVal, idx) => (
                                    <div key={idx} className="space-y-1">
                                        <label className="text-xs font-semibold text-gray-700 dark:text-gray-300 flex items-center gap-1.5">
                                            <span>Gemini API Key #{idx + 1}</span>
                                            {idx === 0 ? (
                                                <span className="px-1.5 py-0.5 text-[10px] rounded bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300">
                                                    Primary
                                                </span>
                                            ) : (
                                                <span className="px-1.5 py-0.5 text-[10px] rounded bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
                                                    Fallback #{idx}
                                                </span>
                                            )}
                                        </label>
                                        <div className="flex flex-col sm:flex-row gap-2">
                                            <Input
                                                type="password"
                                                placeholder="AIzaSy..."
                                                value={keyVal}
                                                onChange={(e) => {
                                                    const next = [...geminiApiKeys]
                                                    next[idx] = e.target.value
                                                    setGeminiApiKeys(next)
                                                }}
                                                className="w-full sm:w-[450px]"
                                            />
                                            <div className="flex items-center gap-2">
                                                <Button
                                                    type="button"
                                                    variant="outline"
                                                    onClick={() => handleTestGeminiKey(idx)}
                                                    disabled={testingKeyIdx !== null}
                                                    className="text-xs whitespace-nowrap"
                                                >
                                                    {testingKeyIdx === idx ? 'Testing...' : 'Test Key ⚡'}
                                                </Button>
                                                {geminiApiKeys.length > 1 && (
                                                    <Button
                                                        type="button"
                                                        variant="outline"
                                                        onClick={() => setGeminiApiKeys(prev => prev.filter((_, i) => i !== idx))}
                                                        className="text-xs text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/30 px-2.5"
                                                        title="Remove this key"
                                                    >
                                                        <Trash2 size={14} />
                                                    </Button>
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                ))}

                                <Button
                                    type="button"
                                    variant="outline"
                                    onClick={() => setGeminiApiKeys(prev => [...prev, ''])}
                                    className="text-xs inline-flex items-center gap-1.5 border-dashed border-emerald-400 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/20"
                                >
                                    <Plus size={14} />
                                    Add Another Gemini API Key
                                </Button>
                            </div>
                        </>
                    ) : (
                        <>
                            <div className="text-xs text-gray-500 mb-2">
                                Enter your OpenAI API key from <a href="https://platform.openai.com/api-keys" target="_blank" rel="noreferrer" className="underline">platform.openai.com</a>. When OpenAI is selected, Google Gemini API is never called.
                            </div>
                            <div className="space-y-2">
                                <label className="text-sm font-medium">OpenAI Secret Key</label>
                                <div className="flex flex-col sm:flex-row gap-2">
                                    <Input
                                        type="password"
                                        placeholder="sk-..."
                                        value={openaiApiKey}
                                        onChange={(e) => setOpenaiApiKey(e.target.value)}
                                        className="w-full sm:w-[450px]"
                                    />
                                    <Button
                                        type="button"
                                        variant="outline"
                                        onClick={handleTestOpenAiKey}
                                        disabled={testingKeyIdx !== null}
                                        className="text-xs whitespace-nowrap"
                                    >
                                        {testingKeyIdx === 'openai' ? 'Testing...' : 'Test Key ⚡'}
                                    </Button>
                                </div>
                            </div>
                        </>
                    )}
                </CardContent>
            </Card>

            {/* Global Auto-AI Background Generation Toggle */}
            <Card>
                <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
                    <div className="flex items-center gap-2">
                        <Clock className="text-purple-600" size={18} />
                        <div>
                            <CardTitle className="text-base">Auto-AI Draft Generation (5-Min Queue)</CardTitle>
                            <p className="text-xs text-gray-500 mt-0.5">
                                Automatically generates Title, Description, Highlights &amp; Category 5 minutes after adding any product (Mobile App, Web Single, or Web Bulk).
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        role="switch"
                        aria-checked={autoAiEnabled}
                        onClick={() => setAutoAiEnabled(prev => !prev)}
                        className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out ${
                            autoAiEnabled ? 'bg-emerald-600' : 'bg-gray-300 dark:bg-zinc-700'
                        }`}
                    >
                        <span
                            className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition duration-200 ease-in-out ${
                                autoAiEnabled ? 'translate-x-5' : 'translate-x-0'
                            }`}
                        />
                    </button>
                </CardHeader>
                <CardContent className="text-xs text-gray-500 pt-1">
                    Status: <strong className={autoAiEnabled ? 'text-emerald-600' : 'text-gray-500'}>{autoAiEnabled ? 'ON — Running in background via Cron' : 'OFF — Manual Generate AI only'}</strong>
                    {' • '}Cron endpoint: <code className="px-1.5 py-0.5 bg-gray-100 dark:bg-zinc-800 rounded text-[11px]">/api/cron/auto-generate-drafts</code>
                </CardContent>
            </Card>

            {/* ── NEW: Product Image Generation (AI Studio) ─────────────────── */}
            <Card className="border-indigo-100 dark:border-indigo-950/50 shadow-sm">
                <CardHeader className="flex flex-row items-center gap-2 pb-2 bg-gradient-to-r from-indigo-50/50 via-purple-50/30 to-transparent dark:from-indigo-950/20">
                    <ImageIcon className="text-indigo-600 dark:text-indigo-400" size={20} />
                    <div>
                        <CardTitle className="text-base text-indigo-950 dark:text-indigo-200">
                            Product Image Generation (AI Studio)
                        </CardTitle>
                        <p className="text-xs text-gray-500 mt-0.5">
                            Configure AI image enhancement and custom prompt instructions for the 4 Daraz product image types.
                        </p>
                    </div>
                </CardHeader>
                <CardContent className="space-y-6 pt-4">
                    {/* Image Engine / Provider Selection */}
                    <div className="space-y-2">
                        <label className="text-xs font-bold text-gray-700 dark:text-zinc-300 uppercase tracking-wide">
                            Image Generation Engine
                        </label>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                            <button
                                type="button"
                                onClick={() => setImageProvider('gemini-imagen')}
                                className={`p-3 rounded-lg border text-left transition-all ${
                                    imageProvider === 'gemini-imagen'
                                        ? 'border-indigo-500 bg-indigo-50/50 dark:bg-indigo-950/30 ring-1 ring-indigo-500'
                                        : 'border-gray-200 dark:border-zinc-800 hover:border-gray-300'
                                }`}
                            >
                                <div className="flex items-center justify-between mb-1">
                                    <span className="text-xs font-bold text-indigo-900 dark:text-indigo-300">Google Imagen 3</span>
                                    {imageProvider === 'gemini-imagen' && <Check size={14} className="text-indigo-600" />}
                                </div>
                                <p className="text-[11px] text-gray-500 leading-tight">
                                    Uses Gemini API key. High-definition lifestyle and side-by-side product scene generation.
                                </p>
                            </button>

                            <button
                                type="button"
                                onClick={() => setImageProvider('cloudflare')}
                                className={`p-3 rounded-lg border text-left transition-all ${
                                    imageProvider === 'cloudflare'
                                        ? 'border-indigo-500 bg-indigo-50/50 dark:bg-indigo-950/30 ring-1 ring-indigo-500'
                                        : 'border-gray-200 dark:border-zinc-800 hover:border-gray-300'
                                }`}
                            >
                                <div className="flex items-center justify-between mb-1">
                                    <span className="text-xs font-bold text-indigo-900 dark:text-indigo-300">Cloudflare Workers AI</span>
                                    {imageProvider === 'cloudflare' && <Check size={14} className="text-indigo-600" />}
                                </div>
                                <p className="text-[11px] text-gray-500 leading-tight">
                                    Free daily tier (up to 10k neurons/day). Supports FLUX.2 multi-reference product editing &amp; fast text-to-image.
                                </p>
                            </button>

                            <button
                                type="button"
                                onClick={() => setImageProvider('zero-cost')}
                                className={`p-3 rounded-lg border text-left transition-all ${
                                    imageProvider === 'zero-cost'
                                        ? 'border-indigo-500 bg-indigo-50/50 dark:bg-indigo-950/30 ring-1 ring-indigo-500'
                                        : 'border-gray-200 dark:border-zinc-800 hover:border-gray-300'
                                }`}
                            >
                                <div className="flex items-center justify-between mb-1">
                                    <span className="text-xs font-bold text-emerald-800 dark:text-emerald-300">Zero-Cost Studio Only</span>
                                    {imageProvider === 'zero-cost' && <Check size={14} className="text-emerald-600" />}
                                </div>
                                <p className="text-[11px] text-gray-500 leading-tight">
                                    100% Free forever. Pure white background removal, 1000x1000 canvas, and sharp filters with NPR 0 API cost.
                                </p>
                            </button>
                        </div>
                    </div>

                    {/* Image Generation Credentials & Model Setup */}
                    {imageProvider === 'gemini-imagen' && (() => {
                        const selectedGeminiMeta = getGeminiImageModelMeta(geminiImageModel)
                        return (
                            <div className="space-y-3 bg-gray-50 dark:bg-zinc-800/50 p-3.5 rounded-lg border dark:border-zinc-700">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <label className="text-xs font-semibold text-gray-700 dark:text-zinc-300">
                                        Google Imagen / Gemini Image API Credentials &amp; Model
                                    </label>
                                    <label className="flex items-center gap-1.5 text-xs text-indigo-700 dark:text-indigo-400 font-medium cursor-pointer">
                                        <input
                                            type="checkbox"
                                            checked={inheritGeminiKey}
                                            onChange={(e) => setInheritGeminiKey(e.target.checked)}
                                            className="rounded text-indigo-600 focus:ring-indigo-500 w-3.5 h-3.5"
                                        />
                                        <span>Use Google Gemini API Keys from above (with failover)</span>
                                    </label>
                                </div>

                                {!inheritGeminiKey && (
                                    <Input
                                        type="password"
                                        placeholder="Gemini API Key..."
                                        value={imageApiKey}
                                        onChange={(e) => setImageApiKey(e.target.value)}
                                        className="w-full text-xs"
                                    />
                                )}

                                <div className="space-y-1.5">
                                    <label className="text-[11px] font-semibold text-gray-600 dark:text-zinc-400">
                                        Gemini Image Generation Model
                                    </label>
                                    <select
                                        value={geminiImageModel}
                                        onChange={(e) => setGeminiImageModel(e.target.value)}
                                        className="w-full p-2 border rounded-md text-xs bg-white dark:bg-zinc-900 dark:border-zinc-700 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                                    >
                                        {GEMINI_IMAGE_MODELS.map(m => (
                                            <option key={m.id} value={m.id}>
                                                {m.label}
                                            </option>
                                        ))}
                                    </select>
                                    <p className="text-[11px] text-gray-500">
                                        {selectedGeminiMeta.description}
                                    </p>
                                </div>
                            </div>
                        )
                    })()}

                    {imageProvider === 'cloudflare' && (() => {
                        const selectedCfMeta = getCloudflareModelMeta(cloudflareModel)
                        return (
                            <div className="space-y-3 bg-gray-50 dark:bg-zinc-800/50 p-3.5 rounded-lg border dark:border-zinc-700">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                        <label className="text-xs font-semibold text-gray-700 dark:text-zinc-300">
                                            Cloudflare Workers AI Credentials &amp; Model
                                        </label>
                                        <p className="text-[11px] text-gray-500">
                                            Find your Account ID &amp; create a Workers AI API Token in Cloudflare Dashboard &rarr; AI &rarr; Workers AI.
                                        </p>
                                    </div>
                                    <Button
                                        type="button"
                                        variant="outline"
                                        onClick={handleTestCloudflare}
                                        disabled={testingCloudflare}
                                        className="text-xs whitespace-nowrap"
                                    >
                                        {testingCloudflare ? 'Testing...' : 'Test Cloudflare ⚡'}
                                    </Button>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                    <div className="space-y-1">
                                        <label className="text-[11px] font-semibold text-gray-600 dark:text-zinc-400">
                                            Cloudflare Account ID
                                        </label>
                                        <Input
                                            type="text"
                                            placeholder="e.g. 9f8e7d6c5b4a3210..."
                                            value={cloudflareAccountId}
                                            onChange={(e) => setCloudflareAccountId(e.target.value)}
                                            className="w-full text-xs font-mono"
                                        />
                                    </div>
                                    <div className="space-y-1">
                                        <label className="text-[11px] font-semibold text-gray-600 dark:text-zinc-400">
                                            Cloudflare API Token
                                        </label>
                                        <Input
                                            type="password"
                                            placeholder="Cloudflare API Token..."
                                            value={cloudflareApiToken}
                                            onChange={(e) => setCloudflareApiToken(e.target.value)}
                                            className="w-full text-xs"
                                        />
                                    </div>
                                </div>

                                <div className="space-y-1.5">
                                    <div className="flex items-center justify-between gap-2">
                                        <label className="text-[11px] font-semibold text-gray-600 dark:text-zinc-400">
                                            Cloudflare Image Model
                                        </label>
                                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${
                                            selectedCfMeta.supportsReferenceImages
                                                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                                                : 'bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300'
                                        }`}>
                                            {selectedCfMeta.badge}
                                        </span>
                                    </div>
                                    <select
                                        value={cloudflareModel}
                                        onChange={(e) => setCloudflareModel(e.target.value)}
                                        className="w-full p-2 border rounded-md text-xs bg-white dark:bg-zinc-900 dark:border-zinc-700 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                                    >
                                        {CLOUDFLARE_IMAGE_MODELS.map(m => (
                                            <option key={m.id} value={m.id}>
                                                {m.label}
                                            </option>
                                        ))}
                                    </select>
                                    <p className="text-[11px] text-gray-500">
                                        {selectedCfMeta.description}
                                    </p>
                                    <p className="text-[10px] text-amber-700 dark:text-amber-400">
                                        Note: Cloudflare&apos;s free tier provides 10,000 neurons/day across your account. <strong>FLUX.2 [dev]</strong> consumes significantly more neurons per image than <strong>FLUX.2 [klein] 4B / 9B</strong>. &ldquo;Test Cloudflare&rdquo; checks auth without using neurons.
                                    </p>
                                </div>
                            </div>
                        )
                    })()}

                    {/* Image Template Variables Helper */}
                    <div className="bg-indigo-50/50 dark:bg-indigo-950/20 p-2.5 rounded-lg border border-indigo-100 dark:border-indigo-900/30 text-xs">
                        <span className="font-semibold text-indigo-900 dark:text-indigo-300">Available Variables in Prompts:</span>
                        <div className="flex flex-wrap gap-2 mt-1">
                            {IMAGE_TEMPLATE_VARIABLES.map(v => (
                                <span key={v.key} className="inline-flex items-center gap-1 text-[11px] text-gray-600 dark:text-zinc-400">
                                    <code className="text-indigo-600 dark:text-indigo-400 bg-white dark:bg-zinc-900 px-1 py-0.5 rounded border border-indigo-200 dark:border-zinc-800 font-mono">
                                        {v.key}
                                    </code>
                                    <span>{v.desc}</span>
                                </span>
                            ))}
                        </div>
                    </div>

                    {/* The 4 Image Compartments */}
                    <div className="space-y-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <h4 className="text-xs font-bold text-gray-700 dark:text-zinc-300 uppercase tracking-wide flex items-center gap-1.5">
                                <Layers size={14} className="text-indigo-600" />
                                4 Image Slots Mode (Free vs AI) &amp; Instructions
                            </h4>
                            <span className="text-[11px] text-gray-500">
                                Active AI Engine:{' '}
                                <strong className="text-indigo-600 dark:text-indigo-400">
                                    {imageProvider === 'cloudflare'
                                        ? `Cloudflare Workers AI · ${getCloudflareModelMeta(cloudflareModel).shortLabel}`
                                        : imageProvider === 'gemini-imagen'
                                            ? `Google Imagen 3 · ${getGeminiImageModelMeta(geminiImageModel).shortLabel}`
                                            : 'Zero-Cost Studio Only'}
                                </strong>
                            </span>
                        </div>

                        {SLOT_CARD_METADATA.map((slotMeta) => {
                            const slotMode = slotModes[slotMeta.key]
                            const effectiveEngineLabel =
                                imageProvider === 'cloudflare'
                                    ? 'Cloudflare AI'
                                    : imageProvider === 'gemini-imagen'
                                        ? 'Google Imagen'
                                        : 'Zero-Cost Fallback'
                            return (
                                <div key={slotMeta.key} className="border border-gray-200 dark:border-zinc-800 rounded-lg p-3 bg-white dark:bg-zinc-900 space-y-2">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <label className="text-xs font-bold text-gray-800 dark:text-zinc-200 flex items-center gap-1.5 flex-wrap">
                                            <span className={`w-5 h-5 rounded-full inline-flex items-center justify-center text-[11px] ${slotMeta.circleClass}`}>
                                                {slotMeta.num}
                                            </span>
                                            <span>{slotMeta.title}</span>
                                            <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                                                slotMode === 'free'
                                                    ? 'bg-emerald-100 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-400'
                                                    : 'bg-indigo-100 dark:bg-indigo-950/30 text-indigo-700 dark:text-indigo-400'
                                            }`}>
                                                {slotMode === 'free' ? 'Free (Local Studio)' : `AI (${effectiveEngineLabel})`}
                                            </span>
                                        </label>

                                        <div className="flex items-center gap-2">
                                            <div className="inline-flex rounded-md border border-gray-200 dark:border-zinc-700 bg-gray-100 dark:bg-zinc-800 p-0.5">
                                                <button
                                                    type="button"
                                                    onClick={() => setSlotModes(prev => ({ ...prev, [slotMeta.key]: 'free' }))}
                                                    className={`px-2.5 py-0.5 text-[11px] font-semibold rounded transition-all cursor-pointer ${
                                                        slotMode === 'free'
                                                            ? 'bg-emerald-600 text-white shadow-xs'
                                                            : 'text-gray-600 dark:text-zinc-400 hover:text-gray-900'
                                                    }`}
                                                >
                                                    Free
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => setSlotModes(prev => ({ ...prev, [slotMeta.key]: 'ai' }))}
                                                    className={`px-2.5 py-0.5 text-[11px] font-semibold rounded transition-all cursor-pointer ${
                                                        slotMode === 'ai'
                                                            ? 'bg-indigo-600 text-white shadow-xs'
                                                            : 'text-gray-600 dark:text-zinc-400 hover:text-gray-900'
                                                    }`}
                                                >
                                                    AI
                                                </button>
                                            </div>
                                            <span className="text-[10px] text-gray-400">{imagePrompts[slotMeta.key].length} chars</span>
                                        </div>
                                    </div>

                                    <textarea
                                        value={imagePrompts[slotMeta.key]}
                                        onChange={(e) => setImagePrompts(prev => ({ ...prev, [slotMeta.key]: e.target.value }))}
                                        rows={3}
                                        className="w-full p-2.5 border rounded-md text-xs font-mono bg-gray-50 dark:bg-zinc-800/50 dark:border-zinc-700 focus:outline-none focus:ring-1 focus:ring-indigo-500 leading-relaxed"
                                        placeholder={slotMeta.placeholder}
                                    />
                                    <p className="text-[10px] text-gray-500">
                                        {slotMode === 'free' ? slotMeta.freeDesc : slotMeta.aiDesc}
                                        {slotMode === 'ai' && imageProvider === 'zero-cost' && (
                                            <span className="text-amber-600 dark:text-amber-400 font-semibold ml-1">
                                                (Note: Global engine is set to Zero-Cost Studio Only, so this slot will use Free mode until an AI engine is chosen above.)
                                            </span>
                                        )}
                                    </p>
                                </div>
                            )
                        })}
                    </div>
                </CardContent>
            </Card>

            {/* Listing Prompt Template */}
            <Card>
                <CardHeader className="flex flex-row items-center gap-2 pb-2">
                    <FileText className="text-orange-500" size={20} />
                    <CardTitle className="text-base">Daraz Listing Generation Prompt (Titles, Description, Highlights)</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                    <div className="bg-blue-50 dark:bg-blue-950/20 border border-blue-100 dark:border-zinc-800 rounded-lg p-3 text-xs text-blue-700 dark:text-blue-400 flex gap-2">
                        <Info size={14} className="shrink-0 mt-0.5" />
                        <div>
                            <p className="font-semibold mb-1">This prompt is sent to the AI when generating product text listings.</p>
                            <p>Edit it to change the tone, language, content structure, or SEO strategy. Changes apply immediately on the next generate click — no code change needed.</p>
                        </div>
                    </div>

                    {/* Template Variables Reference */}
                    <div className="space-y-1">
                        <p className="text-xs font-semibold text-gray-600 dark:text-zinc-400">Available Template Variables:</p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1">
                            {TEMPLATE_VARIABLES.map(v => (
                                <div key={v.key} className="flex gap-1.5 text-xs">
                                    <code className="text-orange-600 dark:text-orange-400 font-mono bg-orange-50 dark:bg-orange-950/20 px-1 rounded shrink-0">{v.key}</code>
                                    <span className="text-gray-500">{v.desc}</span>
                                </div>
                            ))}
                        </div>
                    </div>

                    <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                            <label className="text-sm font-medium">Prompt Template</label>
                            {!promptLoaded && (
                                <span className="text-xs text-gray-400 flex items-center gap-1">
                                    <RefreshCw size={12} className="animate-spin" /> Loading...
                                </span>
                            )}
                        </div>
                        <textarea
                            value={listingPrompt}
                            onChange={(e) => setListingPrompt(e.target.value)}
                            rows={20}
                            className="w-full p-3 border rounded-md text-xs font-mono bg-white dark:bg-zinc-900 dark:border-zinc-700 focus:outline-none focus:ring-1 focus:ring-orange-500 resize-y leading-relaxed"
                            placeholder="Loading prompt template..."
                        />
                        <p className="text-xs text-gray-400">{listingPrompt.length} characters</p>
                    </div>
                </CardContent>
            </Card>

            {/* Security Note */}
            <div className="bg-orange-50/50 dark:bg-orange-950/10 p-3 rounded-lg border border-orange-100 dark:border-zinc-800 flex gap-2 text-xs text-orange-700 dark:text-orange-400">
                <ShieldCheck className="shrink-0 mt-0.5" size={16} />
                <p>
                    All credentials are encrypted and stored securely. Your API keys are strictly accessed on the backend server to make generation requests on behalf of your accounts.
                </p>
            </div>

            <div className="pt-2">
                <Button onClick={handleSave} disabled={loading} className="gap-2 bg-orange-500 hover:bg-orange-600 text-white">
                    <Save size={16} />
                    {loading ? 'Saving...' : 'Save All Settings'}
                </Button>
            </div>
        </div>
    )
}
