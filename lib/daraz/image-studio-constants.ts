// Default studio prompt templates, slot modes, and Cloudflare model catalog for Daraz Product Image Studio

export type ImageEngineProvider = 'gemini-imagen' | 'cloudflare' | 'zero-cost'
export type SlotGenerationMode = 'free' | 'ai'

export interface SlotModesConfig {
    slot1: SlotGenerationMode
    slot2: SlotGenerationMode
    slot3: SlotGenerationMode
    slot4: SlotGenerationMode
}

export const DEFAULT_SLOT_MODES: SlotModesConfig = {
    slot1: 'free',
    slot2: 'ai',
    slot3: 'free',
    slot4: 'ai',
}

export function normalizeSlotModes(raw?: Partial<Record<keyof SlotModesConfig, unknown>> | null): SlotModesConfig {
    return {
        slot1: raw?.slot1 === 'ai' ? 'ai' : raw?.slot1 === 'free' ? 'free' : DEFAULT_SLOT_MODES.slot1,
        slot2: raw?.slot2 === 'ai' ? 'ai' : raw?.slot2 === 'free' ? 'free' : DEFAULT_SLOT_MODES.slot2,
        slot3: raw?.slot3 === 'ai' ? 'ai' : raw?.slot3 === 'free' ? 'free' : DEFAULT_SLOT_MODES.slot3,
        slot4: raw?.slot4 === 'ai' ? 'ai' : raw?.slot4 === 'free' ? 'free' : DEFAULT_SLOT_MODES.slot4,
    }
}

export interface GeminiImageModelOption {
    id: string
    label: string
    shortLabel: string
    description: string
}

export const DEFAULT_GEMINI_IMAGE_MODEL = 'auto'

export const GEMINI_IMAGE_MODELS: GeminiImageModelOption[] = [
    {
        id: 'auto',
        label: 'Auto (Recommended — Gemini 2.5 Flash Image → 3.1 Flash Image Failover)',
        shortLabel: 'Gemini Image (Auto)',
        description: 'Tries Gemini 2.5 Flash Image first, then automatically falls back across 3.1 Flash Image models on quota/availability issues.',
    },
    {
        id: 'gemini-2.5-flash-image',
        label: 'Gemini 2.5 Flash Image (Fast & Reliable Product Editing)',
        shortLabel: 'Gemini 2.5 Image',
        description: 'Fast multimodal image generation & editing with strong product reference preservation.',
    },
    {
        id: 'gemini-3.1-flash-image',
        label: 'Gemini 3.1 Flash Image (High Detail & Prompt Adherence)',
        shortLabel: 'Gemini 3.1 Image',
        description: 'Upgraded Gemini 3.1 image generation with sharper text/packaging rendering and flexible aspect ratios.',
    },
    {
        id: 'gemini-3.1-flash-lite-image',
        label: 'Gemini 3.1 Flash Lite Image (Fastest & High Quota)',
        shortLabel: 'Gemini 3.1 Lite Image',
        description: 'Lightweight high-throughput Gemini image model optimized for fast e-commerce generation.',
    },
    {
        id: 'gemini-3-pro-image',
        label: 'Gemini 3 Pro Image (Studio Quality)',
        shortLabel: 'Gemini 3 Pro Image',
        description: 'Highest quality Gemini Pro image generation for complex commercial scenes.',
    },
]

export function getGeminiImageModelMeta(modelId: string): GeminiImageModelOption {
    return GEMINI_IMAGE_MODELS.find(m => m.id === modelId) || GEMINI_IMAGE_MODELS[0]
}

export interface CloudflareImageModelOption {
    id: string
    label: string
    shortLabel: string
    badge: string
    description: string
    supportsReferenceImages: boolean
    isMultipart: boolean
    supportsSteps: boolean
    defaultSteps?: number
}

export const DEFAULT_CLOUDFLARE_IMAGE_MODEL = '@cf/black-forest-labs/flux-2-klein-9b'

