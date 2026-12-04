import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {
  defaultStudioSettings,
  sanitizeStudioSettings,
} from "../../src/lib/studio/settings";

const expectWorkspaceWithoutHorizontalClipping = async (
  page: Page,
): Promise<void> => {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const selectors = [
          ".research-workspace",
          ".workspace-header",
          ".workspace-navigation",
          ".workspace-stage",
          ".workspace-content",
          ".workspace-content-body",
          ".research-settings",
          ".workspace-chat-dock > *",
        ];
        const clipped = selectors.flatMap((selector) =>
          Array.from(document.querySelectorAll<HTMLElement>(selector))
            .filter(
              (element) =>
                element.clientWidth > 0 &&
                element.scrollWidth > element.clientWidth + 1,
            )
            .map(
              (element) =>
                `${selector}:${element.scrollWidth}/${element.clientWidth}`,
            ),
        );
        if (document.documentElement.scrollWidth > innerWidth + 1) {
          clipped.push(
            `document:${document.documentElement.scrollWidth}/${innerWidth}`,
          );
        }
        const viewportSelectors = [
          ".workspace-header",
          ".workspace-navigation",
          ".workspace-stage",
          ".workspace-content",
          ".workspace-chat-dock",
          ".workspace-onboarding-dialog",
          ".workspace-event-console",
        ];
        for (const selector of viewportSelectors) {
          for (const element of document.querySelectorAll<HTMLElement>(
            selector,
          )) {
            const rect = element.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            if (
              rect.left < -1 ||
              rect.top < -1 ||
              rect.right > innerWidth + 1 ||
              rect.bottom > innerHeight + 1
            ) {
              clipped.push(
                `${selector}:viewport(${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.right)},${Math.round(rect.bottom)})`,
              );
            }
          }
        }
        return clipped;
      }),
    )
    .toEqual([]);
};

