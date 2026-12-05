"use client";

import { useState } from "react";
import type { GatewayConnectionState } from "@/lib/gateway/GatewayClient";

type Props = {
  status: GatewayConnectionState["status"];
  onConnect: () => void;
};

export function ResearchRuntimeNotice({ status, onConnect }: Props) {
  const [dismissed, setDismissed] = useState(false);
  if (status === "connected" || dismissed) return null;

  const message =
    status === "connecting" ? "연결 준비 중" : "일시적으로 작업 실행 불가";

  return (
    <aside className="workspace-runtime-notice" aria-label="Security Labs 연결 상태">
      <p role="status" aria-live="polite">
        {message} · 연구실 공간과 메뉴는 계속 사용할 수 있습니다.
      </p>
      <div className="workspace-runtime-notice-actions">
        <button
          type="button"
          className="ui-btn-secondary"
          onClick={onConnect}
          disabled={status === "connecting"}
        >
          다시 확인
        </button>
        <button type="button" className="ui-btn-secondary" onClick={() => setDismissed(true)}>
          닫기
        </button>
      </div>
    </aside>
  );
}
