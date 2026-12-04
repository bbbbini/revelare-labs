import { afterEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useOnboardingState } from "@/features/onboarding/useOnboardingState";

describe("useOnboardingState", () => {
  afterEach(() => {
    try {
      window.localStorage.removeItem("hermes3d:onboarding:completed");
      window.localStorage.removeItem("hermes3d:onboarding:state");
      window.localStorage.removeItem("hermes3d:onboarding:last-step");
    } catch {
      // noop
    }
  });

  it("shows onboarding by default when localStorage is empty", () => {
    const { result } = renderHook(() => useOnboardingState());
    expect(result.current.showOnboarding).toBe(true);
  });

  it("hides onboarding after completeOnboarding is called", () => {
    const { result } = renderHook(() => useOnboardingState());
    expect(result.current.showOnboarding).toBe(true);

    act(() => {
      result.current.completeOnboarding();
    });

    expect(result.current.showOnboarding).toBe(false);
  });

  it("persists completion to localStorage", () => {
    const { result } = renderHook(() => useOnboardingState());

    act(() => {
      result.current.completeOnboarding();
    });

    expect(window.localStorage.getItem("hermes3d:onboarding:completed")).toBe(
      "true",
    );
    expect(window.localStorage.getItem("hermes3d:onboarding:state")).toBe(
      "completed",
    );
  });

  it("reads completion state from localStorage on mount", () => {
    window.localStorage.setItem("hermes3d:onboarding:completed", "true");
    const { result } = renderHook(() => useOnboardingState());
    expect(result.current.showOnboarding).toBe(false);
    expect(result.current.status).toBe("completed");
  });

  it("dismisses onboarding and preserves the last unfinished step", () => {
    const { result } = renderHook(() => useOnboardingState());

    act(() => {
      result.current.dismissOnboarding("connect");
    });

    expect(result.current.showOnboarding).toBe(false);
    expect(result.current.status).toBe("dismissed");
    expect(result.current.lastStep).toBe("connect");
    expect(window.localStorage.getItem("hermes3d:onboarding:state")).toBe(
      "dismissed",
    );
    expect(window.localStorage.getItem("hermes3d:onboarding:last-step")).toBe(
      "connect",
    );
    expect(
      window.localStorage.getItem("hermes3d:onboarding:completed"),
    ).toBeNull();
  });

  it("restores a dismissed step from localStorage", () => {
    window.localStorage.setItem("hermes3d:onboarding:state", "dismissed");
    window.localStorage.setItem("hermes3d:onboarding:last-step", "agents");
    const { result } = renderHook(() => useOnboardingState());

    expect(result.current.showOnboarding).toBe(false);
    expect(result.current.status).toBe("dismissed");
    expect(result.current.lastStep).toBe("agents");
  });

  it("keeps completion when a completed user closes a replay", () => {
    const { result } = renderHook(() => useOnboardingState());

    act(() => result.current.completeOnboarding());
    act(() => result.current.dismissOnboarding("prerequisites"));

    expect(result.current.status).toBe("completed");
    expect(result.current.lastStep).toBe("prerequisites");
    expect(window.localStorage.getItem("hermes3d:onboarding:state")).toBe(
      "completed",
    );
    expect(window.localStorage.getItem("hermes3d:onboarding:completed")).toBe(
      "true",
    );
  });

  it("resets onboarding when resetOnboarding is called", () => {
    const { result } = renderHook(() => useOnboardingState());

    act(() => {
      result.current.completeOnboarding();
    });
    expect(result.current.showOnboarding).toBe(false);

    act(() => {
      result.current.resetOnboarding();
    });
    expect(result.current.showOnboarding).toBe(true);
    expect(result.current.status).toBe("new");
    expect(result.current.lastStep).toBe("welcome");
    expect(window.localStorage.getItem("hermes3d:onboarding:completed")).toBeNull();
    expect(window.localStorage.getItem("hermes3d:onboarding:state")).toBeNull();
    expect(window.localStorage.getItem("hermes3d:onboarding:last-step")).toBeNull();
  });
});
