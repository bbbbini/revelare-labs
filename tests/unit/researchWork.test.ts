import { describe, expect, it } from "vitest";
import { agentStoreReducer, initialAgentStoreState, type AgentState } from "@/features/agents/state/store";
import { formatMetaMarkdown } from "@/lib/text/message-extract";
import { buildPersistedResearchWork, buildResearchAutomationState, buildResearchWork, buildResearchWorkDisplay, mergeResearchWork } from "@/features/research-lab/work";

function researcher(patch: Partial<AgentState> = {}): AgentState {
  const agent = agentStoreReducer(initialAgentStoreState, { type: "hydrateAgents", agents: [{agentId:"researcher-1",name:"연구원",sessionKey:"agent:researcher-1:main"}] }).agents[0];
  return {...agent, ...patch};
}

describe("research work from runtime conversation", () => {
  it("restores requests and results without depending on gateway lifecycle events", () => {
    const tasks = buildResearchWork([researcher({outputLines:[formatMetaMarkdown({role:"user",timestamp:1000}),"> 첫 요청",formatMetaMarkdown({role:"assistant",timestamp:2000}),"첫 결과","> 후속 요청","후속 결과"]})]);
    expect(tasks).toHaveLength(2);
    expect(tasks.find(task=>task.request==="첫 요청")).toMatchObject({result:"첫 결과",status:"completed",timestampMs:1000});
    expect(tasks.find(task=>task.request==="후속 요청")).toMatchObject({result:"후속 결과",status:"completed"});
  });
  it("keeps completed work distinct from the current failed or running request", () => {
    const agent=researcher({outputLines:["> 완료한 요청","완료한 결과","> 현재 요청"],status:"running"});
    expect(buildResearchWork([agent]).map(task=>task.status)).toEqual(["working","completed"]);
    expect(buildResearchWork([{...agent,status:"error"}]).map(task=>task.status)).toEqual(["error","completed"]);
    expect(buildResearchWork([{...agent,status:"idle"}])[0].status).toBe("unanswered");
  });
  it("does not invent work for empty conversations, queue entries or unpaired responses", () => {
    expect(buildResearchWork([researcher({outputLines:["이전 응답"],queuedMessages:["아직 전송하지 않은 요청"]})])).toEqual([]);
  });
  it("uses durable task state and keeps a newly submitted live request", () => {
    const agents = [researcher({outputLines:["> 오래된 검증 요청","검증 결과","> 저장된 요청","저장된 결과","> 방금 요청"],status:"running"})];
    const persisted = buildPersistedResearchWork([{
      id:"task-1", researcherId:"researcher-1", request:"저장된 요청", result:"저장된 결과",
      status:"completed", createdAt:1000, updatedAt:2000, artifact:{name:"task-1.md"}, error:null,
      project:{name:"CVEH",mode:"read-only"}, activity:{stage:"completed",label:"저장 완료"},
    }], agents);
    expect(persisted[0]).toMatchObject({
      status:"completed",artifactName:"task-1.md",durable:true,
      projectName:"CVEH",projectMode:"read-only",activityStage:"completed",activityLabel:"저장 완료",updatedAtMs:2000,
    });
    expect(mergeResearchWork(agents,persisted).map(task=>[task.request,task.status])).toEqual([
      ["저장된 요청","completed"],
      ["방금 요청","working"],
    ]);
  });
  it("restores durable failure details for retry", () => {
    const tasks = buildPersistedResearchWork([{
      id:"task-failed", researcherId:"researcher-1", request:"실패한 요청", result:"",
      status:"error", createdAt:2000, error:{code:"timeout",message:"시간 제한을 넘었습니다."},
    }],[researcher()]);
    expect(tasks[0]).toMatchObject({status:"error",errorCode:"timeout",errorMessage:"시간 제한을 넘었습니다."});
  });
  it("maps a durable running task to the live working state", () => {
    const tasks = buildPersistedResearchWork([{
      id:"task-running", researcherId:"researcher-1", request:"진행 중인 요청", result:"",
      status:"running", createdAt:3000, updatedAt:3100,
      project:{name:"CVEH",mode:"read-only"},
      activity:{stage:"checking",label:"CVEH 자료를 확인하고 있습니다."},
    }],[researcher({status:"running"})]);
    expect(tasks[0]).toMatchObject({status:"working",activityStage:"checking",projectName:"CVEH"});
  });
  it("normalizes automatic research state and task source", () => {
    expect(buildResearchAutomationState({
      enabled:true,status:"scheduled",intervalMinutes:60,maxRunsPerDay:24,
      runCountToday:1,nextRunAt:5000,lastCompletedAt:4000,lastError:null,
    })).toMatchObject({enabled:true,status:"scheduled",runCountToday:1,nextRunAt:5000});
    const tasks = buildPersistedResearchWork([{
      id:"task-auto", researcherId:"researcher-1", request:"자동 연구", result:"완료",
      status:"completed", source:"automation", createdAt:4000,
    }],[researcher()]);
    expect(tasks[0].source).toBe("automation");
  });
  it("builds a concise title, conclusion and next action from an existing result", () => {
    expect(buildResearchWorkDisplay({
      request:"[자동 연구] 긴 내부 지시문",
      projectName:"CVEH",
      source:"automation",
      result:"### 결론\nAP-HYP-003은 정적 근거만 있습니다.\n### 다음 안전한 작업\n격리 실행 준비를 확인합니다.",
    })).toEqual({
      title:"AP-HYP-003 권한 우회 검토",
      summary:"AP-HYP-003은 정적 근거만 있습니다.",
      nextAction:"격리 실행 준비 확인",
    });
  });
  it("reduces legacy CVEH explanations to decision and action values", () => {
    expect(buildResearchWorkDisplay({
      request:"[자동 연구] 긴 내부 지시문",
      projectName:"CVEH",
      source:"automation",
      result:[
        "### 결론",
        "AP-HYP-003은 0.93.0에서도 stale-role 경계 우회 가설로 소스 수준에서 지지됩니다. 다만 확인된 취약점이 아니라 계속 `boundary_bypass` 후보입니다.",
        "### 다음 안전한 작업",
        "Docker나 대상 코드를 실행하지 않고, 로컬에 존재하는 0.93.0 dependency/cache 자료의 해시와 출처를 읽기 전용으로 인벤토리해 공백을 확정합니다.",
      ].join("\n"),
    })).toEqual({
      title:"AP-HYP-003 권한 우회 검토",
      summary:"boundary_bypass 후보 · 소스 근거 확인",
      nextAction:"0.93.0 관련 자료 해시·출처 인벤토리",
    });
  });
});
