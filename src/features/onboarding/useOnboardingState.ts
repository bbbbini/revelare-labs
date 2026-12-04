/**
 * Persists whether onboarding is new, dismissed for later, or completed.
 *
 * The legacy completion key remains readable so existing users and older
 * clients do not see onboarding again after this state model is introduced.
 */
import { useCallback, useSyncExternalStore } from "react";
import {
  ONBOARDING_STEPS,
  type OnboardingStepId,
} from "@/features/onboarding/types";

const LEGACY_COMPLETED_KEY = "hermes3d:onboarding:completed";
const STATE_KEY = "hermes3d:onboarding:state";
const LAST_STEP_KEY = "hermes3d:onboarding:last-step";

export type OnboardingStatus = "new" | "dismissed" | "completed";

const listeners = new Set<() => void>();

const emitChange = (): void => {
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  // Keep multiple tabs in sync: "storage" fires for writes from other tabs.
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
};

const isOnboardingStep = (value: string | null): value is OnboardingStepId =>
  ONBOARDING_STEPS.some((step) => step.id === value);

const readSnapshot = (): string => {
  try {
    const savedStatus = window.localStorage.getItem(STATE_KEY);
    const legacyCompleted =
      window.localStorage.getItem(LEGACY_COMPLETED_KEY) === "true";
    const status: OnboardingStatus =
      savedStatus === "dismissed" || savedStatus === "completed"
        ? savedStatus
        : legacyCompleted
          ? "completed"
          : "new";
    const savedStep = window.localStorage.getItem(LAST_STEP_KEY);
    const lastStep = isOnboardingStep(savedStep) ? savedStep : "welcome";
    return `${status}:${lastStep}`;
  } catch {
    return "new:welcome";
  }
};

const readServerSnapshot = (): string => "completed:welcome";

const writeSnapshot = (
  status: OnboardingStatus,
  lastStep: OnboardingStepId,
): void => {
  try {
    if (status === "new") {
      window.localStorage.removeItem(STATE_KEY);
      window.localStorage.removeItem(LAST_STEP_KEY);
      window.localStorage.removeItem(LEGACY_COMPLETED_KEY);
    } else {
      window.localStorage.setItem(STATE_KEY, status);
      window.localStorage.setItem(LAST_STEP_KEY, lastStep);
      if (status === "completed") {
        window.localStorage.setItem(LEGACY_COMPLETED_KEY, "true");
      } else {
        window.localStorage.removeItem(LEGACY_COMPLETED_KEY);
      }
    }
  } catch {
    // Storage may be unavailable in private or restricted environments.
  }
  emitChange();
};

export type OnboardingStateReturn = {
  showOnboarding: boolean;
  status: OnboardingStatus;
  lastStep: OnboardingStepId;
  completeOnboarding: () => void;
  dismissOnboarding: (step: OnboardingStepId) => void;
  resetOnboarding: () => void;
};

export const useOnboardingState = (): OnboardingStateReturn => {
  const snapshot = useSyncExternalStore(
    subscribe,
    readSnapshot,
    readServerSnapshot,
  );
  const separatorIndex = snapshot.indexOf(":");
  const rawStatus = snapshot.slice(0, separatorIndex);
  const rawStep = snapshot.slice(separatorIndex + 1);
  const status: OnboardingStatus =
    rawStatus === "dismissed" || rawStatus === "completed"
      ? rawStatus
      : "new";
  const lastStep = isOnboardingStep(rawStep) ? rawStep : "welcome";

  const completeOnboarding = useCallback(() => {
    writeSnapshot("completed", "complete");
  }, []);

  const dismissOnboarding = useCallback((step: OnboardingStepId) => {
    const wasCompleted = readSnapshot().startsWith("completed:");
    writeSnapshot(wasCompleted ? "completed" : "dismissed", step);
  }, []);

  const resetOnboarding = useCallback(() => {
    writeSnapshot("new", "welcome");
  }, []);

  return {
    showOnboarding: status === "new",
    status,
    lastStep,
    completeOnboarding,
    dismissOnboarding,
    resetOnboarding,
  };
};
