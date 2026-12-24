import { crawlSite } from './index'
import { analyzeCrawl } from './analyze'
import { queueActions } from '@/lib/actions/queue'

/**
 * Tam crawl akışı: crawl → analiz → aksiyon kuyruğu.
 * Manuel/script kullanımı içindir; üretimde aynı adımları Inngest crawl-site işi yürütür.
 */
export async function runCrawlPipeline(siteId: string): Promise<void> {
  try {
    const crawlResult = await crawlSite(siteId)

    const { issues, analysis } = await analyzeCrawl(crawlResult)
    await queueActions(siteId, crawlResult.snapshotId, issues, analysis)
  } catch (err) {
    console.error(`[crawl-pipeline] siteId=${siteId} başarısız:`, err)
  }
}
