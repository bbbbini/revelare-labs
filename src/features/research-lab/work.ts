import type { AgentState } from "@/features/agents/state/store";
import { buildFinalAgentChatItems } from "@/features/agents/components/chatItems";

export type ResearchWork = {
  id: string;
  agentId: string;
  agentName: string;
  title: string;
  request: string;
  result: string;
  summary?: string | null;
  nextAction?: string | null;
  timestampMs: number | null;
  status: "working" | "completed" | "error" | "unanswered";
  errorCode?: string | null;
  errorMessage?: string | null;
  artifactName?: string | null;
  projectName?: string | null;
  projectMode?: string | null;
  activityStage?: string | null;
  activityLabel?: string | null;
  updatedAtMs?: number | null;
  source?: "manual" | "automation";
  durable?: boolean;
};

export type ResearchAutomationState = {
  enabled: boolean;
  status: "scheduled" | "running" | "paused";
  intervalMinutes: number;
  maxRunsPerDay: number;
  runCountToday: number;
  nextRunAt: number | null;
  lastCompletedAt: number | null;
  lastErrorCode: string | null;
  consecutiveFailures: number;
  maxConsecutiveFailures: number;
};

/** Labs runtime policy: one active research run and at most four queued requests. */
export const RESEARCH_QUEUE_POLICY = { concurrency: 1, maxWaiting: 4 } as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

const stringValue = (value: unknown): string =>
  typeof value === "string" ? value : "";

const finiteNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const cleanDisplayText = (value: unknown, maxLength: number): string => {
  const text = stringValue(value)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_>#]/g, "")
    .replace(/^\s*[-+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= maxLength) return text;
  const prefix = text.slice(0, Math.max(1, maxLength - 1));
  const wordEnd = prefix.lastIndexOf(" ");
  const clipped = wordEnd >= Math.floor(maxLength * 0.65)
    ? prefix.slice(0, wordEnd)
    : prefix;
  return `${clipped.trimEnd()}…`;
};

const resultSection = (result: string, names: string[]): string => {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const collected: string[] = [];
  let active = false;
  for (const line of result.split(/\r?\n/)) {
    const heading = line.match(/^#{1,6}\s+(.+?)\s*$/);
    if (heading) {
      if (active) break;
      active = wanted.has(heading[1].trim().toLowerCase());
    } else if (active && line.trim()) {
      collected.push(line.trim());
    }
  }
  return cleanDisplayText(collected.join(" "), 360);
};

const conciseSentences = (value: unknown, count: number, maxLength: number): string => {
  const text = cleanDisplayText(value, 2_000);
  const sentences = text.split(/(?<=[.!?。])\s+/).filter(Boolean);
  return cleanDisplayText(sentences.slice(0, count).join(" ") || text, maxLength);
};

const compactConclusion = (value: unknown, result: string): string => {
  const candidate = result.match(
    /확인된\s+취약점이\s*아니라(?:\s*계속)?\s*`?([a-z][a-z0-9_-]+)`?\s*후보/i,
  );
  if (candidate && /소스\s*수준에서\s*지지|정적\s*근거/i.test(result)) {
    return `${candidate[1]} 후보 · 소스 근거 확인`;
  }
  const activeTarget = result.match(
    /유일한\s+활성\s+대상은\s+`?([^`\s]+)`?\s+(\d+\.\d+\.\d+)/i,
  );
  if (activeTarget && /보고\s*가능한\s*후보(?:는|\s*)\s*0건/i.test(result)) {
    const name = activeTarget[1].split("/").at(-1);
    return `${name} ${activeTarget[2]} 조사 중 · 보고 가능 후보 0건`;
  }
  const finding = conciseSentences(value, 1, 500);
  const version = finding.match(/\b\d+\.\d+\.\d+\b/)?.[0];
  const clauses = finding.split(/(?:하지만|지만|그러나|다만)\s+/);
  let core = clauses.at(-1) || finding;
  core = core
    .replace(/^전체\s+/i, "")
    .replace(/(?:은|는|이|가)\s+오프라인으로\s+/i, " 오프라인 ")
    .replace(/완비되지\s*않았습니다\.?$/i, "미완비")
    .replace(/완료되지\s*않았습니다\.?$/i, "미완료")
    .replace(/확인되지\s*않았습니다\.?$/i, "미확인")
    .replace(/준비되지\s*않았습니다\.?$/i, "미준비")
    .replace(/충분하지\s*않습니다\.?$/i, "불충분");
  if (version && !core.includes(version)) core = `${version} · ${core}`;
  return cleanDisplayText(core, 70);
};

const compactNextAction = (value: unknown): string => {
  let text = cleanDisplayText(value, 1_000)
    .replace(/^(?:[^,]{1,90}(?:하지\s*않고|없이|금지하고|차단한\s*채|유지한\s*채|제외한\s*채),\s*)+/i, "")
    .replace(/^로컬에\s+존재하는\s+/i, "")
    .trim();
  const inventoryVersion = text.match(
    /\b(\d+\.\d+\.\d+)\b[\s\S]*?(?:해시와\s*출처|출처와\s*해시)[\s\S]*?인벤토리/i,
  );
  if (inventoryVersion) return `${inventoryVersion[1]} 관련 자료 해시·출처 인벤토리`;
  const missingObjects = text.match(
    /누락\s+객체\s+(\d+)개[\s\S]*?빌드\s+대상\s+경로(?:와|과)?\s+대조/i,
  );
  if (missingObjects) return `누락 객체 ${missingObjects[1]}개 · 빌드 대상 경로 대조`;
  const action = text.match(
    /^(.{1,90}?)(?:을|를)\s+(?:읽기\s*전용으로\s+)?(확정|확인|검토|분석|인벤토리|대조|분류|수집|점검|검증)(?:하는|해|하여|합니다|하십시오|하세요|할).*$/i,
  );
  if (action) text = `${action[1]} ${action[2]}`;
  return conciseSentences(text, 1, 78);
};

export function buildResearchWorkDisplay({
  request,
  result = "",
  projectName,
  source = "manual",
  saved,
}: {
  request: string;
  result?: string;
  projectName?: string | null;
  source?: "manual" | "automation";
  saved?: unknown;
}): { title: string; summary: string; nextAction: string } {
  const display = isRecord(saved) ? saved : null;
  const explicitTitle = result.match(/^\s*작업명\s*:\s*(.+)$/im)?.[1];
  const hypothesis = result.match(/\b[A-Z][A-Z0-9]*-HYP-\d+\b/)?.[0];
  const conciseRequest = cleanDisplayText(request, 200);
  let title = conciseRequest.split(/[.!?。]/)[0]?.trim() || "연구 작업";
  if (source === "automation") {
    title = hypothesis
      ? `${hypothesis} 권한 우회 검토`
      : `${projectName || "프로젝트"} 다음 안전 작업 연구`;
  } else if (/프로젝트\s*상태/.test(conciseRequest)) {
    title = `${projectName || "프로젝트"} 프로젝트 상태 확인`;
  }
  const explicitConclusion = result.match(/^\s*핵심\s*결론\s*:\s*(.+)$/im)?.[1];
  const conclusion = explicitConclusion || resultSection(result, ["결론", "핵심 결론"]);
  const explicitNextAction = result.match(/^\s*다음\s*작업\s*:\s*(.+)$/im)?.[1];
  const nextAction = explicitNextAction ||
    resultSection(result, ["다음 작업", "다음 안전한 작업"]) ||
    result.match(/(?:^|\n)\s*(?:\d+[.)]\s*)?다음\s*안전한\s*작업은\s+(.+?)(?=\n|$)/im)?.[1];
  const fallbackSummary = result
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .slice(0, 2)
    .join(" ");
  return {
    title: cleanDisplayText(
      explicitTitle || (source === "automation" && hypothesis ? title : display?.title) || title,
      48,
    ),
    summary: display?.summary
      ? compactConclusion(display.summary, result)
      : explicitConclusion
        ? conciseSentences(explicitConclusion, 1, 90)
        : compactConclusion(conclusion || fallbackSummary, result),
    nextAction: display?.nextAction
      ? compactNextAction(display.nextAction)
      : explicitNextAction
        ? conciseSentences(explicitNextAction, 1, 78)
        : compactNextAction(nextAction),
  };
}

export function buildResearchAutomationState(value: unknown): ResearchAutomationState | null {
  if (!isRecord(value) || typeof value.enabled !== "boolean") return null;
  const rawStatus = stringValue(value.status);
  const status: ResearchAutomationState["status"] =
    rawStatus === "running" || rawStatus === "paused" ? rawStatus : "scheduled";
  const error = isRecord(value.lastError) ? value.lastError : null;
  return {
    enabled: value.enabled,
    status,
    intervalMinutes: finiteNumber(value.intervalMinutes) ?? 60,
    maxRunsPerDay: finiteNumber(value.maxRunsPerDay) ?? 24,
    runCountToday: finiteNumber(value.runCountToday) ?? 0,
    nextRunAt: finiteNumber(value.nextRunAt),
    lastCompletedAt: finiteNumber(value.lastCompletedAt),
    lastErrorCode: error ? stringValue(error.code) || null : null,
    consecutiveFailures: finiteNumber(value.consecutiveFailures) ?? 0,
    maxConsecutiveFailures: finiteNumber(value.maxConsecutiveFailures) ?? 3,
  };
}

/** Normalize task records returned by the private Labs Runtime. */
export function buildPersistedResearchWork(records: unknown[], agents: AgentState[]): ResearchWork[] {
  const nameByAgentId = new Map(agents.map((agent) => [agent.agentId, agent.name]));
  return records.flatMap((value): ResearchWork[] => {
    if (!isRecord(value)) return [];
    const id = stringValue(value.id).trim();
    const agentId = stringValue(value.researcherId).trim();
    const request = stringValue(value.request).trim();
    const rawStatus = stringValue(value.status);
    if (!id || !agentId || !request || !["running", "completed", "error"].includes(rawStatus)) return [];
    const status: ResearchWork["status"] = rawStatus === "running" ? "working" : rawStatus as ResearchWork["status"];
    const error = isRecord(value.error) ? value.error : null;
    const artifact = isRecord(value.artifact) ? value.artifact : null;
    const project = isRecord(value.project) ? value.project : null;
    const source = value.source === "automation" ? "automation" : "manual";
    const activity = isRecord(value.activity) ? value.activity : null;
    const createdAt = typeof value.createdAt === "number" && Number.isFinite(value.createdAt)
      ? value.createdAt
      : null;
    const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)
      ? value.updatedAt
      : null;
    const result = stringValue(value.result);
    const display = buildResearchWorkDisplay({
      request,
      result,
      projectName: project ? stringValue(project.name) || null : null,
      source,
      saved: value.display,
    });
    return [{
      id,
      agentId,
      agentName: nameByAgentId.get(agentId) ?? agentId,
      title: display.title,
      request,
      result,
      summary: display.summary || null,
      nextAction: display.nextAction || null,
      timestampMs: createdAt,
      status,
      errorCode: error ? stringValue(error.code) || null : null,
      errorMessage: error ? stringValue(error.message) || null : null,
      artifactName: artifact ? stringValue(artifact.name) || null : null,
      projectName: project ? stringValue(project.name) || null : null,
      projectMode: project ? stringValue(project.mode) || null : null,
      activityStage: activity ? stringValue(activity.stage) || null : null,
      activityLabel: activity ? stringValue(activity.label) || null : null,
      updatedAtMs: updatedAt,
      source,
      durable: true,
    }];
  }).sort((a, b) => (b.timestampMs ?? 0) - (a.timestampMs ?? 0));
}

/** Derive work from the same restored conversation used to send follow-up requests. */
export function buildResearchWork(agents: AgentState[]): ResearchWork[] {
  const work: ResearchWork[] = [];
  for (const agent of agents) {
    const items = buildFinalAgentChatItems({ outputLines: agent.outputLines, showThinkingTraces: false, toolCallingEnabled: false });
    const agentWork: ResearchWork[] = [];
    for (const [index, item] of items.entries()) {
      if (item.kind === "user") {
        const display = buildResearchWorkDisplay({ request: item.text });
        agentWork.push({ id: `${agent.agentId}:${agent.sessionKey}:${index}`, agentId: agent.agentId, agentName: agent.name,
          title: display.title, request: item.text, result: "", timestampMs: item.timestampMs ?? null, status: "unanswered" });
      } else if (item.kind === "assistant" && agentWork.length) {
        const task = agentWork[agentWork.length - 1];
        task.result = [task.result, item.text].filter(Boolean).join("\n\n");
        const display = buildResearchWorkDisplay({ request: task.request, result: task.result });
        task.title = display.title;
        task.summary = display.summary || null;
        task.nextAction = display.nextAction || null;
        task.status = "completed";
      }
    }
    const latest = agentWork.at(-1);
    if (latest && agent.status === "error") latest.status = "error";
    else if (latest && agent.status === "running") latest.status = "working";
    work.push(...agentWork.reverse());
  }
  return work.sort((a, b) => (b.timestampMs ?? 0) - (a.timestampMs ?? 0));
}

/** Keep durable history authoritative while including a just-submitted live request. */
export function mergeResearchWork(agents: AgentState[], persisted: ResearchWork[] | null): ResearchWork[] {
  const live = buildResearchWork(agents);
  if (persisted === null) return live;
  const unmatched = [...persisted];
  const liveOnly: ResearchWork[] = [];
  // Pair oldest occurrences first. If an identical request has just been
  // retried but is not yet in durable history, the newest live occurrence
  // remains visible as running instead of replacing an older completed task.
  for (const task of [...live].reverse()) {
    let matchIndex = -1;
    for (let index = unmatched.length - 1; index >= 0; index -= 1) {
      const saved = unmatched[index];
      if (saved.agentId === task.agentId && saved.request === task.request) {
        matchIndex = index;
        break;
      }
    }
    if (matchIndex >= 0) unmatched.splice(matchIndex, 1);
    else if (task.status !== "completed") liveOnly.push(task);
  }
  return [...persisted, ...liveOnly].sort((a, b) => (b.timestampMs ?? 0) - (a.timestampMs ?? 0));
}
