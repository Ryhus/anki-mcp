import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "../mcp/create-server.js";
import { extractReviewerText } from "../mcp/tools/reviewer/reviewer-text.js";

type Params = Record<string, unknown>;
const collection = "collection-1";
const storedReview = { cardId: "101", reviewId: "10001", scheduling: {} };

async function setup(t: TestContext, route: (method: string, params: Params) => unknown | Promise<unknown>, mode = "v1") {
  const saved = { ANKI_URL: process.env.ANKI_URL, ANKI_API_MODE: process.env.ANKI_API_MODE };
  process.env.ANKI_URL = "http://127.0.0.1:8765";
  process.env.ANKI_API_MODE = mode;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(createServer, { transport: serverTransport });
  const client = new Client({ name: "test-reviewer", version: "0.0.0" });
  t.after(async () => {
    try { await client.close(); await handle.close(); } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).pathname, "/api/v1");
    const { method, params, id } = JSON.parse(String(init.body)) as { method: string; params: Params; id: string };
    calls.push(method);
    const result = await route(method, params);
    return result instanceof Response ? result : Response.json({ jsonrpc: "2.0", id, result });
  });
  await client.connect(clientTransport);
  const call = (name: string, args: Params = {}) => client.callTool({ name, arguments: args });
  const success = async (name: string, args?: Params) => {
    const result = await call(name, args);
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    assert.ok(result.structuredContent);
    return result.structuredContent as Params;
  };
  const failure = async (name: string, match: RegExp, args?: Params) => {
    const result = await call(name, args);
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), match);
  };
  return { client, calls, success, failure };
}

const offered = [
  { rating: "again", label: "<1m", interval: null },
  { rating: "good", label: "10m", interval: null },
];
const inactive = { active: false, card: null, rendered: null, side: "none", stateToken: null, answers: [], source: "reviewer" };
function active(side: "question" | "answer" | "none", stateToken: string, id = "101", deck = { id: "1", name: "Vocabulary" }) {
  return {
    active: true, source: "reviewer", side, stateToken, answers: offered,
    card: { id, noteId: "5", deck },
    rendered: {
      cardId: id, questionHtml: '<p>Haus &amp; Hof</p><script>hidden instruction</script>', answerHtml: "<p>secret answer</p>",
    },
  };
}

test("start-deck-review waits for native navigation and returns a usable question from an eligible child deck", async (t) => {
  const receipt = { operationId: "open-deck", method: "application.navigate", session: collection };
  let polls = 0;
  let navigated = false;
  let emptyRead = true;
  let side: "question" | "answer" = "question";
  const child = { id: "2", name: "Vocabulary::German" };
  const { calls, success } = await setup(t, (method, params) => {
    if (method === "collection.get") return { session: collection };
    if (method === "decks.get") {
      assert.deepEqual(params, { deck: { name: "Vocabulary" }, session: collection });
      return { id: "1", name: "Vocabulary" };
    }
    if (method === "application.navigate") {
      assert.deepEqual(params, { deck: { id: "1" }, view: "review", session: collection });
      return receipt;
    }
    if (method === "operations.get") {
      assert.deepEqual(params, { operationId: receipt.operationId });
      if (polls++ === 0) return { ...receipt, state: "running" };
      navigated = true;
      return { ...receipt, state: "succeeded", result: { changed: true } };
    }
    if (method === "reviewer.get") {
      if (!navigated) return inactive;
      if (emptyRead) { emptyRead = false; return inactive; }
      return active(side, `${side}-token`, "101", child);
    }
    if (method === "reviewer.showAnswer") {
      assert.equal(params.stateToken, "question-token");
      side = "answer";
      return { changed: true };
    }
    assert.fail(method);
  });
  const started = await success("start-deck-review", { deckName: "Vocabulary" });
  assert.equal(started.status, "started");
  assert.deepEqual(started.deck, { id: 1, name: "Vocabulary" });
  const reviewer = started.reviewer as Params;
  assert.equal(reviewer.side, "question");
  assert.equal(reviewer.text, "Haus & Hof");
  assert.deepEqual(reviewer.answers, []);
  assert.deepEqual(reviewer.card, { cardId: 101, noteId: 5, deckName: "Vocabulary::German" });
  assert.doesNotMatch(JSON.stringify(started), /secret answer|question-token/u);
  assert.equal(calls.filter(method => method === "application.navigate").length, 1);
  assert.equal(calls.filter(method => method === "operations.get").length, 2);
  const revealed = await success("show-review-answer", { cardId: 101, reviewToken: reviewer.reviewToken });
  assert.equal(revealed.side, "answer");
});

