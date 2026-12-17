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

test("knowledge retrieval ranks the most relevant document first", () => {
  const shipping = cleanKnowledgeDocument({
    name: "shipping.md",
    content: "Customers can track deliveries and check shipping updates."
  });

  const account = cleanKnowledgeDocument({
    name: "account-help.md",
    content: "Customers can reset their password from the account settings page."
  });

  const results = retrieveKnowledge(
    [shipping.document, account.document],
    "How can customers reset their password?",
    2
  );

  assert.ok(results.length > 0);
  assert.equal(results[0].source, "account-help.md");
});

test("knowledge retrieval supports Hindi queries", () => {
  const hindi = cleanKnowledgeDocument({
    name: "hindi-help.md",
    content: "\u0917\u094d\u0930\u093e\u0939\u0915 \u0905\u092a\u0928\u0947 \u092a\u093e\u0938\u0935\u0930\u094d\u0921 \u0915\u094b \u0930\u0940\u0938\u0947\u091f \u0915\u0930 \u0938\u0915\u0924\u0947 \u0939\u0948\u0902\u0964"
  });

  const results = retrieveKnowledge(
    [hindi.document],
    "\u092a\u093e\u0938\u0935\u0930\u094d\u0921 \u0930\u0940\u0938\u0947\u091f"
  );

  assert.ok(results.length > 0);
  assert.equal(results[0].source, "hindi-help.md");
});

test("knowledge retrieval finds information in long documents", () => {
  const document = cleanKnowledgeDocument({
    name: "appointment-policy.md",
    content:
      "General company information. ".repeat(50) +
      "Customers may cancel an appointment up to 24 hours before the scheduled time."
  });

  const results = retrieveKnowledge(
    [document.document],
    "cancel appointment 24 hours"
  );

  assert.ok(results.some((item) => item.content.includes("24 hours")));
});
