"use client";

import { useState } from "react";
import type { GatewayConnectionState } from "@/lib/gateway/GatewayClient";

type Props = {
  status: GatewayConnectionState["status"];
  error: string | null;
  expanded: boolean;
  onConnect: () => void;
};

export function ResearchRuntimeNotice({ status, error, expanded, onConnect }: Props) {
  const [dismissed, setDismissed] = useState(false);
  if (status === "connected" || dismissed) return null;

  if (!expanded) {
    return (
      <aside className="workspace-runtime-notice" data-variant="compact" aria-label="Security Labs 준비 상태">
        <p>Security Labs를 준비하고 있습니다. 연구실 공간은 계속 열려 있습니다.</p>
        <button type="button" className="ui-btn-secondary" onClick={() => setDismissed(true)}>
          닫기
        </button>
      </aside>
    );
  }

  return (
    <aside
      className="workspace-runtime-notice"
      data-variant="expanded"
      aria-labelledby="runtime-notice-title"
    >
      <div>
        <h2 id="runtime-notice-title">Security Labs 시작하기</h2>
        <p>
          연구실 공간과 메뉴는 계속 사용할 수 있습니다. 작업 실행과 자동화는 Runtime이 연결된 뒤 열립니다.
        </p>
        {error ? <p className="workspace-runtime-notice-error">{error}</p> : null}
      </div>
      <div className="workspace-runtime-notice-actions">
        <button
          type="button"
          className="ui-btn-primary"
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
