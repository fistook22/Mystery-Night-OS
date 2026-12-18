import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Config } from './config.js';
import { openDb } from './db/index.js';
import { Repo } from './db/repo.js';
import { Game, type NpcReplier, type Now } from './engine/game.js';
import { Hub } from './realtime/hub.js';
import { createNpcReplier } from './ai/npc.js';
import { costUsd, type UsageSink } from './ai/usage.js';
import { claudeBrain, type Brain } from './gm/brains.js';
import { GameMaster } from './gm/master.js';
import { registerApi } from './routes/api.js';

const WEB_DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');

export interface AppDeps {
  now?: Now;
  replier?: NpcReplier;
  /** Disable the background clock (tests drive game.tick() themselves). */
  noTicker?: boolean;
  /** Replace the Claude game master brain (tests, evals). `null` = rules only. */
  gmBrain?: Brain | null;
}

export async function buildApp(
  config: Config,
  deps: AppDeps = {},
): Promise<{ app: FastifyInstance; game: Game; gm: GameMaster | null }> {
  const app = Fastify({
    logger: config.NODE_ENV === 'test' ? false : { level: 'info' },
    bodyLimit: 64 * 1024,
  });

  const db = openDb(config.NODE_ENV === 'test' ? ':memory:' : config.DATABASE_PATH);
  const hub = new Hub();
  const repo = new Repo(db);
  const now = deps.now ?? Date.now;
  const warn = (msg: string, err?: unknown) => app.log.warn({ err }, msg);
  const usage: UsageSink = (sessionId, kind, model, u) =>
    repo.addUsage({
      sessionId,
      kind,
      model,
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      costUsd: costUsd(model, u),
      now: now(),
    });
  const overBudget = (sessionId: string) => repo.aiCost(sessionId).total >= config.AI_SESSION_BUDGET_USD;
  const replier =
    deps.replier ??
    createNpcReplier(config, warn, {
      overBudget,
      usage,
      onFallback: (sessionId, npc, reason) => repo.event(sessionId, 'npc_fallback', { npc, reason }, now()),
    });
  const game = new Game(repo, now, hub, replier);

  const claude =
    deps.gmBrain !== undefined
      ? (deps.gmBrain ?? undefined)
      : config.ANTHROPIC_API_KEY
        ? claudeBrain({
            apiKey: config.ANTHROPIC_API_KEY,
            model: config.ANTHROPIC_GM_MODEL ?? config.ANTHROPIC_MODEL,
            log: warn,
          })
        : undefined;
  const gm =
    config.GM === 'on'
      ? new GameMaster(game, { claude, budgetUsd: config.AI_SESSION_BUDGET_USD, usage, log: warn })
      : null;

  app.get('/api/health', async () => ({ ok: true, version: '0.2.0', ai: !!config.ANTHROPIC_API_KEY }));
  registerApi(app, game, hub, { base: config.PUBLIC_URL.replace(/\/$/, '') }, gm);

  // The game clock: advance live sessions every second; keep SSE connections warm.
  if (!deps.noTicker) {
    const ticker = setInterval(() => {
      for (const s of game.repo.liveSessions()) {
        try {
          game.tick(s.id);
        } catch (err) {
          app.log.error({ err, session: s.id }, 'tick failed');
        }
      }
      gm?.tickAll();
    }, 1000);
    const pinger = setInterval(() => hub.ping(), 20_000);
    app.addHook('onClose', async () => {
      clearInterval(ticker);
      clearInterval(pinger);
    });
  }
  app.addHook('onClose', async () => db.close());

  // In production the server also serves the built web app (single-page app fallback).
  if (existsSync(WEB_DIST)) {
    await app.register(fastifyStatic, { root: WEB_DIST, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
      return reply.sendFile('index.html');
    });
  }

  return { app, game, gm };
}
