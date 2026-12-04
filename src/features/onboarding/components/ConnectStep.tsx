/**
 * ConnectStep — Security Labs runtime readiness within onboarding.
 *
 * Runtime selection, addresses, and credentials are operator concerns. The
 * onboarding path only reports whether the Security Labs runtime is ready and
 * lets the user retry the existing automatic connection.
 */
import {
  CheckCircle2,
  LoaderCircle,
  RefreshCw,
  WifiOff,
} from "lucide-react";

export type ConnectStepProps = {
  onConnect: () => void;
  connected: boolean;
  connecting: boolean;
  error: string | null;
};

export const ConnectStep = ({
  onConnect,
  connected,
  connecting,
  error,
}: ConnectStepProps) => {
  if (connected) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-8">
        <div className="flex h-12 w-12 items-center justify-center rounded-full bg-accent">
          <CheckCircle2 className="h-6 w-6 text-primary" />
        </div>
        <p className="text-sm font-semibold text-foreground">
          Security Labs가 준비되었습니다
        </p>
        <p className="text-xs text-muted-foreground">
          연구원과 저장된 작업을 불러올 수 있습니다.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div
        className="flex items-start gap-3 rounded-lg border border-border bg-surface-2 px-4 py-3.5"
        role="status"
        aria-live="polite"
      >
        {connecting ? (
          <LoaderCircle className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-primary" />
        ) : (
          <WifiOff className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
        )}
        <div>
          <p className="text-[13px] font-semibold text-foreground">
            {connecting
              ? "Security Labs를 확인하고 있습니다"
              : "Security Labs가 아직 준비되지 않았습니다"}
          </p>
          <p className="mt-1 text-[12px] leading-5 text-muted-foreground">
            {connecting
              ? "잠시만 기다리면 준비 상태를 자동으로 확인합니다."
              : "Security Labs가 자동으로 다시 시작됩니다. 잠시 후 확인하세요."}
          </p>
        </div>
      </div>

      {error ? (
        <p className="workspace-connect-error" role="alert">
          Security Labs를 시작하는 데 시간이 걸리고 있습니다. 잠시 후 다시
          확인하세요.
        </p>
      ) : null}

      <button
        type="button"
        className="ui-btn-primary inline-flex h-10 w-full items-center justify-center gap-2 px-4 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
        onClick={onConnect}
        disabled={connecting}
      >
        <RefreshCw className="h-3.5 w-3.5" />
        {connecting ? "확인 중…" : "다시 확인"}
      </button>
    </div>
  );
};
