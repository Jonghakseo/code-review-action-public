# 설정 참조

`config.yml` 의 모든 항목과 기본값을 적는다.

> 이 파일은 생성물이다. 직접 고치지 않는다.
> 고치려면 `src/core/schema/config.ts` 의 `.describe()` 를 고치고 `node scripts/generate-config-docs.ts` 를 돌린다.

## 설정 파일

- 위치는 쓰는 쪽 저장소의 `.github/code-review/config.yml` 이다. `config.yaml` 도 받는다. 둘 다 있으면 오류다.
- 디렉터리는 액션 입력 `config-dir` 로 바꾼다.
- 파일이 없거나 비어 있으면 모든 항목이 기본값이다.
- 설정은 PR 의 base 브랜치에서 읽는다. PR 에서 바꾼 설정은 머지된 뒤부터 쓰인다.
- 모르는 키는 오타로 보고 거부한다.
- 배열은 기본값과 합쳐지지 않고 통째로 바뀐다. 예를 들어 `gate.skipAuthors` 에 계정 하나를 더하려면 기본값의 두 계정도 함께 적는다.
- 객체는 적은 키만 바뀌고 나머지는 기본값이다.
- 시작점은 [templates/config/config.yml](../../templates/config/config.yml) 이다. 모든 항목이 기본값과 함께 주석으로 들어 있다.

## 에디터 자동완성

