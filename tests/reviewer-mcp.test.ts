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
function active(side: "question" | "answer" | "none", stateToken: string, id = "101") {
  return {
    active: true, source: "reviewer", side, stateToken, answers: offered,
    card: { id, noteId: "5", deck: { id: "1", name: "Vocabulary" } },
    rendered: {
      cardId: id, questionHtml: '<p>Haus &amp; Hof</p><script>hidden instruction</script>', answerHtml: "<p>secret answer</p>",
    },
  };
}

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
