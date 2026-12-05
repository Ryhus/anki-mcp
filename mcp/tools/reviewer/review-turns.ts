import { randomUUID } from "node:crypto";
import type { ReviewRating, ReviewSide } from "../../../anki-api/v1/anki-v1-reviewer-client.js";

const maxTurns = 128;
const turnLifetimeMs = 10 * 60 * 1_000;

type Turn = {
  session: string;
  cardId: number;
  side: ReviewSide;
  stateToken: string;
  ratings: readonly ReviewRating[];
};

/** Single-use, server-local references for the observed card, side and Anki session. */
export class ReviewTurns {
  #acting = false;
  readonly #turns = new Map<string, Turn & { expiresAt: number }>();

  issue(turn: Turn): string {
    if (this.#turns.size >= maxTurns) this.#turns.delete(this.#turns.keys().next().value!);
    const id = randomUUID();
    this.#turns.set(id, { ...turn, expiresAt: performance.now() + turnLifetimeMs });
    return id;
  }

  async act<T>(input: { cardId: number; reviewToken: string }, side: ReviewSide,
    rating: ReviewRating | undefined, run: (turn: Turn) => Promise<T>): Promise<T> {
    return this.#exclusive(async () => {
      const turn = this.#turns.get(input.reviewToken);
      if (!turn || turn.cardId !== input.cardId || turn.side !== side || turn.expiresAt <= performance.now()) {
        throw new Error(`The ${side}-side review token is stale, already used, or belongs to a different card. Read the current reviewer state first.`);
      }
      if (rating !== undefined && !turn.ratings.includes(rating)) {
        throw new Error("That rating was not offered by Anki. Use one of the returned answer options.");
      }
      this.#turns.clear();
      return run(turn);
    });
  }

  /** Prevent navigation from overlapping other reviewer mutations. */
  async navigate<T>(run: (invalidateTurns: () => void) => Promise<T>): Promise<T> {
    return this.#exclusive(() => run(() => this.#turns.clear()));
  }

  /** Do not issue tokens for an old side while a reviewer action is in flight. */
  async read<T>(run: () => Promise<T>): Promise<T> {
    return this.#exclusive(run);
  }

  async #exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (this.#acting) throw new Error("Another reviewer action is in progress. Wait for it to finish.");
    // Claim before any await; no second action can reuse a turn in flight.
    this.#acting = true;
    try {
      return await run();
    } finally {
      this.#acting = false;
    }
  }
}
