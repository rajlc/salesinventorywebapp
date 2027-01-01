import { createAdminClient } from '@/lib/supabase/server'
import { requireApiAuth } from '@/lib/auth/api-auth'
import { NextResponse } from 'next/server'
import {
    DEFAULT_CLOUDFLARE_IMAGE_MODEL,
    DEFAULT_GEMINI_IMAGE_MODEL,
    DEFAULT_IMAGE_PROMPTS,
    DEFAULT_SLOT_MODES,
    normalizeSlotModes,
} from '@/lib/daraz/image-studio-constants'

const DEFAULT_PROMPT = `You are an expert e-commerce product listing optimizer for Daraz Nepal.

Given the following product details, generate a complete product listing in a SINGLE JSON response:

PRODUCT: {productName}
PRICE: NPR {price}
STORE ACCOUNTS: {storeNames}
CATEGORY PATH: {categoryPath}
CATEGORY ATTRIBUTES SCHEMA: {attributesSchema}
IMAGE AVAILABLE: {hasImage}
IMAGE URL: {imageUrl}

INSTRUCTIONS:
1. TITLES: Generate one unique SEO-optimized title for EACH store account name listed in "STORE ACCOUNTS". Each title must be different — use different keyword arrangements, keyword-rich descriptors, and angles. Max 255 characters each. Use the "|" character to separate title segments/keywords. Key format: exact store account name as the JSON key.
2. CATEGORY: Suggest the best matching Daraz category path from common Daraz Nepal categories.
3. DESCRIPTION: Generate a beautiful, rich product description using clean HTML tags.
   Structure:
   - Start with "<p><strong>Perfect for:</strong></p>"
   - Follow with an HTML unordered list "<ul>" containing exactly 3 bullet points "<li>" describing the ideal buyer or use case.
   - Below the list, if a product image is available, add the image using: "<p><img src=\"{imageUrl}\" alt=\"{productName}\" /></p>". (Use the primary image from the added images represented by {imageUrl}).
   - Underneath the image, write approximately 200 words of a compelling, beautifully-written product description using paragraphs "<p>" and lists "<ul><li>" where appropriate to highlight details.
4. HIGHLIGHTS: Write exactly 8 to 10 specific bullet points as complete sentences. Cover: product material/quality, key design features, dimensions/weight if relevant, use cases, compatibility, care instructions, and value proposition. Make each point unique and informative.
5. ATTRIBUTES: Fill values for ALL provided category attributes. Rules: (a) "brand" attribute MUST always be "No Brand", (b) for singleSelect attributes, choose the most appropriate option from the provided options array, (c) for text attributes, infer a concise appropriate value from the product context.

CRITICAL RULES:
- Absolutely DO NOT use direct promotional phrases or sales pitches in the titles, description, or highlights.
- Forbidden words/phrases to NEVER use: "buy now", "buy", "online shopping", "cash on delivery", "daraz", "order now", "free shipping", "cod", "delivery charge".
- Do not pressure or force the buyer to purchase; focus purely on the product features, quality, and organic content.

Return ONLY a valid JSON object — no markdown, no extra text:
{
  "titles": { "StoreName1": "Unique SEO title | Key Features | Store 1", "StoreName2": "Different SEO title | Key Features | Store 2" },
  "category_suggestion": "Parent Category > Sub Category > Leaf Category",
  "description": "<p><strong>Perfect for:</strong></p><ul><li>Use Case 1</li><li>Use Case 2</li><li>Use Case 3</li></ul><p><img src=\"{imageUrl}\" alt=\"Product\" /></p><p>Beautifully written description here...</p>",
  "highlights": ["Highlight sentence 1.", "Highlight sentence 2.", "..."],
  "attributes": { "brand": "No Brand", "other_attr": "value" }
}`