[schema/config.schema.json](../../schema/config.schema.json) 이 이 설정의 JSON Schema 다. YAML 언어 서버(VS Code 의 YAML 확장 등)는 파일 첫 줄의 주석으로 스키마를 찾는다.

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/YOUR-ORG/code-review-action/main/schema/config.schema.json
```

이 액션 저장소가 비공개라 주소가 열리지 않으면, `schema/config.schema.json` 을 설정 디렉터리에 복사하고 `$schema=./config.schema.json` 으로 가리킨다.

## 표 읽는 법

- 기본값 `—`: 기본값이 없고 생략할 수 있다. 생략하면 어디서 값을 가져오는지는 설명에 있다.
- 기본값 **필수**: 그 항목을 쓸 때 꼭 적는다.
- 이름: 소문자·숫자·하이픈. 소문자로 시작하고 40자 이내다.
- 시간과 크기의 단위는 키 이름과 설명에 있다.

## 항목

- [`version`](#version): 설정 형식 버전.
- [`gate`](#gate): 리뷰를 돌릴지 정하는 조건.
- [`depth`](#depth): 작은 변경은 light 깊이로 돈다: 상시 리뷰어만 실행하고 오케스트레이터의 선별을 건너뛴다.
- [`backends`](#backends): 백엔드 프로필.
- [`chains`](#chains): 폴백 순서.
- [`agents`](#agents): 에이전트별 덮어쓰기.
- [`limits`](#limits): 개수·시간·크기 상한.
- [`verdict`](#verdict): 판정을 GitHub 의 리뷰 상태로 게시할지.
- [`rereview`](#rereview): 재리뷰(이 봇의 이전 리뷰가 있는 PR) 동작.
- [`knowledge`](#knowledge): 리뷰어에게 줄 사내 지식.
- [`humanReview`](#humanreview): 사람 리뷰를 권하는 조건.
- [`identity`](#identity): 이 봇의 계정.

## `version`

설정 형식 버전.

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `version` | `1` | `1` | 설정 형식 버전. |

## `gate`

리뷰를 돌릴지 정하는 조건. 모델을 부르기 전에 코드가 판단한다.

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `skipAuthors` | 문자열 배열 | `["dependabot[bot]", "renovate[bot]"]` | 이 로그인이 작성한 PR 은 리뷰하지 않는다. `[bot]` 접미사와 대소문자는 무시하고 비교한다. |
| `skipLabels` | 문자열 배열 | `["skip-ai-review"]` | 이 라벨 중 하나라도 붙은 PR 은 리뷰하지 않는다. |
| `requireLabels` | 문자열 배열 | `[]` | 비어 있지 않으면, 이 라벨 중 하나가 붙은 PR 만 리뷰한다. |
| `useDefaultIgnores` | 불리언 | `true` | 잠금 파일, 빌드 산출물 같은 기본 무시 목록을 적용한다. |
| `ignorePaths` | 문자열 배열 | `[]` | 리뷰 대상에서 뺄 파일의 glob. 기본 무시 목록에 더해진다. |
| `maxChangedFiles` | 정수 (1 이상) | `200` | 리뷰 대상 파일이 이보다 많으면 리뷰하지 않는다. |
| `maxChangedLines` | 정수 (1 이상) | `8000` | 리뷰 대상 파일의 추가·삭제 줄 합이 이보다 많으면 리뷰하지 않는다. |

### 기본 무시 목록

`gate.useDefaultIgnores` 가 켜져 있으면 다음 파일을 리뷰 대상에서 뺀다 (`DEFAULT_IGNORE_PATHS`).

- `**/package-lock.json`
- `**/npm-shrinkwrap.json`
- `**/pnpm-lock.yaml`
- `**/yarn.lock`
- `**/bun.lock`
- `**/bun.lockb`
- `**/Cargo.lock`
- `**/go.sum`
- `**/poetry.lock`
- `**/uv.lock`
- `**/Pipfile.lock`
- `**/Gemfile.lock`
- `**/composer.lock`
- `**/*.min.js`
- `**/*.min.css`
- `**/*.map`
- `**/*.snap`
- `**/dist/**`
- `**/build/**`
- `**/vendor/**`
- `**/node_modules/**`
- `**/__generated__/**`
- `**/*.generated.*`
- `**/*.pb.go`

## `depth`

작은 변경은 light 깊이로 돈다: 상시 리뷰어만 실행하고 오케스트레이터의 선별을 건너뛴다.

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `lightMaxChangedLines` | 정수 (0 이상) | `30` | 추가·삭제 줄 합이 이 값 이하이고 파일 수 조건도 맞으면 light 로 돈다. 0이면 light 를 쓰지 않는다. |
| `lightMaxChangedFiles` | 정수 (0 이상) | `3` | 리뷰 대상 파일 수가 이 값 이하이고 줄 수 조건도 맞으면 light 로 돈다. |

## `backends`

백엔드 프로필. 내장 프로필(`claude`, `codex`, `claude-api`, `codex-api`)에 더해지고, 같은 이름이면 대신한다.

- 키: 이름
- 값: 객체

### `backends.<이름>`

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `use` | 문자열 | **필수** | 어댑터. 내장 어댑터 이름(`claude`, `codex`) 또는 설정 디렉터리 기준 모듈 경로(`./backends/my.mjs`). |
| `auth` | `subscription` \| `api-key` | `subscription` | 내장 어댑터가 쓸 자격 증명. subscription = 구독 로그인, api-key = API 키. 사용자 정의 어댑터는 무시한다. |
| `model` | 문자열 또는 `null` | `null` | 모델 이름. null 이면 런타임의 기본 모델을 쓴다. |
| `effort` | 문자열 또는 `null` | `null` | 추론 강도. 값은 런타임이 정한다 (예: low, medium, high). null 이면 어댑터가 정한다: claude 는 high, codex 는 런타임 기본값. |
| `env` | 환경변수 이름 배열 | `[]` | 이 프로필의 에이전트 프로세스에 추가로 넘길 환경변수 이름. 사용자 정의 어댑터의 자격 증명에 쓴다. |
| `options` | 문자열 → 아무 값 맵 | `{}` | 어댑터에 그대로 전달되는 옵션. 뜻은 어댑터가 정한다. |

### 내장 프로필

설정에 적지 않아도 있다 (`BUILTIN_BACKEND_PROFILES`). 같은 이름을 적으면 그 항목이 내장 프로필을 대신한다.

| 이름 | `use` | `auth` | `model` | `effort` |
| --- | --- | --- | --- | --- |
| `claude` | `claude` | `subscription` | `null` | `null` |
| `codex` | `codex` | `subscription` | `null` | `null` |
| `claude-api` | `claude` | `api-key` | `null` | `null` |
| `codex-api` | `codex` | `api-key` | `null` | `null` |

자세히: [backends.md](backends.md)

## `chains`

폴백 순서. 앞 프로필이 실패하면(한도 초과, 인증 실패, 오류) 다음 프로필로 넘어간다. 단계는 `프로필` 또는 `프로필/모델` 이다 (예: `claude/claude-opus-5-5` 는 프로필 `claude` 에서 모델만 바꾼다). `default` 가 없으면 내장 순서를 쓴다.

- 키: 이름
- 값: 문자열 배열 (1개 이상)

### 내장 기본 체인

`chains.default` 를 적지 않으면 이 순서를 쓴다 (`BUILTIN_DEFAULT_CHAIN`). 자격 증명이 없는 프로필은 건너뛴다.

`claude` → `codex` → `claude-api` → `codex-api`

자세히: [backends.md](backends.md)

## `agents`

에이전트별 덮어쓰기. 키는 에이전트 이름.

- 키: 이름
- 값: 객체

### `agents.<이름>`

에이전트 정의 파일의 front matter 값을 덮어쓴다. 적은 항목만 바뀐다.

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `enabled` | 불리언 | — | false 면 이 에이전트를 쓰지 않는다. 생략하면 정의 파일의 값. |
| `models` | 문자열 배열 (1개 이상) | — | 이 에이전트가 쓸 모델. 앞에서부터 시도한다. 첫째가 선호 모델이고 나머지가 폴백이다. 정의 파일의 `models` 와 `chain` 을 대신한다. |
| `chain` | 이름 | — | 이 에이전트가 쓸 체인 이름. 생략하면 정의 파일의 값. |
| `instructions` | 문자열 | — | 정의 파일의 지침 뒤에 덧붙일 지침. 프리셋을 그대로 쓰면서 이 저장소의 규칙을 더할 때 쓴다. |
| `activation` | 객체 | — | 실행 조건. 정의 파일의 값을 통째로 바꾼다. 생략하면 정의 파일의 값. |
| `exec` | `none` \| `sandboxed` | — | 명령 실행 정책. 생략하면 정의 파일의 값. |
| `network` | 불리언 | — | 웹 검색·가져오기 허용 여부. 생략하면 정의 파일의 값. |
| `timeoutMinutes` | 수 (0 초과) | — | 한 번 실행의 제한 시간(분). 생략하면 정의 파일의 값. |
| `maxTurns` | 정수 (1 이상) | — | 한 번 실행의 최대 턴 수. 생략하면 정의 파일의 값. |

#### `agents.<이름>.activation`

실행 조건. 정의 파일의 값을 통째로 바꾼다. 생략하면 정의 파일의 값.

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `always` | 불리언 | `false` | 항상 실행한다. |
| `paths` | 문자열 배열 | `[]` | 리뷰 대상 파일 중 하나라도 이 glob 에 맞으면 실행한다. |
| `labels` | 문자열 배열 | `[]` | PR 에 이 라벨 중 하나라도 있으면 실행한다. |
| `when` | 문자열 | `` | 언제 이 리뷰어가 필요한지 한두 문장. 위 규칙에 걸리지 않았을 때 오케스트레이터가 이 글과 description 을 읽고 실행 여부를 정한다. 예: "DB 스키마나 쿼리가 바뀔 때". 비우면 오케스트레이터에 맡기지 않는다 (위 규칙으로만 실행한다). |

자세히: [reviewers.md](reviewers.md)

## `limits`

개수·시간·크기 상한. 코드가 집행한다.

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `maxInlineComments` | 정수 (0 이상) | `15` | 리뷰 한 건에 다는 인라인·파일 코멘트 수의 상한. 넘친 지적은 요약에 목록으로 적는다. |
| `maxNit` | 정수 (0 이상) | `2` | 게시할 nit(하면 좋음) 지적 수의 상한. |
| `concurrency` | 정수 (1~16) | `4` | 동시에 돌리는 에이전트 세션 수. |
| `agentTimeoutMinutes` | 수 (0 초과) | `10` | 에이전트 한 번 실행의 제한 시간(분). |
| `totalTimeoutMinutes` | 수 (0 초과) | `30` | 리뷰 단계 전체의 제한 시간(분). 넘으면 남은 실행을 멈추고 그때까지의 결과로 마무리한다. |
| `maxTurns` | 정수 (1 이상) | `60` | 에이전트 한 번 실행의 최대 턴 수. |
| `promptDiffBytes` | 정수 (0 이상) | `0` | 프롬프트에 직접 넣을 diff 의 크기(바이트). 기본 0 이면 diff 를 프롬프트에 넣지 않는다: 에이전트는 변경 파일 목록과 파일마다의 diff 파일 경로를 받고, PR 을 체크아웃한 저장소에서 무엇을 읽을지 스스로 정한다. 0 보다 크면 그 크기까지는 프롬프트에 넣는다 (코드, 테스트, 문서·데이터 순으로, 같은 순위에서는 작은 파일부터. 통째로 지워진 파일은 맨 뒤). 어느 쪽이든 전체를 보는 리뷰어가 읽지 않은 파일은 보충 리뷰로 다시 맡기고, 그래도 리뷰하지 못한 파일은 리뷰 본문에 알린다 (통째로 지워진 파일은 세지 않는다). |

자세히: [operations.md](operations.md)

## `verdict`

판정을 GitHub 의 리뷰 상태로 게시할지. 판정은 오케스트레이터가 한다. 기본은 둘 다 꺼져 있어 항상 COMMENT 로 게시한다.

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `approve` | 불리언 | `false` | 오케스트레이터가 승인으로 판정했을 때 APPROVE 로 게시한다. false 면 COMMENT 로 게시한다. 승인은 리뷰가 온전히 끝나지 않았거나 버그 지적이 남아 있으면 켜져 있어도 나가지 않는다. |
| `requestChanges` | 불리언 | `false` | 오케스트레이터가 수정 요청으로 판정했을 때 REQUEST_CHANGES 로 게시한다. false 면 COMMENT 로 게시한다. |
| `approveMaxRisk` | `low` \| `medium` \| `high` \| `very_high` 또는 `null` | `null` | 승인을 이 위험도까지만 내보낸다. 오케스트레이터가 정한 위험도(low, medium, high, very_high)가 이보다 높으면 승인으로 판정해도 COMMENT 로 게시한다. 위험도를 정하지 못했을 때도 그렇다. null 이면 위험도로 막지 않는다. `approve` 가 켜져 있을 때만 뜻이 있다. |

자세히: [operations.md](operations.md)

## `rereview`

재리뷰(이 봇의 이전 리뷰가 있는 PR) 동작.

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `metaReviewRounds` | 정수 (2 이상) 배열 | `[3, 5, 7]` | 이 회차의 재리뷰에는 메타 리뷰어를 함께 돌린다. 리뷰가 반복되는 원인을 설계 관점에서 본다. |
| `resolveThreads` | 불리언 | `true` | 해결됐다고 판정한 이전 지적의 스레드를 닫는다. 작성자가 이미 닫아 둔 must(버그) 스레드는 다시 열었다가 닫아, 닫은 계정을 이 봇으로 바꾼다. 끄면 끝난 지적도 작성자가 아닌 사람이 닫을 때까지 재리뷰마다 다시 판정한다. |
| `mustSettlement` | `auto` \| `agent` \| `strict` | `auto` | must(버그) 지적을 무엇으로 끝낼지. agent = 재리뷰 에이전트의 판정으로 끝낸다. 해결됐다고 보거나 답글의 설명을 받아들이면 스레드를 닫는다. strict = 에이전트가 해결됐다고 판정하고, 그 줄이나 지적의 근거로 든 위치(`경로:줄` 범위)가 바뀌었을 때만 끝낸다. 설명만으로는 끝나지 않고, 작성자가 아닌 사람이 스레드를 닫아야 한다. auto = 판정이 머지를 막거나 여는 데 쓰이면(verdict.approve 나 verdict.requestChanges 가 켜져 있으면) strict, 아니면 agent. |

## `knowledge`

리뷰어에게 줄 사내 지식. files = 저장소 문서를 프롬프트에 넣는다, command = 명령의 출력을 프롬프트에 넣는다, mcp = 에이전트가 MCP 도구로 직접 찾아본다.

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `sources` | (`type: files` 객체 또는 `type: command` 객체 또는 `type: mcp` 객체) 배열 | `[]` | 지식 소스 목록. 항목마다 `type` 으로 종류를 정한다. |

### `knowledge.sources`

지식 소스 목록. 항목마다 `type` 으로 종류를 정한다.

항목은 `type` 에 따라 3가지다.

#### `knowledge.sources[]`: `type: files`

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `name` | 이름 | **필수** | 소스 이름. 알림에 쓰이고, mcp 소스면 도구 이름의 일부가 된다. 다른 소스와 겹치면 안 된다. |
| `type` | `files` | **필수** | 소스 종류. 저장소 문서를 프롬프트에 넣는다. |
| `paths` | 문자열 배열 (1개 이상) | **필수** | 저장소 루트 기준 glob. base ref 의 파일을 읽어 프롬프트에 넣는다. |
| `maxBytes` | 정수 (1 이상) | `60000` | 이 소스가 프롬프트에서 차지할 수 있는 최대 크기(바이트). |
| `attachTo` | `all` 또는 이름 배열 (1개 이상) | `all` | 이 소스를 받을 에이전트. `all` 또는 에이전트 이름 목록. |

#### `knowledge.sources[]`: `type: command`

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `name` | 이름 | **필수** | 소스 이름. 알림에 쓰이고, mcp 소스면 도구 이름의 일부가 된다. 다른 소스와 겹치면 안 된다. |
| `type` | `command` | **필수** | 소스 종류. 명령의 출력을 프롬프트에 넣는다. |
| `run` | 문자열 배열 (1개 이상) | **필수** | 실행할 명령과 인자. 작업 디렉터리는 base ref 에서 꺼낸 설정 디렉터리다 (PR 이 바꾼 파일이 아니다). 그래서 `./kb/search.sh` 같은 상대 경로는 설정 디렉터리 안의 파일을 가리킨다. PR 정보(저장소, 번호, 제목, 변경 파일 경로, 체크아웃 경로)가 JSON 으로 stdin 에 들어가고, stdout 이 프롬프트에 들어간다. |
| `env` | 환경변수 이름 배열 | `[]` | 명령에 넘길 환경변수 이름. |
| `timeoutSeconds` | 정수 (1~600) | `60` | 명령의 제한 시간(초). 넘으면 명령을 끝내고 실패로 본다. |
| `maxBytes` | 정수 (1 이상) | `60000` | stdout 에서 쓸 최대 크기(바이트). |
| `required` | 불리언 | `false` | true 면 명령이 실패할 때 리뷰를 실패시킨다. false 면 요약에 적고 계속한다. |
| `attachTo` | `all` 또는 이름 배열 (1개 이상) | `["knowledge"]` | 이 소스를 받을 에이전트. `all` 또는 에이전트 이름 목록. |

#### `knowledge.sources[]`: `type: mcp`

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `name` | 이름 | **필수** | 소스 이름. 알림에 쓰이고, mcp 소스면 도구 이름의 일부가 된다. 다른 소스와 겹치면 안 된다. |
| `type` | `mcp` | **필수** | 소스 종류. 에이전트가 MCP 도구로 직접 찾아본다. |
| `url` | URL | **필수** | MCP 서버 주소 (Streamable HTTP). https 만 받는다. |
| `headers` | 문자열 → 문자열 맵 | `{}` | 요청 헤더. 값의 `${NAME}` 은 환경변수 값으로 바뀐다. 예: `Authorization: "Bearer ${KB_TOKEN}"`. |
| `tools` | 문자열 배열 (1개 이상) | **필수** | 에이전트에게 허용할 도구 이름. 읽기 전용 도구만 적는다. 목록에 없는 도구는 쓸 수 없다. |
| `timeoutSeconds` | 정수 (1~600) | `60` | 도구 호출 한 번의 제한 시간(초). |
| `required` | 불리언 | `false` | true 면 헤더에 쓸 환경변수가 없을 때 리뷰를 실패시킨다. false 면 이 소스를 빼고 계속한다. |
| `attachTo` | `all` 또는 이름 배열 (1개 이상) | `["knowledge"]` | 이 소스를 받을 에이전트. `all` 또는 에이전트 이름 목록. |

자세히: [knowledge.md](knowledge.md)

## `humanReview`

사람 리뷰를 권하는 조건. must(버그) 지적이 있거나 리뷰어가 요청한 경우에도 권한다.

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `paths` | 문자열 배열 | `[]` | 리뷰 대상 파일이 이 glob 에 맞으면 요약에 "사람 리뷰 권장"을 적는다. |

## `identity`

이 봇의 계정. 이 계정이 남긴 리뷰와 스레드만 이 봇의 것으로 보고 재리뷰와 멱등 게시에 쓴다.

| 키 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `botLogins` | 문자열 배열 | `[]` | 이 봇의 이전 리뷰로 볼 계정. 게시 잡이 prepare 와 다른 토큰(GitHub App, 머신 유저)을 쓸 때 그 계정을 적는다. prepare 토큰의 계정은 항상 포함된다. |
