/**
 * PrerequisitesStep — Tells users what they need before connecting.
 *
 * The product path uses the local Labs Runtime, so only its preparation is
 * listed. Compatibility runtimes remain an operator-only concern.
 */
import { CheckCircle2 } from "lucide-react";

const prerequisites = [
  {
    label: "Security Labs 자동 시작",
    detail:
      "앱 서버와 함께 연구 환경이 시작되고, 연결이 끊겨도 자동으로 다시 확인합니다.",
  },
  {
    label: "비공개 작업 공간",
    detail:
      "토큰, 대화, 작업 결과는 저장소 밖 비공개 폴더에 자동으로 준비됩니다.",
  },
  {
    label: "AI 제공자 로그인 확인",
    detail:
      "연구 작업을 실행하려면 이 컴퓨터의 Claude 또는 Codex CLI 로그인이 필요합니다.",
  },
] as const;

export const PrerequisitesStep = () => (
  <div className="space-y-2.5">
    <p className="text-[13px] leading-5 text-foreground">
      Security Labs는 앱과 함께 항상 준비됩니다. 사용자가 별도 서버를 실행하거나
      연결 정보를 입력할 필요가 없습니다.
    </p>

    <div className="space-y-1.5">
      {prerequisites.map(({ label, detail }) => (
        <div
          key={label}
          className="flex gap-2.5 rounded-lg border border-border bg-surface-2 px-3 py-2"
        >
          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
          <div className="min-w-0 flex-1">
            <p className="text-[12px] font-semibold text-foreground">{label}</p>
            <p className="mt-0.5 text-[12px] leading-4 text-muted-foreground">{detail}</p>
          </div>
        </div>
      ))}
    </div>

    <p className="text-[12px] leading-4 text-muted-foreground">
      앱을 다시 열어도 저장된 연구 작업과 결과는 그대로 유지됩니다.
    </p>
  </div>
);
