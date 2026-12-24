import crypto from 'crypto'
import type { PageSnapshot } from '@/lib/types'
import { getSchemaTypes } from './schema'

type SummaryInput = Pick<
  PageSnapshot,
  'title' | 'h1' | 'h2Array' | 'wordCount' | 'faqBlocks' | 'jsonLdSchemas'
>

/** LLM'e gönderilen sayfa özeti — tam HTML yerine, token maliyetini düşürmek için. */
export function summarizePage(page: SummaryInput) {
  return {
    title: page.title,
    h1: page.h1,
    h2Array: page.h2Array.slice(0, 8),
    wordCount: page.wordCount,
    faqCount: page.faqBlocks.length,
    existingSchemas: getSchemaTypes(page.jsonLdSchemas),
    faqSamples: page.faqBlocks.slice(0, 3).map(f => f.question),
  }
}

/**
 * Sayfanın değişip değişmediğini belirleyen hash.
 * LLM'in gördüğü özetin AYNISINDAN türetilir: LLM'in girdisi değiştiyse (ör. schema veya SSS eklendi)
 * sayfa yeniden analiz edilir, değişmediyse önceki sonuç geçerlidir.
 */
export function computeContentHash(page: SummaryInput): string {
  return crypto.createHash('sha256').update(JSON.stringify(summarizePage(page))).digest('hex')
}
