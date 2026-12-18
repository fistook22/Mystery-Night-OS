// Per-session AI cost tracking. Prices are USD per million tokens (first-party API list prices);
// they only need to be close enough to enforce a per-party budget.

const PRICES: [prefix: string, input: number, output: number][] = [
  ['claude-fable-5-2', 8, 40],
  ['claude-fable-5', 10, 50],
  ['claude-opus-5-5', 4, 20],
  ['claude-opus', 5, 25],
  ['claude-sonnet-5-5', 2, 10],
  ['claude-sonnet-5', 2, 10],
  ['claude-sonnet', 3, 15],
  ['claude-haiku-5-5', 0.1, 0.5],
  ['claude-haiku', 1, 5],
];

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export function costUsd(model: string, u: TokenUsage): number {
  const [, inP, outP] = PRICES.find(([p]) => model.startsWith(p)) ?? ['', 5, 25];
  const read = u.cache_read_input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  return (u.input_tokens * inP + write * inP * 1.25 + read * inP * 0.1 + u.output_tokens * outP) / 1_000_000;
}

/** Where AI calls report what they spent; the app writes it to the session's usage table. */
export type UsageSink = (sessionId: string, kind: 'npc' | 'gm', model: string, usage: TokenUsage) => void;
