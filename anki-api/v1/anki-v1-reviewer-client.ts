import { z } from "zod";
import { useAnkiV1 } from "../anki-api-mode.js";
import { AnkiRequestError } from "../anki-request-error.js";
import { ackSchema, openV1Adapter, type V1AdapterContext } from "./anki-v1-adapter-utils.js";
import { v1EntityIdSchema, v1EntitySummarySchema } from "./anki-v1-collection-client.js";
import { acceptV1Operation, waitForV1Operation } from "./anki-v1-operation.js";
import { AnkiV1Error, invalidAnkiV1Response } from "./anki-v1-request.js";
import { cardPredictionAnswerSchema, v1CardRatings } from "./anki-v1-scheduling-client.js";

export type ReviewRating = (typeof v1CardRatings)[number];
const getMethod = "reviewer.get";
const answerMethod = "reviewer.answer";
const navigateMethod = "application.navigate";
const stateSchema = z.discriminatedUnion("active", [
  z.object({
    source: z.literal("reviewer"), active: z.literal(false), side: z.literal("none"),
    card: z.null(), rendered: z.null(), stateToken: z.null(), answers: z.tuple([]),
  }),
  z.object({
    source: z.literal("reviewer"), active: z.literal(true), side: z.enum(["none", "question", "answer"]),
    card: z.object({ id: v1EntityIdSchema, noteId: v1EntityIdSchema, deck: v1EntitySummarySchema }),
    rendered: z.object({ cardId: v1EntityIdSchema, questionHtml: z.string(), answerHtml: z.string() }),
    stateToken: z.string().min(1).max(512),
    answers: z.array(cardPredictionAnswerSchema).max(v1CardRatings.length),
  }),
]);
const answerResultSchema = z.object({
  cardId: v1EntityIdSchema, reviewId: v1EntityIdSchema.nullable(),
});

export function requireReviewerV1() {
  if (!useAnkiV1(getMethod)) {
    throw new AnkiRequestError("configuration", getMethod,
      "The live Anki reviewer tools require ANKI_API_MODE=v1 and compatible AnkiConnect.", false);
  }
}

export async function openReviewer() {
  requireReviewerV1();
  return openV1Adapter({});
}

export async function readReviewer(ctx: V1AdapterContext) {
  const state = await ctx.request(getMethod, {}, stateSchema);
  if (state.active && (state.card.id !== state.rendered.cardId ||
    new Set(state.answers.map(({ rating }) => rating)).size !== state.answers.length)) {
    throw invalidAnkiV1Response(getMethod);
  }
  return state;
}

export type ReviewerState = Awaited<ReturnType<typeof readReviewer>>;
export type ReviewSide = Exclude<ReviewerState["side"], "none">;

/** Resolve the requested deck without fuzzy matches or accidentally creating it. */
export async function resolveReviewDeck(ctx: V1AdapterContext, name: string) {
  const method = "decks.get";
  try {
    const deck = await ctx.request(method, { deck: { name } }, v1EntitySummarySchema);
    if (deck.name === name) return deck;
  } catch (error) {
    if (!(error instanceof AnkiV1Error) || error.code !== 1001) throw error;
  }
  throw new Error(`No deck matched the full name "${name}". Use list-decks to find the exact name.`);
}

type ReviewerNavigation = { view: "review"; deck: { id: string } } | { view: "deckBrowser" };

/** Wait for the native UI operation, not just admission. Do not retry navigation. */
async function navigate(ctx: V1AdapterContext, target: ReviewerNavigation) {
  try {
    const operationId = await acceptV1Operation(ctx, navigateMethod, target);
    const ack = await waitForV1Operation(ctx, navigateMethod, operationId, ackSchema);
    if (!ack.changed) throw invalidAnkiV1Response(navigateMethod);
  } catch (error) {
    const reason = error instanceof AnkiV1Error ? `${error.message} ` : "";
    const action = target.view === "review" ? "opening the deck" : "returning to the deck list";
    throw new Error(`${reason}Could not confirm ${action} in Anki. Check the current reviewer state or Anki's window before trying again.`, { cause: error });
  }
}

export function navigateToReview(ctx: V1AdapterContext, deckId: number) {
  return navigate(ctx, { view: "review", deck: { id: String(deckId) } });
}

export function navigateToDeckBrowser(ctx: V1AdapterContext) {
  return navigate(ctx, { view: "deckBrowser" });
}

export async function showReviewerSide(ctx: V1AdapterContext, stateToken: string, side: ReviewSide) {
  const method = side === "question" ? "reviewer.showQuestion" : "reviewer.showAnswer";
  const result = await ctx.request(method, { stateToken }, ackSchema);
  if (!result.changed) throw invalidAnkiV1Response(method);
}

// These admission/validation errors are reported before the reviewer writes.
const reviewRejectedCodes = new Set([-32601, -32602, 1003, 1004, 1005, 1006, 1008, 1009, 1010, 1011, 1015]);

function unverifiedReview(error: unknown) {
  const reason = error instanceof AnkiV1Error ? `${error.message} ` : "";
  return new Error(
    `${reason}Could not verify the review outcome. Anki may already have recorded the rating. Do not retry it; inspect Anki or this card's review history before continuing.`,
    { cause: error },
  );
}

/** Submits a single native review and waits for the recorded operation. Never replays it. */
export async function recordReviewerRating(
  ctx: V1AdapterContext, cardId: number, stateToken: string, rating: ReviewRating,
) {
  let operationId: string;
  try {
    operationId = await acceptV1Operation(ctx, answerMethod, { stateToken, rating });
  } catch (error) {
    if (error instanceof AnkiV1Error && error.method === answerMethod && reviewRejectedCodes.has(error.code)) {
      throw new Error(`${error.message} No rating was applied by this request. Read the current reviewer state before continuing.`, { cause: error });
    }
    if (error instanceof AnkiRequestError && error.action === answerMethod && !error.mayHaveExecuted) throw error;
    throw unverifiedReview(error);
  }
  try {
    const result = await waitForV1Operation(ctx, answerMethod, operationId, answerResultSchema);
    if (result.cardId !== cardId) throw invalidAnkiV1Response("operations.get");
    return result;
  } catch (error) {
    // A terminal operation error can also occur during notification/readback
    // after Anki applied the rating. Do not infer that the card is unchanged.
    throw unverifiedReview(error);
  }
}
