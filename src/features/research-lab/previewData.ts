import type { OfficeAgent } from "@/features/retro-office/core/types";
import type { ResearchQueueSnapshot } from "./ResearchWorkspaceNavigation";
import type { ResearchAutomationState, ResearchWork } from "./work";

// Verified state only. These values are display seeds for the UI preview; nothing here calls
// the runtime, a provider, or automation. Totals are recorded for reference: task 18, artifact 11.
export const PREVIEW_AGENT_ID = "finn";
const PREVIEW_TIMESTAMP = Date.UTC(2026, 11, 4, 9, 0);

export const PREVIEW_AGENTS: OfficeAgent[] = [
  {
    id: PREVIEW_AGENT_ID,
    name: "Finn",
    subtitle: "취약점·실습 연구원",
    status: "idle",
    color: "#79a66f",
    item: "notebook",
  },
];

export const PREVIEW_AUTOMATION: ResearchAutomationState = {
  enabled: false,
  status: "paused",
  intervalMinutes: 60,
  maxRunsPerDay: 24,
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
  maxWaiting: 4,
  concurrency: 1,
};

const PREVIEW_WORK_SEEDS = [
  {
    title: "G2-T1 directfs/Gofer/LISAFS 검토",
    result: "검토 범위 내 directfs, Gofer, LISAFS 경로를 정적 분석으로 확인했습니다.",
    summary: null,
    status: "completed",
    nextAction: null,
  },
  {
    title: "G2-T2 root/mount namespace/HostFSAccess 검토",
    result: "검토 범위 내 root, mount namespace, HostFSAccess 설정을 확인했습니다.",
    summary: null,
    status: "completed",
    nextAction: null,
  },
  {
    title: "G2-T3 설정에서 HostFS 추적",
    result:
      "설정, Gofer 인자, OCI mount/pivot_root/chroot, HostFS 경로를 추적했습니다. 검토 범위 내 우회 후보는 0건입니다.",
    summary: "우회 후보 0건은 안전 확정이나 컨테이너 탈출 불가능을 뜻하지 않습니다.",
    status: "completed",
    nextAction: null,
  },
  {
    title: "G2-T4 독립 모델 교차검토",
    result: "",
    summary: null,
    status: "unanswered",
    nextAction: "독립 모델 교차검토와 사람 승인이 필요합니다.",
  },
] as const;

const toPreviewWork = (seed: (typeof PREVIEW_WORK_SEEDS)[number], index: number): ResearchWork => {
  const number = index + 1;
  return {
    id: `preview-work-${number}`,
    agentId: PREVIEW_AGENT_ID,
    agentName: "Finn",
    title: seed.title,
    request: `${seed.title} (미리보기 데이터)`,
    result: seed.result,
    summary: seed.summary,
    nextAction: seed.nextAction,
    timestampMs: PREVIEW_TIMESTAMP - number * 3_600_000,
    status: seed.status,
    source: "manual",
    durable: true,
  };
};

export const PREVIEW_WORK: ResearchWork[] = PREVIEW_WORK_SEEDS.map(toPreviewWork);
