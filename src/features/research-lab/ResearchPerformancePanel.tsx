"use client";

import { Gauge } from "lucide-react";

const METRICS = [
  { label: "검증된 후보", note: "독립 검증을 통과한 후보 수" },
  { label: "재현 성공률", note: "재현 시도 대비 성공 비율" },
  { label: "근거 품질", note: "file:line 근거와 판정 표기의 완성도" },
  { label: "독립 검증 통과율", note: "다른 모델 또는 사람의 검토 통과 비율" },
  { label: "CVE 발급 수", note: "외부 발급 기록 기준" },
  { label: "false-positive 비율", note: "후보 중 기각된 비율" },
  { label: "승인 대기 시간", note: "사람 승인 요청 후 응답까지" },
  { label: "SLA 준수", note: "정해진 처리 기한 준수 여부" },
  { label: "안전 점수", note: "승인 범위 준수와 격리 규칙 준수" },
];

export function ResearchPerformancePanel({ researcherCount }: { researcherCount: number }) {
  return (
    <div className="research-shell-section">
      {researcherCount < 2 ? (
        <div className="workspace-empty">
          <Gauge size={28} />
          <h2>2명 이상 연결 시 경쟁 시작</h2>
          <p>
            현재 실제로 연결된 연구원은 {researcherCount}명입니다. 연구원이 2명 이상 연결되고
            검증 기록이 쌓이면 성과를 비교합니다.
          </p>
        </div>
      ) : (
        <p className="research-record-note">
          작업량보다 검증 품질을 먼저 봅니다. 검증 기록이 쌓이기 전까지 지표는 비어 있습니다.
        </p>
      )}
      <section aria-labelledby="performance-metrics-title">
        <h3 id="performance-metrics-title">성과 지표</h3>
        <dl className="research-performance-metrics">
          {METRICS.map((metric) => (
            <div key={metric.label}>
              <dt>{metric.label}</dt>
              <dd>데이터 없음</dd>
              <small>{metric.note}</small>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}
