import type { McpServer } from "@modelcontextprotocol/server";
import { withToolErrorHandling } from "../../utils/tool-handler.js";
import { ReviewTurns } from "./review-turns.js";
import {
  answerReviewCard, answerReviewCardConfig, getReviewerState, getReviewerStateConfig, showReviewAnswer, showReviewAnswerConfig,
  startDeckReview, startDeckReviewConfig,
} from "./reviewer-tools.js";

export function registerReviewerTools(server: McpServer): void {
  const turns = new ReviewTurns();
  server.registerTool("start-deck-review", startDeckReviewConfig, withToolErrorHandling((input) => startDeckReview(turns, input)));
  server.registerTool("get-reviewer-state", getReviewerStateConfig, withToolErrorHandling(() => getReviewerState(turns)));
  server.registerTool("show-review-answer", showReviewAnswerConfig, withToolErrorHandling((input) => showReviewAnswer(turns, input)));
  server.registerTool("answer-review-card", answerReviewCardConfig, withToolErrorHandling((input) => answerReviewCard(turns, input)));
}