export const CLOUDFLARE_IMAGE_MODELS: CloudflareImageModelOption[] = [
    {
        id: '@cf/black-forest-labs/flux-2-klein-9b',
        label: 'FLUX.2 [klein] 9B (Recommended — Best Balance + Product Photo Reference)',
        shortLabel: 'FLUX.2 [klein] 9B',
        badge: 'Multi-Ref · 4-Step Fast',
        description: 'Official Cloudflare replacement for SDXL/inpainting. Accepts your product photos as reference inputs and generates fast 4-step studio/lifestyle scenes.',
        supportsReferenceImages: true,
        isMultipart: true,
        supportsSteps: false,
    },
    {
        id: '@cf/black-forest-labs/flux-2-klein-4b',
        label: 'FLUX.2 [klein] 4B (Fastest + Lowest Cost + Product Photo Reference)',
        shortLabel: 'FLUX.2 [klein] 4B',
        badge: 'Multi-Ref · Ultra-Fast',
        description: 'Distilled 4B model with multi-reference product editing support and lower neuron cost per image.',
        supportsReferenceImages: true,
        isMultipart: true,
        supportsSteps: false,
    },
    {
        id: '@cf/black-forest-labs/flux-2-dev',
        label: 'FLUX.2 [dev] (Highest Realism + Product Photo Reference)',
        shortLabel: 'FLUX.2 [dev]',
        badge: 'Multi-Ref · Pro Quality',
        description: 'Flagship FLUX.2 model with highest photorealism and up to 4 product reference images (slower & uses more neurons).',
        supportsReferenceImages: true,
        isMultipart: true,
        supportsSteps: true,
        defaultSteps: 20,
    },
    {
        id: '@cf/black-forest-labs/flux-1-schnell',
        label: 'FLUX.1 [schnell] (Text-to-Image Only — No Input Photo)',
        shortLabel: 'FLUX.1 [schnell]',
        badge: 'Text Only · Fast',
        description: 'Fast 4-step text-to-image generator. Does not read attached product photos (generates from prompt text only).',
        supportsReferenceImages: false,
        isMultipart: false,
        supportsSteps: true,
        defaultSteps: 4,
    },
    {
        id: '@cf/leonardo/lucid-origin',
        label: 'Leonardo Lucid Origin (Text-to-Image Mockups — No Input Photo)',
        shortLabel: 'Lucid Origin',
        badge: 'Text Only · Design',
        description: 'Prompt-responsive model for graphic mockups & typography. Does not read attached product photos.',
        supportsReferenceImages: false,
        isMultipart: false,
        supportsSteps: true,
        defaultSteps: 20,
    },
    {
        id: '@cf/leonardo/phoenix-1.0',
        label: 'Leonardo Phoenix 1.0 (Text-to-Image — No Input Photo)',
        shortLabel: 'Phoenix 1.0',
        badge: 'Text Only · Photoreal',
        description: 'High prompt-adherence text-to-image model. Does not read attached product photos.',
        supportsReferenceImages: false,
        isMultipart: false,
        supportsSteps: true,
        defaultSteps: 20,
    },
]

export function getCloudflareModelMeta(modelId: string): CloudflareImageModelOption {
    return (
        CLOUDFLARE_IMAGE_MODELS.find(m => m.id === modelId) ||
        CLOUDFLARE_IMAGE_MODELS[0]
    )
}

export const DEFAULT_IMAGE_PROMPTS = {
    slot1: 'A professional e-commerce product photograph of {productName}, placed dead-center on a pure solid white background (#FFFFFF). Clean studio softbox lighting, crisp high definition focus, natural soft contact shadow beneath the base. High-end Daraz catalog style.',
    slot2: 'A commercial studio product photograph displaying {productName} in a multi-angle or side-by-side view with packaging or 45-degree angle profile. Pure white seamless studio background, bright reflections, razor-sharp details, high-end commercial packaging presentation.',
    slot3: 'An ultra-close macro photograph highlighting the premium texture, surface finish, fine material craftsmanship, and authentic build quality of {productName}. Crisp edge sharpness, balanced contrast, subtle studio depth-of-field.',
    slot4: 'A photorealistic, elegant lifestyle advertisement photo of {productName} shown in its natural context and real-world environment (clean modern interior, desktop, kitchen, or living room setting). Soft warm cinematic ambient lighting, aesthetic composition, highly appealing commercial catalog aesthetic.'
}