test("actual app routes lab selection, running status and task replies through the runtime", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  await page.addInitScript(() =>
    localStorage.setItem("hermes3d:onboarding:completed", "true"),
  );
  // Test interaction and runtime state without requiring private artwork.
  await page.route("**/api/office/research-lab", (route) =>
    route.fulfill({ json: { available: true } }),
  );
  const placeholder = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNc8AAAAASUVORK5CYII=",
    "base64",
  );
  await page.route("**/api/office/research-lab/assets/*", (route) =>
    route.fulfill({ contentType: "image/png", body: placeholder }),
  );
  await page.route("**/api/studio", async (route) =>
    route.fulfill({
      json: {
        settings: sanitizeStudioSettings({
          ...defaultStudioSettings(),
          gateway: {
            url: "http://127.0.0.1:7770",
            token: "",
            adapterType: "custom",
          },
        }),
      },
    }),
  );
  let submitted: unknown = null;
  let stateRequestCount = 0;
  let savedMessages: Array<{
    role: string;
    content: string;
    timestamp: number;
  }> = [];
  let savedTasks: Array<Record<string, unknown>> = [];
  let release: (() => void) | null = null;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/runtime/custom", async (route) => {
    const call = route.request().postDataJSON();
    const pathname = String(call.pathname).split("?")[0];
    if (pathname === "/health")
      return route.fulfill({ json: { ok: true, status: "ok" } });
    if (pathname === "/state") {
      if (stateRequestCount === 0) {
        stateRequestCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 1_200));
      }
      return route.fulfill({
        json: {
          identity: {
            name: "통합 연구원",
            role: "researcher",
            lane: "researcher-1",
            model_id: "test/model",
          },
          runtime: { name: "Lab test" },
        },
      });
    }
    if (pathname === "/registry")
      return route.fulfill({ json: { models: { "test/model": {} } } });
    if (pathname === "/v1/sessions/history")
      return route.fulfill({ json: { messages: savedMessages } });
    if (pathname === "/v1/research/tasks")
      return route.fulfill({ json: { tasks: savedTasks } });
    if (pathname === "/v1/chat/completions") {
      submitted = call.body;
      await held;
      savedMessages = [
        {
          role: "user",
          content: "입력 검증 항목을 검토해 주세요.",
          timestamp: 1700000000000,
        },
        {
          role: "assistant",
          content: "검토 결과: 입력 검증부터 확인하면 됩니다.",
          timestamp: 1700000001000,
        },
      ];
      savedTasks = [
        {
          id: "task-e2e",
          researcherId: "researcher-1",
          sessionId: "agent:researcher-1:main",
          request: "입력 검증 항목을 검토해 주세요.",
          result: "검토 결과: 입력 검증부터 확인하면 됩니다.",
          status: "completed",
          createdAt: 1700000000000,
          artifact: { name: "task-e2e.md" },
        },
      ];
      return route.fulfill({
        json: {
          choices: [
            {
              message: { content: "검토 결과: 입력 검증부터 확인하면 됩니다." },
            },
          ],
          history_saved: true,
          task_history_saved: true,
        },
      });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto("/office?renderer=lab");
  const loadingStatus = page
    .getByRole("status")
    .filter({ hasText: /Security Labs (준비 중|운영 중)/ });
  await expect(loadingStatus).toBeVisible({ timeout: 5_000 });
  const lab = page.getByTestId("research-lab");
  await expect(lab).toBeVisible({ timeout: 60000 });
  const frame = page.frameLocator('iframe[title="2.5D 연구실"]');
  await expect(frame.locator("canvas#layer-char")).toBeVisible();
  const loadingA11y = await new AxeBuilder({ page })
    .include(".research-workspace")
    .exclude('iframe[title="2.5D 연구실"]')
    .analyze();
  expect(loadingA11y.violations).toEqual([]);
  await expect
    .poll(async () =>
      page
        .frames()
        .find((f) => f.url().includes("/research-lab/index.html"))
        ?.evaluate(
          () =>
            (
              window as unknown as {
                MV: { agentSlots: () => { id: string }[] };
              }
            ).MV.agentSlots().length,
        ),
    )
    .toBe(1);
  const scene = page
    .frames()
    .find((f) => f.url().includes("/research-lab/index.html"))!;
  const sceneHit = await scene.evaluate(() => {
    const mv = (
      window as unknown as {
        MV: {
          roiFinn: () => number[];
          spec: { stage: { W: number; H: number } };
        };
      }
    ).MV;
    const hitBox = mv.roiFinn();
    const stageBox = document.getElementById("stage")!.getBoundingClientRect();
    return {
      x: ((hitBox[0] + hitBox[2]) / 2 / mv.spec.stage.W) * stageBox.width,
      y: ((hitBox[1] + hitBox[3]) / 2 / mv.spec.stage.H) * stageBox.height,
    };
  });
  const composer = page.getByRole("textbox", { name: "작업 요청 내용" });
  await expect
    .poll(
      async () => {
        if (await composer.isVisible()) return true;
        await scene.locator("#stage").click({ position: sceneHit });
        return false;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  await expect(frame.getByRole("combobox", { name: "공간 보기" })).toHaveValue(
    "selected",
  );
  await frame.getByRole("combobox", { name: "공간 보기" }).selectOption("all");
  await composer.fill("입력 검증 항목을 검토해 주세요.");
  await page.getByRole("button", { name: "작업 요청", exact: true }).click();
  await expect.poll(() => submitted).not.toBeNull();
  await expect(
    lab.getByRole("button", { name: /통합 연구원 · 작업 중/ }),
  ).toBeVisible();
  await expect
    .poll(() =>
      scene.evaluate(
        () =>
          (
            window as unknown as {
              MV: { agentSlots: () => { status: string }[] };
            }
          ).MV.agentSlots()[0].status,
      ),
    )
    .toBe("working");
  release!();
  await expect(
    page.getByText("검토 결과: 입력 검증부터 확인하면 됩니다.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    lab.getByRole("button", { name: /통합 연구원 · 대기/ }),
  ).toBeVisible();
  await expect
    .poll(() =>
      scene.evaluate(
        () =>
          (
            window as unknown as {
              MV: { agentSlots: () => { status: string }[] };
            }
          ).MV.agentSlots()[0].status,
      ),
    )
    .toBe("idle");
  expect(submitted).toMatchObject({
    session_id: "agent:researcher-1:main",
    messages: [{ role: "user", content: "입력 검증 항목을 검토해 주세요." }],
  });
  await page
    .locator(".workspace-header")
    .getByRole("button", { name: "연구 요청", exact: true })
    .click();
  const navigation = page.getByRole("navigation", { name: "연구실 메뉴" });
  for (const legacy of [
    "작업 보드",
    "일정·절차",
    "사용 현황",
    "실행 기록",
    "연구 도구",
  ]) {
    await expect(
      navigation.getByRole("button", { name: legacy, exact: true }),
    ).toHaveCount(0);
  }
  await navigation
    .getByRole("button", { name: "연구 작업", exact: true })
    .click();
  await expect(
    page.getByRole("heading", {
      name: "입력 검증 항목을 검토해 주세요",
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByText("응답 받음", { exact: true })).toBeVisible();
  await navigation
    .getByRole("button", { name: "연구 결과", exact: true })
    .click();
  await page.getByText("전체 결과 보기", { exact: true }).click();
  await expect(
    page.locator(".research-work-result").getByText("검토 결과: 입력 검증부터 확인하면 됩니다.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByText("비공개 산출물 · task-e2e.md", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "결과 재활용", exact: true }).click();
  await expect(composer).toHaveValue(/다음 연구 결과를 바탕으로 후속 작업/);
  await page
    .locator(".workspace-header")
    .getByRole("button", { name: "연구 요청", exact: true })
    .click();
  const settingsTrigger = navigation.getByRole("button", {
    name: "설정",
    exact: true,
  });
  await settingsTrigger.click();
  await expect(
    page.getByText("연구 환경을 한곳에서 관리합니다", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "설정", exact: true }),
  ).toBeFocused();
  await expect(
    page.getByRole("heading", { name: "작업 런타임", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "화면과 관리 도구", exact: true }),
  ).toBeVisible();
  await expect(navigation.locator('[aria-current="page"]')).toHaveCount(1);
  await expect(
    page.getByText("Security Labs가 준비되었습니다", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("combobox", { name: "런타임 종류" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("textbox", { name: "런타임 주소" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("textbox", { name: "연구실 이름" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "런타임 도구", exact: true }),
  ).toHaveCount(0);
  const settingsA11y = await new AxeBuilder({ page })
    .include(".research-workspace")
    .analyze();
  expect(settingsA11y.violations).toEqual([]);
  await page.getByRole("button", { name: "연결 진단", exact: true }).click();
  const eventConsole = page.getByRole("region", {
    name: "연구원 이벤트 콘솔",
  });
  await expect(eventConsole).toBeVisible();
  await eventConsole.getByRole("button", { name: "펼치기" }).click();
  await expect(
    eventConsole.getByRole("textbox", { name: "이벤트 검색" }),
  ).toBeVisible();
  const consoleA11y = await new AxeBuilder({ page })
    .include(".research-workspace")
    .analyze();
  expect(consoleA11y.violations).toEqual([]);
  await page.getByRole("button", { name: "연결 진단", exact: true }).click();
  await expect(eventConsole).toBeHidden();
  const reopenOnboarding = page.getByRole("button", {
    name: "시작 안내 다시 보기",
    exact: true,
  });
  await reopenOnboarding.click();
  const reopenedOnboarding = page.getByRole("dialog", {
    name: /REVELARE Security Labs/,
  });
  await expect(reopenedOnboarding).toBeVisible();
  await expect(
    reopenedOnboarding.getByRole("button", { name: "나중에 계속" }),
  ).toBeFocused();
  await expect(reopenedOnboarding.locator('[aria-current="step"]')).toHaveCount(
    1,
  );
  await page.keyboard.press("Escape");
  await expect(reopenedOnboarding).toBeHidden();
  await expect(reopenOnboarding).toBeFocused();
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("hermes3d:onboarding:state")),
    )
    .toBe("completed");
  await page.getByRole("button", { name: "연구실로 돌아가기" }).click();
  await expect(settingsTrigger).toBeFocused();
  await page.setViewportSize({ width: 1050, height: 800 });
  await expectWorkspaceWithoutHorizontalClipping(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await navigation.getByRole("button", { name: "더보기", exact: true }).click();
  await navigation.getByRole("button", { name: "연구원", exact: true }).click();
  await page
    .getByRole("button", { name: /통합 연구원.*새 연구 요청/ })
    .click();
  await expect(composer).toBeVisible();
  const mobileChatA11y = await new AxeBuilder({ page })
    .include(".research-workspace")
    .analyze();
  expect(mobileChatA11y.violations).toEqual([]);
  await page
    .locator(".workspace-header")
    .getByRole("button", { name: "연구 요청", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "연구원", exact: true }),
  ).toBeVisible();
  await navigation.getByRole("button", { name: "더보기", exact: true }).click();
  await navigation.getByRole("button", { name: "설정", exact: true }).click();
  await expect(
    page.getByRole("textbox", { name: "연구실 이름" }),
  ).toBeVisible();
  const mobileSettingsA11y = await new AxeBuilder({ page })
    .include(".research-workspace")
    .analyze();
  expect(mobileSettingsA11y.violations).toEqual([]);
  await expect(navigation.locator('[aria-current="page"]')).toHaveCount(1);
  await navigation.getByRole("button", { name: "연구실", exact: true }).click();
  await expect(lab).toBeVisible();
  await expectWorkspaceWithoutHorizontalClipping(page);
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(lab).toBeVisible();
  await expectWorkspaceWithoutHorizontalClipping(page);
  await page.reload();
  await page
    .getByRole("navigation", { name: "연구실 메뉴" })
    .getByRole("button", { name: "연구 작업", exact: true })
    .click();
  await expect(
    page.getByRole("heading", {
      name: "입력 검증 항목을 검토해 주세요",
      exact: true,
    }),
  ).toBeVisible({ timeout: 15000 });
  await page.getByText("전체 결과 보기", { exact: true }).click();
  await expect(
    page.locator(".research-work-result").getByText("검토 결과: 입력 검증부터 확인하면 됩니다.", {
      exact: true,
    }),
  ).toBeVisible();
  await page.evaluate(() => {
    localStorage.setItem("hermes3d:onboarding:state", "dismissed");
    localStorage.setItem("hermes3d:onboarding:last-step", "prerequisites");
    localStorage.removeItem("hermes3d:onboarding:completed");
  });
  await page.reload();
  const resumedNavigation = page.getByRole("navigation", {
    name: "연구실 메뉴",
  });
  await resumedNavigation
    .getByRole("button", { name: "설정", exact: true })
    .click();
  await page
    .getByRole("button", { name: "시작 안내 이어보기", exact: true })
    .click();
  const resumedOnboarding = page.getByRole("dialog", {
    name: "시작하기 전에",
  });
  await expect(
    resumedOnboarding.getByRole("progressbar", { name: "시작 안내 진행률" }),
  ).toHaveAttribute("aria-valuenow", "2");
  await expect(
    resumedOnboarding.getByRole("heading", {
      name: "시작하기 전에",
      exact: true,
    }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(resumedOnboarding).toBeHidden();
  expect(
    consoleErrors.filter((message) => message.includes("Maximum update depth")),
  ).toEqual([]);
});

test("first visit explains research work and exposes focused Security Labs recovery", async ({
  page,
}) => {
  await page.route("**/api/studio", (route) =>
    route.fulfill({
      json: {
        settings: sanitizeStudioSettings({
          ...defaultStudioSettings(),
          gateway: {
            url: "http://127.0.0.1:7772",
            token: "",
            adapterType: "custom",
          },
        }),
      },
    }),
  );
  await page.route("**/api/runtime/custom", (route) =>
    route.fulfill({ status: 503, json: { error: "런타임 오프라인" } }),
  );
  await page.goto("/office?renderer=lab");
  const onboarding = page.getByRole("dialog", {
    name: /REVELARE Security Labs/,
  });
  await expect(onboarding).toBeVisible();
  await expect(
    onboarding.getByRole("progressbar", { name: "시작 안내 진행률" }),
  ).toHaveAttribute("aria-valuenow", "1");
  await expect(
    onboarding.getByText("작업과 결과 확인", { exact: true }),
  ).toBeVisible();
  await expect(onboarding.locator('[aria-current="step"]')).toHaveCount(1);
  await expect(
    onboarding.getByRole("button", { name: "나중에 계속" }),
  ).toBeFocused();
  for (let index = 0; index < 10; index += 1) {
    await page.keyboard.press("Tab");
    expect(
      await onboarding.evaluate((dialog) =>
        dialog.contains(document.activeElement),
      ),
    ).toBe(true);
  }
  await page.keyboard.press("Shift+Tab");
  expect(
    await onboarding.evaluate((dialog) =>
      dialog.contains(document.activeElement),
    ),
  ).toBe(true);
  const onboardingA11y = await new AxeBuilder({ page })
    .include(".research-workspace")
    .analyze();
  expect(onboardingA11y.violations).toEqual([]);
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(onboarding).toBeVisible();
  await expectWorkspaceWithoutHorizontalClipping(page);
  const onboardingBounds = await onboarding.boundingBox();
  expect(onboardingBounds).not.toBeNull();
  expect(onboardingBounds!.height).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1280, height: 720 });
  await onboarding.getByRole("button", { name: "나중에 계속" }).click();
  await expect(
    page.getByRole("heading", { name: "Security Labs 시작하기" }),
  ).toBeVisible();
  await expect(page.getByText(/npm run/)).toHaveCount(0);
  await expect(page.getByRole("combobox")).toHaveCount(0);
  await expect(page.getByRole("textbox")).toHaveCount(0);
  await expect(page.getByText("Hermes Gateway")).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    page.getByRole("button", { name: "다시 확인", exact: true }),
  ).toBeVisible();
  await expectWorkspaceWithoutHorizontalClipping(page);
});
