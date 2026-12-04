"use client";

import { useMemo, useState } from "react";
import {
  Activity,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  ClipboardList,
  Clock3,
  Copy,
  FileText,
  Pause,
  Play,
  RotateCcw,
  Search,
} from "lucide-react";
import type { AgentState } from "@/features/agents/state/store";
import {
  mergeResearchWork,
  type ResearchAutomationState,
  type ResearchWork,
} from "./work";

const STATUS = {
  working: "작업 중",
  completed: "응답 받음",
  error: "확인 필요",
  unanswered: "응답 없음",
};

type StatusFilter = "all" | ResearchWork["status"];

export function ResearchWorkPanel({
  agents,
  durableWork,
  historyError,
  resultsOnly = false,
  connected,
  onOpen,
  onPrepare,
  automation,
  onSetAutomation,
  onRunAutomation,
}: {
  agents: AgentState[];
  durableWork: ResearchWork[] | null;
  historyError?: string | null;
  resultsOnly?: boolean;
  connected: boolean;
  onOpen: (agentId: string) => void;
  onPrepare: (agentId: string, request: string) => void;
  automation?: ResearchAutomationState | null;
  onSetAutomation?: (enabled: boolean) => Promise<void> | void;
  onRunAutomation?: () => Promise<void> | void;
}) {
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [automationBusy, setAutomationBusy] = useState(false);
  const [automationError, setAutomationError] = useState("");
  const work = useMemo(
    () => mergeResearchWork(agents, durableWork),
    [agents, durableWork],
  );
  const visible = work.filter(
    (task) =>
      (!resultsOnly || task.status === "completed") &&
      (resultsOnly || statusFilter === "all" || task.status === statusFilter) &&
      `${task.title} ${task.request} ${task.result} ${task.agentName}`
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  const completedCount = work.filter(
    (task) => task.status === "completed",
  ).length;
  const workingCount = work.filter((task) => task.status === "working").length;
  const attentionCount = work.filter(
    (task) => task.status === "error" || task.status === "unanswered",
  ).length;
  const artifactCount = work.filter((task) => task.artifactName).length;

  return (
    <div
      className="research-work-list"
      data-mode={resultsOnly ? "results" : "work"}
    >
      {!resultsOnly && automation ? (
        <section className="research-automation" aria-label="자동 연구 상태">
          <span className="research-automation-icon">
            <Bot size={20} />
          </span>
          <div>
            <strong>
              {automation.status === "running"
                ? "자동 연구 작업 중"
                : automation.enabled
                  ? "자동 연구 켜짐"
                  : "자동 연구 일시정지"}
            </strong>
            <p>
              오늘 {automation.runCountToday}/{automation.maxRunsPerDay}회
              {automation.enabled && automation.nextRunAt
                ? ` · 다음 실행 ${new Date(automation.nextRunAt).toLocaleString("ko-KR")}`
                : ` · ${automation.intervalMinutes}분 간격`}
            </p>
            {automation.lastErrorCode ? (
              <small>마지막 자동 작업 확인 필요 · {automation.lastErrorCode}</small>
            ) : null}
            {automationError ? <small role="alert">{automationError}</small> : null}
          </div>
          <div className="research-automation-actions">
            <button
              type="button"
              disabled={automationBusy || automation.status === "running" || !onRunAutomation}
              onClick={async () => {
                setAutomationBusy(true);
                setAutomationError("");
                try {
                  await onRunAutomation?.();
                } catch {
                  setAutomationError("자동 연구를 시작하지 못했습니다.");
                } finally {
                  setAutomationBusy(false);
                }
              }}
            >
              <Play size={14} />
              지금 실행
            </button>
            <button
              type="button"
              disabled={automationBusy || !onSetAutomation}
              onClick={async () => {
                setAutomationBusy(true);
                setAutomationError("");
                try {
                  await onSetAutomation?.(!automation.enabled);
                } catch {
                  setAutomationError("자동 연구 설정을 변경하지 못했습니다.");
                } finally {
                  setAutomationBusy(false);
                }
              }}
            >
              {automation.enabled ? <Pause size={14} /> : <Clock3 size={14} />}
              {automation.enabled ? "일시정지" : "자동 실행 재개"}
            </button>
          </div>
        </section>
      ) : null}
      <div className="research-work-overview" aria-label="연구 현황 요약">
        <article>
          <span>
            {resultsOnly ? (
              <FileText size={18} />
            ) : (
              <ClipboardList size={18} />
            )}
          </span>
          <div>
            <small>{resultsOnly ? "완료된 연구" : "전체 작업"}</small>
            <strong>{resultsOnly ? completedCount : work.length}</strong>
          </div>
        </article>
        <article>
          <span>
            {resultsOnly ? <FileText size={18} /> : <Activity size={18} />}
          </span>
          <div>
            <small>{resultsOnly ? "저장된 산출물" : "진행 중"}</small>
            <strong>{resultsOnly ? artifactCount : workingCount}</strong>
          </div>
        </article>
        <article>
          <span>
            <CheckCircle2 size={18} />
          </span>
          <div>
            <small>{resultsOnly ? "후속 작업 가능" : "완료"}</small>
            <strong>{completedCount}</strong>
          </div>
        </article>
        {!resultsOnly ? (
          <article data-attention={attentionCount > 0}>
            <span>
              <RotateCcw size={18} />
            </span>
            <div>
              <small>확인 필요</small>
              <strong>{attentionCount}</strong>
            </div>
          </article>
        ) : null}
      </div>

      <div className="research-work-toolbar">
        <label>
          <Search size={16} />
          <input
            className="ui-input"
            aria-label="연구 작업 검색"
            placeholder={
              resultsOnly
                ? "결과·산출물·연구원 검색"
                : "요청·상태·연구원 검색"
            }
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <span>{visible.length}건 표시</span>
      </div>
      {!resultsOnly ? (
        <div className="research-work-filters" aria-label="작업 상태 필터">
          {(
            [
              ["all", "전체"],
              ["working", "작업 중"],
              ["completed", "완료"],
              ["error", "확인 필요"],
              ["unanswered", "응답 없음"],
            ] as const
          ).map(([value, label]) => (
            <button
              type="button"
              key={value}
              aria-pressed={statusFilter === value}
              onClick={() => setStatusFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}
      <p className="research-record-note">
        {durableWork === null
          ? "현재 불러온 대화의 요청·응답입니다."
          : "비공개 저장소의 작업 이력과 산출물 상태입니다."}{" "}
        연구원을 선택하면 이어서 작업할 수 있습니다.
      </p>
      {historyError ? (
        <p className="research-task-error" role="alert">
          {historyError}
        </p>
      ) : null}
      {visible.length === 0 ? (
        <div className="workspace-empty">
          <ClipboardList size={28} />
          <h2>
            {query
              ? "검색 결과가 없습니다"
              : resultsOnly
                ? "아직 받은 결과가 없습니다"
                : "아직 요청한 작업이 없습니다"}
          </h2>
          <p>
            {query
              ? "검색어를 바꿔 보세요."
              : "연구실에서 연구원을 선택해 첫 작업을 요청해 주세요."}
          </p>
        </div>
      ) : (
        <div className="research-work-grid">
          {visible.map((task) => (
            <article key={task.id} className="research-work-entry">
            <div className="research-work-entry-meta">
              <span>{task.agentName}</span>
              {task.projectName ? (
                <span className="research-work-project">
                  {task.projectName}
                  {task.projectMode === "read-only" ? " · 읽기 전용" : ""}
                </span>
              ) : null}
              {task.source === "automation" ? (
                <span className="research-work-source">자동 연구</span>
              ) : null}
              <span
                className="workspace-status"
                data-status={
                  task.status === "working" && connected
                    ? "working"
                    : task.status === "error"
                      ? "error"
                      : "idle"
                }
              >
                {task.status === "working" && !connected
                  ? "연결 끊김 · 마지막 상태"
                  : STATUS[task.status]}
              </span>
              {task.timestampMs ? (
                <time dateTime={new Date(task.timestampMs).toISOString()}>
                  {new Date(task.timestampMs).toLocaleString("ko-KR")}
                </time>
              ) : null}
            </div>
            <h2>{task.title}</h2>
            {task.status === "working" && task.activityLabel ? (
              <p className="research-work-activity" role="status" aria-live="polite">
                <Activity size={15} />
                <span>{task.activityLabel}</span>
                {task.updatedAtMs ? (
                  <time dateTime={new Date(task.updatedAtMs).toISOString()}>
                    {new Date(task.updatedAtMs).toLocaleTimeString("ko-KR", {
                      hour: "2-digit",
                      minute: "2-digit",
                      second: "2-digit",
                    })}
                  </time>
                ) : null}
              </p>
            ) : null}
            {task.summary ? (
              <div className="research-work-summary">
                <strong>핵심 결론</strong>
                <p>{task.summary}</p>
              </div>
            ) : null}
            {task.nextAction ? (
              <div className="research-work-next">
                <strong>다음 작업</strong>
                <p>{task.nextAction}</p>
              </div>
            ) : null}
            <details className="research-work-request">
              <summary>요청 원문 보기</summary>
              <div>{task.request}</div>
            </details>
            {task.result ? (
              <details>
                <summary>전체 결과 보기</summary>
                <div className="research-work-result">{task.result}</div>
              </details>
            ) : null}
            {task.errorMessage ? (
              <p className="research-work-error">
                {task.errorCode ? `${task.errorCode}: ` : ""}
                {task.errorMessage}
              </p>
            ) : null}
            {task.artifactName ? (
              <p className="research-work-artifact">
                비공개 산출물 · {task.artifactName}
              </p>
            ) : null}
            <div className="research-work-actions">
              <button type="button" onClick={() => onOpen(task.agentId)}>
                이어서 작업
                <ArrowUpRight size={15} />
              </button>
              {task.status === "error" || task.status === "unanswered" ? (
                <button
                  type="button"
                  onClick={() => onPrepare(task.agentId, task.request)}
                >
                  다시 요청 준비
                  <RotateCcw size={14} />
                </button>
              ) : null}
              {task.result ? (
                <button
                  type="button"
                  onClick={() =>
                    onPrepare(
                      task.agentId,
                      `다음 연구 결과를 바탕으로 후속 작업을 진행해 주세요:\n\n${task.result}`,
                    )
                  }
                >
                  결과 재활용
                  <Copy size={14} />
                </button>
              ) : null}
            </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
