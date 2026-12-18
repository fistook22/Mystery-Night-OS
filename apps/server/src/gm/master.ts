import type { Game } from '../engine/game.js';
import type { TokenUsage, UsageSink } from '../ai/usage.js';
import { rulesBrain, type Brain, type BrainResult } from './brains.js';
import { gmSnapshot } from './state.js';
import { executeGmAction } from './tools.js';

// Decides when the game master looks at a table, which brain runs, and keeps one turn per
// session in flight. Runs on the game clock: every `intervalMin` game minutes, and sooner
// (at most once a game minute) after something significant happens.

export interface GameMasterOpts {
  /** Claude brain, when an API key is configured. */
  claude?: Brain;
  /** Per-party AI budget in USD; over it, the game master falls back to the rules. */
  budgetUsd: number;
  usage?: UsageSink;
  log?: (msg: string, err?: unknown) => void;
}

interface Last {
  minute: number;
  fingerprint: string;
}

export class GameMaster {
  private readonly last = new Map<string, Last>();
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly game: Game,
    private readonly opts: GameMasterOpts,
  ) {}

  /** Which brain would run now for this session. */
  brainFor(sessionId: string): Brain {
    if (!this.opts.claude) return rulesBrain;
    return this.game.repo.aiCost(sessionId).total < this.opts.budgetUsd ? this.opts.claude : rulesBrain;
  }

  /** Something the game master should react to: new clues, beats, missions or votes. */
  private fingerprint(sessionId: string): string {
    const c = this.game.ctx(sessionId);
    return `${c.unlocks.length}:${this.game.repo.accusations(sessionId).length}`;
  }

  due(sessionId: string): boolean {
    const s = this.game.repo.session(sessionId);
    if (!s || s.status !== 'live' || s.gm_mode !== 'auto' || this.inFlight.has(sessionId)) return false;
    const minute = this.game.elapsedMin(s);
    const last = this.last.get(sessionId);
    if (!last) return true;
    const since = minute - last.minute;
    const interval = this.game.story(s).gm.intervalMin;
    return since >= interval || (since >= 1 && this.fingerprint(sessionId) !== last.fingerprint);
  }

  /** One game master turn. Safe to call any time; returns null if nothing ran. */
  async run(sessionId: string): Promise<(BrainResult & { brain: string }) | null> {
    if (this.inFlight.has(sessionId)) return null;
    this.inFlight.add(sessionId);
    try {
      const s = this.game.repo.session(sessionId);
      if (!s || s.status !== 'live' || s.gm_mode !== 'auto') return null;
      const minute = this.game.elapsedMin(s);
      let brain = this.brainFor(sessionId);
      let moves = 0;
      const turn = {
        snapshot: gmSnapshot(this.game, sessionId),
        execute: (a: Parameters<typeof executeGmAction>[2]) => {
          moves++;
          return executeGmAction(this.game, sessionId, a);
        },
        recordUsage: (model: string, u: TokenUsage) => this.opts.usage?.(sessionId, 'gm', model, u),
      };
      let result: BrainResult;
      let failed = false;
      try {
        result = await brain.run(turn);
      } catch (err) {
        failed = true;
        this.opts.log?.(`game master (${brain.name}) failed`, err);
        // Fall back to the rules only if the failed turn made no moves (no double turns).
        brain = rulesBrain;
        result = moves ? { actions: [] } : await brain.run(turn);
      }
      this.game.repo.event(
        sessionId,
        'gm_run',
        {
          brain: brain.name,
          failed,
          gameMin: minute,
          actions: result.actions.length,
          ok: result.actions.filter((a) => a.result.ok).length,
        },
        this.game.now(),
      );
      this.last.set(sessionId, {
        minute: this.game.elapsedMin(this.game.repo.session(sessionId)!),
        fingerprint: this.fingerprint(sessionId),
      });
      return { ...result, brain: brain.name };
    } finally {
      this.inFlight.delete(sessionId);
    }
  }

  /** Called by the server clock every second. Turns run in the background. */
  tickAll(): void {
    for (const s of this.game.repo.liveSessions()) {
      try {
        if (this.due(s.id))
          void this.run(s.id).catch((err) => this.opts.log?.('game master turn failed', err));
      } catch (err) {
        this.opts.log?.('game master check failed', err);
      }
    }
  }
}
