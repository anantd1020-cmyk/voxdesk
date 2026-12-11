import assert from "node:assert/strict";
import { test } from "node:test";
import { isDirectlyAddressed, validateMeetUrl } from "../meet-bot.js";

test("Meet bot accepts only a Google Meet room URL", () => {
  assert.equal(validateMeetUrl("https://meet.google.com/abc-defg-hij").error, undefined);
  assert.match(validateMeetUrl("https://example.com/abc-defg-hij").error, /Google Meet link/i);
  assert.match(validateMeetUrl("http://meet.google.com/abc-defg-hij").error, /Google Meet link/i);
  assert.match(validateMeetUrl("https://meet.google.com/landing").error, /Google Meet link/i);
});

test("Meet bot only responds when addressed by the agent's name", () => {
  assert.equal(isDirectlyAddressed("Hey, Maya, what is the next step?", "Maya Coach"), true);
  assert.equal(isDirectlyAddressed("Hello assistant, can you help?", "Maya Coach"), true);
  assert.equal(isDirectlyAddressed("The assistant should wait here.", "Maya Coach"), false);
});
