type ApprovalRisk = "low" | "medium" | "high";

const RISK_LABEL: Record<ApprovalRisk, string> = {
  low: "녹색 · 낮음",
  medium: "황색 · 주의",
  high: "적색 · 높음",
};

const APPROVAL_TYPES: { id: string; label: string; risk: ApprovalRisk; note: string }[] = [
  { id: "static-scope", label: "정적 읽기 범위 확장", risk: "low", note: "읽을 파일 범위가 늘어납니다. 승인 전에 범위 목록을 확인합니다." },
  { id: "baseline", label: "baseline 재승인", risk: "medium", note: "기준선 대상을 새로 확정합니다. 이전 판정과 비교해 승인합니다." },
  { id: "external-source", label: "외부 자료 획득", risk: "medium", note: "외부 문서나 소스를 가져옵니다. 출처와 해시를 함께 보존합니다." },
  { id: "dynamic-env", label: "동적 환경 준비", risk: "medium", note: "폐기 가능한 격리 Linux VM을 준비합니다. Mac에서 직접 실행하지 않습니다." },
  { id: "poc", label: "PoC/재현", risk: "high", note: "재현 코드를 격리 환경에서 실행합니다. 정적 근거가 있을 때만 요청합니다." },
  { id: "external-submit", label: "외부 제출·벤더 연락·공개", risk: "high", note: "외부로 정보가 나가는 단계입니다. 가장 높은 승인 단계입니다." },
];

export function ResearchApprovalGuide() {
  return (
    <section aria-label="승인 유형 안내">
      <p className="research-queue-policy">
            자동화를 켜는 것은 동적 분석 승인이 아닙니다. 각 승인 유형은 개별로 요청합니다.
            승인 요청 기록은 아직 연결되지 않았으므로 아래는 정책 안내입니다.
      </p>
      <ul className="approval-list">
        {APPROVAL_TYPES.map((type) => (
          <li key={type.id}>
            <strong>{type.label}</strong>
            <span className="approval-risk" data-risk={type.risk}>
              {RISK_LABEL[type.risk]}
            </span>
            <small>{type.note}</small>
          </li>
        ))}
      </ul>
    </section>
  );
}
