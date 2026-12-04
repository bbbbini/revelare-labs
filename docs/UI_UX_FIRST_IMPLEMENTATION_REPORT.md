# UI/UX 1차 구현 결과 보고서

- 작성일: 2026-11-28
- 구현 범위: 디자인 토큰, 공통 워크스페이스 셸, 온보딩, 연구실 설정
- 보호 범위: 연구실 장면, 연구 작업/결과 동작, Gateway 및 Hermes 외부 계약

> 후속 독립 평가의 P0 3개 항목은 모두 개선됐다. 최종 상태와 최신 검증 결과는 `UI_UX_P0_REMEDIATION_REPORT.md`를 기준으로 한다.

## 1. 구현 결과

완성된 연구실을 시각적 기준으로 삼아 연구실과 함께 보이는 공통 UI를 `Warm Technical Lab / Calm Operations` 방향으로 통합했다. 아이보리 표면, 올리브 액센트, 차콜 텍스트를 공통 토큰으로 만들고 헤더, 내비게이션, 상태 표시, 설정, 온보딩에 동일하게 적용했다.

연구실 장면과 연구 작업 핵심 기능은 변경하지 않았다. 프런트엔드 UI만 수정했으며 백엔드, Gateway 프로토콜, Hermes HTTP API 계약에는 변경이 없다.

## 2. 주요 변경 사항

### 2.1 시맨틱 디자인 토큰

`src/app/workspace.css`에 다음 의미 단위 토큰을 추가했다.

- 캔버스, 크롬, 기본/보조 패널
- 기본/강조 테두리
- 기본/보조/약한 텍스트
- 액센트, 호버, 연결 경고, 오류
- 소프트/다이얼로그 그림자
- 3단계 모서리 반경과 공통 모션 시간

공통 셸은 원시 색상값 대신 이 토큰을 사용한다. 후속 화면을 같은 시스템으로 이전할 수 있는 기반을 마련했다.

### 2.2 공통 워크스페이스 셸

- 헤더에 `연구 운영 / 현재 영역` 계층을 추가했다.
- 런타임 연결, 연구원 수, 작업 중 상태를 하나의 실시간 상태 묶음으로 통합했다.
- 작업 대화 버튼에 열림 상태가 시각적으로 드러나도록 했다.
- 내비게이션의 현재 위치를 색상과 왼쪽 표시선으로 구분했다.
- 섹션 헤더에 일관된 eyebrow, 제목, 설명 구조를 적용했다.
- 포커스 표시, 최소 조작 높이, 반응형 레이아웃을 유지했다.

### 2.3 연구실 설정

기존의 연속된 폼을 다음 세 카드로 재구성했다.

1. 연구실 정보
2. 작업 런타임
3. 화면과 관리 도구

연결 상태를 상단 요약과 런타임 카드에서 확인할 수 있고, 오류는 원인과 연결된 영역 안에서 표시된다. 연구원 추가, 런타임 도구, 연결 진단은 설명이 포함된 작업 카드로 변경했다.

데스크톱에서는 런타임 종류와 주소를 나란히 보여 주고, 모바일에서는 한 열로 전환한다. 하단 내비게이션과 겹치지 않으며 설정 본문만 스크롤된다.

### 2.4 온보딩

- 데스크톱에 6단계 진행 레일을 추가했다.
- 모바일에서는 진행 레일을 제거하고 단일 열 흐름으로 전환했다.
- 현재 단계와 전체 진행률을 시각적·접근성 정보로 동시에 제공한다.
- 본문만 스크롤하고 이전/다음 버튼은 하단에 유지한다.
- 앰버 중심 색상을 연구실의 올리브 액센트로 통일했다.
- 화살표 아이콘 의존을 제거하고 버튼 문구만으로 행동을 명확히 했다.
- `연구원가`, `연구원를`, `연구팀가` 등 잘못된 한국어 조사를 수정했다.
- 기술 용어보다 준비, 연결, 연구원 확인, 작업 시작의 사용자 흐름이 먼저 보이도록 문구를 정리했다.

## 3. 반응형 및 접근성

- 시각 점검 해상도: 1440×960, 390×844
- 2px 포커스 링과 3px 오프셋 유지
- 주요 아이콘 버튼 40×40px, 내비게이션 항목 44px 이상 유지
- 연결 상태에 `aria-live` 적용
- 온보딩에 dialog 이름, 설명, progressbar 값 제공
- 현재 내비게이션 항목은 항상 하나만 `aria-current="page"`로 노출
- `prefers-reduced-motion` 기존 지원 유지
- 모바일 온보딩은 `100dvh`와 safe-area를 고려

Sites의 반응형·타이포그래피·접근성 지침을 적용하되, 기존 연구실의 정보 밀도와 브랜드 성격을 보존했다.

## 4. 검증 결과

| 검증 | 결과 |
| --- | --- |
| 변경 파일 ESLint | 통과 |
| 전체 ESLint | 오류 0건, 경고 30건 |
| TypeScript `tsc --noEmit` | 통과 |
| Vitest 전체 | 198개 파일, 1,293개 테스트 통과 |
| Playwright 연구실 E2E | 2개 시나리오 통과 |
| Next.js 프로덕션 빌드 | 통과 |
| 데스크톱/모바일 수동 시각 점검 | 통과 |

전체 ESLint 경고 30건은 연구실 장면 스크립트와 기존 컴포넌트의 미사용 변수, 훅 의존성, `<img>` 사용 등에 남아 있다. 이번 변경 파일에서는 린트 경고가 발생하지 않았다.

## 5. 변경 파일

- `src/app/workspace.css`
- `src/features/research-lab/ResearchWorkspaceNavigation.tsx`
- `src/features/research-lab/ResearchSettings.tsx`
- `src/features/onboarding/components/OnboardingWizard.tsx`
- `src/features/onboarding/components/WelcomeStep.tsx`
- `src/features/onboarding/components/PrerequisitesStep.tsx`
- `src/features/onboarding/components/ConnectStep.tsx`
- `src/features/onboarding/components/AgentsStep.tsx`
- `src/features/onboarding/components/CompanyStep.tsx`
- `src/features/onboarding/components/CompleteStep.tsx`
- `tests/e2e/research-lab.spec.ts`

## 6. 다음 우선순위

다음 구현은 공통 셸을 다시 변경하기보다 이번 토큰과 카드 패턴을 확장하는 순서가 적합하다.

1. 연구원 생성·편집·권한·Skills 흐름
2. 연구 도구 마켓과 Company Builder
3. GitHub, Kanban, Standup, 분석 등 운영 패널
4. 원격 채팅과 보조 기능의 문구·상태·오류 통합
5. Playwright 접근성 자동 검사 도입

다음 배치의 우선 대상은 `연구원 관리 + 연구 도구`다. 사용 빈도가 높고 현재 공통 셸과 가장 자주 함께 노출되므로, 이번 디자인 기반의 효과를 가장 크게 확장할 수 있다.
