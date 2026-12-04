/**
 * OnboardingWizard — Step-based onboarding flow for new Hermes3D users.
 *
 * Renders a modal overlay with step navigation, progress indicator,
 * and content slots for each onboarding phase.  Designed to be mounted
 * at the app root and dismissed once complete or skipped.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, FlaskConical, X } from "lucide-react";

import {
  getNextStep,
  getPrevStep,
  getStepIndex,
  ONBOARDING_STEPS,
  type OnboardingStepId,
} from "@/features/onboarding/types";
import { WelcomeStep } from "@/features/onboarding/components/WelcomeStep";
import { PrerequisitesStep } from "@/features/onboarding/components/PrerequisitesStep";
import { ConnectStep } from "@/features/onboarding/components/ConnectStep";
import { AgentsStep } from "@/features/onboarding/components/AgentsStep";
import { CompanyStep } from "@/features/onboarding/components/CompanyStep";
import { CompleteStep } from "@/features/onboarding/components/CompleteStep";
const STEP_NAV_LABELS: Record<OnboardingStepId, string> = {
  welcome: "시작",
  prerequisites: "준비",
  connect: "런타임 연결",
  agents: "연구원 확인",
  company: "연구팀 구성",
  complete: "준비 완료",
};

export type OnboardingWizardProps = {
  /** Whether the gateway is currently connected. */
  gatewayConnected: boolean;
  /** Number of agents discovered. */
  agentCount: number;
  /** Retries the Security Labs runtime connection. */
  onConnect: () => void;
  /** Called only after the final step is completed. */
  onComplete: () => void;
  /** Saves the current step so the user can continue later. */
  onDismiss: (step: OnboardingStepId) => void;
  /** Opens the reusable company builder. */
  onOpenCompanyBuilder: () => void;
  /** Temporarily yields modal focus while the company builder is above it. */
  focusSuspended?: boolean;
  initialStep?: OnboardingStepId;
  initialCompletedSteps?: OnboardingStepId[];
  createdCompanyName?: string | null;
  companyCreated?: boolean;
  /** Connection error message, if any. */
  connectionError: string | null;
  /** Whether we're currently connecting. */
  connecting: boolean;
};