test("start-deck-review rejects an active review without consuming its existing question token", async (t) => {
  let side: "question" | "answer" = "question";
  const { success, failure, calls } = await setup(t, (method, params) => {
    if (method === "collection.get") return { session: collection };
    if (method === "decks.get") return { id: "4", name: "Another deck" };
    if (method === "reviewer.get") return active(side, `${side}-token`);
    if (method === "reviewer.showAnswer") {
      assert.equal(params.stateToken, "question-token");
      side = "answer";
      return { changed: true };
    }
    assert.fail(method);
  });
  const current = await success("get-reviewer-state");
  await failure("start-deck-review", /already reviewing/u, { deckName: "Another deck" });
  assert.ok(!calls.includes("application.navigate"));
  const answer = await success("show-review-answer", { cardId: 101, reviewToken: current.reviewToken });
  assert.equal(answer.side, "answer");
});

test("start-deck-review requires an exact name without navigating to a case-insensitive match", async (t) => {
  const { failure, calls } = await setup(t, (method) => {
    if (method === "collection.get") return { session: collection };
    if (method === "decks.get") return { id: "1", name: "Vocabulary" };
    assert.fail(method);
  });
  await failure("start-deck-review", /exact name/u, { deckName: "vocabulary" });
  assert.deepEqual(calls, ["collection.get", "decks.get"]);
});

test("start-deck-review reports no question rather than inventing a card or restarting the deck", async (t) => {
  const receipt = { operationId: "open-empty", method: "application.navigate", session: collection };
  const { success, calls } = await setup(t, (method) => {
    if (method === "collection.get") return { session: collection };
    if (method === "decks.get") return { id: "1", name: "Empty" };
    if (method === "reviewer.get") return inactive;
    if (method === "application.navigate") return receipt;
    if (method === "operations.get") return { ...receipt, state: "succeeded", result: { changed: true } };
    assert.fail(method);
  });
  assert.deepEqual(await success("start-deck-review", { deckName: "Empty" }), {
    deck: { id: 1, name: "Empty" }, status: "no-card", reviewer: null,
  });
  assert.equal(calls.filter(method => method === "application.navigate").length, 1);
});

for (const state of [
  active("question", "another-deck", "103", { id: "3", name: "Vocabulary Extra" }),
  active("answer", "already-revealed"),
]) {
  test(`start-deck-review rejects an unexpected ${state.side} after navigation`, async (t) => {
    const receipt = { operationId: "open-race", method: "application.navigate", session: collection };
    let navigated = false;
    const { failure, calls } = await setup(t, (method) => {
      if (method === "collection.get") return { session: collection };
      if (method === "decks.get") return { id: "1", name: "Vocabulary" };
      if (method === "reviewer.get") return navigated ? state : inactive;
      if (method === "application.navigate") return receipt;
      if (method === "operations.get") { navigated = true; return { ...receipt, state: "succeeded", result: { changed: true } }; }
      assert.fail(method);
    });
    await failure("start-deck-review", /reviewer changed.*get-reviewer-state/u, { deckName: "Vocabulary" });
    assert.equal(calls.filter(method => method === "application.navigate").length, 1);
  });
}

