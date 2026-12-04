import type { OfficeAgent } from "@/features/retro-office/core/types";
import type { ResearchQueueSnapshot } from "./ResearchWorkspaceNavigation";
import {
  RESEARCH_QUEUE_POLICY,
  type ResearchAutomationState,
  type ResearchWork,
} from "./work";

export const PREVIEW_AGENT_ID = "preview-researcher-1";
const PREVIEW_TIMESTAMP = Date.UTC(2026, 11, 4, 9, 0);

export const PREVIEW_AGENTS: OfficeAgent[] = [
  {
    id: PREVIEW_AGENT_ID,
    name: "통합 연구원",
    subtitle: "미리보기 데이터",
    status: "idle",
    color: "#79a66f",
    item: "notebook",
  },
];

export const PREVIEW_AUTOMATION: ResearchAutomationState = {
  enabled: false,
  status: "paused",
  intervalMinutes: 60,
  maxRunsPerDay: 4,
  runCountToday: 0,
  nextRunAt: null,
  lastCompletedAt: null,
  lastErrorCode: null,
  consecutiveFailures: 0,
  maxConsecutiveFailures: 3,
};

export const PREVIEW_QUEUE: ResearchQueueSnapshot = {
  running: 0,
  waiting: 0,
  maxWaiting: RESEARCH_QUEUE_POLICY.maxWaiting,
  concurrency: RESEARCH_QUEUE_POLICY.concurrency,
};

const PREVIEW_TASK_TITLES = [
  "G2-T1 입력 검증 항목 정리",
  "G2-T2 권한 경계 점검",
  "G2-T3 세션 만료 정책 검토",
  "G2-T4 교차검토와 사람 승인",
  "G2-T5 외부 API 응답 형식 분석",
  "G2-T6 오류 메시지 노출 검토",
  "G2-T7 설정 기본값 검토",
  "G2-T8 격리 실행 경계 문서화",
  "G2-T9 재현 절차 정리",
  "G2-T10 의존성 목록 점검",
  "G2-T11 로그 마스킹 규칙 검토",
  "G2-T12 우회 후보 재확인 (0건, 안전 확정 아님)",
  "G2-T13 테스트 케이스 설계",
  "G2-T14 권한 상승 가능성 조사",
  "G2-T15 결과 근거 연결",
  "G2-T16 보고서 초안 구성",
  "G2-T17 재검토 일정 정리",
  "G2-T18 마무리 체크리스트",
];

// Eleven tasks have answers; G2-T4 waits for cross-review and human approval.
const COMPLETED_TASK_NUMBERS = new Set([1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12]);

const toPreviewWork = (title: string, index: number): ResearchWork => {
  const number = index + 1;
  const completed = COMPLETED_TASK_NUMBERS.has(number);
  return {
    id: `preview-work-${number}`,
    agentId: PREVIEW_AGENT_ID,
    agentName: "통합 연구원",
    title,
    request: `${title} 항목을 검토해 주세요. (미리보기 데이터)`,
    result: completed
      ? `미리보기 결과 ${number}: 근거를 확인한 뒤 다음 단계로 이어갈 수 있는 상태입니다.`
      : "",
    summary: completed ? "미리보기 요약입니다. 실제 연구 결과가 아닙니다." : null,
    nextAction: number === 4 ? "교차검토·사람 승인 필요" : null,
    timestampMs: PREVIEW_TIMESTAMP - number * 3_600_000,
    status: completed ? "completed" : "unanswered",
    source: "manual",
    durable: true,
  };
};

export const PREVIEW_WORK: ResearchWork[] = PREVIEW_TASK_TITLES.map(toPreviewWork);
