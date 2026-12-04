import { describe, expect, it } from "vitest";
import { formatResearcherMutationStatus } from "@/features/research-lab/statusMessages";

describe("research workspace status messages", () => {
  it.each([
    ["create", "queued", "민준 연구원을 만들기 전에"],
    ["create", "running", "민준 연구원을 만들고 있습니다."],
    ["delete", "queued", "민준 연구원을 삭제하기 전에"],
    ["delete", "running", "민준 연구원을 삭제하고 있습니다."],
  ] as const)("formats %s/%s in Korean", (action, phase, expected) => {
    expect(formatResearcherMutationStatus(action, phase, "민준")).toContain(
      expected,
    );
  });
});
