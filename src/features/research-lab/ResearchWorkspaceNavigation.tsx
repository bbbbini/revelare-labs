"use client";

import { type ReactNode, useEffect, useRef } from "react";
import {
  ClipboardList,
  FileCheck2,
  FlaskConical,
  Gauge,
  MessageSquare,
  Server,
  Settings2,
  Users,
  X,
} from "lucide-react";
import { applyLabTheme, readLabTheme } from "./labTheme";
import type { ResearchAutomationState } from "./work";

export type ResearchWorkspaceSection =
  | "work"
  | "results"
  | "researchers"
  | "infrastructure"
  | "performance"
  | "settings";

export type ResearchQueueSnapshot = {
  running: number;
  waiting: number;
  maxWaiting: number;
  concurrency: number;
};

const SECTION_META = {
  work: {
    label: "연구 작업",
    icon: ClipboardList,
    description: "실제로 요청한 작업과 현재 처리 상태를 확인합니다.",
  },
  results: {
    label: "연구 결과",
    icon: FileCheck2,
    description: "연구원에게 받은 응답과 근거 상태를 확인하고 후속 작업으로 이어갑니다.",
  },
  researchers: {
    label: "연구원",
    icon: Users,
    description: "실제로 연결된 연구원을 선택해 작업을 요청합니다.",
  },
  infrastructure: {
    label: "인프라 운영",
    icon: Server,
    description: "Runtime과 격리 실행 환경의 연결 상태를 확인합니다.",
  },
  performance: {
    label: "성과",
    icon: Gauge,
    description: "작업량보다 검증 품질을 기준으로 연구원 성과를 봅니다.",
  },
  settings: {
    label: "설정",
    icon: Settings2,
    description: "현재 연구실의 이름과 실행 환경, 런타임 연결을 관리합니다.",
  },
} as const;

const RESEARCH_SECTIONS: ResearchWorkspaceSection[] = ["work", "results", "researchers"];
const OPERATION_SECTIONS: ResearchWorkspaceSection[] = ["infrastructure", "performance", "settings"];
const DEFAULT_PROJECT_LABEL = "CVEH · gvisor";

type Props = {
  open: boolean;
  section: ResearchWorkspaceSection;
  onSectionChange: (section: ResearchWorkspaceSection) => void;
  onCloseSection: () => void;
  title: string;
  connectionStatus: "connected" | "connecting" | "disconnected";
  researcherCount: number;
  workingCount: number;
  taskOpen: boolean;
  onToggleTask: () => void;
  panels: Partial<Record<ResearchWorkspaceSection, ReactNode>>;
  projectLabel?: string;
  queue?: ResearchQueueSnapshot | null;
  automation?: ResearchAutomationState | null;
};

const automationTitle = (automation: ResearchAutomationState) =>
  automation.status === "running"
    ? "자동 연구 실행 중"
    : automation.enabled
      ? "자동 연구 켜짐"
      : "자동 연구 일시정지";

