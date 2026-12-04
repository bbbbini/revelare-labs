import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

import { agentStoreReducer, initialAgentStoreState } from "@/features/agents/state/store";
import { ResearchWorkPanel } from "@/features/research-lab/ResearchWorkPanel";
import type { ResearchWork } from "@/features/research-lab/work";

const agent = agentStoreReducer(initialAgentStoreState, {
  type: "hydrateAgents",
  agents: [{ agentId: "researcher-1", name: "연구원", sessionKey: "agent:researcher-1:main" }],
}).agents[0];

describe("ResearchWorkPanel", () => {
  it("prepares failed work for retry without submitting it", () => {
    const onPrepare = vi.fn();
    const work: ResearchWork[] = [{
      id: "task-failed",
      agentId: "researcher-1",
      agentName: "연구원",
      title: "실패한 요청",
      request: "실패한 요청",
      result: "",
      timestampMs: 1,
      status: "error",
      errorCode: "timeout",
      errorMessage: "시간 제한을 넘었습니다.",
      durable: true,
    }];
    render(createElement(ResearchWorkPanel, { agents: [agent], durableWork: work, connected: true, onOpen: vi.fn(), onPrepare }));
    expect(screen.getByText("timeout: 시간 제한을 넘었습니다.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "다시 요청 준비" }));
    expect(onPrepare).toHaveBeenCalledWith("researcher-1", "실패한 요청");
  });

  it("prepares a completed result as follow-up context", () => {
    const onPrepare = vi.fn();
    const work: ResearchWork[] = [{
      id: "task-completed",
      agentId: "researcher-1",
      agentName: "연구원",
      title: "완료한 요청",
      request: "완료한 요청",
      result: "완료한 결과",
      timestampMs: 2,
      status: "completed",
      artifactName: "task-completed.md",
      durable: true,
    }];
    render(createElement(ResearchWorkPanel, { agents: [agent], durableWork: work, connected: true, onOpen: vi.fn(), onPrepare }));
    expect(screen.getByText("비공개 산출물 · task-completed.md")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "결과 재활용" }));
    expect(onPrepare).toHaveBeenCalledWith(
      "researcher-1",
      expect.stringContaining("완료한 결과"),
    );
  });

  it("shows concise task information and keeps raw content collapsed", () => {
    const work: ResearchWork[] = [{
      id: "task-summary",
      agentId: "researcher-1",
      agentName: "핀",
      title: "AP-HYP-003 권한 우회 검토",
      request: "[자동 연구] 매우 긴 내부 실행 지시문",
      result: "전체 상세 결과",
      summary: "정적 근거는 있지만 동적 검증은 미완료입니다.",
      nextAction: "격리 실행 환경의 준비 상태를 확인합니다.",
      timestampMs: 3,
      status: "completed",
      source: "automation",
      durable: true,
    }];
    render(createElement(ResearchWorkPanel, {
      agents: [agent], durableWork: work, connected: true,
      onOpen: vi.fn(), onPrepare: vi.fn(),
    }));
    expect(screen.getByRole("heading", { name: "AP-HYP-003 권한 우회 검토" })).toBeInTheDocument();
    expect(screen.getByText("정적 근거는 있지만 동적 검증은 미완료입니다.")).toBeInTheDocument();
    expect(screen.getByText("격리 실행 환경의 준비 상태를 확인합니다.")).toBeInTheDocument();
    expect(screen.getAllByText("요청 원문 보기").length).toBeGreaterThan(0);
    expect(screen.getAllByText("전체 결과 보기").length).toBeGreaterThan(0);
  });

  it("shows and controls the automatic research schedule", async () => {
    const onSetAutomation = vi.fn().mockResolvedValue(undefined);
    const onRunAutomation = vi.fn().mockResolvedValue(undefined);
    render(createElement(ResearchWorkPanel, {
      agents: [agent],
      durableWork: [],
      connected: true,
      onOpen: vi.fn(),
      onPrepare: vi.fn(),
      automation: {
        enabled: true,
        status: "scheduled",
        intervalMinutes: 60,
        maxRunsPerDay: 24,
        runCountToday: 1,
        nextRunAt: Date.now() + 60_000,
        lastCompletedAt: Date.now(),
        lastErrorCode: null,
        consecutiveFailures: 0,
        maxConsecutiveFailures: 3,
      },
      onSetAutomation,
      onRunAutomation,
    }));
    expect(screen.getByText("자동 연구 켜짐")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "지금 실행" }));
    expect(onRunAutomation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "실행 확인" }));
    await waitFor(() => expect(onRunAutomation).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "일시정지" }));
    await waitFor(() => expect(onSetAutomation).toHaveBeenCalledWith(false));
  });
});
