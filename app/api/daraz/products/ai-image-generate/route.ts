import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import sharp from 'sharp'
import axios from 'axios'
import {
    DEFAULT_CLOUDFLARE_IMAGE_MODEL,
    DEFAULT_GEMINI_IMAGE_MODEL,
    DEFAULT_IMAGE_PROMPTS,
    getCloudflareModelMeta,
    normalizeSlotModes,
    type SlotModesConfig,
} from '@/lib/daraz/image-studio-constants'

export const maxDuration = 60

// Helper: Download image buffer from URL or base64
async function getImageBuffer(urlOrBase64: string): Promise<Buffer> {
    if (urlOrBase64.startsWith('data:')) {
        const base64Data = urlOrBase64.split(',')[1] || urlOrBase64
        return Buffer.from(base64Data, 'base64')
    }

    const response = await axios.get(urlOrBase64, {
        responseType: 'arraybuffer',
        timeout: 25000,
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
    })
    return Buffer.from(response.data)
}

// Helper: Compress & upload buffer to Supabase storage 'mobile-captures' (max 1200px, 82% mozjpeg)
async function uploadToStorage(supabase: any, buffer: Buffer, prefix: string): Promise<string> {
    let uploadBuffer = buffer
    try {
        uploadBuffer = await sharp(buffer)
            .resize(1200, 1200, { fit: 'inside', withoutEnlargement: true })
            .flatten({ background: { r: 255, g: 255, b: 255 } })
            .jpeg({ quality: 82, mozjpeg: true })
            .toBuffer()
    } catch {
        uploadBuffer = buffer
    }

    const fileName = `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.jpg`
    const { error } = await supabase.storage
        .from('mobile-captures')
        .upload(fileName, uploadBuffer, {
            contentType: 'image/jpeg',
            upsert: true
        })

    if (error) {
        console.warn(`[AIStudioStorage] Upload failed for ${fileName}:`, error.message)
        return `data:image/jpeg;base64,${uploadBuffer.toString('base64')}`
    }

    const { data: { publicUrl } } = supabase.storage
        .from('mobile-captures')
        .getPublicUrl(fileName)

    return publicUrl
}

// ── Slot 1: Pure White Studio Cover Image (100% Daraz SEO Compliant) ─────────
async function generateCoverImage(subjectBuffer: Buffer, isCutout: boolean): Promise<Buffer> {
    let input = subjectBuffer
    if (isCutout) {
        try {
            input = await sharp(subjectBuffer).trim().toBuffer()
        } catch {
            input = subjectBuffer
        }
    }

    const resized = await sharp(input)
        .rotate()
        .resize({ width: 800, height: 800, fit: 'inside' })
        .toBuffer()

    const { width = 800, height = 800 } = await sharp(resized).metadata()
    const top = Math.round((1000 - height) / 2) - 15
    const left = Math.round((1000 - width) / 2)

    // Soft realistic ground contact shadow beneath product
    const shadowSvg = Buffer.from(
        `<svg width="${width + 60}" height="40" xmlns="http://www.w3.org/2000/svg">` +
        `<ellipse cx="${(width + 60) / 2}" cy="20" rx="${width * 0.38}" ry="12" fill="rgba(0,0,0,0.18)" filter="blur(6px)" />` +
        `</svg>`
    )

    return sharp({
        create: {
            width: 1000,
            height: 1000,
            channels: 3,
            background: { r: 255, g: 255, b: 255 }
        }
    })
    .composite([
        { input: shadowSvg, top: Math.min(960, top + height - 18), left: Math.max(0, left - 30) },
        { input: resized, top: Math.max(0, top), left: Math.max(0, left) }
    ])
    .modulate({ brightness: 1.03, saturation: 1.08 })
    .jpeg({ quality: 95 })
    .toBuffer()
}

