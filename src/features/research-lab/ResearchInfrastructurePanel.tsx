"use client";

import { Boxes, Cpu, GitBranch, Server, ShieldCheck, Ticket, Activity } from "lucide-react";

type Source = "live" | "planned" | "unconnected";

const SOURCE_LABEL: Record<Source, string> = {
  live: "실제 연결",
  planned: "계획",
  unconnected: "미연결",
};

const ISOLATION_REQUIREMENTS = [
  "Linux 5.6 이상 호스트 · systrap 우선, KVM은 별도 검토",
  "기본 egress 차단",
  "host 파일과 비밀 값 mount 금지",
  "snapshot 후 폐기 가능한 VM",
  "실행 로그와 artifact 보존",
];

export function ResearchInfrastructurePanel({ runtimeConnected }: { runtimeConnected: boolean }) {
  return (
    <div className="research-shell-section">
      <p className="research-record-note">
        실제 연결, 계획, 미연결을 구분해 표시합니다. 미연결 항목은 동작 중인 것처럼 보이지 않습니다.
      </p>
      <div className="infra-grid">
        <InfraCard
          icon={<Server size={18} />}
          title="REVELARE Labs Runtime"
          source={runtimeConnected ? "live" : "unconnected"}
          statusText={runtimeConnected ? "연결됨 · 로컬 Node 실행" : "연결 끊김 · 복구 대기"}
          detail="연구 작업 요청, 결과 저장, 자동 연구 상태를 처리합니다."
        />
        <InfraCard
          icon={<Boxes size={18} />}
          title="Docker"
          source="planned"
          statusText="필수 아님 · 사용 안 함"
          detail="현재 로컬 Labs는 Node 기반이며 Docker가 없어도 동작합니다."
        />
        <InfraCard
          icon={<Cpu size={18} />}
          title="Kubernetes"
          source="unconnected"
          statusText="준비 중"
          detail="배포 대상 클러스터가 연결되지 않았습니다."
        />
        <InfraCard
          icon={<GitBranch size={18} />}
          title="CI/CD"
          source="unconnected"
          statusText="미연결"
          detail="빌드와 검증 파이프라인이 아직 연결되지 않았습니다."
        />
        <InfraCard
          icon={<Ticket size={18} />}
          title="Jira"
          source="unconnected"
          statusText="미연결"
          detail="이슈 추적 연동이 아직 없습니다."
        />
        <InfraCard
          icon={<Activity size={18} />}
          title="Grafana / Logs"
          source="unconnected"
          statusText="미연결"
          detail="관측 대시보드와 로그 수집이 아직 없습니다."
        />
        <InfraCard
          icon={<ShieldCheck size={18} />}
          title="격리 실행 노드"
          source="planned"
          statusText="계획 · 미연결"
          detail="동적 분석은 Mac에서 직접 실행하지 않고 폐기 가능한 격리 Linux VM에서만 수행하는 계획입니다."
        >
          <ul className="infra-checklist" aria-label="격리 실행 요건">
            {ISOLATION_REQUIREMENTS.map((requirement) => (
              <li key={requirement}>{requirement}</li>
            ))}
          </ul>
        </InfraCard>
        <InfraCard
          icon={<Server size={18} />}
          title="맥스 · Labs 플랫폼 운영"
          source="unconnected"
          statusText="준비 중 · 실제 연결 전"
          detail="운영 엔지니어 역할입니다. 연구원 인원 수에는 포함하지 않습니다."
        />
      </div>
    </div>
  );
}

function InfraCard({
  icon,
  title,
  source,
  statusText,
  detail,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  source: Source;
  statusText: string;
  detail: string;
  children?: React.ReactNode;
}) {
  return (
    <article className="infra-card">
      <div className="infra-card-header">
        <span aria-hidden>{icon}</span>
        <span className="infra-source" data-source={source}>
          {SOURCE_LABEL[source]}
        </span>
      </div>
      <h3>{title}</h3>
      <p>
        <strong>{statusText}</strong>
      </p>
      <p>{detail}</p>
      {children}
    </article>
  );
}
