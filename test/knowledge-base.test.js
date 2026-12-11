import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanKnowledgeDocument, retrieveKnowledge } from "../knowledge-base.js";

test("knowledge documents validate and retrieve relevant chunks with source names", () => {
  const cleaned = cleanKnowledgeDocument({
    name: "support.md",
    content: "Account support\n\nCustomers can reset a password from the account settings page."
  });
  assert.equal(cleaned.error, undefined);
  const results = retrieveKnowledge([cleaned.document], "How can customers reset their password?");
  assert.equal(results.length, 1);
  assert.equal(results[0].source, "support.md");
  assert.match(results[0].content, /account settings/);
  assert.deepEqual(retrieveKnowledge([cleaned.document], "unrelated unicorn question"), []);
});

test("knowledge document ingestion rejects empty, binary, and oversized input", () => {
  assert.match(cleanKnowledgeDocument({ name: "empty.txt", content: " " }).error, /empty/i);
  assert.match(cleanKnowledgeDocument({ name: "binary.txt", content: "\u0000data" }).error, /binary/i);
  assert.match(cleanKnowledgeDocument({ name: "large.txt", content: "x".repeat(200001) }).error, /200,000/);
});