// ── Slot 2: Side-by-Side / Multi-Angle Showcase ──────────────────────────────
async function generateSideBySideImage(subjectBuffer: Buffer, isCutout: boolean): Promise<Buffer> {
    let input = subjectBuffer
    if (isCutout) {
        try {
            input = await sharp(subjectBuffer).trim().toBuffer()
        } catch {
            input = subjectBuffer
        }
    }

    const mainView = await sharp(input)
        .rotate()
        .resize({ width: 560, height: 680, fit: 'inside' })
        .toBuffer()
    const mainMeta = await sharp(mainView).metadata()

    // Secondary perspective: focused zoom callout
    const detailCrop = await sharp(input)
        .rotate()
        .resize({ width: 380, height: 420, fit: 'cover', position: 'top' })
        .modulate({ brightness: 1.05, saturation: 1.1 })
        .sharpen({ sigma: 1.5 })
        .toBuffer()

    const detailFramed = await sharp(detailCrop)
        .extend({ top: 6, bottom: 6, left: 6, right: 6, background: '#FFFFFF' })
        .toBuffer()
    const framedMeta = await sharp(detailFramed).metadata()

    const topMain = Math.round((1000 - (mainMeta.height || 600)) / 2)
    const topDetail = Math.round((1000 - (framedMeta.height || 420)) / 2) - 25

    return sharp({
        create: {
            width: 1000,
            height: 1000,
            channels: 3,
            background: { r: 248, g: 249, b: 251 }
        }
    })
    .composite([
        { input: mainView, top: Math.max(0, topMain), left: 50 },
        { input: detailFramed, top: Math.max(0, topDetail), left: 550 }
    ])
    .jpeg({ quality: 95 })
    .toBuffer()
}

// ── Slot 3: Refined Texture & Macro Detail ───────────────────────────────────
async function generateRefinedImage(subjectBuffer: Buffer, isCutout: boolean): Promise<Buffer> {
    let input = subjectBuffer
    if (isCutout) {
        try {
            input = await sharp(subjectBuffer).trim().toBuffer()
        } catch {
            input = subjectBuffer
        }
    }

    const processed = await sharp(input)
        .rotate()
        .resize({ width: 900, height: 900, fit: 'inside' })
        .modulate({ brightness: 1.06, saturation: 1.15 })
        .sharpen({ sigma: 2.0, m1: 1.5, m2: 0.8 })
        .toBuffer()

    const { width = 900, height = 900 } = await sharp(processed).metadata()
    const left = Math.round((1000 - width) / 2)
    const top = Math.round((1000 - height) / 2)

    return sharp({
        create: {
            width: 1000,
            height: 1000,
            channels: 3,
            background: { r: 255, g: 255, b: 255 }
        }
    })
    .composite([
        { input: processed, top: Math.max(0, top), left: Math.max(0, left) }
    ])
    .jpeg({ quality: 96 })
    .toBuffer()
}

