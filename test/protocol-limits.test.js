import assert from "node:assert/strict";
import test from "node:test";
import {
  boundedFinalMessage,
  MAX_FINAL_MESSAGE_CHARS,
  MAX_STATUS_CHARS,
} from "../src/protocol-limits.js";
import { messageFromObject } from "../src/provider-runtime-utils.js";

test("final agent messages are not restricted to progress status length", () => {
  const message = "word ".repeat(100).trim();
  assert.ok(message.length > MAX_STATUS_CHARS);
  assert.equal(messageFromObject({ message }), message);
});

test("oversized final messages end cleanly at a word boundary", () => {
  const message = `${"complete ".repeat(600)}tail`;
  const bounded = boundedFinalMessage(message);
  assert.ok([...bounded].length <= MAX_FINAL_MESSAGE_CHARS);
  assert.match(bounded, /complete…$/u);
  assert.equal(bounded.includes("tail"), false);
});

test("final message bounds count Unicode characters without splitting them", () => {
  const message = "😀".repeat(MAX_FINAL_MESSAGE_CHARS + 10);
  const bounded = boundedFinalMessage(message);
  assert.equal([...bounded].length, MAX_FINAL_MESSAGE_CHARS);
  assert.match(bounded, /😀…$/u);
});
