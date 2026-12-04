"use client";

import {
  Activity,
  BookOpenCheck,
  FlaskConical,
  Monitor,
  PlugZap,
  ShieldCheck,
  UserPlus,
  Wrench,
} from "lucide-react";
import type { StudioGatewayAdapterType } from "@/lib/studio/settings";
import {
  OFFICE_RENDER_MODE_OPTIONS,
  type OfficeRenderMode,
} from "@/features/office/renderMode";
import type { OnboardingStatus } from "@/features/onboarding";
import { useEffect, useState } from "react";
import {
  LAB_THEME_OPTIONS,
  readLabTheme,
  storeLabTheme,
  type LabTheme,
} from "./labTheme";

type Props = {
  title: string;
  titleLoaded: boolean;
  onTitleChange: (value: string) => void;
  connected: boolean;
  connecting: boolean;
  url: string;
  token: string;
  adapter: StudioGatewayAdapterType;
  error: string | null;
  onUrlChange: (value: string) => void;
  onTokenChange: (value: string) => void;
  onAdapterChange: (value: StudioGatewayAdapterType) => void;
  onConnect: () => void;
  renderMode: OfficeRenderMode;
  onRenderModeChange: (value: OfficeRenderMode) => void;
  onOpenDiagnostics?: () => void;
  onOpenTools?: () => void;
  onManageResearchers?: () => void;
  onOpenOnboarding?: () => void;
  onboardingStatus?: OnboardingStatus;
  showAdvancedRuntimeSettings?: boolean;
};