export async function GET() {
    const authErr = await requireApiAuth()
    if (authErr) return authErr

    try {
        const supabase = await createAdminClient()

        // Load AI model/key settings
        const { data: aiRow } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', 'daraz_ai_settings')
            .maybeSingle()

        // Load prompt template
        const { data: promptRow } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', 'daraz_listing_prompt')
            .maybeSingle()

        // Load image AI settings
        const { data: imgRow } = await supabase
            .from('app_settings')
            .select('value')
            .eq('key', 'daraz_image_ai_settings')
            .maybeSingle()

        const currentModel = aiRow?.value?.model || 'gemini-3.5-flash'
        const currentProvider = aiRow?.value?.provider || (currentModel.startsWith('gemini') ? 'gemini' : 'openai')
        const isGemini = currentProvider === 'gemini'

        // Build deduplicated Gemini API keys array (supports 1, 2, 3+ keys)
        const rawGeminiKeys: string[] = []
        if (Array.isArray(aiRow?.value?.geminiApiKeys)) {
            for (const k of aiRow.value.geminiApiKeys) {
                if (typeof k === 'string' && k.trim()) rawGeminiKeys.push(k.trim())
            }
        }
        const legacyGeminiKey = aiRow?.value?.geminiApiKey || (isGemini ? aiRow?.value?.apiKey : '') || ''
        if (legacyGeminiKey && !rawGeminiKeys.includes(legacyGeminiKey.trim())) {
            rawGeminiKeys.unshift(legacyGeminiKey.trim())
        }
        if (rawGeminiKeys.length === 0 && process.env.GEMINI_API_KEY) {
            rawGeminiKeys.push(process.env.GEMINI_API_KEY)
        }

        const geminiKey = rawGeminiKeys[0] || ''
        const openaiKey = aiRow?.value?.openaiApiKey || (!isGemini ? aiRow?.value?.apiKey : '') || process.env.OPENAI_API_KEY || ''
        const autoAiEnabled = aiRow?.value?.autoAiEnabled !== false // default true

        const imgVal = imgRow?.value || {}
        const imgProvider = imgVal.provider || 'gemini-imagen'
        const cloudflareApiToken =
            imgVal.cloudflareApiToken ||
            (imgProvider === 'cloudflare' ? imgVal.apiKey : '') ||
            process.env.CLOUDFLARE_API_TOKEN ||
            ''

        const imageSettings = {
            provider: imgProvider,
            apiKey: imgVal.apiKey || '',
            inheritGeminiKey: imgVal.inheritGeminiKey !== false,
            geminiImageModel: imgVal.geminiImageModel || DEFAULT_GEMINI_IMAGE_MODEL,
            cloudflareAccountId: imgVal.cloudflareAccountId || process.env.CLOUDFLARE_ACCOUNT_ID || '',
            cloudflareApiToken,
            cloudflareModel: imgVal.cloudflareModel || DEFAULT_CLOUDFLARE_IMAGE_MODEL,
            slotModes: normalizeSlotModes(imgVal.slotModes),
            prompts: {
                slot1: imgVal.prompts?.slot1 || DEFAULT_IMAGE_PROMPTS.slot1,
                slot2: imgVal.prompts?.slot2 || DEFAULT_IMAGE_PROMPTS.slot2,
                slot3: imgVal.prompts?.slot3 || DEFAULT_IMAGE_PROMPTS.slot3,
                slot4: imgVal.prompts?.slot4 || DEFAULT_IMAGE_PROMPTS.slot4,
            }
        }

        return NextResponse.json({
            provider: currentProvider,
            model: currentModel,
            apiKey: isGemini ? geminiKey : openaiKey,
            geminiApiKey: geminiKey,
            geminiApiKeys: rawGeminiKeys,
            openaiApiKey: openaiKey,
            autoAiEnabled,
            listingPrompt: promptRow?.value?.prompt || DEFAULT_PROMPT,
            imageSettings
        })
    } catch (error: any) {
        return NextResponse.json({
            provider: 'gemini',
            model: 'gemini-3.5-flash',
            apiKey: '',
            geminiApiKey: '',
            geminiApiKeys: [],
            openaiApiKey: '',
            autoAiEnabled: true,
            listingPrompt: DEFAULT_PROMPT,
            imageSettings: {
                provider: 'gemini-imagen',
                apiKey: '',
                inheritGeminiKey: true,
                geminiImageModel: DEFAULT_GEMINI_IMAGE_MODEL,
                cloudflareAccountId: '',
                cloudflareApiToken: '',
                cloudflareModel: DEFAULT_CLOUDFLARE_IMAGE_MODEL,
                slotModes: DEFAULT_SLOT_MODES,
                prompts: DEFAULT_IMAGE_PROMPTS
            }
        })
    }
}

