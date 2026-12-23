/**
 * Bir sayfadaki JSON-LD bloklarını tekil varlıklara açar.
 * Dizi biçimindeki bloklar ve "@graph" içindeki varlıklar da dahil edilir. İç içe özellikler
 * (ör. ItemList içindeki Product) sayfanın kendi varlığı olmadığı için bilerek açılmaz.
 */
export function flattenSchemas(schemas: unknown[]): Record<string, unknown>[] {
  return schemas.flatMap((schema): Record<string, unknown>[] => {
    if (Array.isArray(schema)) return flattenSchemas(schema)
    if (!schema || typeof schema !== 'object') return []

    const entity = schema as Record<string, unknown>
    const graph = entity['@graph']
    if (graph == null) return [entity]

    const graphEntities = flattenSchemas(Array.isArray(graph) ? graph : [graph])
    return entity['@type'] ? [entity, ...graphEntities] : graphEntities
  })
}

/** Sayfanın bildirdiği tüm schema.org türleri — tür kontrolü için TEK kaynak. */
export function getSchemaTypes(schemas: unknown[]): string[] {
  return flattenSchemas(schemas)
    .flatMap(entity => entity['@type'])
    .filter((type): type is string => typeof type === 'string')
}
