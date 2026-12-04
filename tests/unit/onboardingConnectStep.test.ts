import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ConnectStep } from "@/features/onboarding/components/ConnectStep";

const renderStep = (
  overrides: Partial<Parameters<typeof ConnectStep>[0]> = {},
) => {
  const onConnect = vi.fn();
  render(
    createElement(ConnectStep, {
      onConnect,
      connected: false,
      connecting: false,
      error: null,
      ...overrides,
    }),
  );
  return { onConnect };
};

describe("onboarding Security Labs readiness", () => {
  afterEach(() => {
    cleanup();
  });

  it("does not expose inherited backend, address, or token controls", () => {
    renderStep();

    expect(screen.queryByText("Hermes")).toBeNull();
    expect(screen.queryByText("데모")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByLabelText(/토큰/)).toBeNull();
    expect(screen.queryByText(/npm run/)).toBeNull();
  });

  it("retries the Security Labs connection", () => {
    const { onConnect } = renderStep();

    fireEvent.click(screen.getByRole("button", { name: "다시 확인" }));
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it("shows a product message without exposing the raw connection error", () => {
    renderStep({ error: "Gateway closed (1011): connect failed" });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Security Labs를 시작하는 데 시간이 걸리고 있습니다",
    );
    expect(screen.queryByText(/1011/)).toBeNull();
  });

  it("shows readiness after the runtime connects", () => {
    renderStep({ connected: true });

    expect(
      screen.getByText("Security Labs가 준비되었습니다"),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "다시 확인" })).toBeNull();
  });
});
