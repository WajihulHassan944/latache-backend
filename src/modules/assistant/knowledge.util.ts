export interface KnowledgeChunk {
  articleId: string;
  title: string;
  content: string;
  embedding: number[];
}

const MAX_CHUNK = 900;
/** Short paragraphs are joined up to this size. Small chunks keep one question per chunk, which search needs. */
const JOIN_BELOW = 350;

/** Splits on paragraphs so an answer is never cut in the middle of a sentence unless it is very long. */
export const chunkText = (body: string): string[] => {
  const chunks: string[] = [];
  let current = '';
  const pieces = body
    .split(/\n\s*\n/)
    .map((piece) => piece.trim())
    .filter(Boolean)
    .flatMap((piece) =>
      piece.length <= MAX_CHUNK
        ? [piece]
        : (piece.match(
            new RegExp(`[\\s\\S]{1,${MAX_CHUNK}}(?:\\s|$)|[\\s\\S]{1,${MAX_CHUNK}}`, 'g'),
          ) ?? []),
    );
  for (const piece of pieces) {
    if (current && current.length + piece.length + 2 > JOIN_BELOW) {
      chunks.push(current);
      current = '';
    }
    current = current ? `${current}\n\n${piece.trim()}` : piece.trim();
  }
  if (current) chunks.push(current);
  return chunks;
};

const terms = (text: string): string[] =>
  text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((term) => term.length > 2);

export const cosine = (a: readonly number[], b: readonly number[]): number => {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const x = a[index] ?? 0;
    const y = b[index] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return normA && normB ? dot / Math.sqrt(normA * normB) : 0;
};

/** Meaning (embeddings) plus exact words. Without an embedding it falls back to words only. */
export const rankChunks = <T extends KnowledgeChunk>(
  question: string,
  queryVector: number[] | null,
  chunks: readonly T[],
  limit = 12,
): T[] => {
  const wanted = [...new Set(terms(question))];
  return chunks
    .map((chunk) => {
      const words = new Set(terms(`${chunk.title} ${chunk.content}`));
      const overlap = wanted.length
        ? wanted.filter((term) => words.has(term)).length / wanted.length
        : 0;
      const similarity = queryVector ? cosine(queryVector, chunk.embedding) : 0;
      return {
        chunk,
        score: similarity * 0.8 + overlap * 0.2,
        relevant: similarity >= 0.55 || overlap >= 0.3,
      };
    })
    .filter((row) => row.relevant)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((row) => row.chunk);
};

/** The model sometimes answers Arabic script in Latin letters, so the script is checked here and named outright. */
export const scriptRule = (message: string): string => {
  const arabic = message.match(/\p{Script=Arabic}/gu)?.length ?? 0;
  const latin = message.match(/\p{Script=Latin}/gu)?.length ?? 0;
  if (arabic === 0 && latin === 0) return '';
  return arabic >= latin
    ? "\n\nThe user's last message is in Arabic script: write every text for the user in Arabic script, in Darija if they wrote Darija."
    : "\n\nThe user's last message is in Latin letters: write every text for the user in Latin letters and in that same language. Words like fin, flousi, dyal, wach, kifach, bghit mean it is Darija: then answer in Darija, not in English or French. In Darija write the way Moroccans text: short everyday sentences, common spellings such as t9der, khassek, dyalek, 9bel, flous, and the usual French word where Moroccans use one (annuler, carte, remboursement). No hyphens inside words.";
};
