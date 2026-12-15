import { createAdminClient } from '@/lib/supabase/server'
import { resolveGeminiApiKeys } from '@/lib/daraz/ai-generate-service'

/** Calls the configured AI provider (same keys as Daraz AI settings) and returns parsed JSON. */
export async function generateJson(prompt: string): Promise<any> {
    const supabase = await createAdminClient()
    const { data: row } = await supabase.from('app_settings').select('value').eq('key', 'daraz_ai_settings').maybeSingle()
    const ai: any = row?.value || {}
    const provider: 'gemini' | 'openai' =
        ai.provider === 'openai' ? 'openai' : ai.provider === 'gemini' ? 'gemini' : (ai.model?.startsWith('gpt') ? 'openai' : 'gemini')

    const parse = (raw: string) => {
        const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim()
        try { return JSON.parse(cleaned) } catch { throw new Error('AI returned invalid JSON') }
    }
    const fail = (msg: string, rate = false) => Object.assign(new Error(msg), { isRateLimited: rate })

    if (provider === 'gemini') {
        const keys = resolveGeminiApiKeys(ai)
        if (keys.length === 0) throw fail('Gemini API key not configured (Settings > AI Integration)')
        const configured = typeof ai.model === 'string' && ai.model.startsWith('gemini') ? ai.model : 'gemini-3.5-flash'
        const models = Array.from(new Set([configured, 'gemini-3.5-flash', 'gemini-2.5-flash-lite']))
        let lastErr = 'AI request failed'
        let rate = false
        for (const model of models) {
            for (const key of keys) {
                const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
                    body: JSON.stringify({
                        contents: [{ parts: [{ text: prompt }] }],
                        generationConfig: { responseMimeType: 'application/json', temperature: 0.5 }
                    })
                })
                if (res.ok) {
                    const j = await res.json()
                    const text = j?.candidates?.[0]?.content?.parts?.[0]?.text
                    if (text) return parse(text)
                    lastErr = 'AI returned an empty response'
                    continue
                }
                lastErr = `Gemini ${res.status}`
                if (res.status === 429) rate = true
            }
        }
        throw fail(lastErr, rate)
    }

    const key = String(ai.openaiApiKey || ai.apiKey || process.env.OPENAI_API_KEY || '').trim()
    if (!key) throw fail('OpenAI API key not configured (Settings > AI Integration)')
    const model = ai.model && !String(ai.model).startsWith('gemini') ? ai.model : 'gpt-4o-mini'
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: prompt }] })
    })
    if (!res.ok) throw fail(`OpenAI ${res.status}`, res.status === 429)
    const j = await res.json()
    return parse(j?.choices?.[0]?.message?.content || '{}')
}