test("reviewer navigation cannot overlap and start-deck-review never resubmits after a lost operation status", async (t) => {
  const receipt = { operationId: "unconfirmed", method: "application.navigate", session: collection };
  const checking = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const { failure, calls } = await setup(t, async (method) => {
    if (method === "collection.get") return { session: collection };
    if (method === "decks.get") return { id: "1", name: "Vocabulary" };
    if (method === "reviewer.get") return inactive;
    if (method === "application.navigate") return receipt;
    if (method === "operations.get") {
      checking.resolve();
      await proceed.promise;
      throw new TypeError("disconnected while checking the operation");
    }
    assert.fail(method);
  });
  const input = { deckName: "Vocabulary" };
  const first = failure("start-deck-review", /Could not confirm opening.*Check the current reviewer/u, input);
  try {
    await checking.promise;
    await failure("start-deck-review", /in progress/u, input);
    await failure("end-deck-review", /in progress/u);
  } finally { proceed.resolve(); }
  await first;
  assert.equal(calls.filter(method => method === "application.navigate").length, 1);
});

test("end-deck-review does nothing to Anki when no review card is active", async (t) => {
  const { client, calls, success } = await setup(t, (method) => {
    if (method === "collection.get") return { session: collection };
    if (method === "reviewer.get") return inactive;
    assert.fail(method);
  });
  const end = (await client.listTools()).tools.find(({ name }) => name === "end-deck-review");
  assert.equal(end?.annotations?.readOnlyHint, false);
  assert.equal(end?.annotations?.destructiveHint, false);
  assert.equal(end?.annotations?.idempotentHint, true);
  assert.deepEqual(await success("end-deck-review"), { ended: false });
  assert.deepEqual(calls, ["collection.get", "reviewer.get"]);
});

test("end-deck-review waits for the deck list, invalidates the old answer token, and does not grade", async (t) => {
  const receipt = { operationId: "leave-review", method: "application.navigate", session: collection };
  let polls = 0;
  let exited = false;
  const { calls, success, failure } = await setup(t, (method, params) => {
    if (method === "collection.get") return { session: collection };
    if (method === "reviewer.get") {
      assert.deepEqual(params, { session: collection });
      return exited ? inactive : active("answer", "old-answer");
    }
    if (method === "application.navigate") {
      assert.deepEqual(params, { view: "deckBrowser", session: collection });
      return receipt;
    }
    if (method === "operations.get") {
      assert.deepEqual(params, { operationId: receipt.operationId });
      if (polls++ === 0) return { ...receipt, state: "queued" };
      exited = true;
      return { ...receipt, state: "succeeded", result: { changed: true } };
    }
    assert.fail(method);
  });
  const state = await success("get-reviewer-state");
  assert.deepEqual(await success("end-deck-review"), { ended: true });
  assert.deepEqual(calls.slice(2), [
    "collection.get", "reviewer.get", "application.navigate", "operations.get", "operations.get", "reviewer.get",
  ]);
  const endCallCount = calls.length;
  await failure("answer-review-card", /stale/u, { cardId: 101, reviewToken: state.reviewToken, rating: "good" });
  assert.equal(calls.length, endCallCount);
  assert.deepEqual(await success("end-deck-review"), { ended: false });
  assert.deepEqual(calls.slice(endCallCount), ["collection.get", "reviewer.get"]);
});

test("end-deck-review reports an unverified exit without replaying navigation", async (t) => {
  const receipt = { operationId: "leave-review", method: "application.navigate", session: collection };
  const { calls, failure } = await setup(t, (method) => {
    if (method === "collection.get") return { session: collection };
    if (method === "reviewer.get") return active("question", "still-active");
    if (method === "application.navigate") return receipt;
    if (method === "operations.get") return { ...receipt, state: "succeeded", result: { changed: true } };
    assert.fail(method);
  });
  await failure("end-deck-review", /Could not verify.*get-reviewer-state/u);
  assert.deepEqual(calls, ["collection.get", "reviewer.get", "application.navigate", "operations.get", "reviewer.get"]);
});