// ── Slot 4: Modern Studio Pedestal / Lifestyle Showcase ──────────────────────
async function generateLifestyleImage(subjectBuffer: Buffer, isCutout: boolean): Promise<Buffer> {
    let input = subjectBuffer
    if (isCutout) {
        try {
            input = await sharp(subjectBuffer).trim().toBuffer()
        } catch {
            input = subjectBuffer
        }
    }

    // Modern studio cylinder podium with soft ambient lighting
    const podiumSvg = Buffer.from(
        '<svg width="1000" height="1000" xmlns="http://www.w3.org/2000/svg">' +
        '<defs>' +
        '  <radialGradient id="bg" cx="50%" cy="30%" r="70%">' +
        '    <stop offset="0%" stop-color="#F3F4F6"/>' +
        '    <stop offset="100%" stop-color="#E5E7EB"/>' +
        '  </radialGradient>' +
        '  <linearGradient id="podiumTop" x1="0%" y1="0%" x2="100%" y2="100%">' +
        '    <stop offset="0%" stop-color="#FFFFFF"/>' +
        '    <stop offset="100%" stop-color="#F3F4F6"/>' +
        '  </linearGradient>' +
        '  <linearGradient id="podiumBase" x1="0%" y1="0%" x2="0%" y2="100%">' +
        '    <stop offset="0%" stop-color="#E5E7EB"/>' +
        '    <stop offset="100%" stop-color="#D1D5DB"/>' +
        '  </linearGradient>' +
        '</defs>' +
        '<rect width="1000" height="1000" fill="url(#bg)"/>' +
        '<ellipse cx="500" cy="850" rx="360" ry="60" fill="rgba(0,0,0,0.06)" filter="blur(15px)"/>' +
        '<rect x="220" y="780" width="560" height="80" rx="20" fill="url(#podiumBase)"/>' +
        '<ellipse cx="500" cy="780" rx="280" ry="45" fill="url(#podiumTop)"/>' +
        '</svg>'
    )

    const podiumBase = await sharp(podiumSvg).png().toBuffer()
    const product = await sharp(input)
        .rotate()
        .resize({ width: 720, height: 600, fit: 'inside' })
        .toBuffer()
    const { width = 720, height = 600 } = await sharp(product).metadata()

    const shadowSvg = Buffer.from(
        `<svg width="${width + 40}" height="35" xmlns="http://www.w3.org/2000/svg">` +
        `<ellipse cx="${(width + 40) / 2}" cy="17" rx="${width * 0.42}" ry="10" fill="rgba(0,0,0,0.22)" filter="blur(7px)"/>` +
        `</svg>`
    )

    const productBottomY = 780
    const productTopY = Math.max(20, productBottomY - height + 15)
    const productLeftX = Math.round((1000 - width) / 2)

    return sharp(podiumBase)
        .composite([
            { input: shadowSvg, top: productBottomY - 15, left: Math.max(0, productLeftX - 20) },
            { input: product, top: productTopY, left: Math.max(0, productLeftX) }
        ])
        .jpeg({ quality: 95 })
        .toBuffer()
}

const SLOT_STORAGE_PREFIX: Record<number, string> = {
    1: 'daraz_prod_white_cover',
    2: 'daraz_prod_perspective_view',
    3: 'daraz_prod_texture_detail',
    4: 'daraz_prod_studio_showcase',
}

const FREE_SLOT_GENERATORS: Record<number, (buf: Buffer, isCutout: boolean) => Promise<Buffer>> = {
    1: generateCoverImage,
    2: generateSideBySideImage,
    3: generateRefinedImage,
    4: generateLifestyleImage,
}

// Normalize any generated AI image buffer into Daraz-ready 1000x1000 JPEG
async function normalizeAiOutputBuffer(buf: Buffer): Promise<Buffer> {
    return sharp(buf)
        .rotate()
        .resize(1000, 1000, { fit: 'cover' })
        .jpeg({ quality: 94 })
        .toBuffer()
}

// Prepare product reference JPEG buffers (flatten alpha onto white so backgrounds don't turn black)
async function prepareReferenceJpegs(buffers: Buffer[], maxDimension: number): Promise<Buffer[]> {
    const out: Buffer[] = []
    for (const buf of buffers.slice(0, 4)) {
        try {
            const jpeg = await sharp(buf)
                .rotate()
                .flatten({ background: '#ffffff' })
                .resize({ width: maxDimension, height: maxDimension, fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 88 })
                .toBuffer()
            out.push(jpeg)
        } catch {
            // Skip unreadable reference image
        }
    }
    return out
}

function buildProductAwarePrompt(
    instruction: string,
    refCount: number,
    provider: 'cloudflare' | 'gemini-imagen'
): string {
    if (refCount <= 0) return instruction
    if (provider === 'cloudflare') {
        const refHint = refCount > 1
            ? `Use input_image_0 as the primary product reference (and input_image_1..${refCount - 1} for extra product angles).`
            : 'Use input_image_0 as the exact uploaded product reference.'
        return (
            `${refHint} Preserve the exact product identity, shape, colors, materials, labels, and details from the reference photo(s). ` +
            'Generate the final image strictly following this instruction:\n\n' +
            instruction
        )
    }
    return (
        'First inspect the attached product reference image(s) carefully and preserve the exact product identity, shape, colors, materials, labels, and details. ' +
        'Then generate the final studio photograph strictly following this instruction:\n\n' +
        instruction
    )
}