export const OnboardingWizard = ({
  gatewayConnected,
  agentCount,
  onConnect,
  onComplete,
  onDismiss,
  onOpenCompanyBuilder,
  focusSuspended = false,
  initialStep = "welcome",
  initialCompletedSteps,
  createdCompanyName = null,
  companyCreated = false,
  connectionError,
  connecting,
}: OnboardingWizardProps) => {
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [currentStep, setCurrentStep] = useState<OnboardingStepId>(initialStep);
  const [completedSteps, setCompletedSteps] = useState<Set<OnboardingStepId>>(
    () => new Set(initialCompletedSteps ?? []),
  );

  const stepIndex = useMemo(() => getStepIndex(currentStep), [currentStep]);
  const currentStepDef = ONBOARDING_STEPS[stepIndex];
  const totalSteps = ONBOARDING_STEPS.length;

  useEffect(() => {
    if (focusSuspended) return;
    const overlay = overlayRef.current;
    const dialog = dialogRef.current;
    const parent = overlay?.parentElement;
    if (!overlay || !dialog || !parent) return;

    const backgroundElements = new Map<
      HTMLElement,
      { inert: boolean; ariaHidden: string | null }
    >();
    const disableBackground = () => {
      for (const element of Array.from(parent.children)) {
        if (!(element instanceof HTMLElement) || element === overlay) continue;
        if (!backgroundElements.has(element)) {
          backgroundElements.set(element, {
            inert: element.inert,
            ariaHidden: element.getAttribute("aria-hidden"),
          });
        }
        element.inert = true;
        element.setAttribute("aria-hidden", "true");
      }
    };
    disableBackground();
    const backgroundObserver = new MutationObserver(disableBackground);
    backgroundObserver.observe(parent, { childList: true });

    closeButtonRef.current?.focus();

    const handleFocusIn = (event: FocusEvent) => {
      if (!dialog.contains(event.target as Node)) {
        closeButtonRef.current?.focus();
      }
    };

    document.addEventListener("focusin", handleFocusIn, true);
    return () => {
      backgroundObserver.disconnect();
      document.removeEventListener("focusin", handleFocusIn, true);
      for (const [element, previous] of backgroundElements) {
        element.inert = previous.inert;
        if (previous.ariaHidden === null) {
          element.removeAttribute("aria-hidden");
        } else {
          element.setAttribute("aria-hidden", previous.ariaHidden);
        }
      }
    };
  }, [focusSuspended]);

  useEffect(() => {
    if (focusSuspended) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const getFocusableElements = () =>
      Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(
        (element) => !element.hidden && element.getClientRects().length > 0,
      );

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onDismiss(currentStep);
        return;
      }
      if (event.key !== "Tab") return;

      const focusableElements = getFocusableElements();
      if (focusableElements.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusableElements[0];
      const last = focusableElements[focusableElements.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (active === last || !dialog.contains(active))
      ) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [currentStep, focusSuspended, onDismiss]);

  const markComplete = useCallback((stepId: OnboardingStepId) => {
    setCompletedSteps((prev) => {
      const next = new Set(prev);
      next.add(stepId);
      return next;
    });
  }, []);

  const goNext = useCallback(() => {
    markComplete(currentStep);
    const next = getNextStep(currentStep);
    if (next) {
      setCurrentStep(next);
    } else {
      onComplete();
    }
  }, [currentStep, markComplete, onComplete]);

  const goPrev = useCallback(() => {
    const prev = getPrevStep(currentStep);
    if (prev) setCurrentStep(prev);
  }, [currentStep]);

  const canGoNext = useMemo(() => {
    // Connect step requires gateway connection before proceeding
    if (currentStep === "connect" && !gatewayConnected) return false;
    return true;
  }, [currentStep, gatewayConnected]);

  const renderStepContent = () => {
    switch (currentStep) {
      case "welcome":
        return <WelcomeStep />;
      case "prerequisites":
        return <PrerequisitesStep />;
      case "connect":
        return (
          <ConnectStep
            onConnect={onConnect}
            connected={gatewayConnected}
            connecting={connecting}
            error={connectionError}
          />
        );
      case "agents":
        return (
          <AgentsStep agentCount={agentCount} connected={gatewayConnected} />
        );
      case "company":
        return (
          <CompanyStep
            connected={gatewayConnected}
            agentCount={agentCount}
            onOpenCompanyBuilder={onOpenCompanyBuilder}
          />
        );
      case "complete":
        return (
          <CompleteStep
            companyCreated={companyCreated}
            companyName={createdCompanyName}
          />
        );
      default:
        return null;
    }
  };

  return (
    <div
      ref={overlayRef}
      className="workspace-onboarding"
      role="presentation"
      inert={focusSuspended}
      aria-hidden={focusSuspended || undefined}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="onboarding-title"
        aria-describedby="onboarding-description"
        className="workspace-onboarding-dialog"
      >
        <aside
          className="workspace-onboarding-rail"
          aria-label="시작 안내 진행 상황"
        >
          <div className="workspace-onboarding-brand">
            <span>
              <FlaskConical size={19} />
            </span>
            <div>
              <strong>REVELARE</strong>
              <small>SECURITY LABS</small>
            </div>
          </div>
          <ol>
            {ONBOARDING_STEPS.map((step, idx) => {
              const complete = completedSteps.has(step.id) || idx < stepIndex;
              const current = step.id === currentStep;
              return (
                <li
                  key={step.id}
                  data-current={current}
                  data-complete={complete}
                  aria-current={current ? "step" : undefined}
                >
                  <span>{complete ? <Check size={13} /> : idx + 1}</span>
                  <div>
                    <strong>{STEP_NAV_LABELS[step.id]}</strong>
                    <small>{step.description}</small>
                  </div>
                </li>
              );
            })}
          </ol>
          <p>설정에서 언제든 다시 실행할 수 있습니다.</p>
        </aside>

        <div className="workspace-onboarding-main">
          <header className="workspace-onboarding-header">
            <div>
              <span className="workspace-eyebrow">
                시작 안내 · {stepIndex + 1} / {totalSteps}
              </span>
              <h2 id="onboarding-title">
                {currentStepDef?.title ?? "시작 안내"}
              </h2>
              <p id="onboarding-description">{currentStepDef?.description}</p>
            </div>
            <span
              className="workspace-onboarding-step-announcement sr-only"
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              {stepIndex + 1}단계: {currentStepDef?.title ?? "시작 안내"}
            </span>
            <button
              ref={closeButtonRef}
              type="button"
              className="workspace-icon-button"
              onClick={() => onDismiss(currentStep)}
              aria-label="나중에 계속"
              title="현재 단계를 저장하고 나중에 계속합니다"
            >
              <X size={18} />
            </button>
          </header>

          <div
            className="workspace-onboarding-progress"
            role="progressbar"
            aria-label="시작 안내 진행률"
            aria-valuemin={1}
            aria-valuemax={totalSteps}
            aria-valuenow={stepIndex + 1}
          >
            <span
              style={{ width: `${((stepIndex + 1) / totalSteps) * 100}%` }}
            />
          </div>

          <div className="workspace-onboarding-content">
            {renderStepContent()}
          </div>

          <footer className="workspace-onboarding-footer">
            <div>
              {stepIndex > 0 ? (
                <button
                  type="button"
                  className="ui-btn-secondary"
                  onClick={goPrev}
                >
                  이전
                </button>
              ) : (
                <span />
              )}
            </div>
            <span>
              {stepIndex + 1} / {totalSteps}
            </span>
            {currentStep === "complete" ? (
              <button
                type="button"
                className="ui-btn-primary"
                onClick={onComplete}
              >
                연구실 입장
              </button>
            ) : (
              <button
                type="button"
                className="ui-btn-primary"
                onClick={goNext}
                disabled={!canGoNext}
              >
                {currentStep === "connect" && !gatewayConnected
                  ? "연결 후 계속"
                  : "다음"}
              </button>
            )}
          </footer>
        </div>
      </div>
    </div>
  );
};
