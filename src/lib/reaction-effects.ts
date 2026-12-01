export type ReactionParticleShape = 'heart' | 'dot' | 'star' | 'spark' | 'ray' | 'confetti' | 'ring';
export interface ReactionParticle {
  shape: ReactionParticleShape;
  x: number;
  y: number;
  size: number;
  color?: string;
  delay?: number;
  rotate?: number;
  fromX?: number;
  fromY?: number;
}
export interface ReactionEffect {
  name: string;
  tone: string;
  glow?: boolean;
  particles: readonly ReactionParticle[];
}
const dots = (colors: readonly string[]): ReactionParticle[] =>
  [[-23, -6], [-17, -28], [-4, -39], [13, -32], [24, -12], [19, 9], [5, 17], [-14, 14]]
    .map(([x, y], i) => ({ shape: 'dot', x, y, size: i % 3 === 0 ? 5 : 3.5, color: colors[i % colors.length], delay: i % 3 * 25 }));
const rays = (color: string): ReactionParticle[] =>
  [[-21, -13, -55], [-11, -29, -25], [8, -32, 16], [24, -15, 50]]
    .map(([x, y, rotate], i) => ({ shape: 'ray', x, y, rotate, size: 9, color, delay: i * 35 }));
const stars = (color: string): ReactionParticle[] =>
  [[-20, -18, 10], [4, -34, 13], [24, -9, 9]]
    .map(([x, y, size], i) => ({ shape: 'spark', x, y, fromX: x, fromY: y + 6, size, color, delay: i * 150, rotate: 30 }));

// The supplied Muse clip shows hearts, gold/blue laughter dots, blue crying
// dots, and a single rising prayer star. Other profiles follow the same scale.
const EFFECTS: Record<string, ReactionEffect> = {
  '❤️': {
    name: 'heart', tone: '#ff347d', glow: true,
    particles: [[-24, -50, 17], [9, -64, 14], [27, -39, 16], [-9, -73, 12], [18, -59, 11], [-27, -34, 10]]
      .map(([x, y, size], i) => ({ shape: 'heart', x, y, size, rotate: i % 2 ? 18 : -22, delay: i * 65 })),
  },
  '👍': { name: 'thumb', tone: '#ddb34e', particles: rays('#ddb34e') },
  '😂': { name: 'laugh', tone: '#d8b96f', particles: dots(['#d8bd7c', '#72b6e9']) },
  '😮': { name: 'surprise', tone: '#dcb455', particles: [{ shape: 'ring', x: 0, y: -2, size: 40 }, ...rays('#dcb455').slice(1, 3)] },
  '😢': { name: 'cry', tone: '#81c1df', particles: dots(['#83c9d5', '#79b5e4']) },
  '🙏': { name: 'pray', tone: '#c59743', glow: true, particles: [{ shape: 'star', x: 0, y: -42, fromY: -12, size: 13, rotate: 18 }] },
  '🔥': { name: 'fire', tone: '#f19640', glow: true, particles: [-15, -6, 9, 18, 1].map((x, i) => ({ shape: 'dot', x, y: -34 - i * 5, size: i % 2 ? 3 : 4, color: i % 2 ? '#efb94f' : '#ef8741', delay: i * 70 })) },
  '✨': { name: 'sparkle', tone: '#d6b454', particles: stars('#d6b454') },
  '👀': { name: 'look', tone: '#9b99b8', particles: [{ shape: 'ray', x: -28, y: -3, fromX: -13, size: 7, rotate: 90 }, { shape: 'ray', x: 28, y: -3, fromX: 13, size: 7, rotate: 90, delay: 250 }] },
  '🙌': { name: 'cheer', tone: '#e4b262', particles: [...rays('#e4b262'), ...stars('#e4b262').slice(0, 2)] },
  '🥰': { name: 'affection', tone: '#e781a0', particles: [{ shape: 'heart', x: -22, y: -17, fromX: -13, fromY: -8, size: 11, rotate: -20 }, { shape: 'heart', x: 21, y: -25, fromX: 13, fromY: -8, size: 9, rotate: 20, delay: 180 }] },
  '🎉': { name: 'party', tone: '#bd8bd2', particles: ['#cf91bf', '#e5bc66', '#86b8d3', '#ab9cda', '#9fc8a0', '#e5a276', '#bf9dcc', '#e5cd7c'].map((color, i) => ({ shape: 'confetti', x: (i % 4 - 1.5) * 17, y: -38 + Math.floor(i / 4) * 39, size: 6, color, rotate: i % 2 ? 140 : -120, delay: i % 3 * 45 })) },
  '💛': { name: 'gold-heart', tone: '#dcbc4e', glow: true, particles: stars('#dcbc4e') },
  '💚': { name: 'green-heart', tone: '#78b884', glow: true, particles: [{ shape: 'ring', x: 0, y: 0, size: 38 }] },
  '👏': { name: 'clap', tone: '#d6af62', particles: [...rays('#d6af62'), ...rays('#d6af62').map(p => ({ ...p, delay: (p.delay ?? 0) + 350 }))] },
  '🤔': { name: 'think', tone: '#b6a37d', particles: [0, 1, 2].map(i => ({ shape: 'dot', x: 15 + i * 7, y: -22 - i * 8, fromX: 15 + i * 7, fromY: -17 - i * 8, size: 3 + i, delay: i * 160 })) },
  '😀': { name: 'grin', tone: '#ddba5b', particles: dots(['#ddba5b']).filter((_, i) => i % 2 === 0) },
  '😍': { name: 'heart-eyes', tone: '#e57d98', particles: [{ shape: 'heart', x: -20, y: -29, fromX: -5, fromY: -4, size: 12, rotate: -14 }, { shape: 'heart', x: 20, y: -29, fromX: 5, fromY: -4, size: 12, rotate: 14 }] },
};
const FALLBACK: ReactionEffect = { name: 'pulse', tone: '#b1a6c6', particles: [{ shape: 'ring', x: 0, y: 0, size: 36 }] };
export const REACTION_EFFECT_LIFETIME = 1450;
export function reactionEffect(emoji: string): ReactionEffect { return EFFECTS[emoji] ?? FALLBACK; }
