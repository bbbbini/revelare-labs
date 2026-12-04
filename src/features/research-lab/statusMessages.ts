export type ResearcherMutationAction = "create" | "delete";

export const formatResearcherMutationStatus = (
  action: ResearcherMutationAction,
  phase: string,
  researcherName: string,
): string => {
  const queued = phase === "queued";

  if (action === "create") {
    return queued
      ? `${researcherName} 연구원을 만들기 전에 실행 중인 작업이 끝나기를 기다리고 있습니다.`
      : `${researcherName} 연구원을 만들고 있습니다.`;
  }

  return queued
    ? `${researcherName} 연구원을 삭제하기 전에 실행 중인 작업이 끝나기를 기다리고 있습니다.`
    : `${researcherName} 연구원을 삭제하고 있습니다.`;
};
