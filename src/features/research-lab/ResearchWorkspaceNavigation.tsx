"use client";

import { type ReactNode, useEffect, useRef } from "react";
import {
  ClipboardList,
  FileCheck2,
  FlaskConical,
  MessageSquare,
  Settings2,
  Users,
  X,
} from "lucide-react";

export type ResearchWorkspaceSection =
  | "work"
  | "results"
  | "researchers"
  | "settings";
const SECTIONS = [
  {
    id: "work",
    label: "연구 작업",
    icon: ClipboardList,
    description: "실제로 요청한 작업과 현재 처리 상태를 확인합니다.",
  },
  {
    id: "results",
    label: "연구 결과",
    icon: FileCheck2,
    description: "연구원에게 받은 응답을 확인하고 후속 작업으로 이어갑니다.",
  },
  {
    id: "researchers",
    label: "연구원",
    icon: Users,
    description: "연결된 연구원을 선택해 작업을 요청합니다.",
  },
  {
    id: "settings",
    label: "설정",
    icon: Settings2,
    description: "현재 연구실의 이름과 실행 환경, 런타임 연결을 관리합니다.",
  },
] as const;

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
  panels: Record<ResearchWorkspaceSection, ReactNode>;
};

export function ResearchWorkspaceNavigation(props: Props) {
  const current = SECTIONS.find((section) => section.id === props.section)!;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const sectionButtonRefs = useRef<
    Partial<Record<ResearchWorkspaceSection, HTMLButtonElement>>
  >({});
  const previousOpenRef = useRef(props.open);
  const lastSectionRef = useRef(props.section);
  const restoreSectionFocusRef = useRef(false);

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
      ? "Security Labs 운영 중"
      : props.connectionStatus === "connecting"
        ? "Security Labs 준비 중"
        : "Security Labs 복구 중";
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
          <strong>
            {props.open ? current.label : "연구실 현황"}
          </strong>
        </div>
        <div className="workspace-header-actions">
          <div className="workspace-runtime-summary">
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
        <button
          type="button"
          aria-current={!props.open ? "page" : undefined}
          onClick={home}
        >
          <FlaskConical size={19} />
          <span>연구실</span>
        </button>
        {SECTIONS.filter((section) => section.id !== "settings").map(
          ({ id, label, icon: Icon }) => (
            <button
              type="button"
              key={id}
              ref={(element) => {
                sectionButtonRefs.current[id] = element ?? undefined;
              }}
              aria-current={
                props.open && props.section === id ? "page" : undefined
              }
              onClick={() => select(id)}
            >
              <Icon size={19} />
              <span>{label}</span>
            </button>
          ),
        )}
        <div className="workspace-nav-spacer" />
        <button
          type="button"
          className="workspace-settings-nav"
          ref={(element) => {
            sectionButtonRefs.current.settings = element ?? undefined;
          }}
          aria-current={
            props.open && props.section === "settings" ? "page" : undefined
          }
          onClick={() => select("settings")}
        >
          <Settings2 size={19} />
          <span>설정</span>
        </button>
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
