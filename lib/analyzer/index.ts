import { db } from '@/lib/db'
import type { AnalysisResult, ContentAnalysis, ContentIssue, IssueInput, PageSnapshot, SnapshotData } from '@/lib/types'
import { runAllRules } from './rules'
import { analyzePagesBatched } from './llm'

/**
 * Bir snapshot için tam analizi çalıştırır.
 * 1. Kural motoru (deterministik, hızlı)
 * 2. LLM motoru (yalnızca değişmiş sayfalar için; değişmeyenlerin önceki sonucu taşınır)
 *
 * DB'ye YAZMAZ — issue'ları ve analiz kaydını queueActions() kaydeder.
 */
export async function runAnalysis(
  snapshotId: string,
  analyzePages: (pages: PageSnapshot[]) => Promise<ContentAnalysis> = analyzePagesBatched
): Promise<AnalysisResult> {
  // Idempotency: bu snapshot zaten analiz edildiyse tekrar çalıştırma
  const existingCount = await db.issue.count({ where: { snapshotId } })
  if (existingCount > 0) {
    console.warn(`[runAnalysis] snapshotId=${snapshotId} zaten analiz edildi (${existingCount} issue). Atlanıyor.`)
    return { issues: [], analysis: null }
  }

  // Snapshot ve önceki snapshot'ı çek
  const snapshot = await db.snapshot.findUniqueOrThrow({
    where: { id: snapshotId },
    include: { site: true },
  })

  const previousSnapshot = snapshot.previousSnapshotId
    ? await db.snapshot.findUnique({
        where: { id: snapshot.previousSnapshotId },
      })
    : null

  const pages = snapshot.pages as unknown as PageSnapshot[]
  const prevPages = previousSnapshot
    ? (previousSnapshot.pages as unknown as PageSnapshot[])
    : []

  const snapshotData: SnapshotData = {
    id: snapshot.id,
    siteId: snapshot.siteId,
    crawledAt: snapshot.crawledAt,
    hasLlmsTxt: snapshot.hasLlmsTxt,
    llmsTxtContent: snapshot.llmsTxtContent,
    hasRobotsTxt: snapshot.hasRobotsTxt,
    robotsBlocksAI: snapshot.robotsBlocksAI,
    hasSitemap: snapshot.hasSitemap,
    httpsEnabled: snapshot.httpsEnabled,
    pages,
    previousSnapshotId: snapshot.previousSnapshotId,
    technicalDetails: snapshot.technicalDetails as SnapshotData['technicalDetails'],
  }

  const prevSnapshotData: SnapshotData | undefined = previousSnapshot
    ? {
        id: previousSnapshot.id,
        siteId: previousSnapshot.siteId,
        crawledAt: previousSnapshot.crawledAt,
        hasLlmsTxt: previousSnapshot.hasLlmsTxt,
        llmsTxtContent: previousSnapshot.llmsTxtContent,
        hasRobotsTxt: previousSnapshot.hasRobotsTxt,
        robotsBlocksAI: previousSnapshot.robotsBlocksAI,
        hasSitemap: previousSnapshot.hasSitemap,
        httpsEnabled: previousSnapshot.httpsEnabled,
        pages: prevPages,
        previousSnapshotId: previousSnapshot.previousSnapshotId,
        technicalDetails: previousSnapshot.technicalDetails as SnapshotData['technicalDetails'],
      }
    : undefined

  // 1. Kural motoru — deterministik, LLM çağrısı yok
  const ruleIssues = runAllRules(snapshotData, prevSnapshotData)

  // 2. LLM motoru — yalnızca değişmiş, yeni veya önceki taramada analiz edilememiş sayfalar için
  const prior = await findPriorAnalysis(snapshot.siteId, snapshot.id, snapshot.crawledAt)
  const { reused, toAnalyze } = splitByPriorAnalysis(pages, prior)
  const fresh: ContentAnalysis = toAnalyze.length > 0
    ? await analyzePages(toAnalyze)
    : { results: [], failedUrls: [] }

  const reusedIssues = reused
    .flatMap(result => buildContentIssues(snapshotId, result))
    .map(issue => prior?.dismissed.has(issueKey(issue)) ? { ...issue, status: 'DISMISSED' as const } : issue)
  const freshIssues = fresh.results.flatMap(result => buildContentIssues(snapshotId, result))

  return {
    issues: [...ruleIssues, ...reusedIssues, ...freshIssues],
    analysis: { results: [...reused, ...fresh.results], failedUrls: fresh.failedUrls },
  }
}

