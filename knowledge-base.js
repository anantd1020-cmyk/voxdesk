import { randomUUID } from "node:crypto";

const MAX_DOCUMENT_CHARACTERS = 200000;
const MAX_CHUNK_CHARACTERS = 900;
const CHUNK_OVERLAP_CHARACTERS = 120;
const STOP_WORDS = new Set([
  "about", "after", "again", "also", "and", "are", "because", "been", "before", "being",
  "between", "but", "can", "could", "does", "for", "from", "have", "into", "its", "more",
  "most", "not", "our", "please", "should", "than", "that", "the", "their", "them", "then",
  "there", "these", "they", "this", "those", "through", "under", "was", "were", "what",
  "when", "where", "which", "who", "will", "with", "would", "you", "your"
]);

export function cleanKnowledgeDocument(input) {
  const name = String(input?.name || "").trim();
  const content = String(input?.content || "").replace(/\r\n?/g, "\n").trim();
  if (!name || name.length > 180 || /[\u0000-\u001f\u007f]/.test(name)) {
    return { error: "Document name must be 1–180 characters and contain no control characters." };
  }
  if (!/\.(txt|md|csv|json)$/i.test(name)) {
    return { error: "Upload a plain-text, Markdown, CSV, or JSON document." };
  }
  if (!content) return { error: "The document is empty." };
  if (content.length > MAX_DOCUMENT_CHARACTERS) {
    return { error: "Documents must contain 200,000 characters or fewer." };
  }
  if (content.includes("\u0000")) return { error: "The document contains invalid binary data." };
  return {
    document: {
      id: randomUUID(),
      name,
      content,
      createdAt: new Date().toISOString()
    }
  };
}

function tokens(value) {
  return String(value || "")
    .toLocaleLowerCase()
    .match(/[\p{L}\p{N}]{2,}/gu) || [];
}

function documentChunks(document) {
  const chunks = [];
  let start = 0;
  while (start < document.content.length) {
    let end = Math.min(start + MAX_CHUNK_CHARACTERS, document.content.length);
    if (end < document.content.length) {
      const paragraphBoundary = document.content.lastIndexOf("\n", end);
      if (paragraphBoundary > start + MAX_CHUNK_CHARACTERS / 2) end = paragraphBoundary;
    }
    const text = document.content.slice(start, end).trim();
    if (text) chunks.push({ source: document.name, content: text });
    if (end >= document.content.length) break;
    start = Math.max(start + 1, end - CHUNK_OVERLAP_CHARACTERS);
  }
  return chunks;
}

export function retrieveKnowledge(documents, query, limit = 4) {
  const queryTerms = new Set(tokens(query).filter((term) => !STOP_WORDS.has(term)));
  if (!queryTerms.size || !Array.isArray(documents)) return [];
  return documents
    .flatMap(documentChunks)
    .map((chunk) => {
      const chunkTokens = tokens(chunk.content);
      const frequencies = new Map();
      for (const token of chunkTokens) frequencies.set(token, (frequencies.get(token) || 0) + 1);
      const score = [...queryTerms].reduce((total, term) => {
        const frequency = frequencies.get(term) || 0;
        return total + Math.min(frequency, 3) / Math.max(1, Math.log2(chunkTokens.length + 2));
      }, 0);
      return { ...chunk, score };
    })
    .filter((chunk) => chunk.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, Math.max(1, Math.min(Number(limit) || 4, 8)))
    .map(({ score, ...chunk }) => chunk);
}
