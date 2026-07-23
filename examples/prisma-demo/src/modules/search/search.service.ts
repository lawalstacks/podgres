import { prisma } from '../../db';

export const SearchService = {
  async textSearch(query: string, source?: string, limit = 10) {
    const where: any = { content: { contains: query, mode: 'insensitive' } };
    if (source) where.source = source;

    const rows = await prisma.embedding.findMany({ where, take: limit });
    return rows.map((r) => ({
      id: r.id,
      source: r.source,
      sourceId: r.sourceId,
      content: r.content.substring(0, 200),
      model: r.model,
    }));
  },

  async vectorSearch(embedding: number[], source?: string, limit = 10) {
    const vectorStr = `[${embedding.join(',')}]`;
    const sourceFilter = source ? `AND source = '${source}'` : '';

    const rows = await prisma.$queryRawUnsafe(`
      SELECT id, source, source_id, content, model,
             1 - (vector <=> '${vectorStr}'::vector) AS similarity
      FROM embeddings
      WHERE 1=1 ${sourceFilter}
      ORDER BY vector <=> '${vectorStr}'::vector
      LIMIT ${limit}
    `);

    return rows;
  },
};