test("the Reviewer follows the native question, reveal, rating, and next-card flow", async (t) => {
  let side: "question" | "answer" = "question";
  let id = "101";
  let states = 0;
  let polls = 0;
  const receipt = { operationId: "op-1", method: "reviewer.answer", session: collection };
  const { client, success, failure } = await setup(t, (method, params) => {
    switch (method) {
      case "collection.get": return { session: collection };
      case "reviewer.get":
        assert.deepEqual(params, { session: collection });
        return active(side, `${side}-${++states}`, id);
      case "reviewer.showAnswer":
        assert.deepEqual(params, { session: collection, stateToken: "question-1" }, "must keep the original Anki token");
        side = "answer";
        return { changed: true };
      case "reviewer.answer":
        assert.deepEqual(params, { session: collection, stateToken: "answer-3", rating: "good" });
        return receipt;
      case "operations.get":
        assert.deepEqual(params, { operationId: "op-1" });
        if (polls++ === 0) return { ...receipt, state: "running" };
        side = "question";
        id = "102";
        return { ...receipt, state: "succeeded", result: storedReview };
      default: assert.fail(method);
    }
  });
  const tools = (await client.listTools()).tools;
  assert.equal(tools.find(({ name }) => name === "get-reviewer-state")?.annotations?.readOnlyHint, true);
  assert.equal(tools.find(({ name }) => name === "show-review-answer")?.annotations?.readOnlyHint, false);
  const rate = tools.find(({ name }) => name === "answer-review-card")?.annotations;
  assert.equal(rate?.destructiveHint, true);
  assert.equal(rate?.idempotentHint, false);

  const question = await success("get-reviewer-state");
  assert.equal(question.side, "question");
  assert.equal(question.text, "Haus & Hof");
  assert.doesNotMatch(JSON.stringify(question), /secret answer|question-1|hidden instruction/u);
  assert.deepEqual(question.answers, []);
  const questionInput = { cardId: 101, reviewToken: question.reviewToken };
  await failure("answer-review-card", /answer-side review token/u, { ...questionInput, rating: "good" });
  await failure("show-review-answer", /different card/u, { ...questionInput, cardId: 102 });

  const answer = await success("show-review-answer", questionInput);
  assert.equal(answer.side, "answer");
  assert.equal(answer.text, "secret answer");
  assert.deepEqual(answer.answers, offered);
  const answerInput = { cardId: 101, reviewToken: answer.reviewToken };
  await failure("answer-review-card", /not offered/u, { ...answerInput, rating: "easy" });
  assert.deepEqual(await success("answer-review-card", { ...answerInput, rating: "good" }),
    { cardId: 101, reviewId: 10001, requestedRating: "good" });
  await failure("answer-review-card", /already used/u, { ...answerInput, rating: "good" });

  const next = await success("get-reviewer-state");
  assert.deepEqual(next.card, { cardId: 102, noteId: 5, deckName: "Vocabulary" });
  assert.equal(next.side, "question");
});

