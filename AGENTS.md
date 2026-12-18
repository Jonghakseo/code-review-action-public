# AGENTS.md

이 저장소에서 일하는 사람과 에이전트가 따르는 규칙이다. 설계 근거는 `docs/design/`에 있고, 이 문서는 지켜야 할 것과 일하는 방법만 적는다.

## 이 저장소가 하는 일

비공개 저장소의 PR을 AI가 리뷰하는 GitHub Action이다. 다른 저장소가 이 저장소의 액션(`actions/*`)을 `uses:`로 가져다 쓴다.

- 모델 실행은 구독 인증(Claude Code OAuth 토큰, ChatGPT 로그인)과 API 키를 모두 지원한다.
- 리뷰어(에이전트 정의), 런타임 어댑터(백엔드), 지식 소스(KB)는 쓰는 쪽 저장소가 주입한다.
- 리뷰어가 지적을 만들고, 오케스트레이터가 리뷰어를 고르고 결과를 취합하고 판정한다. 코드는 그 결과에 한계를 건다. GitHub 게시는 모델 자격이 없는 별도 잡의 코드가 한다.

## 단계와 데이터 흐름

```
prepare  (읽기 토큰)            → context.json   게이트, PR 스냅샷, diff, 이전 리뷰 상태, base ref 의 설정
review   (모델 자격, 읽기 토큰)  → result.json    리뷰어 선별, 에이전트 실행, 줄 대조, 마무리(취합·확인·판정)
publish  (쓰기 토큰, 모델 없음)  → GitHub 리뷰 1건  결과 재검증, 본문 렌더, 게시, 스레드 resolve
```

- `prepare`와 `review`는 같은 잡에서 돌고 작업 디렉터리로 이어진다. `publish`는 다른 잡이고 잡 출력(`result-data`, `result.json`을 압축한 글)으로 이어진다. 아티팩트는 사람이 볼 보고서와 실행 기록용이고, 결과가 잡 출력에 실리지 않을 만큼 클 때만 게시에 쓴다.
- `context.json`만 있으면 `review`를 다시 돌릴 수 있다. 과거 PR 재생 평가의 단위다.
- 그 밖의 명령: `feedback`(지적별 결과 수집과 지표), `codex-auth`(Codex 토큰 갱신), `doctor`(환경 점검), `local`(게시 없는 로컬 실행).

## 디렉터리

| 경로                                              | 내용                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `actions/<명령>/`                                 | 액션 정의(`action.yml`)와 진입 파일(`main.mjs`). 진입 파일은 `bootstrap.mjs`만 부른다 |
| `bootstrap.mjs`                                   | 명령에 필요한 의존성만 설치한 뒤 `src/cli.ts`를 실행한다. 의존성 없는 순수 JS         |
| `runtimes/<이름>/`                                | 런타임 워크스페이스. 에이전트 SDK 는 여기에 둔다. 자격 증명이 있을 때만 설치된다     |
| `agents/`                                         | 내장 에이전트 정의. front matter + 프롬프트 본문. 리뷰어 프리셋과 시스템 역할(orchestrator, rereview, meta-review) |
| `src/core/`                                       | 순수 도메인 로직. I/O 없음. 스키마(`schema/`), diff, 줄 대조, 리뷰어 계획, 마무리 반영과 상한, 판정의 한계, 렌더, 마커 |
| `src/config/`                                     | 설정과 에이전트 정의 읽기                                                             |
| `src/backends/`                                   | 런타임 어댑터(claude, codex, fake)와 레지스트리                                       |
| `src/pipeline/`                                   | 프롬프트 조립, 에이전트 실행(프로필 폴백), 리뷰 흐름(선별, 마무리), 읽었는지 확인       |
| `src/github/`, `src/git/`, `src/host/`            | 바깥 세계와 닿는 포트와 구현                                                          |
| `src/diagram/`                                    | mermaid 의 실제 파서로 다이어그램의 문법을 확인하는 포트와 구현                       |
| `src/stages/`                                     | 단계 진입점 (prepare, review, publish)                                                |
| `src/feedback/`, `src/codex-auth/`, `src/doctor/` | 보조 명령                                                                             |
| `src/testing/`                                    | 테스트 공용 빌더와 가짜 구현                                                          |
| `templates/`                                      | 쓰는 쪽 저장소에 복사할 워크플로·설정 예시                                            |
| `schema/`                                         | 설정 JSON Schema. 생성물이다 (`npm run schema`)                                       |
| `.github/code-review-smoke*/`                     | 스모크 테스트의 설정과 정해진 답을 내는 어댑터. 일반 리뷰는 쓰지 않는다               |
| `docs/`                                           | 사용 가이드(`docs/guide/`), 설계(`docs/design/`)                                      |

