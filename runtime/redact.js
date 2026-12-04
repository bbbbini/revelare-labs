"use strict";

// Masks private identifiers in automatic research results before they are
// stored (task result/display, artifact, transcript). Only per-class counts
// may be stored; matched text, the coordination ID list and their hashes are
// never written anywhere.
//
// Masked: GHSA IDs, private report ULIDs (th_…), CVEH finding IDs, advisory /
// report URLs, exact coordination IDs from the verified CVEH status buffer,
// and quotes (40+ chars) of the current `cveh next` text. Public CVE numbers,
// repository names, hypothesis IDs, paths and versions are kept.

const PRIVATE_TOKEN = "[비공개 식별자]";
const LINK_TOKEN = "[비공개 링크]";
const NEXT_TOKEN = "[CVEH next 인용 생략]";
const MIN_QUOTE_CHARS = 40;
const MAX_CONTEXT_IDS = 64;

const REDACTION_CLASSES = Object.freeze([
  "next_quote",
  "advisory_url",
  "coordination_exact",
  "ghsa",
  "report_ulid",
  "finding_id",
]);

const URL_TAIL = "[^\\s)\\]>\"'`]+";
const PATTERNS = [
  [
    "advisory_url",
    new RegExp(
      `(?:https?:\\/\\/)?(?:www\\.)?(?:github\\.com\\/${URL_TAIL}\\/security\\/advisories\\/${URL_TAIL}` +
        `|hackerone\\.com\\/reports\\/\\d+` +
        `|bugcrowd\\.com\\/[^\\s)\\]>"'\`]*submissions?\\/${URL_TAIL})`,
      "gi",
    ),
    LINK_TOKEN,
  ],
  ["ghsa", /\bGHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}\b/gi, PRIVATE_TOKEN],
  ["report_ulid", /\bth_[0-9A-HJKMNP-TV-Z]{26}\b/gi, PRIVATE_TOKEN],
  // Uppercase CVEH- prefix only (ordinary terms such as cveh-cli are kept);
  // the suffix keeps the prior case-insensitive character coverage.
  ["finding_id", /\bCVEH-[A-Za-z0-9][A-Za-z0-9-]{2,120}\b/g, PRIVATE_TOKEN],
];

const emptyCounts = () =>
  Object.fromEntries(REDACTION_CLASSES.map((name) => [name, 0]));

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const replaceCounting = (text, pattern, token) => {
  let count = 0;
  const replaced = text.replace(pattern, () => {
    count += 1;
    return token;
  });
  return { text: replaced, count };
};

// Minimal runs of consecutive next-text words that reach 40 chars. Any
// quote of 40+ chars that starts at a word boundary contains one of them.
const nextQuoteWindows = (nextText) => {
  const words = typeof nextText === "string" ? nextText.trim().split(/\s+/).filter(Boolean) : [];
  const windows = new Set();
  for (let start = 0; start < words.length; start += 1) {
    let window = "";
    for (let end = start; end < words.length; end += 1) {
      window = window ? `${window} ${words[end]}` : words[end];
      if (window.length >= MIN_QUOTE_CHARS) {
        windows.add(window);
        break;
      }
    }
  }
  return [...windows];
};

// Replaces every merged range covered by a next-text window with one token.
const redactNextQuotes = (text, nextText) => {
  const ranges = [];
  for (const window of nextQuoteWindows(nextText)) {
    let index = text.indexOf(window);
    while (index !== -1) {
      ranges.push([index, index + window.length]);
      index = text.indexOf(window, index + 1);
    }
  }
  if (ranges.length === 0) return { text, count: 0 };
  ranges.sort((left, right) => left[0] - right[0]);
  const merged = [];
  for (const [start, end] of ranges) {
    const last = merged.at(-1);
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let output = "";
  let cursor = 0;
  for (const [start, end] of merged) {
    output += `${text.slice(cursor, start)}${NEXT_TOKEN}`;
    cursor = end;
  }
  return { text: `${output}${text.slice(cursor)}`, count: merged.length };
};

const coordinationList = (ids) => {
  if (!ids || typeof ids[Symbol.iterator] !== "function") return [];
  const list = [];
  for (const id of ids) {
    if (typeof id === "string" && id.trim().length >= 4) list.push(id.trim());
    if (list.length >= MAX_CONTEXT_IDS) break;
  }
  return list.sort((left, right) => right.length - left.length);
};

// Returns { text, counts }. Idempotent: replacement tokens never match.
const redactResult = (value, { nextText, coordinationIds } = {}) => {
  let text = String(value ?? "");
  const counts = emptyCounts();

  const quotes = redactNextQuotes(text, nextText);
  text = quotes.text;
  counts.next_quote += quotes.count;
  const [urlPattern] = PATTERNS;
  const urls = replaceCounting(text, urlPattern[1], urlPattern[2]);
  text = urls.text;
  counts.advisory_url += urls.count;
  for (const id of coordinationList(coordinationIds)) {
    const result = replaceCounting(text, new RegExp(escapeRegExp(id), "g"), PRIVATE_TOKEN);
    text = result.text;
    counts.coordination_exact += result.count;
  }
  for (const [name, pattern, token] of PATTERNS.slice(1)) {
    const result = replaceCounting(text, pattern, token);
    text = result.text;
    counts[name] += result.count;
  }
  return { text, counts };
};

const addCounts = (...items) => {
  const total = emptyCounts();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    for (const name of REDACTION_CLASSES) {
      const value = Number(item[name]);
      if (Number.isInteger(value) && value > 0) total[name] += value;
    }
  }
  return total;
};

module.exports = {
  LINK_TOKEN,
  NEXT_TOKEN,
  PRIVATE_TOKEN,
  REDACTION_CLASSES,
  addCounts,
  emptyCounts,
  redactResult,
};