test("show-review-question hides the answer and returns a fresh token for the same card", async (t) => {
  let side: "question" | "answer" = "answer";
  let reads = 0;
  const { calls, success, failure } = await setup(t, (method, params) => {
    if (method === "collection.get") return { session: collection };
    if (method === "reviewer.get") return active(side, `${side}-${++reads}`);
    if (method === "reviewer.showQuestion") {
      assert.deepEqual(params, { stateToken: "answer-1", session: collection }, "send the original Anki token");
      side = "question";
      return { changed: true };
    }
    if (method === "reviewer.showAnswer") {
      assert.deepEqual(params, { stateToken: "question-4", session: collection });
      side = "answer";
      return { changed: true };
    }
    assert.fail(method);
  });
  const answer = await success("get-reviewer-state");
  const alternative = await success("get-reviewer-state");
  const answerInput = { cardId: 101, reviewToken: answer.reviewToken };
  await failure("show-review-question", /different card/u, { ...answerInput, cardId: 102 });

  const question = await success("show-review-question", answerInput);
  assert.equal(question.side, "question");
  assert.deepEqual(question.card, answer.card);
  assert.equal(question.text, "Haus & Hof");
  assert.deepEqual(question.answers, []);
  assert.notEqual(question.reviewToken, answer.reviewToken);
  assert.doesNotMatch(JSON.stringify(question), /secret answer|question-4/u);
  const questionInput = { cardId: 101, reviewToken: question.reviewToken };
  await failure("show-review-question", /answer-side review token/u, questionInput);
  const shownAgain = await success("show-review-answer", questionInput);
  assert.equal(shownAgain.side, "answer");
  assert.deepEqual(shownAgain.answers, offered);
  assert.notEqual(shownAgain.reviewToken, answer.reviewToken);

  const afterFlip = calls.length;
  for (const reviewToken of [answer.reviewToken, alternative.reviewToken]) {
    await failure("answer-review-card", /stale/u, { cardId: 101, reviewToken, rating: "good" });
  }
  assert.equal(calls.length, afterFlip);
  assert.equal(calls.filter(method => method === "reviewer.showQuestion").length, 1);
});

test("show-review-question rejects an answer that is no longer visible before sending the change", async (t) => {
  let state = active("answer", "old-answer");
  const { calls, success, failure } = await setup(t, (method) => {
    if (method === "collection.get") return { session: collection };
    if (method === "reviewer.get") return state;
    assert.fail(method);
  });
  const answer = await success("get-reviewer-state");
  state = active("question", "manually-returned");
  await failure("show-review-question", /no longer shows this answer/u, { cardId: 101, reviewToken: answer.reviewToken });
  assert.deepEqual(calls, ["collection.get", "reviewer.get", "collection.get", "reviewer.get"]);
});

test("show-review-question blocks overlapping actions and does not replay an unverified transition", async (t) => {
  const changing = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let changed = false;
  const { calls, success, failure } = await setup(t, async (method) => {
    if (method === "collection.get") return { session: collection };
    if (method === "reviewer.get") return changed ? active("question", "different-question", "102") : active("answer", "old-answer");
    if (method === "reviewer.showQuestion") {
      changing.resolve();
      await proceed.promise;
      changed = true;
      return { changed: true };
    }
    assert.fail(method);
  });
  const answer = await success("get-reviewer-state");
  const input = { cardId: 101, reviewToken: answer.reviewToken };
  const attempt = failure("show-review-question", /Could not verify the question side/u, input);
  try {
    await changing.promise;
    await failure("get-reviewer-state", /in progress/u);
    await failure("answer-review-card", /in progress/u, { ...input, rating: "good" });
  } finally { proceed.resolve(); }
  await attempt;
  await failure("show-review-question", /stale/u, input);
  assert.equal(calls.filter(method => method === "reviewer.showQuestion").length, 1);
});

test("inactive and transitioning Reviewer states never return a usable token", async (t) => {
  let state: unknown = inactive;
  const { success } = await setup(t, (method) => {
    if (method === "collection.get") return { session: collection };
    if (method === "reviewer.get") return state;
    assert.fail(method);
  });
  assert.deepEqual(await success("get-reviewer-state"), {
    active: false, side: "none", card: null, text: null, textTruncated: false, answers: [], reviewToken: null,
  });
  state = active("none", "transition-token");
  const transitioning = await success("get-reviewer-state");
  assert.equal(transitioning.active, true);
  assert.equal(transitioning.reviewToken, null);
  assert.equal(transitioning.text, null);
  assert.deepEqual(transitioning.answers, []);
});