export async function POST(request: Request) {
    const authErr = await requireApiAuth()
    if (authErr) return authErr

    try {
        const supabase = await createAdminClient()
        const body = await request.json()

        // Save model + API keys + autoAiEnabled (merge with existing so partial toggles don't wipe keys)
        if (
            body.model !== undefined ||
            body.provider !== undefined ||
            body.apiKey !== undefined ||
            body.geminiApiKey !== undefined ||
            body.geminiApiKeys !== undefined ||
            body.openaiApiKey !== undefined ||
            body.autoAiEnabled !== undefined
        ) {
            const { data: existingRow } = await supabase
                .from('app_settings')
                .select('value')
                .eq('key', 'daraz_ai_settings')
                .maybeSingle()

            const prev = existingRow?.value || {}
            const selectedModel = body.model ?? prev.model ?? 'gemini-3.5-flash'
            const selectedProvider = body.provider ?? prev.provider ?? (selectedModel.startsWith('gemini') ? 'gemini' : 'openai')
            const isGemini = selectedProvider === 'gemini'

            // Normalize geminiApiKeys array
            let geminiKeys: string[] = Array.isArray(prev.geminiApiKeys) ? prev.geminiApiKeys : []
            if (Array.isArray(body.geminiApiKeys)) {
                geminiKeys = Array.from(
                    new Set(
                        body.geminiApiKeys
                            .map((k: unknown) => (typeof k === 'string' ? k.trim() : ''))
                            .filter(Boolean)
                    )
                )
            } else if (body.geminiApiKey !== undefined) {
                const trimmed = String(body.geminiApiKey || '').trim()
                geminiKeys = trimmed ? [trimmed, ...geminiKeys.filter(k => k !== trimmed)] : []
            } else if (geminiKeys.length === 0 && prev.geminiApiKey) {
                geminiKeys = [String(prev.geminiApiKey).trim()].filter(Boolean)
            }

            const primaryGeminiKey = geminiKeys[0] || ''
            const openaiKey = body.openaiApiKey !== undefined
                ? String(body.openaiApiKey || '').trim()
                : (prev.openaiApiKey || (!isGemini && body.apiKey ? String(body.apiKey).trim() : ''))
            const effectiveApiKey = isGemini ? primaryGeminiKey : openaiKey
            const autoAiEnabled = body.autoAiEnabled !== undefined
                ? Boolean(body.autoAiEnabled)
                : (prev.autoAiEnabled !== false)

            const { error: aiError } = await supabase
                .from('app_settings')
                .upsert({
                    key: 'daraz_ai_settings',
                    value: {
                        provider: selectedProvider,
                        model: selectedModel,
                        apiKey: effectiveApiKey || '',
                        geminiApiKey: primaryGeminiKey,
                        geminiApiKeys: geminiKeys,
                        openaiApiKey: openaiKey || '',
                        autoAiEnabled,
                    },
                    updated_at: new Date().toISOString()
                }, { onConflict: 'key' })

            if (aiError) throw aiError
        }

        // Save prompt template if provided
        if (body.listingPrompt !== undefined) {
            const { error: promptError } = await supabase
                .from('app_settings')
                .upsert({
                    key: 'daraz_listing_prompt',
                    value: { prompt: body.listingPrompt },
                    updated_at: new Date().toISOString()
                }, { onConflict: 'key' })

            if (promptError) throw promptError
        }

        // Save Image AI settings if provided
        if (body.imageSettings !== undefined) {
            const { data: existingImgRow } = await supabase
                .from('app_settings')
                .select('value')
                .eq('key', 'daraz_image_ai_settings')
                .maybeSingle()

            const prevImg = existingImgRow?.value || {}
            const nextImg = body.imageSettings || {}
            const mergedImageSettings = {
                ...prevImg,
                ...nextImg,
                geminiImageModel: nextImg.geminiImageModel || prevImg.geminiImageModel || DEFAULT_GEMINI_IMAGE_MODEL,
                cloudflareAccountId: (nextImg.cloudflareAccountId ?? prevImg.cloudflareAccountId ?? '').trim(),
                cloudflareApiToken: (nextImg.cloudflareApiToken ?? prevImg.cloudflareApiToken ?? '').trim(),
                cloudflareModel: nextImg.cloudflareModel || prevImg.cloudflareModel || DEFAULT_CLOUDFLARE_IMAGE_MODEL,
                slotModes: normalizeSlotModes({
                    ...(prevImg.slotModes || {}),
                    ...(nextImg.slotModes || {}),
                }),
                prompts: {
                    ...DEFAULT_IMAGE_PROMPTS,
                    ...(prevImg.prompts || {}),
                    ...(nextImg.prompts || {}),
                },
            }

            const { error: imgError } = await supabase
                .from('app_settings')
                .upsert({
                    key: 'daraz_image_ai_settings',
                    value: mergedImageSettings,
                    updated_at: new Date().toISOString()
                }, { onConflict: 'key' })

            if (imgError) throw imgError
        }

        return NextResponse.json({ success: true })
    } catch (error: any) {
        console.error('[SaveAiSettings] Error saving settings:', error)
        return NextResponse.json({ error: error.message }, { status: 500 })
    }
}