interface ImageSettingsRecord {
    inheritGeminiKey?: boolean
    apiKey?: string
}

interface AiSettingsRecord {
    provider?: string
    apiKey?: string
    geminiApiKey?: string
    geminiApiKeys?: unknown[]
}

function collectGeminiApiKeys(imgSettings: ImageSettingsRecord, aiSettings?: AiSettingsRecord | null): string[] {
    const inheritKey = imgSettings.inheritGeminiKey !== false
    const candidates: string[] = []
    if (inheritKey) {
        if (Array.isArray(aiSettings?.geminiApiKeys)) {
            for (const k of aiSettings.geminiApiKeys) {
                if (typeof k === 'string' && k.trim()) candidates.push(k.trim())
            }
        }
        if (typeof aiSettings?.geminiApiKey === 'string' && aiSettings.geminiApiKey.trim()) {
            candidates.push(aiSettings.geminiApiKey.trim())
        }
        // Only treat aiSettings.apiKey as a Gemini key if it is not an OpenAI sk- key
        if (
            typeof aiSettings?.apiKey === 'string' &&
            aiSettings.apiKey.trim() &&
            !aiSettings.apiKey.trim().startsWith('sk-') &&
            aiSettings?.provider !== 'openai'
        ) {
            candidates.push(aiSettings.apiKey.trim())
        }
    } else if (typeof imgSettings?.apiKey === 'string' && imgSettings.apiKey.trim()) {
        candidates.push(imgSettings.apiKey.trim())
    }
    if (process.env.GEMINI_API_KEY) {
        candidates.push(process.env.GEMINI_API_KEY.trim())
    }
    return Array.from(new Set(candidates.filter(Boolean)))
}

