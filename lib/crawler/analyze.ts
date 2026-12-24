import { runAnalysis } from '@/lib/analyzer'
import { isCrawlDegenerate, detectAiBotBlock } from '@/lib/analyzer/quality'
import type { AnalysisResult, CrawlResult } from '@/lib/types'

/**
 * Tarama sonucunu analiz eder — runCrawlPipeline ve Inngest crawl-site işinin ORTAK adımı.
 * DB'ye yazmaz; sonucu queueActions() kaydeder.
 *
 * - Hiç sayfa alınamadıysa analiz YAPILMAZ: boş taramadan "sitemap yok / içerik az" gibi sahte
 *   bulgu üretilmez. Rapor katmanı bu snapshot'ı "tarama başarısız" olarak gösterir.
 * - Site AI bot'larını 403 ile engelliyorsa, başarısız taramada bile CRITICAL bulgu eklenir.
 */
export async function analyzeCrawl(
  crawl: Pick<CrawlResult, 'siteId' | 'snapshotId' | 'crawlHealth'> & { pages: unknown[] },
  analyze: (snapshotId: string) => Promise<AnalysisResult> = runAnalysis
): Promise<AnalysisResult> {
  const { siteId, snapshotId, crawlHealth, pages } = crawl
  const botBlock = detectAiBotBlock(crawlHealth, snapshotId)

  if (isCrawlDegenerate(crawlHealth.homepageStatus, pages.length)) {
    console.warn(
      `[analyzeCrawl] siteId=${siteId} tarama başarısız (homepageStatus=${crawlHealth.homepageStatus}, pages=${pages.length}, throttled=${crawlHealth.throttled}, blocked=${!!botBlock}). Analiz atlanıyor.`
    )
    return { issues: botBlock ? [botBlock] : [], analysis: null }
  }

  const result = await analyze(snapshotId)
  // analysis null → snapshot zaten analiz edilmiş; engel bulgusunu ikinci kez ekleme
  if (!botBlock || !result.analysis) return result
  return { ...result, issues: [botBlock, ...result.issues] }
}
