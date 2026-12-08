import { NextResponse } from 'next/server'
import { getRequestListingScope, type ListingScope } from '@/lib/daraz/listing-access'
import { ListingError } from '@/lib/daraz/listings-service'
import { AiGenerationError } from '@/lib/daraz/ai-generate-service'

/** Runs a handler with the caller's listing scope and converts errors to JSON responses. */
export async function withScope(fn: (scope: ListingScope) => Promise<any>) {
    try {
        const scope = await getRequestListingScope()
        const data = await fn(scope)
        return NextResponse.json({ success: true, ...data })
    } catch (err: any) {
        if (err instanceof ListingError) {
            return NextResponse.json({ success: false, error: err.message }, { status: err.status })
        }
        if (err instanceof AiGenerationError) {
            return NextResponse.json({ success: false, error: err.message }, { status: err.statusCode })
        }
        console.error('[DarazListings] error:', err?.message)
        return NextResponse.json({ success: false, error: err?.message || 'Unexpected error' }, { status: 500 })
    }
}
