import type { ModelReviewState, ResearchEvidenceSummary } from "./evidence";

const MODEL_REVIEW_LABEL: Record<ModelReviewState, string> = {
  "cross-model": "교차 검토 완료 표기",
  "single-model": "단일 모델 결과",
  unstated: "검증 방식 표기 없음",
};

export function ResearchEvidence({ summary }: { summary: ResearchEvidenceSummary }) {
  const { verdicts, hasVerdictLabels, candidateCount } = summary;
  return (
    <section className="research-evidence" aria-label="근거 요약">
      <dl className="research-evidence-grid">
        <div>
          <dt>판정</dt>
          <dd>
            {hasVerdictLabels
              ? `확인 ${verdicts.확인} · 추정 ${verdicts.추정} · 미확인 ${verdicts.미확인}`
              : "표기 없음"}
          </dd>
        </div>
        <div>
          <dt>우회 후보</dt>
          <dd>{candidateCount === null ? "명시 없음" : `${candidateCount}건`}</dd>
        </div>
        <div>
          <dt>file:line 근거</dt>
          <dd>{summary.fileLineRefs}건</dd>
        </div>
        <div>
          <dt>모델 검증</dt>
          <dd>{MODEL_REVIEW_LABEL[summary.modelReview]}</dd>
        </div>
        <div>
          <dt>승인 상태</dt>
          <dd>{summary.approvalRequired ? "사람 승인 필요" : "승인 표기 없음"}</dd>
        </div>
      </dl>
      {candidateCount === 0 ? (
        <p className="research-evidence-disclaimer">
          현재 검토 범위 기준이며 안전 확정이 아닙니다.
        </p>
      ) : null}
      <p className="research-evidence-title">근거 흐름</p>
      <ol className="research-evidence-chain" aria-label="근거 흐름 단계">
        {summary.chain.map((step) => (
          <li key={step.id} data-mentioned={step.mentioned}>
            <span>{step.label}</span>
            <small>{step.mentioned ? "보고서 언급" : "보고서 미언급"}</small>
          </li>
        ))}
      </ol>
    </section>
  );
}
