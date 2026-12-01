import assert from "node:assert/strict";
import test from "node:test";
import { historyStart } from "./use-message-history";

const messages = Array.from({ length: 1000 }, (_, index) => ({ id: `m-${index}` }));
test("history starts with the latest hundred and tolerates empty conversations", () => {
  assert.equal(historyStart([], null), 0);
  assert.equal(historyStart(messages.slice(0, 12), null), 0);
  assert.equal(historyStart(messages, null), 900);
});
test("the earliest loaded ID is retained across new messages and trimming", () => {
  assert.equal(historyStart([...messages, { id: "new" }], "m-800"), 800);
  assert.equal(historyStart(messages.slice(500), "m-800"), 300);
  assert.equal(historyStart(messages, "no-longer-in-search"), 900);
});
