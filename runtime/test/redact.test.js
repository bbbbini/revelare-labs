"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  LINK_TOKEN,
  NEXT_TOKEN,
  PRIVATE_TOKEN,
  REDACTION_CLASSES,
  addCounts,
  redactResult,
} = require("../redact");

const NEXT =
  "Continue active hunt: owner/repo — Monitor verified GHSA-aaaa-bbbb-cccc privately. For AP-HYP-003, bind immutable offline dependency, cache, Redis and image identities; then complete two clean reproductions.";

test("E1 redaction masks every private identifier class and counts it", () => {
  const input = [
    "GHSA-abcd-1234-wxyz and ghsa-zzzz-yyyy-xxxx are private.",
    "Report th_01M6B0Y0RH4HAYY239EGB6A2WW is pending.",
    "Finding CVEH-activepieces-unpublished-draft-execution stays private.",
    "Links: https://github.com/owner/repo/security/advisories/GHSA-qqqq-rrrr-ssss, hackerone.com/reports/123456, https://bugcrowd.com/org/submissions/abc-def",
    "Odd coordination id VENDOR#991-X must go.",
  ].join("\n");
  const { text, counts } = redactResult(input, { coordinationIds: new Set(["VENDOR#991-X"]) });
  for (const leaked of [
    "GHSA-abcd-1234-wxyz",
    "ghsa-zzzz-yyyy-xxxx",
    "th_01M6B0Y0RH4HAYY239EGB6A2WW",
    "CVEH-activepieces-unpublished-draft-execution",
    "security/advisories",
    "hackerone.com/reports/123456",
    "bugcrowd.com/org/submissions",
    "VENDOR#991-X",
  ]) {
    assert.ok(!text.includes(leaked), leaked);
  }
  assert.ok(text.includes(PRIVATE_TOKEN));
  assert.ok(text.includes(LINK_TOKEN));
  assert.deepEqual(counts, {
    next_quote: 0,
    advisory_url: 3,
    coordination_exact: 1,
    ghsa: 2,
    report_ulid: 1,
    finding_id: 1,
  });
});

test("E1-T2 public CVE numbers, repositories, hypothesis IDs, paths and versions are kept", () => {
  const input = "CVE-2024-12345 affects owner/repo 0.93.0; see AP-HYP-003 in research/activepieces/lab/ap-hyp-003/manifest.json and CVEH project notes.";
  const { text, counts } = redactResult(input);
  assert.equal(text, input);
  assert.deepEqual(counts, addCounts());
});

test("E1 next text quotes of 40+ characters are masked before other classes", () => {
  const quoted = `Plan: ${NEXT}\nAlso: bind immutable offline dependency, cache, Redis and image identities\nShort: owner/repo`;
  const { text, counts } = redactResult(quoted, { nextText: NEXT });
  assert.ok(!text.includes("bind immutable offline dependency"));
  assert.ok(!text.includes("GHSA-aaaa"));
  assert.ok(text.includes(NEXT_TOKEN));
  assert.ok(text.includes("Short: owner/repo"), "short fragments are kept");
  assert.equal(counts.next_quote, 2);
  assert.equal(counts.ghsa, 0, "the GHSA inside the full quote was removed with the quote");
});

test("E1-T4 redaction is idempotent and tokens never match a pattern", () => {
  const context = { nextText: NEXT, coordinationIds: ["VENDOR#991-X"] };
  const first = redactResult(`${NEXT} GHSA-abcd-1234-wxyz VENDOR#991-X CVEH-a-b-c`, context);
  const second = redactResult(first.text, context);
  assert.equal(second.text, first.text);
  assert.deepEqual(second.counts, addCounts());
  assert.deepEqual(Object.keys(first.counts), [...REDACTION_CLASSES]);
});

test("E1 addCounts sums only known non-negative integer classes", () => {
  assert.deepEqual(
    addCounts({ ghsa: 2, bogus: 9 }, { ghsa: 1, finding_id: -3, report_ulid: 1.5 }, null),
    { ...addCounts(), ghsa: 3 },
  );
});

test("E1 finding_id masks only the uppercase CVEH- prefix and keeps lowercase CVEH terms", () => {
  const real = redactResult("Real CVEH-activepieces-unpublished-draft-execution and CVEH-n8n-x1 stay private.");
  assert.equal(real.text, `Real ${PRIVATE_TOKEN} and ${PRIVATE_TOKEN} stay private.`);
  assert.equal(real.counts.finding_id, 2);

  // Contract: lowercase or mixed-case prefixes are ordinary terms, not finding IDs.
  const ordinary = "Use cveh-cli, cveh-status and cveh-activepieces-0; Cveh-mixed-prefix and cVEH-odd-prefix too.";
  const kept = redactResult(ordinary);
  assert.equal(kept.text, ordinary);
  assert.equal(kept.counts.finding_id, 0);

  // Contract: the suffix keeps the prior case-insensitive coverage (letters of
  // either case, digits, hyphens) with the same length bounds.
  const upper = redactResult("CVEH-Upper-suffix and CVEH-UPPER-123");
  assert.equal(upper.text, `${PRIVATE_TOKEN} and ${PRIVATE_TOKEN}`);
  assert.equal(upper.counts.finding_id, 2);
  assert.equal(redactResult("CVEH-ab").counts.finding_id, 0, "minimum length is unchanged");
  assert.equal(redactResult(`CVEH-a${"b".repeat(120)}`).counts.finding_id, 1, "maximum length is unchanged");
  assert.equal(redactResult(`CVEH-a${"b".repeat(121)}`).counts.finding_id, 0, "no boundary inside an over-long run");
});

test("E1 other patterns keep their case-insensitive behaviour", () => {
  const { counts } = redactResult([
    "ghsa-abcd-1234-wxyz GHSA-ABCD-1234-WXYZ",
    "TH_01M6B0Y0RH4HAYY239EGB6A2WW th_01m6b0y0rh4hayy239egb6a2ww",
    "HTTPS://GITHUB.COM/o/r/SECURITY/ADVISORIES/x HackerOne.com/reports/1",
  ].join("\n"));
  assert.equal(counts.ghsa, 2);
  assert.equal(counts.report_ulid, 2);
  assert.equal(counts.advisory_url, 2);
});
