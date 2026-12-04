import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { GatewayConnectScreen } from "@/features/agents/components/GatewayConnectScreen";

const renderScreen = (
  overrides: Partial<Parameters<typeof GatewayConnectScreen>[0]> = {},
) => {
  const onConnect = vi.fn();
  render(
    createElement(GatewayConnectScreen, {
      status: "disconnected" as const,
      error: null,
      onConnect,
      ...overrides,
    }),
  );
  return { onConnect };
};

describe("GatewayConnectScreen Security Labs recovery", () => {
  afterEach(() => {
    cleanup();
  });

  it("only presents the Security Labs recovery path", () => {
    renderScreen();

    expect(
      screen.getByRole("heading", { name: "Security Labs 시작하기" }),
    ).toBeTruthy();
    expect(screen.queryByText(/npm run/)).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText("Hermes Gateway")).toBeNull();
  });

  it("retries without exposing raw gateway errors", () => {
    const { onConnect } = renderScreen({
      error: "Gateway closed (1011): connect failed",
    });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Security Labs를 시작하는 데 시간이 걸리고 있습니다",
    );
    expect(screen.queryByText(/1011/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "다시 확인" }));
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it("disables retry while readiness is being checked", () => {
    renderScreen({ status: "connecting" });

    expect(screen.getByRole("button", { name: "확인 중…" })).toBeDisabled();
  });
});
