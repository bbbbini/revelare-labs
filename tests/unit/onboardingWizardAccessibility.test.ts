import { createElement } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnboardingWizard } from "@/features/onboarding/components/OnboardingWizard";

const defaultProps = {
  gatewayConnected: false,
  agentCount: 0,
  onConnect: vi.fn(),
  onComplete: vi.fn(),
  onDismiss: vi.fn(),
  onOpenCompanyBuilder: vi.fn(),
  connectionError: null,
  connecting: false,
};

const createWizardTree = (
  props: Partial<Parameters<typeof OnboardingWizard>[0]> = {},
) =>
  createElement(
    "main",
    null,
    createElement("button", { type: "button" }, "배경 작업"),
    createElement(OnboardingWizard, { ...defaultProps, ...props }),
  );

describe("OnboardingWizard accessibility", () => {
  beforeEach(() => {
    vi.spyOn(Element.prototype, "getClientRects").mockReturnValue({
      length: 1,
      item: () => null,
      [Symbol.iterator]: function* iterator() {},
    } as DOMRectList);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    defaultProps.onDismiss.mockReset();
    defaultProps.onComplete.mockReset();
  });

  it("moves focus into the dialog and keeps tab navigation inside", async () => {
    render(createWizardTree());

    const dialog = screen.getByRole("dialog", {
      name: "REVELARE Security Labs에 오신 것을 환영합니다",
    });
    const close = screen.getByRole("button", { name: "나중에 계속" });
    const next = screen.getByRole("button", { name: "다음" });
    await waitFor(() => expect(close).toHaveFocus());

    next.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(close).toHaveFocus();

    close.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(next).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("marks background siblings inert and restores them when suspended", async () => {
    const { container, rerender } = render(createWizardTree());
    const background = container.querySelector(
      "main > button",
    ) as HTMLButtonElement;
    await waitFor(() => expect(background.inert).toBe(true));

    const dynamicBackground = document.createElement("button");
    dynamicBackground.textContent = "나중에 추가된 작업";
    container.querySelector("main")?.append(dynamicBackground);
    await waitFor(() => expect(dynamicBackground.inert).toBe(true));
    expect(dynamicBackground).toHaveAttribute("aria-hidden", "true");

    rerender(createWizardTree({ focusSuspended: true }));

    await waitFor(() => expect(background.inert).not.toBe(true));
    expect(background).not.toHaveAttribute("aria-hidden");
    expect(container.querySelector(".workspace-onboarding")).toHaveAttribute(
      "inert",
    );
  });

  it("announces step changes without moving focus out of the dialog", async () => {
    const { container } = render(createWizardTree());
    const announcement = container.querySelector(
      ".workspace-onboarding-step-announcement",
    );
    expect(announcement).toHaveAttribute("aria-live", "polite");
    expect(announcement).toHaveAttribute("aria-atomic", "true");
    expect(announcement).toHaveTextContent(
      "1단계: REVELARE Security Labs에 오신 것을 환영합니다",
    );

    fireEvent.click(screen.getByRole("button", { name: "다음" }));

    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "시작하기 전에" }),
      ).toBeVisible(),
    );
    expect(announcement).toHaveTextContent("2단계: 시작하기 전에");
    expect(
      screen
        .getByRole("dialog", { name: "시작하기 전에" })
        .contains(document.activeElement),
    ).toBe(true);
  });

  it("dismisses with Escape and preserves the current step", async () => {
    render(createWizardTree({ initialStep: "connect" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "나중에 계속" })).toHaveFocus(),
    );

    fireEvent.keyDown(document, { key: "Escape" });
    expect(defaultProps.onDismiss).toHaveBeenCalledWith("connect");
    expect(defaultProps.onComplete).not.toHaveBeenCalled();
  });
});
