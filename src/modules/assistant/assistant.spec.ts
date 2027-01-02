import { parseReply } from './assistant.service';
import { chunkText, rankChunks, scriptRule } from './knowledge.util';

const chunk = (articleId: string, title: string, content: string, embedding: number[] = []) => ({ articleId, title, content, embedding });

describe('assistant knowledge search', () => {
  it('splits long articles without losing text', () => {
    const body = `${'a'.repeat(500)}\n\n${'b'.repeat(500)}\n\n${'c'.repeat(2_000)}`;
    const chunks = chunkText(body);
    expect(chunks.every((item) => item.length <= 900)).toBe(true);
    expect(chunks.join('').replace(/\s/g, '')).toBe(body.replace(/\s/g, ''));
  });

  it('keeps separate questions in separate chunks', () => {
    const pair = (letter: string) => `${letter}?\n${letter.repeat(200)}`;
    expect(chunkText(`${pair('a')}\n\n${pair('b')}`)).toHaveLength(2);
  });

  it('finds articles by meaning when embeddings exist', () => {
    const chunks = [chunk('refund', 'Refunds', 'x', [1, 0]), chunk('elite', 'Elite', 'y', [0, 1])];
    expect(rankChunks('فلوسي', [0.9, 0.1], chunks).map((item) => item.articleId)).toEqual(['refund']);
  });

  it('falls back to words, and returns nothing when nothing matches', () => {
    const chunks = [chunk('refund', 'Refunds', 'When a refund is approved it returns to your card')];
    expect(rankChunks('when is my refund', null, chunks)).toHaveLength(1);
    expect(rankChunks('weather tomorrow', null, chunks)).toEqual([]);
  });
});

describe('reply script', () => {
  it('follows the last message', () => {
    expect(scriptRule('فين هو المعلم ديالي؟ B-0001')).toContain('Arabic script:');
    expect(scriptRule('fin flousi?')).toContain('Latin letters:');
    expect(scriptRule('123?')).toBe('');
  });
});

describe('assistant reply parsing', () => {
  it('accepts a valid reply and rejects anything else', () => {
    expect(parseReply('{"answer":" Hi ","needsHuman":false,"category":"payment"}')).toEqual({
      answer: 'Hi', needsHuman: false, category: 'payment', articles: [], bookings: [], followUps: [],
    });
    expect(parseReply('{"answer":"Hi","needsHuman":false,"category":"x"}')?.category).toBe('other');
    expect(parseReply('{"answer":"Ask the team. needsHuman: true.","needsHuman":true,"category":"booking"}')?.answer).toBe('Ask the team.');
    const rich = parseReply('{"answer":"Hi","needsHuman":false,"category":"booking","articles":[1,"x"],"bookings":["B-0001",5],"followUps":["a","","b","c","d"]}');
    expect(rich).toMatchObject({ articles: [1], bookings: ['B-0001'], followUps: ['a', 'b', 'c'] });
    expect(parseReply('Hello')).toBeNull();
    expect(parseReply('{"answer":"","needsHuman":false}')).toBeNull();
    expect(parseReply(null)).toBeNull();
  });
});