## 깨면 안 되는 규칙

과거 사고에서 나온 규칙이다. 바꾸려면 `docs/design/architecture.md`의 해당 절을 먼저 고치고 이유를 적는다.

1. **권한 분리**: 모델을 돌리는 단계에는 쓰기 토큰을 주지 않는다. 게시 단계에는 모델 자격을 주지 않는다.
2. **모델은 게시하지 않는다**: 모델에는 GitHub 쓰기 도구도, CI 조회 도구도 주지 않는다. 구조화된 출력만 받는다.
3. **줄 번호는 믿지 않는다**: 모델이 낸 줄 번호는 힌트다. 인용문이 파일 내용과 맞을 때만 인라인 위치로 쓰고, 안 맞으면 파일 단위 코멘트나 요약으로 내린다. 오케스트레이터는 지적 ID로만 가리키고 위치를 만들지 못한다.
4. **설정은 base ref에서 읽는다**: 설정, 에이전트 정의, 확장 모듈, 지식 문서는 PR이 바꾼 버전을 쓰지 않는다.
5. **판단은 오케스트레이터가 하고, 한계는 코드가 건다**: 어느 지적을 남길지, 분류, 판정은 오케스트레이터가 정한다. 코드(`src/core/`)는 그 결과에 한계를 건다. 체크리스트의 필수 항목이 거짓인 지적은 게시하지 않는다. 개수 상한을 넘으면 본문으로 내린다. 판정은 내리기만 한다: 승인은 설정이 켰고, 빠짐없이 리뷰했고, 버그 지적이 남지 않았고, 리뷰어의 버그 지적을 오케스트레이터가 혼자 뒤집지 않았고, 위험도가 설정한 단계(`verdict.approveMaxRisk`)를 넘지 않을 때만 나간다.
6. **환경변수는 허용 목록으로 넘긴다**: 에이전트 프로세스에는 그 실행에 필요한 변수만 준다. `process.env`를 통째로 넘기지 않는다.
7. **나가는 문자열은 가린다**: 코멘트, 아티팩트, 로그로 나가는 문자열에서 알려진 시크릿 값을 지운다. 모델이 쓴 본문의 마커, 멘션, 이미지는 무력화한다.
8. **게시는 멱등이다**: 같은 결과를 다시 게시해도 리뷰는 1건이다.
9. **실패를 숨기지 않는다**: 일부 리뷰어가 실패하면 요약에 적고 승인하지 않는다. 전부 실패하면 잡을 실패시킨다. 오케스트레이터의 마무리가 실패하거나 지적을 다루지 않으면 요약에 적고 승인하지 않는다.

## 명령

```bash
npm ci               # 설치
npm run check        # 타입 검사 + 린트 + 테스트 (커밋 전 필수)
npm run typecheck    # tsc --noEmit
npm run lint         # biome check .
npm run format       # biome check --write .
npm test             # node --test
npm run schema       # schema/config.schema.json 재생성

node src/cli.ts <명령> --help                 # 명령 도움말
node --test src/core/anchor.test.ts          # 테스트 파일 하나만
```

빌드 단계는 없다. Node 24가 TypeScript를 타입만 지우고 그대로 실행한다.

### 실제 GitHub 에서 돌려 보기

이 저장소의 워크플로로 고친 액션을 바로 시험한다. 모두 `gh workflow run` 이나 Actions 탭에서 실행한다.

```bash
gh workflow run self-doctor.yml [-f live=true] [-f pr-number=<번호>]   # 러너의 설치, 자격 증명, 게시 경로 점검
gh workflow run self-smoke.yml -f pr-number=<번호>                     # 모델 없이 리뷰 전체를 실제 PR 에 게시
gh workflow run self-smoke.yml -f pr-number=<번호> -f dry-run=true     # 게시하지 않고 게시할 내용만 로그로
```

