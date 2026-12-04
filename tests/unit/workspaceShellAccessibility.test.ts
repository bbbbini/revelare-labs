import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResearchSettings } from "@/features/research-lab/ResearchSettings";
import { ResearchWorkspaceNavigation } from "@/features/research-lab/ResearchWorkspaceNavigation";

afterEach(cleanup);

const settingsProps = {
  title: "보안 연구실",
  titleLoaded: true,
  onTitleChange: vi.fn(),
  connected: true,
  connecting: false,
  url: "http://127.0.0.1:7770",
  token: "",
  adapter: "custom" as const,
  error: null,
  onUrlChange: vi.fn(),
  onTokenChange: vi.fn(),
  onAdapterChange: vi.fn(),
  onConnect: vi.fn(),
  onDisconnect: vi.fn(),
  renderMode: "lab" as const,
  onRenderModeChange: vi.fn(),
  onOpenOnboarding: vi.fn(),
};

describe("research workspace shell accessibility", () => {
  it("keeps inherited runtime controls out of the normal settings flow", () => {
    const { rerender } = render(
      createElement(ResearchSettings, settingsProps),
    );

    expect(screen.queryByText("Hermes Gateway")).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "런타임 종류" }),
    ).toBeNull();

    rerender(
      createElement(ResearchSettings, {
        ...settingsProps,
        showAdvancedRuntimeSettings: true,
      }),
    );
    fireEvent.click(screen.getByText("개발자 연결 설정"));

    expect(
      screen.getByRole("combobox", { name: "런타임 종류" }),
    ).toBeVisible();
    expect(screen.getByText("Hermes Gateway")).toBeTruthy();
  });

  it("announces only the runtime connection state in the header", () => {
    const { container } = render(
      createElement(ResearchWorkspaceNavigation, {
        open: true,
        section: "settings",
        onSectionChange: vi.fn(),
        onCloseSection: vi.fn(),
        title: "보안 연구실",
        connectionStatus: "connected",
        researcherCount: 3,
        workingCount: 1,
        taskOpen: false,
        onToggleTask: vi.fn(),
        panels: {
          work: null,
          results: null,
          researchers: null,
          settings: createElement("p", null, "설정 패널"),
        },
      }),
    );

    expect(screen.getByRole("status")).toHaveTextContent(
      "Security Labs 운영 중",
    );
    expect(container.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
    expect(
      container.querySelector(".workspace-runtime-summary"),
    ).not.toHaveAttribute("aria-live");
    expect(screen.getByText("운영 콘솔")).toBeVisible();
    expect(screen.getByText("연구 운영")).toBeVisible();
  });

  it("announces connecting without misreporting a disconnection", () => {
    const { rerender } = render(
      createElement(ResearchWorkspaceNavigation, {
        open: false,
        section: "settings",
        onSectionChange: vi.fn(),
        onCloseSection: vi.fn(),
        title: "보안 연구실",
        connectionStatus: "connecting",
        researcherCount: 0,
        workingCount: 0,
        taskOpen: false,
        onToggleTask: vi.fn(),
        panels: {
          work: null,
          results: null,
          researchers: null,
          settings: null,
        },
      }),
    );

    expect(screen.getByRole("status")).toHaveTextContent(
      "Security Labs 준비 중",
    );

    rerender(
      createElement(ResearchWorkspaceNavigation, {
        open: false,
        section: "settings",
        onSectionChange: vi.fn(),
        onCloseSection: vi.fn(),
        title: "보안 연구실",
        connectionStatus: "disconnected",
        researcherCount: 0,
        workingCount: 0,
        taskOpen: false,
        onToggleTask: vi.fn(),
        panels: {
          work: null,
          results: null,
          researchers: null,
          settings: null,
        },
      }),
    );

    expect(screen.getByRole("status")).toHaveTextContent(
      "Security Labs 복구 중",
    );
  });

  it("moves focus into an opened section and back to its navigation trigger", () => {
    const navigationProps = {
      section: "settings" as const,
      onSectionChange: vi.fn(),
      onCloseSection: vi.fn(),
      title: "보안 연구실",
      connectionStatus: "connected" as const,
      researcherCount: 3,
      workingCount: 0,
      taskOpen: false,
      onToggleTask: vi.fn(),
      panels: { work: null, results: null, researchers: null, settings: null },
    };
    const { rerender } = render(
      createElement(ResearchWorkspaceNavigation, {
        ...navigationProps,
        open: false,
      }),
    );

    const settingsButton = screen.getByRole("button", {
      name: /^설정$/,
    });
    fireEvent.click(settingsButton);
    rerender(
      createElement(ResearchWorkspaceNavigation, {
        ...navigationProps,
        open: true,
      }),
    );
    expect(screen.getByRole("heading", { name: /^설정$/ })).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "연구실로 돌아가기" }));
    rerender(
      createElement(ResearchWorkspaceNavigation, {
        ...navigationProps,
        open: false,
      }),
    );
    expect(settingsButton).toHaveFocus();
  });

  it("preserves the clicked home control instead of redirecting focus", () => {
    const navigationProps = {
      open: true,
      section: "settings" as const,
      onSectionChange: vi.fn(),
      onCloseSection: vi.fn(),
      title: "보안 연구실",
      connectionStatus: "connected" as const,
      researcherCount: 3,
      workingCount: 0,
      taskOpen: false,
      onToggleTask: vi.fn(),
      panels: { work: null, results: null, researchers: null, settings: null },
    };
    const { rerender } = render(
      createElement(ResearchWorkspaceNavigation, navigationProps),
    );
    const brand = screen.getByRole("button", {
      name: "REVELARE 연구실 홈",
    });
    brand.focus();
    fireEvent.click(brand);
    rerender(
      createElement(ResearchWorkspaceNavigation, {
        ...navigationProps,
        open: false,
      }),
    );

    expect(brand).toHaveFocus();
  });

  it("distinguishes a saved onboarding flow from a completed replay", () => {
    const { container, rerender } = render(
      createElement(ResearchSettings, {
        ...settingsProps,
        onboardingStatus: "dismissed",
      }),
    );

    expect(
      screen.getByRole("button", { name: "시작 안내 이어보기" }),
    ).toBeVisible();
    expect(screen.getByText("저장된 단계부터 계속합니다.")).toBeVisible();
    expect(container.querySelector("[aria-live]")).toBeNull();

    rerender(
      createElement(ResearchSettings, {
        ...settingsProps,
        onboardingStatus: "completed",
      }),
    );

    expect(
      screen.getByRole("button", { name: "시작 안내 다시 보기" }),
    ).toBeVisible();
    expect(
      screen.getByText("준비와 연결 단계를 처음부터 확인합니다."),
    ).toBeVisible();
  });
});