export function ResearchWorkspaceNavigation(props: Props) {
  const current = SECTION_META[props.section];
  const headingRef = useRef<HTMLHeadingElement>(null);
  const sectionButtonRefs = useRef<
    Partial<Record<ResearchWorkspaceSection, HTMLButtonElement>>
  >({});
  const previousOpenRef = useRef(props.open);
  const lastSectionRef = useRef(props.section);
  const restoreSectionFocusRef = useRef(false);

  useEffect(() => {
    applyLabTheme(readLabTheme());
  }, []);

  useEffect(() => {
    const wasOpen = previousOpenRef.current;

    if (props.open) {
      lastSectionRef.current = props.section;
      headingRef.current?.focus();
    } else if (wasOpen && restoreSectionFocusRef.current) {
      sectionButtonRefs.current[lastSectionRef.current]?.focus();
    }

    if (!props.open) restoreSectionFocusRef.current = false;
    previousOpenRef.current = props.open;
  }, [props.open, props.section]);

  const connectionLabel =
    props.connectionStatus === "connected"
      ? "Runtime 연결 · Security Labs 운영 중"
      : props.connectionStatus === "connecting"
        ? "Runtime 확인 중 · Security Labs 준비 중"
        : "Runtime 복구 중 · Security Labs 복구 중";
  const select = (section: ResearchWorkspaceSection) => {
    props.onSectionChange(section);
  };
  const home = () => {
    restoreSectionFocusRef.current = false;
    props.onCloseSection();
  };
  const closeSection = () => {
    restoreSectionFocusRef.current = true;
    props.onCloseSection();
  };
  const navButton = (id: ResearchWorkspaceSection) => {
    const { icon: Icon, label } = SECTION_META[id];
    return (
      <button
        type="button"
        key={id}
        ref={(element) => {
          sectionButtonRefs.current[id] = element ?? undefined;
        }}
        className={id === "settings" ? "workspace-settings-nav" : undefined}
        aria-current={props.open && props.section === id ? "page" : undefined}
        onClick={() => select(id)}
      >
        <Icon size={19} />
        <span>{label}</span>
      </button>
    );
  };
  const queue = props.queue;
  const queueFull = queue ? queue.waiting >= queue.maxWaiting : false;
  return (
    <>
      <header className="workspace-header">
        <button
          className="workspace-brand"
          type="button"
          onClick={home}
          aria-label="REVELARE 연구실 홈"
        >
          <span className="workspace-brand-symbol">
            <FlaskConical size={21} />
          </span>
          <span>
            REVELARE<small>SECURITY LABS</small>
          </span>
        </button>
        <div className="workspace-location">
          <span>운영 콘솔</span>
          <strong>{props.open ? current.label : "연구실 현황"}</strong>
        </div>
        <div className="workspace-header-actions">
          <div className="workspace-status-strip workspace-runtime-summary">
            <span className="workspace-project-chip">
              <small>프로젝트</small>
              {props.projectLabel ?? DEFAULT_PROJECT_LABEL}
            </span>
            <span
              className="workspace-connection"
              data-status={props.connectionStatus}
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              <i />
              {connectionLabel}
            </span>
            <span className="workspace-count">
              연구원 {props.researcherCount}명
              <b>
                {props.workingCount > 0
                  ? ` · ${props.workingCount}명 작업 중`
                  : " · 요청 가능"}
              </b>
            </span>
            {queue ? (
              <span
                className="workspace-queue-chip"
                data-full={queueFull}
                aria-label={`대기열 ${queue.waiting}/${queue.maxWaiting}, 동시 실행 ${queue.running}/${queue.concurrency}`}
              >
                Queue {queue.waiting}/{queue.maxWaiting}
              </span>
            ) : null}
            {props.automation ? (
              <span
                className="workspace-automation-chip"
                data-enabled={props.automation.enabled}
              >
                {automationTitle(props.automation)}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className="workspace-chat-button"
            aria-label="연구 요청"
            aria-pressed={props.taskOpen}
            onClick={props.onToggleTask}
          >
            <MessageSquare size={16} />
            <span>연구 요청</span>
          </button>
        </div>
      </header>
      <nav
        className="workspace-navigation research-navigation"
        aria-label="연구실 메뉴"
      >
        <div className="workspace-nav-group" role="group" aria-label="Research">
          <span className="workspace-nav-group-label" aria-hidden>
            Research
          </span>
          <button
            type="button"
            aria-current={!props.open ? "page" : undefined}
            onClick={home}
          >
            <FlaskConical size={19} />
            <span>연구실</span>
          </button>
          {RESEARCH_SECTIONS.map(navButton)}
        </div>
        <div className="workspace-nav-spacer" />
        <div className="workspace-nav-group" role="group" aria-label="Operations">
          <span className="workspace-nav-group-label" aria-hidden>
            Operations
          </span>
          {OPERATION_SECTIONS.map(navButton)}
        </div>
      </nav>
      {props.open ? (
        <section
          className="workspace-content"
          aria-labelledby="workspace-section-title"
        >
          <div className="workspace-content-heading">
            <div>
              <span className="workspace-eyebrow">연구 운영</span>
              <h1 id="workspace-section-title" ref={headingRef} tabIndex={-1}>
                {current.label}
              </h1>
              <p>{current.description}</p>
            </div>
            <button
              type="button"
              className="workspace-icon-button"
              onClick={closeSection}
              aria-label="연구실로 돌아가기"
            >
              <X size={20} />
            </button>
          </div>
          <div className="workspace-content-body">
            {props.panels[props.section]}
          </div>
        </section>
      ) : null}
    </>
  );
}