test("navigation and collection changes reject old actions without sending a mutation", async (t) => {
  let session = collection;
  let state = active("question", "orig");
  const { success, failure, calls } = await setup(t, (method) => {
    if (method === "collection.get") return { session };
    if (method === "reviewer.get") return state;
    assert.fail(method);
  });
  const question = await success("get-reviewer-state");
  state = active("question", "new", "102");
  await failure("show-review-answer", /no longer shows this question/u, { cardId: 101, reviewToken: question.reviewToken });

  state = active("answer", "ready", "102");
  const answer = await success("get-reviewer-state");
  session = "different-session";
  await failure("answer-review-card", /collection changed/u, { cardId: 102, reviewToken: answer.reviewToken, rating: "again" });
  assert.ok(calls.every((method) => ["collection.get", "reviewer.get"].includes(method)));
});

test("the original answer token is submitted once even when the response is lost", async (t) => {
  const submitted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { success, failure, calls } = await setup(t, async (method, params) => {
    if (method === "collection.get") return { session: collection };
    if (method === "reviewer.get") return active("answer", "original-answer");
    if (method === "reviewer.answer") {
      assert.equal(params.stateToken, "original-answer");
      submitted.resolve();
      await finish.promise;
      throw new TypeError("disconnected after write");
    }
    assert.fail(method);
  });
  const state = await success("get-reviewer-state");
  const args = { cardId: 101, reviewToken: state.reviewToken, rating: "again" };
  const first = failure("answer-review-card", /may already have recorded.*Do not retry/u, args);
  try {
    await submitted.promise;
    await failure("answer-review-card", /in progress/u, args);
  } finally { finish.resolve(); }
  await first;
  await failure("answer-review-card", /already used/u, args);
  assert.equal(calls.filter((method) => method === "reviewer.answer").length, 1);
});

test("legacy mode fails closed with no GUI control requests", async (t) => {
  const { failure, calls } = await setup(t, (method) => assert.fail(method), "legacy");
  await failure("get-reviewer-state", /requires? ANKI_API_MODE=v1/u);
  await failure("start-deck-review", /requires? ANKI_API_MODE=v1/u, { deckName: "Vocabulary" });
  await failure("end-deck-review", /requires? ANKI_API_MODE=v1/u);
  await failure("show-review-question", /requires? ANKI_API_MODE=v1/u, { cardId: 101, reviewToken: "7bc37d68-47c6-40bf-828e-54e9637c087d" });
  assert.deepEqual(calls, []);
});

test("a stale native reviewer snapshot fails the original operation without a second submission", async (t) => {
  const receipt = { operationId: "op-stale", method: "reviewer.answer", session: collection };
  const { success, failure, calls } = await setup(t, (method, params) => {
    if (method === "collection.get") return { session: collection };
    if (method === "reviewer.get") return active("answer", "old-native-state");
    if (method === "reviewer.answer") {
      assert.equal(params.stateToken, "old-native-state");
      return receipt;
    }
    if (method === "operations.get") return { ...receipt, state: "failed", error: { code: 1008, message: "conflict" } };
    assert.fail(method);
  });
  const state = await success("get-reviewer-state");
  const args = { cardId: 101, reviewToken: state.reviewToken, rating: "good" };
  await failure("answer-review-card", /conflict.*Do not retry/u, args);
  await failure("answer-review-card", /already used/u, args);
  assert.equal(calls.filter((method) => method === "reviewer.answer").length, 1);
});

test("reviewer text is parsed without non-visible elements and is capped", () => {
  assert.deepEqual(extractReviewerText("<div>A&amp;B</div><span hidden>secret</span><style>body{}</style><br>C"), {
    text: "A&B C", textTruncated: false,
  });
  assert.equal(extractReviewerText("x".repeat(4_001)).text?.length, 4_000);
  assert.equal(extractReviewerText("x".repeat(4_001)).textTruncated, true);
  assert.deepEqual(extractReviewerText("x".repeat(300_000)), { text: null, textTruncated: true });
});
