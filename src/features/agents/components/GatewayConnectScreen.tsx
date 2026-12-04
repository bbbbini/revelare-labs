import { FlaskConical, LoaderCircle, RefreshCw } from "lucide-react";
import type { GatewayStatus } from "@/lib/gateway/GatewayClient";

type GatewayConnectScreenProps = {
  status: GatewayStatus;
  error: string | null;
  onConnect: () => void;
};

/**
 * Product-facing runtime recovery screen.
 *
 * Backend selection, URLs, and credentials remain available to operators in
 * debug settings, but are intentionally absent from the Security Labs flow.
 */
export const GatewayConnectScreen = ({
  status,
  error,
  onConnect,
}: GatewayConnectScreenProps) => {
  const connecting = status === "connecting";

  return (
    <div className="workspace-connect">
      <div className="workspace-connect-intro">
        <span className="workspace-brand-symbol">
          <FlaskConical size={25} />
        </span>
        <p className="workspace-eyebrow">REVELARE SECURITY LABS</p>
        <h1>Security Labs 시작하기</h1>
        <p>
          연구 환경을 자동으로 시작하고 준비 상태를 확인합니다.
          <br />
          별도로 실행하거나 연결 정보를 입력할 필요가 없습니다.
        </p>
      </div>

      <div className="workspace-connect-form">
        <div
          className="workspace-runtime-status"
          data-connecting={connecting}
          role="status"
          aria-live="polite"
        >
          {connecting ? (
            <LoaderCircle size={20} className="animate-spin" />
          ) : (
            <FlaskConical size={20} />
          )}
          <div>
            <strong>
              {connecting
                ? "Security Labs를 확인하고 있습니다"
                : "Security Labs를 다시 준비하고 있습니다"}
            </strong>
            <span>
              {connecting
                ? "준비가 끝나면 연구실이 자동으로 열립니다."
                : "잠시 기다린 뒤 다시 확인하세요."}
            </span>
          </div>
        </div>

        {error ? (
          <div role="alert" className="workspace-connect-error">
            Security Labs를 시작하는 데 시간이 걸리고 있습니다. 잠시 후 다시
            확인하세요.
          </div>
        ) : null}

        <button
          type="button"
          className="ui-btn-primary workspace-connect-submit"
          disabled={connecting}
          onClick={onConnect}
        >
          <RefreshCw size={17} />
          {connecting ? "확인 중…" : "다시 확인"}
        </button>
        <p className="workspace-form-note">
          Security Labs는 앱과 함께 실행되며 연결을 자동으로 관리합니다.
        </p>
      </div>
    </div>
  );
};