- **스모크** (`self-smoke.yml`): 리뷰어, 오케스트레이터(선별, 마무리, 그림 고치기), 재리뷰 에이전트의 답을 `.github/code-review-smoke/backends/scripted.mjs` 가 낸다. 모델 자격이 필요 없고 결과가 실행마다 같다. 대상은 `canary/` 아래에 시험용 코드를 담은 PR 이다. 그 파일의 문구를 고치면 지적이 사라지고 재리뷰가 해결로 판정한다. GitHub 쓰기 경로(줄 코멘트, 답글, 스레드 닫기, 판정, 건너뜀 알림)와 리뷰 글(뱃지, mermaid, 리뷰 구성)을 구독 한도 없이 확인한다.
- **셀프 리뷰** (`self-review.yml`): 이 저장소의 PR 을 그 PR 의 액션 코드와 실제 모델로 리뷰한다. 시크릿 `CLAUDE_CODE_OAUTH_TOKEN` 이 필요하다. 포크에서 온 PR 은 돌리지 않는다 (PR 의 코드가 시크릿을 받으며 돌기 때문이다).
- 스모크의 설정과 어댑터는 다른 리뷰처럼 PR 의 base 브랜치에서 읽는다. 어댑터를 고치면 `main` 에 올린 뒤 돌린다.
- `main` 에 올리기 전에 시험하려면: 작업 브랜치를 원격에 올리고, base 가 그 브랜치인 시험용 PR 을 연다 (`canary/` 파일을 담은 커밋을 그 브랜치 위에 얹는다). 스모크는 `gh workflow run self-smoke.yml --ref <작업 브랜치> -f pr-number=<번호>` 로 돌린다. 셀프 리뷰는 PR 의 액션 코드를 쓰므로 초안이 아닌 PR 을 열면 그 브랜치의 코드와 실제 모델로 돈다.

## 코드 규칙

- **지울 수 있는 문법만 쓴다**: `enum`, `namespace`, 생성자 매개변수 프로퍼티, `import x = require()`를 쓰지 않는다. `tsconfig.json`의 `erasableSyntaxOnly`가 막는다.
- **임포트 경로에 `.ts` 확장자를 쓴다**: `import { x } from './anchor.ts'`. 타입만 가져올 때는 `import type`.
- **스키마가 타입의 원천이다**: 단계 사이를 오가는 데이터, 설정, 모델 출력은 `src/core/schema/`의 zod 스키마로 정의하고 타입은 `z.infer`로 얻는다. 같은 모양을 손으로 다시 쓰지 않는다.
- **경계에서 한 번 검증한다**: 파일, 환경변수, API 응답, 모델 출력은 들어오는 곳에서 스키마로 파싱한다. 안쪽 함수는 타입을 믿고 방어 코드를 넣지 않는다.
- **`src/core/`는 순수하다**: 파일, 네트워크, 시계, 난수, `process.env`에 손대지 않는다. 필요한 값은 인자로 받는다.
- **바깥 세계는 포트로 접근한다**: 단계 코드는 `GitHubReader`, `GitHubWriter`, `GitRepo`, `Host`, `AgentRunner` 인터페이스에만 의존한다. Octokit이나 `child_process`를 직접 부르지 않는다.
- **오류**: 사용자가 고칠 수 있는 문제는 `UserError`(코드 포함)로 던진다. 메시지는 한국어로, 무엇이 잘못됐고 어떻게 고치는지 적는다. 그 밖의 예외는 잡지 말고 올려 보낸다.
- **주석**: 코드가 말하지 못하는 이유와 불변 조건만 적는다. 한국어로 쓴다. 식별자는 영어다.
- **의존성 추가**: `docs/design/decisions.md`에 이유를 한 줄 적는다. 표준 라이브러리로 되면 추가하지 않는다.

## 테스트 규칙

- `node:test`와 `node:assert/strict`를 쓴다. 테스트 파일은 대상 옆에 `*.test.ts`로 둔다.
- 동작을 테스트한다. 내부 함수의 호출 여부가 아니라 입력에 대한 출력과 포트에 남은 결과를 단언한다.
- 모듈 목(mock)을 쓰지 않는다. 포트의 가짜 구현(`src/testing/`, `src/backends/fake.ts`)을 주입한다.
- 실제 네트워크, 실제 모델, 실제 GitHub를 부르는 테스트는 `npm test`에 넣지 않는다.
- 버그를 고칠 때는 그 버그로 실패하는 테스트를 먼저 쓴다.

## 언어

- 문서, 로그, 오류 메시지, 리뷰 코멘트, 내장 프롬프트는 한국어다.
- 오류에는 검색할 수 있는 영어 코드(`E_CONFIG_INVALID` 등)를 붙인다.
- 문서는 짧은 문장으로 쓴다. 한 문장에 한 가지만 말한다.

## 바꿀 때 함께 할 일

