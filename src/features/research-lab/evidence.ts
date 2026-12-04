export type VerdictLabel = "확인" | "추정" | "미확인";
export type ModelReviewState = "cross-model" | "single-model" | "unstated";

export type ResearchEvidenceSummary = {
  verdicts: Record<VerdictLabel, number>;
  hasVerdictLabels: boolean;
  candidateCount: number | null;
  fileLineRefs: number;
  modelReview: ModelReviewState;
  approvalRequired: boolean;
  chain: { id: string; label: string; mentioned: boolean }[];
};

const VERDICT_LINE = /^\s*(?:[-*]\s*)?(확인|추정|미확인)\s*[:：]/gm;
const CANDIDATE_COUNT = /(?:우회\s*후보|보고\s*가능한?\s*후보)[^\n\d]{0,16}(\d+)\s*건/;
const FILE_LINE_REF = /[\w./-]+\.(?:go|c|h|cc|cpp|rs|ts|tsx|js|jsx|py|sh|md|ya?ml|json):\d+/g;
const CROSS_MODEL_DONE = /교차\s*검토[^\n]{0,12}(?:완료|통과|결과)|cross[-\s]?model[^\n]{0,12}(?:완료|통과|결과)/i;
const SINGLE_MODEL = /single[-\s]?model|단일\s*모델/i;
const APPROVAL_REQUIRED = /승인\s*(?:이\s*)?필요|사람\s*승인/;

const EVIDENCE_CHAIN = [
  { id: "lifecycle", label: "lifecycle", pattern: /lifecycle|수명\s*주기/i },
  { id: "root-mount-fd", label: "root/mount FD", pattern: /mount\s*FD|root\s*FD|root\s*\/\s*mount/i },
  { id: "namespace", label: "namespace/chroot/pivot", pattern: /namespace|chroot|pivot_root/i },
  { id: "hostfs", label: "HostFSAccess", pattern: /HostFS(?:Access)?/i },
  { id: "fail-closed", label: "fail-closed guard", pattern: /fail[-\s]?closed/i },
] as const;

/**
 * Reads only what the researcher's report states explicitly. Missing markers
 * stay absent in the summary; nothing is inferred into a verdict.
 */
export function summarizeResearchEvidence(result: string): ResearchEvidenceSummary {
  const verdicts: Record<VerdictLabel, number> = { 확인: 0, 추정: 0, 미확인: 0 };
  for (const match of result.matchAll(VERDICT_LINE)) {
    verdicts[match[1] as VerdictLabel] += 1;
  }
  const candidate = result.match(CANDIDATE_COUNT);
  return {
    verdicts,
    hasVerdictLabels: verdicts.확인 + verdicts.추정 + verdicts.미확인 > 0,
    candidateCount: candidate ? Number(candidate[1]) : null,
    fileLineRefs: new Set(result.match(FILE_LINE_REF) ?? []).size,
    modelReview: CROSS_MODEL_DONE.test(result)
      ? "cross-model"
      : SINGLE_MODEL.test(result)
        ? "single-model"
        : "unstated",
    approvalRequired: APPROVAL_REQUIRED.test(result),
    chain: EVIDENCE_CHAIN.map(({ id, label, pattern }) => ({
      id,
      label,
      mentioned: pattern.test(result),
    })),
  };
}