/** Bir sayfanın LLM sonucunu Issue girdilerine çevirir. */
function buildContentIssues(snapshotId: string, result: ContentIssue): IssueInput[] {
  const issues: IssueInput[] = []

  // Düşük answer density
  if (result.answerDensity < 5 && result.contentGap) {
    issues.push({
      snapshotId,
      severity: result.answerDensity < 3 ? 'HIGH' : 'MEDIUM',
      category: 'CONTENT',
      title: `Sayfa AI sorularına yetersiz yanıt veriyor`,
      description: `"${result.url}" sayfası, AI arama motorlarının doğrudan alıntılayabileceği net yanıtlar içermiyor. Answer density skoru: ${result.answerDensity}/10.`,
      impact: `Bu sayfa, ilgili arama sorgularında kaynak gösterilme ihtimali düşük. ${result.contentGap ?? ''}`,
      actionType: 'CONTENT_SUGGESTION',
      actionPayload: {
        url: result.url,
        answerDensity: result.answerDensity,
        missingQuestions: result.missingQuestions,
        contentGap: result.contentGap,
      },
    })
  }

  // FAQ önerileri
  if (result.suggestedFaqItems.length > 0) {
    issues.push({
      snapshotId,
      severity: 'LOW',
      category: 'CONTENT',
      title: `FAQ içeriği eklenerek AI görünürlüğü artırılabilir`,
      description: `"${result.url}" sayfasına ${result.suggestedFaqItems.length} soru-cevap bloğu eklenmesi öneriliyor.`,
      impact:
        'FAQ formatındaki içerikler, AI sistemleri tarafından doğrudan alıntılanma olasılığı en yüksek içerik türüdür.',
      actionType: 'CONTENT_SUGGESTION',
      actionPayload: {
        url: result.url,
        suggestedFaqItems: result.suggestedFaqItems,
      },
    })
  }

  // Schema önerisi (rules motoru zaten yakalamadıysa)
  if (result.schemaRecommendation) {
    issues.push({
      snapshotId,
      severity: 'MEDIUM',
      category: 'SCHEMA',
      title: `${result.schemaRecommendation.type} schema eklenebilir`,
      description: result.schemaRecommendation.reason,
      impact:
        'Eksik schema, AI sistemlerinin sayfanın içeriğini ve amacını yapılandırılmış veri olarak okumasını engeller.',
      actionType: 'AUTO_FIX',
      actionPayload: {
        url: result.url,
        schemaType: result.schemaRecommendation.type,
      },
    })
  }

  return issues
}

// ----- Önceki analizin yeniden kullanımı -----

export interface PriorAnalysis {
  pages: PageSnapshot[]
  results: ContentIssue[]
  dismissed: Set<string> // issueKey
}

// Başarısız/kısmi bir tarama araya girerse zincir kopmasın diye birkaç snapshot geriye bakılır
const PRIOR_LOOKBACK = 5

function issueKey(issue: { title: string; actionPayload?: unknown }): string {
  const url = (issue.actionPayload as { url?: string } | null | undefined)?.url ?? ''
  return `${url}|${issue.title}`
}

/** Sitenin LLM sonucu içeren en son önceki snapshot'ını bulur. */
async function findPriorAnalysis(
  siteId: string,
  snapshotId: string,
  crawledAt: Date
): Promise<PriorAnalysis | null> {
  const candidates = await db.snapshot.findMany({
    where: { siteId, id: { not: snapshotId }, crawledAt: { lte: crawledAt } },
    orderBy: { crawledAt: 'desc' },
    take: PRIOR_LOOKBACK,
    select: {
      pages: true,
      technicalDetails: true,
      issues: { where: { status: 'DISMISSED' }, select: { title: true, actionPayload: true } },
    },
  })

  for (const candidate of candidates) {
    const analysis = (candidate.technicalDetails as SnapshotData['technicalDetails'])?.analysis
    if (!analysis || analysis.results.length === 0) continue
    return {
      pages: candidate.pages as unknown as PageSnapshot[],
      results: analysis.results,
      dismissed: new Set(candidate.issues.map(issueKey)),
    }
  }
  return null
}

/**
 * Sayfaları ikiye ayırır: içeriği değişmemiş VE önceki LLM sonucu kayıtlı olanlar yeniden kullanılır,
 * diğerleri (yeni, değişmiş, önceki analizi başarısız/kayıtsız) analiz edilir.
 */
export function splitByPriorAnalysis(
  pages: PageSnapshot[],
  prior: Pick<PriorAnalysis, 'pages' | 'results'> | null
): { reused: ContentIssue[]; toAnalyze: PageSnapshot[] } {
  const hashByUrl = new Map(prior?.pages.map(p => [p.url, p.contentHash]))
  const resultByUrl = new Map(prior?.results.map(r => [r.url, r]))
  const reused: ContentIssue[] = []
  const toAnalyze: PageSnapshot[] = []

  for (const page of pages) {
    const result = resultByUrl.get(page.url)
    if (result && hashByUrl.get(page.url) === page.contentHash) reused.push(result)
    else toAnalyze.push(page)
  }
  return { reused, toAnalyze }
}