| 바꾼 것                          | 함께 할 일                                                           |
| -------------------------------- | -------------------------------------------------------------------- |
| `src/core/schema/config.ts`      | `npm run schema`, `docs/guide/configuration.md`, `templates/config/` |
| 모델 출력 스키마 (`agent-io.ts`) | `agents/*.md`의 출력 설명(특히 `agents/orchestrator.md`), `src/pipeline/prompt.ts`, 스모크 어댑터(`.github/code-review-smoke/backends/scripted.mjs`). 모델이 여러 줄로 쓰는 글의 필드는 `prose()` 로 선언한다 (코드와 식별자는 아니다) |
| 체크리스트 항목 (`FINDING_CHECKS`) | `agents/orchestrator.md`, `src/pipeline/prompt.ts`의 체크리스트 절, `src/core/messages.ts`의 표기(`CHECK_LABEL`), 스모크 어댑터 |
| 리뷰 글의 모양 (`render.ts`)     | `parseFindingComment`가 이미 게시된 코멘트를 계속 읽는지 확인, `docs/guide/reading-reviews.md`. 스모크로 실제 PR 에 게시해 1280px 너비의 창에서 본다 (표 안의 그림과 짧은 열은 좁은 창에서 줄어든다). 문서의 그림(`docs/guide/images/`)이 낡았으면 다시 찍는다 |
| 번들 스키마 (`bundle.ts`)        | `schemaVersion`을 올릴지 판단, 단계 세 곳의 읽기·쓰기                |
| 마커 형식 (`marker.ts`)          | 예전 형식을 계속 읽을 수 있는지 확인. 이미 게시된 코멘트가 있다      |
| PR 에 보이는 고정 문장 (`messages.ts`) | `docs/guide/reading-reviews.md` 의 인용. 스모크로 실제 PR 에 게시해 본다 |
| 액션 입력·출력 (`action.yml`)    | `templates/workflows/`, `docs/guide/`                                |
| 내장 프롬프트 (`agents/*.md`)    | 예시(few-shot)를 지우지 않는다. `local` 명령으로 실제 PR에 돌려 본다 |
| 의존성 버전                      | `npm ci` 후 `npm run check`, `doctor --live`로 백엔드 확인. 에이전트 SDK 는 `runtimes/*/package.json` 에 있다. 모든 명령이 쓰지 않는 의존성은 루트에 두지 않는다 (게시 잡의 설치가 커진다). `mermaid` 는 GitHub 가 쓰는 버전에 맞춘다 (`docs/guide/operations.md` 의 "mermaid 버전") |
| mermaid 의 안전 조건 (`sanitize.ts`) | 글쓰기 지침과 그림 고치기 지침의 금지 목록 (`prompt.ts` 의 `MERMAID_FORBIDDEN_RULE`), `docs/design/architecture.md` 의 "리뷰 글", `docs/guide/security.md` |

## 기술 선택 요약

자세한 근거와 버린 대안은 `docs/design/decisions.md`에 있다.

| 선택                                          | 이유                                                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| TypeScript + Node 24 타입 스트리핑, 빌드 없음 | 리뷰한 소스가 그대로 실행된다. 커밋된 번들과 소스가 어긋날 일이 없다                                                |
| JS 액션 + 실행 시 `npm ci`                    | 러너에 내장된 Node 24를 쓰므로 쓰는 쪽 PATH를 건드리지 않는다. 에이전트 런타임의 네이티브 바이너리는 번들할 수 없다 |
| zod 4                                         | 스키마 하나로 타입, 런타임 검증, 모델용 JSON Schema, 설정 JSON Schema를 모두 만든다                                 |
| `node:test`                                   | 테스트가 운영과 같은 로더로 돈다. 의존성이 없다                                                                     |
| Biome                                         | 린트와 포맷을 바이너리 하나로 한다                                                                                  |
| Claude Agent SDK, Codex SDK                   | 구독 인증이 통하는 공식 프로그래밍 인터페이스다                                                                     |
| Octokit core + 플러그인                       | 타입이 붙은 REST 경로, GraphQL, 재시도, rate limit 대응                                                             |
| GraphQL 보류(pending) 리뷰로 게시             | 스레드 하나가 거부돼도 나머지는 살리고, 알림은 한 번만 보낸다. 파일 단위 코멘트가 된다                              |

## 범위 밖 (v0.1)

다음은 아직 만들지 않았다. 확장 지점은 열어 두었다.

- 멘션으로 코드를 고치는 대화형 모드, 머지 후 사후 점검, 배포 PR 게이트
- 주간 규칙 변경 PR 제안, 과거 PR 재생 평가 도구
- 포크 PR, Windows 러너, GitHub Enterprise Server
- 재사용 워크플로(`workflow_call`) 형태의 배포
- 한국어 외의 출력 언어, stdio 방식 MCP 서버