export function ResearchSettings(props: Props) {
  const [labTheme, setLabTheme] = useState<LabTheme>("dark");
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLabTheme(readLabTheme());
  }, []);
  const onboardingAction =
    props.onboardingStatus === "dismissed"
      ? {
          label: "시작 안내 이어보기",
          help: "저장된 단계부터 계속합니다.",
        }
      : {
          label: "시작 안내 다시 보기",
          help: "준비와 연결 단계를 처음부터 확인합니다.",
        };

  return (
    <div className="research-settings">
      <div className="research-settings-overview">
        <div className="research-settings-overview-icon">
          <ShieldCheck size={22} />
        </div>
        <div>
          <strong>연구 환경을 한곳에서 관리합니다</strong>
          <p>
            표시 이름과 런타임 연결을 변경해도 연구실 장면과 저장된 연구 작업은
            유지됩니다.
          </p>
        </div>
      </div>

      <section className="research-settings-card">
        <header className="research-settings-card-header">
          <span>
            <FlaskConical size={18} />
          </span>
          <div>
            <h2>연구실 정보</h2>
            <p>워크스페이스 상단에 표시되는 이름을 설정합니다.</p>
          </div>
        </header>
        <label>
          <span>연구실 이름</span>
          <input
            className="ui-input"
            aria-label="연구실 이름"
            value={props.title}
            maxLength={48}
            disabled={!props.titleLoaded}
            onChange={(event) => props.onTitleChange(event.target.value)}
          />
        </label>
        <p className="research-settings-help">
          최대 48자 · 변경 사항은 기존 연구실 설정에 자동으로 저장됩니다.
        </p>
      </section>

      <section className="research-settings-card">
        <header className="research-settings-card-header">
          <span>
            <PlugZap size={18} />
          </span>
          <div>
            <h2>작업 런타임</h2>
            <p>항상 켜져 있는 Security Labs의 준비 상태를 확인합니다.</p>
          </div>
        </header>
        <div
          className="research-runtime-status"
          data-connected={props.connected}
        >
          <span>
            <PlugZap size={18} />
          </span>
          <div>
            <strong>
              {props.connected
                ? "Security Labs가 준비되었습니다"
                : props.connecting
                  ? "Security Labs를 확인하고 있습니다"
                  : "Security Labs를 다시 준비하고 있습니다"}
            </strong>
            <p>
              {props.connected
                ? "연구원에게 작업을 요청하고 결과를 확인할 수 있습니다."
                : "앱이 연구 환경을 자동으로 시작합니다. 잠시 후 다시 확인하세요."}
            </p>
          </div>
        </div>
        {props.error ? (
          <p role="alert" className="research-settings-error">
            Security Labs를 시작하는 데 시간이 걸리고 있습니다. 잠시 후 다시
            확인하세요.
          </p>
        ) : null}
        <div className="research-settings-actions">
          <button
            type="button"
            className="ui-btn-secondary"
            disabled={!props.url.trim() || props.connecting}
            onClick={props.onConnect}
          >
            {props.connecting ? "확인 중…" : "상태 다시 확인"}
          </button>
        </div>
        {props.showAdvancedRuntimeSettings ? (
          <details className="research-settings-advanced">
            <summary>개발자 연결 설정</summary>
            <p>
              호환 런타임과 직접 연결을 시험할 때만 사용합니다. 일반 Security
              Labs 흐름에서는 변경할 필요가 없습니다.
            </p>
            <div className="research-settings-field-grid">
              <label>
                <span>런타임 종류</span>
                <select
                  className="ui-input"
                  value={props.adapter}
                  onChange={(event) =>
                    props.onAdapterChange(
                      event.target.value as StudioGatewayAdapterType,
                    )
                  }
                >
                  <option value="custom">Labs Runtime (사용자 지정)</option>
                  <option value="hermes">Hermes Gateway</option>
                  <option value="hermes-agent">
                    Hermes Agent (직접 연결)
                  </option>
                  <option value="local">로컬 런타임</option>
                  <option value="hermes3d">Hermes3D 런타임</option>
                  <option value="demo">데모</option>
                </select>
              </label>
              <label>
                <span>런타임 주소</span>
                <input
                  className="ui-input"
                  value={props.url}
                  onChange={(event) => props.onUrlChange(event.target.value)}
                  spellCheck={false}
                  autoCapitalize="none"
                />
              </label>
            </div>
            <label>
              <span>
                연결 토큰 <small>선택 사항</small>
              </span>
              <input
                className="ui-input"
                type="password"
                value={props.token}
                onChange={(event) => props.onTokenChange(event.target.value)}
                autoComplete="off"
                placeholder="토큰을 사용하지 않으면 비워 두세요"
              />
            </label>
            {props.error ? (
              <p className="research-settings-help">상세 오류: {props.error}</p>
            ) : null}
          </details>
        ) : null}
      </section>

      <section className="research-settings-card">
        <header className="research-settings-card-header">
          <span>
            <Monitor size={18} />
          </span>
          <div>
            <h2>화면과 관리 도구</h2>
            <p>연구실 표시 방식과 운영 도구를 설정합니다.</p>
          </div>
        </header>
        <label>
          <span>연구실 화면</span>
          <select
            className="ui-input"
            value={props.renderMode}
            onChange={(event) =>
              props.onRenderModeChange(event.target.value as OfficeRenderMode)
            }
          >
            {OFFICE_RENDER_MODE_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>표시 테마</span>
          <select
            className="ui-input"
            value={labTheme}
            onChange={(event) => {
              const next = event.target.value as LabTheme;
              setLabTheme(next);
              storeLabTheme(next);
            }}
          >
            {LAB_THEME_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <div className="research-settings-tool-grid">
          {props.onOpenOnboarding ? (
            <button
              className="research-settings-tool"
              type="button"
              aria-label={onboardingAction.label}
              aria-describedby="research-settings-onboarding-help"
              onClick={props.onOpenOnboarding}
            >
              <BookOpenCheck size={18} />
              <span>
                <strong>{onboardingAction.label}</strong>
                <small id="research-settings-onboarding-help">
                  {onboardingAction.help}
                </small>
              </span>
            </button>
          ) : null}
          {props.onManageResearchers ? (
            <button
              className="research-settings-tool"
              type="button"
              aria-label="연구원 추가"
              onClick={props.onManageResearchers}
            >
              <UserPlus size={18} />
              <span>
                <strong>연구원 추가</strong>
                <small>새 연구원을 만들고 역할을 설정합니다.</small>
              </span>
            </button>
          ) : null}
          {props.onOpenTools ? (
            <button
              className="research-settings-tool"
              type="button"
              aria-label="런타임 도구"
              onClick={props.onOpenTools}
            >
              <Wrench size={18} />
              <span>
                <strong>런타임 도구</strong>
                <small>연구원이 사용할 도구를 관리합니다.</small>
              </span>
            </button>
          ) : null}
          {props.onOpenDiagnostics ? (
            <button
              className="research-settings-tool"
              type="button"
              aria-label="연결 진단"
              onClick={props.onOpenDiagnostics}
            >
              <Activity size={18} />
              <span>
                <strong>연결 진단</strong>
                <small>이벤트와 연결 상태를 확인합니다.</small>
              </span>
            </button>
          ) : null}
        </div>
      </section>
    </div>
  );
}
