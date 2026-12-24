import { db } from '@/lib/db'
import { Prisma } from '@prisma/client'
import { applyAction } from './apply'
import type { ContentAnalysis, IssueInput } from '@/lib/types'

/**
 * Bir siteye ait yeni Issue'ları DB'ye kaydeder.
 * PILOT modunda AUTO_FIX tipindeki issue'ları otomatik uygular.
 * ADVISOR modunda tüm issue'lar PENDING kalır — kullanıcı onayı bekler.
 * analysis verilirse LLM sonucunu snapshot'a (technicalDetails.analysis) aynı transaction'da yazar.
 */
export async function queueActions(
  siteId: string,
  snapshotId: string,
  issues: IssueInput[],
  analysis: ContentAnalysis | null = null
): Promise<{ queued: number; autoApplied: number }> {
  if (issues.length === 0 && !analysis) return { queued: 0, autoApplied: 0 }

  const site = await db.site.findUniqueOrThrow({ where: { id: siteId } })

  // Issue'ları (varsayılan PENDING) ve analiz kaydını birlikte yaz
  const created = await db.$transaction(async tx => {
    if (analysis) {
      const { technicalDetails } = await tx.snapshot.findUniqueOrThrow({
        where: { id: snapshotId },
        select: { technicalDetails: true },
      })
      await tx.snapshot.update({
        where: { id: snapshotId },
        data: {
          technicalDetails: {
            ...((technicalDetails as Prisma.JsonObject | null) ?? {}),
            analysis: analysis as unknown as Prisma.InputJsonObject,
          },
        },
      })
    }

    return tx.issue.createManyAndReturn({
      data: issues.map(i => ({
        snapshotId,
        severity: i.severity,
        category: i.category,
        title: i.title,
        description: i.description,
        impact: i.impact,
        actionType: i.actionType,
        actionPayload: i.actionPayload !== undefined
          ? (i.actionPayload as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        status: i.status ?? 'PENDING',
      })),
    })
  })

  let autoApplied = 0

  // PILOT modunda AUTO_FIX issue'ları otomatik uygula
  if (site.mode === 'PILOT') {
    const autoFixIssues = created.filter(i => i.actionType === 'AUTO_FIX' && i.status === 'PENDING')

    for (const issue of autoFixIssues) {
      try {
        await applyAction(issue.id, 'AUTO_PILOT')
        autoApplied++
      } catch (err) {
        console.error(`[queueActions] AUTO_FIX başarısız — issueId: ${issue.id}`, err)
        // Hata durumunda issue PENDING kalır, sonraki turda yeniden denenebilir
      }
    }
  }

  return { queued: created.length, autoApplied }
}
