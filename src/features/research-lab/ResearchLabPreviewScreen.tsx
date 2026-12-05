"use client";

import { useState } from "react";
import { ResearchInfrastructurePanel } from "./ResearchInfrastructurePanel";
import { ResearchLab2D } from "./ResearchLab2D";
import { ResearchPerformancePanel } from "./ResearchPerformancePanel";
import { ResearchSettings } from "./ResearchSettings";
import { ResearchWorkPanel } from "./ResearchWorkPanel";
import { ResearchWorkspaceNavigation, type ResearchWorkspaceSection } from "./ResearchWorkspaceNavigation";
import { ResearchersPanel } from "./ResearchersPanel";
import { PREVIEW_AGENTS, PREVIEW_AUTOMATION, PREVIEW_QUEUE, PREVIEW_WORK } from "./previewData";

const TITLE = "REVELARE Security Labs";
const noop = () => {};

// Typed seed data for visual checks only. Nothing here calls the runtime or a provider.
export function ResearchLabPreviewScreen() {
  const [section, setSection] = useState<ResearchWorkspaceSection>("work");
  const [sectionOpen, setSectionOpen] = useState(false);
  const [taskOpen, setTaskOpen] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const selectedAgent = PREVIEW_AGENTS.find((agent) => agent.id === selectedAgentId);

  const openTaskFor = (agentId: string) => {
    setSelectedAgentId(agentId);
    setTaskOpen(true);
  };

  return (
    <div
      className="research-workspace lab-theme relative h-full w-full overflow-hidden"
      data-chat-open={taskOpen}
      data-panel-open={sectionOpen}
    >
      <p className="workspace-preview-badge">미리보기 데이터 · 실행 비활성</p>
      <ResearchWorkspaceNavigation
        open={sectionOpen}
        section={section}
        onSectionChange={(next) => {
          setSection(next);
          setSectionOpen(true);
        }}
        onCloseSection={() => setSectionOpen(false)}
        title={TITLE}
        connectionStatus="connected"
        researcherCount={PREVIEW_AGENTS.length}
        workingCount={0}
        taskOpen={taskOpen}
        onToggleTask={() => setTaskOpen((value) => !value)}
        queue={PREVIEW_QUEUE}
        automation={PREVIEW_AUTOMATION}
        panels={{
          work: (
            <ResearchWorkPanel
              agents={[]}
              durableWork={PREVIEW_WORK}
              historyError={null}
              connected
              automation={PREVIEW_AUTOMATION}
              onOpen={openTaskFor}
              onPrepare={() => setTaskOpen(true)}
            />
          ),
          results: (
            <ResearchWorkPanel
              agents={[]}
              durableWork={PREVIEW_WORK}
              historyError={null}
              connected
              resultsOnly
              onOpen={openTaskFor}
              onPrepare={() => setTaskOpen(true)}
            />
          ),
          researchers: (
            <ResearchersPanel agents={PREVIEW_AGENTS} connected onSelect={openTaskFor} />
          ),
          infrastructure: <ResearchInfrastructurePanel runtimeConnected />,
          performance: <ResearchPerformancePanel researcherCount={PREVIEW_AGENTS.length} />,
          settings: (
            <ResearchSettings
              title={TITLE}
              titleLoaded
              onTitleChange={noop}
              connected
              connecting={false}
              url=""
              token=""
              adapter="custom"
              error={null}
              onUrlChange={noop}
              onTokenChange={noop}
              onAdapterChange={noop}
              onConnect={noop}
              renderMode="lab"
              onRenderModeChange={noop}
            />
          ),
        }}
      />
      <section className="workspace-stage relative h-full min-h-0 min-w-0 overflow-hidden" aria-label="연구실 공간">
        <ResearchLab2D
          agents={PREVIEW_AGENTS}
          selectedAgentId={selectedAgentId}
          previewFallback
          renderMode="lab"
          onRenderModeChange={noop}
          officeTitle={TITLE}
          officeTitleLoaded
          gatewayStatus="connected"
          onAgentChatSelect={openTaskFor}
          remoteOfficeEnabled={false}
          remoteOfficeSourceKind="presence_endpoint"
          remoteOfficeLabel=""
          remoteOfficePresenceUrl=""
          remoteOfficeGatewayUrl=""
          remoteOfficeTokenConfigured={false}
          voiceRepliesEnabled={false}
          voiceRepliesVoiceId={null}
          voiceRepliesSpeed={1}
          voiceRepliesLoaded
        />
      </section>
      {taskOpen ? (
        <aside className="workspace-chat-dock" aria-label="작업 요청 미리보기">
          <section className="research-task-composer">
            <header>
              <h2>작업 요청</h2>
              <p>{selectedAgent ? `${selectedAgent.name}에게 요청` : "연구원을 선택해 주세요"}</p>
            </header>
            <label htmlFor="preview-task-request">작업 요청 내용</label>
            <textarea
              id="preview-task-request"
              disabled
              placeholder="미리보기에서는 작업을 실행하지 않습니다."
            />
            <button type="button" disabled>
              작업 요청
            </button>
          </section>
        </aside>
      ) : null}
    </div>
  );
}