// ── Call Google Gemini Image Generation API (with product reference photos) ───
async function callGoogleImagen(
    promptText: string,
    referenceBuffers: Buffer[],
    apiKeys: string[],
    preferredModel: string
): Promise<{ buffer: Buffer | null; modelUsed?: string; error?: string }> {
    const defaultModels = [
        'gemini-2.5-flash-image',
        'gemini-3.1-flash-image',
        'gemini-3.1-flash-lite-image',
    ]
    const modelsToTry = preferredModel && preferredModel !== 'auto'
        ? Array.from(new Set([preferredModel, ...defaultModels]))
        : defaultModels

    const refJpegs = await prepareReferenceJpegs(referenceBuffers, 1024)
    const fullPrompt = buildProductAwarePrompt(promptText, refJpegs.length, 'gemini-imagen')
    const parts: Array<{ inlineData: { mimeType: string; data: string } } | { text: string }> = [
        ...refJpegs.map((buf) => ({
            inlineData: {
                mimeType: 'image/jpeg',
                data: buf.toString('base64'),
            },
        })),
        { text: fullPrompt },
    ]

    let lastError = 'No image returned by Gemini'
    for (const apiKey of apiKeys) {
        for (const modelName of modelsToTry) {
            try {
                const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`
                const res = await axios.post(
                    url,
                    {
                        contents: [{ parts }],
                        generationConfig: {
                            responseModalities: ['TEXT', 'IMAGE']
                        }
                    },
                    {
                        headers: {
                            'Content-Type': 'application/json',
                            'x-goog-api-key': apiKey
                        },
                        timeout: 45000
                    }
                )

                const resParts: Array<{ inlineData?: { data?: string } }> = res.data?.candidates?.[0]?.content?.parts || []
                const imgPart = resParts.find((p) => p.inlineData?.data)
                if (imgPart?.inlineData?.data) {
                    const rawBuf = Buffer.from(imgPart.inlineData.data, 'base64')
                    return { buffer: await normalizeAiOutputBuffer(rawBuf), modelUsed: modelName }
                }
                lastError = `${modelName}: Model returned text without an image`
            } catch (err: unknown) {
                const axiosErr = err as { response?: { status?: number; data?: { error?: { message?: string } } }; message?: string }
                const status = axiosErr.response?.status
                const msg = axiosErr.response?.data?.error?.message || axiosErr.message || 'Unknown error'
                lastError = `${modelName}: ${msg.slice(0, 160)}`
                console.warn(`[AIStudio-Imagen] ${modelName} notice (${status || 'err'}):`, msg.slice(0, 160))
                // On 401/403 invalid key, skip remaining models for this key and fail over to next key
                if (status === 401 || status === 403) break
            }
        }
    }
    return { buffer: null, error: lastError }
}

// ── Call Cloudflare Workers AI Image Generation API ──────────────────────────
async function callCloudflareWorkersAi(
    promptText: string,
    referenceBuffers: Buffer[],
    config: { accountId: string; apiToken: string; modelId: string; productName: string; categoryPath: string }
): Promise<{ buffer: Buffer | null; error?: string }> {
    const { accountId, apiToken, modelId, productName, categoryPath } = config
    if (!accountId || !apiToken) {
        return { buffer: null, error: 'Missing Cloudflare Account ID or API Token in AI Integration settings' }
    }

    const modelMeta = getCloudflareModelMeta(modelId)
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${modelId}`

    try {
        let res: Response

        if (modelMeta.isMultipart) {
            const refJpegs = modelMeta.supportsReferenceImages
                ? await prepareReferenceJpegs(referenceBuffers, 512)
                : []
            const fullPrompt = buildProductAwarePrompt(promptText, refJpegs.length, 'cloudflare')

            const form = new FormData()
            form.append('prompt', fullPrompt)
            form.append('width', '1024')
            form.append('height', '1024')
            if (modelMeta.supportsSteps && modelMeta.defaultSteps) {
                form.append('steps', String(modelMeta.defaultSteps))
            }
            refJpegs.forEach((buf, idx) => {
                form.append(
                    `input_image_${idx}`,
                    new Blob([new Uint8Array(buf)], { type: 'image/jpeg' }),
                    `product_${idx}.jpg`
                )
            })

            res = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${apiToken}`,
                },
                body: form,
                signal: AbortSignal.timeout(55000),
            })
        } else {
            const needsProductContext =
                productName &&
                !promptText.toLowerCase().includes(productName.toLowerCase())
            const textPrompt = needsProductContext
                ? `Product: ${productName} (${categoryPath}).\n\n${promptText}`
                : promptText

            const payload: Record<string, string | number> = { prompt: textPrompt }
            if (modelMeta.supportsSteps && modelMeta.defaultSteps) {
                payload.steps = modelMeta.defaultSteps
            }
            if (modelId.includes('leonardo')) {
                payload.width = 1024
                payload.height = 1024
            }

            res = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${apiToken}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(55000),
            })
        }

        const contentType = res.headers.get('content-type') || ''
        if (!res.ok) {
            const errBody = await res.text().catch(() => '')
            let errMsg = `HTTP ${res.status}`
            let errCode: number | undefined
            try {
                const parsed = JSON.parse(errBody)
                errCode = parsed?.errors?.[0]?.code
                errMsg = parsed?.errors?.[0]?.message || parsed?.error || errMsg
            } catch {
                if (errBody) errMsg = errBody.slice(0, 160)
            }
            if (res.status === 429 || errCode === 4006) {
                return {
                    buffer: null,
                    error: `Cloudflare (${modelMeta.shortLabel}): Daily free limit of 10,000 neurons reached (${errMsg}). Switch to Google Imagen 3, try FLUX.2 [klein] 4B after daily reset, or upgrade Cloudflare Workers Paid plan.`
                }
            }
            return { buffer: null, error: `Cloudflare (${modelMeta.shortLabel}): ${errMsg}` }
        }

        if (contentType.startsWith('image/')) {
            const rawBuf = Buffer.from(await res.arrayBuffer())
            return { buffer: await normalizeAiOutputBuffer(rawBuf) }
        }

        const json = await res.json().catch(() => null)
        const base64Image = json?.result?.image || json?.image
        if (typeof base64Image === 'string' && base64Image.length > 0) {
            const cleanBase64 = base64Image.replace(/^data:image\/\w+;base64,/, '')
            const rawBuf = Buffer.from(cleanBase64, 'base64')
            return { buffer: await normalizeAiOutputBuffer(rawBuf) }
        }

        const apiErr = json?.errors?.[0]?.message || 'Cloudflare returned no image data'
        return { buffer: null, error: apiErr }
    } catch (err: any) {
        return { buffer: null, error: `Cloudflare request failed: ${err?.message || 'Unknown error'}` }
    }
}

export async function POST(req: NextRequest) {
    try {
        const body = await req.json()
        const {
            rawImageUrl,
            rawImages = [],
            cutoutBase64,
            productName = 'Product',
            categoryPath = 'E-commerce Item',
            price = '',
            selectedSlots = [1, 2, 3, 4]
        } = body

        if (!rawImageUrl && !cutoutBase64 && (!Array.isArray(rawImages) || rawImages.length === 0)) {
            return NextResponse.json({ error: 'rawImageUrl, rawImages, or cutoutBase64 is required' }, { status: 400 })
        }

        const supabase = await createAdminClient()

        // 1. Load image studio settings
        const { data: imgRow } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', 'daraz_image_ai_settings')
            .maybeSingle()

        // Load primary AI settings for fallback Gemini key
        const { data: aiRow } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', 'daraz_ai_settings')
            .maybeSingle()

        const imgSettings = imgRow?.value || {}
        const provider = imgSettings.provider || 'gemini-imagen'
        const geminiApiKeys = collectGeminiApiKeys(imgSettings, aiRow?.value)
        const geminiImageModel = imgSettings.geminiImageModel || DEFAULT_GEMINI_IMAGE_MODEL

        const cloudflareAccountId = (imgSettings.cloudflareAccountId || process.env.CLOUDFLARE_ACCOUNT_ID || '').trim()
        const cloudflareApiToken = (
            imgSettings.cloudflareApiToken ||
            (provider === 'cloudflare' ? imgSettings.apiKey : '') ||
            process.env.CLOUDFLARE_API_TOKEN ||
            ''
        ).trim()
        const cloudflareModel = imgSettings.cloudflareModel || DEFAULT_CLOUDFLARE_IMAGE_MODEL

        const slotModes: SlotModesConfig = normalizeSlotModes(imgSettings.slotModes)

        const prompts: Record<number, string> = {
            1: imgSettings.prompts?.slot1 || DEFAULT_IMAGE_PROMPTS.slot1,
            2: imgSettings.prompts?.slot2 || DEFAULT_IMAGE_PROMPTS.slot2,
            3: imgSettings.prompts?.slot3 || DEFAULT_IMAGE_PROMPTS.slot3,
            4: imgSettings.prompts?.slot4 || DEFAULT_IMAGE_PROMPTS.slot4,
        }

        const interpolate = (template: string) => {
            return template
                .replace(/\{productName\}/g, productName)
                .replace(/\{categoryPath\}/g, categoryPath)
                .replace(/\{price\}/g, String(price || ''))
        }

        // Determine subject buffer for Free/Sharp compositing: prefer transparent cutout
        let subjectBuffer: Buffer
        let isCutout = false

        if (cutoutBase64) {
            subjectBuffer = await getImageBuffer(cutoutBase64)
            isCutout = true
        } else {
            subjectBuffer = await getImageBuffer(rawImageUrl || rawImages[0])
        }

        // Gather unique raw product images (up to 4) as AI reference inputs, keeping selected rawImageUrl first
        // and excluding previously generated studio outputs from extra reference slots.
        const needsAiForAnySlot = selectedSlots.some((slot: number) => {
            const key = `slot${slot}` as keyof SlotModesConfig
            return slotModes[key] === 'ai' && provider !== 'zero-cost'
        })

        const referenceBuffers: Buffer[] = []
        if (needsAiForAnySlot) {
            const isValidUrl = (u: unknown): u is string =>
                typeof u === 'string' && u.trim().length > 0 && u !== '/placeholder.png'
            const extraRawUrls = (Array.isArray(rawImages) ? rawImages : [])
                .filter(isValidUrl)
                .filter(u => !u.includes('daraz_prod_'))
            const candidateUrls = Array.from(
                new Set([
                    ...(isValidUrl(rawImageUrl) ? [rawImageUrl] : []),
                    ...extraRawUrls,
                ])
            ).slice(0, 4)

            for (const url of candidateUrls) {
                try {
                    referenceBuffers.push(await getImageBuffer(url))
                } catch {
                    // Skip unreachable image URL
                }
            }
            if (referenceBuffers.length === 0) {
                referenceBuffers.push(subjectBuffer)
            }
        }

        const results: Record<number, string> = {}
        const slotEngines: Record<number, string> = {}
        const warnings: Record<number, string> = {}

        // Process requested slots in parallel using unified per-slot routing
        await Promise.all(
            selectedSlots.map(async (slot: number) => {
                const freeGenerator = FREE_SLOT_GENERATORS[slot]
                const storagePrefix = SLOT_STORAGE_PREFIX[slot]
                if (!freeGenerator || !storagePrefix) return

                try {
                    const modeKey = `slot${slot}` as keyof SlotModesConfig
                    const slotMode = slotModes[modeKey] || 'free'
                    const useAi = slotMode === 'ai' && provider !== 'zero-cost'

                    let outBuffer: Buffer | null = null

                    if (useAi) {
                        const slotPrompt = interpolate(prompts[slot])
                        if (provider === 'cloudflare') {
                            const cfRes = await callCloudflareWorkersAi(slotPrompt, referenceBuffers, {
                                accountId: cloudflareAccountId,
                                apiToken: cloudflareApiToken,
                                modelId: cloudflareModel,
                                productName,
                                categoryPath,
                            })
                            if (cfRes.buffer) {
                                outBuffer = cfRes.buffer
                                slotEngines[slot] = `cloudflare:${cloudflareModel}`
                            } else if (cfRes.error) {
                                warnings[slot] = cfRes.error
                            }
                        } else if (provider === 'gemini-imagen') {
                            if (geminiApiKeys.length === 0) {
                                warnings[slot] = 'Missing Google Gemini API Key in Settings > AI Integration'
                            } else {
                                const imgRes = await callGoogleImagen(
                                    slotPrompt,
                                    referenceBuffers,
                                    geminiApiKeys,
                                    geminiImageModel
                                )
                                if (imgRes.buffer) {
                                    outBuffer = imgRes.buffer
                                    slotEngines[slot] = `gemini-imagen:${imgRes.modelUsed || geminiImageModel}`
                                } else if (imgRes.error) {
                                    warnings[slot] = imgRes.error
                                }
                            }
                        }
                    }

                    if (!outBuffer) {
                        outBuffer = await freeGenerator(subjectBuffer, isCutout)
                        slotEngines[slot] = useAi ? 'free-fallback' : 'free'
                    }

                    results[slot] = await uploadToStorage(supabase, outBuffer, storagePrefix)
                } catch (err: any) {
                    console.error(`[AIStudio] Error processing slot ${slot}:`, err.message)
                    warnings[slot] = err.message
                }
            })
        )

        const activeModel =
            provider === 'cloudflare'
                ? cloudflareModel
                : provider === 'gemini-imagen'
                    ? geminiImageModel
                    : 'zero-cost'

        return NextResponse.json({
            success: true,
            results,
            count: Object.keys(results).length,
            provider,
            model: activeModel,
            slotEngines,
            warnings,
        })
    } catch (error: any) {
        console.error('[AIStudio] Generation endpoint failed:', error.message)
        return NextResponse.json({ error: error.message || 'Image generation failed' }, { status: 500 })
    }
}
