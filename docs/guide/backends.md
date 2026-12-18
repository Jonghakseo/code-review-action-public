# 백엔드: 프로필, 체인, 모델, 사용자 정의 어댑터

에이전트를 어떤 런타임과 모델로 돌릴지 정하는 법을 다룬다. 내장 어댑터를 고르는 법과, 사내 모델을 부르는 어댑터를 직접 쓰는 법이 있다.

자격 증명(시크릿)을 넣는 법은 [authentication.md](authentication.md)에 있다. 설정 키의 전체 목록은 [configuration.md](configuration.md)에 있다. 바로 붙여 넣을 예는 [recipes.md](recipes.md)에 있다.

## 개념

| 이름 | 무엇 | 어디에 |
| --- | --- | --- |
| 어댑터 | 에이전트를 한 번 돌리는 모듈. 내장은 `claude`, `codex` 두 개다 | 내장, 또는 설정 디렉터리의 `.mjs` 파일 |
| 프로필 | 어댑터 + 자격 증명 종류 + 모델 + 추론 강도 + 옵션 | 설정의 `backends.<이름>` |
| 단계 | `프로필` 이나 `프로필/모델`. 시도 하나다 | 체인과 `models` 의 항목 |
| 체인 | 이름을 붙인 단계 목록. 앞에서부터 시도한다 | 설정의 `chains.<이름>` |
| `models` | 에이전트 하나가 쓸 단계 목록. 첫째가 선호 모델, 나머지가 폴백이다 | 정의 파일의 front matter, 설정의 `agents.<이름>.models` |

에이전트마다 시도할 프로필 순서가 하나 정해진다. 다음 중 처음 있는 것이다.

1. 설정의 `agents.<이름>.models`
2. 정의 파일의 `models`
3. 설정의 `agents.<이름>.chain` 이 가리키는 체인
4. 정의 파일의 `chain` 이 가리키는 체인 (기본 `default`)

```
에이전트 security (models 없음, chain: default)
  → 체인 default: [claude, codex, claude-api, codex-api]
  → 프로필 claude = 어댑터 claude + 구독 인증 + 런타임 기본 모델

에이전트 orchestrator (agents.orchestrator.models: [codex, claude/opus])
  → 프로필 codex, 그다음 파생 프로필 claude-opus (= claude 에서 모델만 opus)
```

내장 에이전트의 정의 파일은 `models` 도 `chain` 도 적지 않는다. 그래서 설정을 바꾸지 않으면 모두 기본 체인으로 돈다.

## 내장 프로필과 기본 체인

설정에 적지 않아도 다음 네 프로필이 있다.

| 프로필 | 어댑터 | `auth` | 읽는 환경변수 |
| --- | --- | --- | --- |
| `claude` | claude | `subscription` | `CLAUDE_CODE_OAUTH_TOKEN` |
| `codex` | codex | `subscription` | `CODEX_AUTH_JSON` |
| `claude-api` | claude | `api-key` | `ANTHROPIC_API_KEY` |
| `codex-api` | codex | `api-key` | `CODEX_API_KEY`, 없으면 `OPENAI_API_KEY` |

- `chains.default` 를 적지 않으면 `claude` → `codex` → `claude-api` → `codex-api` 순서다.
- 자격 증명이 없는 프로필은 건너뛴다. 그래서 시크릿을 하나만 넣어도 기본 체인이 동작한다.
- 같은 이름의 프로필을 설정에 적으면 내장 프로필을 대신한다.
- 프로필마다 자기 자격 증명만 에이전트 프로세스에 넘긴다. 구독 토큰과 API 키를 함께 넣어도 `claude` 프로필은 구독 토큰만 쓴다.

## `프로필/모델` 단계

`claude/opus` 는 프로필 `claude` 를 복사해 `model` 만 `opus` 로 바꾼 **파생 프로필**이다. 어댑터, 자격 증명, 추론 강도, 옵션은 `claude` 의 것이다.

- 이름은 `<프로필>-<모델을 이름 꼴로 바꾼 것>` 이다. 모델 이름을 소문자로 바꾸고, 영문자·숫자가 아닌 글자의 연속을 `-` 하나로 바꾸고, 앞뒤의 `-` 를 뗀다. 40자를 넘으면 자른다.

  | 단계 | 파생 프로필 |
  | --- | --- |
  | `claude/opus` | `claude-opus` |
  | `claude/claude-opus-5-5` | `claude-claude-opus-5-5` |
  | `codex-api/gpt-5.5` | `codex-api-gpt-5-5` |

- 같은 이름에 다른 내용의 프로필이 이미 있으면 `-2`, `-3` 을 붙인다. 같은 내용이면 그 이름을 다시 쓴다.
- 모델이 그 프로필의 `model` 과 같으면 파생 프로필을 만들지 않고 그 프로필을 쓴다.
- 로그, 보고서, 리뷰 꼬리말의 "백엔드"에는 이 파생 프로필 이름이 보인다. 예: `security: 성공 (claude-opus), 지적 1건, …`.
- 단계의 프로필 이름(이름만 있는 단계와 `프로필/모델` 의 앞부분)은 설정에 적은 프로필과 내장 프로필만 가리킨다. 파생 프로필의 자동 이름(`claude-opus`)은 가리킬 수 없다. 그 모델을 쓰려면 `claude/opus` 로 적는다.
- 프로필이 설정과 내장에 없으면 `E_CONFIG_INVALID` 다. 메시지에 위치(`agents.security.models[0]`)와 있는 프로필 목록이 나온다.

## 폴백과 막힌 프로필

에이전트를 한 번 돌릴 때 정해진 프로필을 앞에서부터 시도한다. 성공하면 멈춘다.

리뷰를 시작할 때 쓰일 프로필마다 점검(`check`)을 한 번 한다. 점검에 실패한 프로필은 처음부터 막힌다.

| 상황 | 이번 실행 | 이번 리뷰의 다른 실행 |
| --- | --- | --- |
| 자격 증명 없음 (점검 실패) | 건너뛴다 | 건너뛴다 |
| 런타임을 쓸 수 없음 (SDK 나 네이티브 바이너리 없음, 샌드박스 불가) | 건너뛴다 | 건너뛴다 |
| `rate_limited` (한도 초과), `auth` (인증 거부), `unavailable` | 다음 프로필로 | 그 프로필을 막는다. 이미 돌고 있는 다른 실행도 다음 시도 직전에 알아챈다 |
| `overloaded`, `timeout`, `max_turns`, `error` | 다음 프로필로 | 계속 쓴다 |
| 출력이 스키마에 맞지 않음 (`invalid_output`) | 다음 프로필로 | 계속 쓴다 |
| `aborted` (전체 제한 시간, 취소) | 멈춘다. 다음 프로필도 시도하지 않는다 | — |

- 막는 이유: 한도에 걸린 구독 계정에 다른 에이전트가 다시 부딪히지 않게 한다. 파생 프로필(`claude-opus`)은 원래 프로필(`claude`)과 따로 막힌다. 같은 계정이어도 그렇다.
- 시도마다 사유가 `result/report.md` 와 `result.json` 에 남는다.
- 프로필이 모두 실패하면 그 에이전트가 실패한다.
  - 리뷰어 일부가 실패하면 요약에 적고 승인하지 않는다. 리뷰어가 모두 실패하면 잡이 실패한다.
  - 오케스트레이터의 선별이 실패하면 후보 리뷰어를 모두 돌린다.
  - 오케스트레이터의 마무리가 실패하면 지적을 확인 없이 싣고 승인하지 않는다. 잡은 실패하지 않는다.
- 프로필 설정이 틀리면(예: claude 의 `effort` 에 없는 값) 그 프로필만 막지 않고 리뷰가 `E_CONFIG_INVALID` 로 멈춘다. 고쳐야 하는 문제라서다.

## 오케스트레이터의 모델과 계열

어댑터마다 계열(family)이 있다. 내장은 `claude`, `codex` 다. 사용자 정의 어댑터는 스스로 정한다. 계열은 실행 기록과 로그에 남고, `doctor --live` 가 계열마다 명령 실행을 점검하는 데 쓴다.

오케스트레이터는 마무리에서 리뷰어의 지적을 코드로 다시 확인한다. 리뷰어와 같은 모델이면 같은 오해를 함께 하기 쉽다. 다른 계열로 확인하게 하려면 오케스트레이터의 `models` 를 리뷰어와 다르게 적는다.

```yaml
agents:
  orchestrator:
    models: [codex, claude]
```

- 코드가 계열을 엇갈려 주지 않는다. 적은 순서대로 시도한다.
- `codex` 의 자격 증명이 없거나 막혔으면 `claude` 로 돈다. 그때는 리뷰어와 같은 계열로 확인한다. 오류가 아니다.
- 선별과 마무리는 같은 에이전트라 같은 모델로 돈다. 선별만 작은 모델로 돌릴 수 없다.
- 다른 계열로 확인했을 때의 효과는 아직 재지 못했다.

## 하는 법

모든 예시는 설정 디렉터리의 `config.yml` 에 적는다.

### 모델과 추론 강도를 정한다

```yaml
backends:
  claude:
    use: claude
    model: opus
    effort: high
```

- `claude` 라는 이름으로 적었으므로 내장 `claude` 프로필을 대신한다. 기본 체인은 그대로다.
- claude 의 `effort` 는 `low`, `medium`, `high`, `xhigh`, `max` 중 하나다. 다른 값이면 `E_CONFIG_INVALID` 다.
- claude 프로필에 `effort` 를 적지 않으면 `high` 로 돈다. 깊이 따지는 실행(오케스트레이터의 마무리)만 `xhigh` 로 돈다. 런타임 기본값에 맡기지 않는다 (아래 [추론 강도와 리뷰 깊이](#추론-강도와-리뷰-깊이)).
- `effort` 를 적으면 모든 실행이 그 값으로 돈다. 마무리도 그렇다.
- codex 의 `effort` 는 codex 의 `model_reasoning_effort` 설정으로 그대로 넘긴다. 값 검사는 codex 가 한다. 적지 않으면 codex 의 기본값이다. codex 어댑터는 깊이 따지는 실행을 따로 다루지 않는다.
- `model` 은 런타임이 받는 이름을 그대로 넘긴다. claude 는 `opus`, `sonnet`, `haiku` 같은 별칭도 받는다.

### 구독을 먼저 쓰고 API 키로 폴백한다

```yaml
chains:
  default: [claude, claude-api]
```

구독 한도에 걸리면 `claude` 가 막히고, 그 리뷰의 나머지 실행은 `claude-api` 로 간다. review 스텝에 `CLAUDE_CODE_OAUTH_TOKEN` 과 `ANTHROPIC_API_KEY` 를 모두 준다.

### 에이전트마다 모델을 정한다

```yaml
agents:
  security:
    models: [claude/opus, codex]
  orchestrator:
    models: [claude/opus, claude-api/opus]
```

- `models` 를 적은 에이전트는 체인을 쓰지 않는다.
- 같은 목록을 여러 에이전트에 쓰려면 이름 붙인 체인을 만들고 `chain` 으로 가리킨다.

  ```yaml
  chains:
    deep: [claude/opus, codex]
  agents:
    security:
      chain: deep
    contracts:
      chain: deep
  ```

리뷰어마다 싼 모델을 섞는 것은 권하지 않는다. 예전 실험에서 중요한 판단을 놓쳤다. 바꾸려면 근거가 있을 때 바꾼다.

## 내장 어댑터

### `options`

내장 어댑터 `claude`, `codex` 는 프로필의 `options` 를 읽지 않는다. 쓸 수 있는 것은 `auth`, `model`, `effort` 뿐이다.

### 추론 강도와 리뷰 깊이

리뷰어는 변경과 주변 코드를 도구로 읽는다. 얼마나 읽는지는 추론 강도에 크게 달렸다. 실제 PR 하나(파일 26개, +1970줄)를 같은 입력으로 돌려 잰 값이다. 모델은 구독의 기본 모델(Sonnet 5.5)이었고, 잴 때는 diff 를 프롬프트에 넣는 설정이었다.

| claude 의 `effort` | 리뷰어 한 명의 도구 호출 | 시간 | 비용 (API 요금 환산) | 찾은 지적 |
| --- | --- | --- | --- | --- |
| 런타임 기본값 | 0~2회 | 6~17초 | $0.24~0.27 | 없음 |
| `high` | 10~15회 | 41~52초 | $0.38~0.44 | 1건 (PR 이 바꾼 화면을 예전대로 설명하는 문서 한 줄) |

- 런타임 기본값에서 리뷰어는 요약에 "열어서 확인한 주변 코드도 없습니다"라고 적었다. 지워진 이름을 아직 쓰는 곳도, 호출하는 쪽도 확인하지 않았다.
- 그래서 claude 프로필은 `effort` 를 적지 않으면 `high` 로 돈다. 더 깊게 보려면 `xhigh` 나 `max` 를 적는다. 사용량을 아끼려고 `medium` 이나 `low` 를 적으면 리뷰가 diff 만 본 것에 가까워진다.
- 프롬프트로 조사 절차를 못박는 것도 재어 봤다. 런타임 기본값에서는 도구 호출이 0~2회 그대로였다.
- 얼마나 읽었는지는 review 로그에 남는다: `general: 성공 (claude), 지적 0건, 도구 호출 10회, 41초`. 도구 호출이 0회에 가까우면 강도를 올린다.
- 한 번씩 잰 값이다. PR 과 모델에 따라 달라진다. codex 는 아직 재지 못했다.

**깊이 따지는 실행 (`deep`).** 오케스트레이터의 마무리는 지적이 하나라도 있으면 `deep` 요청으로 돈다. 지적의 전제를 하나씩 확인해야 하는 실행이라서다. 내장 claude 어댑터는 프로필에 `effort` 가 없을 때 이 실행만 `xhigh` 로 돌린다. 선별, 리뷰어, 재리뷰, 메타 리뷰는 `deep` 이 아니다.

`xhigh` 를 고른 근거는 예전 구조에서 지적 하나마다 따로 돌던 확인 세션으로 잰 값이다. 실제 PR 에서 리뷰어들이 같은 틀린 전제("바뀌기 전에는 백그라운드에서 돌았다")에 기댄 지적을 냈고, 그 전제가 틀렸다는 근거는 PR 본문과 PR 이 고친 문서에 있었다. 같은 지적 3건을 정해 두고 확인하는 세션만 강도를 바꿔 두 번씩 돌렸다.

| 확인하는 세션의 `effort` | 틀린 전제에 기댄 지적 3건 | 지적 하나의 도구 호출 | 시간 | 비용 (API 요금 환산) |
| --- | --- | --- | --- | --- |
| `high` | 6번 모두 통과시킴 | 2~6회 | 11~15초 | $0.04~0.06 |
| `xhigh` | 6번 중 5번 반박함 | 7~12회 | 35~63초 | $0.09~0.19 |
| `max` | 끝난 5번 모두 반박함 | 25~37회 | 285~473초 | 약 $0.8 |

- `high` 는 지금의 코드가 지적대로인지만 확인했다. 바뀌기 전의 동작은 확인하지 않았다. `xhigh` 는 전제를 나눠 맞는 것과 틀린 것을 가렸다.
- 지금의 마무리는 한 세션이 여러 지적을 함께 확인한다. 그때도 같은 수준이 나오는지는 아직 재지 못했다.
- 마무리는 지적 수만큼 길어진다. 내장 오케스트레이터 정의의 제한 시간은 15분이다.

### 도구 정책

에이전트 정의의 `exec`와 `network`가 도구를 정한다. 파일 쓰기는 어느 경우에도 없다. GitHub 게시 도구와 CI 조회 도구도 없다.

| 정책 | claude | codex |
| --- | --- | --- |
| `exec: none` | `Read`, `Grep`, `Glob`만 준다. 셸이 없다 | 읽기 전용 샌드박스에서 셸 명령을 실행한다. Codex 는 셸로 파일을 읽기 때문이다. PR 이 넣은 스크립트도 그 샌드박스 안에서 실행될 수 있다 ([security.md](security.md#3-review-잡에서-pr-의-코드를-실행하면-그-잡의-모든-것이-pr-에-넘어간다)) |
| `exec: sandboxed` | `Bash`를 더한다. 샌드박스 안에서만 돌고, 샌드박스를 못 쓰면 그 실행이 실패한다 | `none`과 같다 |
| 셸의 네트워크 | 막는다 (허용 도메인 없음) | 막는다 |
| 셸의 쓰기 | 저장소와 읽기 허용 디렉터리에 쓰지 못한다 | 읽기 전용 샌드박스 |
| 셸의 자격 증명 변수 | 숨긴다 | `KEY`, `SECRET`, `TOKEN`이 든 이름을 지운다 |
| `network: true` | `WebSearch`, `WebFetch`를 준다 | 웹 검색을 켠다 |
| MCP (지식 소스) | `mcp__<소스 이름>__<도구>` 중 `tools`에 적은 것만 허용한다 | `enabled_tools`로 `tools`에 적은 것만 켠다 |
| 민감한 경로 읽기 | `/proc` 과 백엔드 임시 디렉터리의 읽기를 거부한다 | 막지 않는다. 셸이 읽을 수 있는 파일은 모두 읽는다 |
| 저장소의 런타임 설정 | `.claude/`, `CLAUDE.md`, `.mcp.json`을 읽지 않는다 | `.codex/`, `AGENTS.md`, 저장소의 스킬(`.agents/skills/`, `.codex/skills/`)을 읽지 않는다 |

근거와 SDK 옵션은 [backend-claude.md](../design/backend-claude.md), [backend-codex.md](../design/backend-codex.md)에 있다. 두 문서의 "확인하지 못한 것"은 실제 러너에서 아직 확인하지 않았다.

`network: true`를 켠 에이전트는 리뷰 잡의 시크릿을 밖으로 보낼 길이 생긴다. [security.md](security.md)를 먼저 읽는다.

### Codex 샌드박스 준비 (Linux)

Codex 의 읽기 전용 샌드박스는 Linux 에서 bubblewrap 과 unprivileged user namespace 를 쓴다. 호스티드 Ubuntu 24.04 는 이것이 기본으로 막혀 있다. review 잡에 다음 스텝을 둔다. [templates/workflows/code-review.yml](../../templates/workflows/code-review.yml)의 "샌드박스 준비" 스텝이 이것이다.

```bash
sudo sysctl -w kernel.unprivileged_userns_clone=1 || true
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 || true
```

- 막혀 있으면 codex 어댑터의 점검이 `unavailable`로 답한다. codex 프로필은 건너뛰고 체인의 다음 프로필을 쓴다.
- 호스티드 러너에서 이 두 줄 뒤에 어댑터의 사전 점검이 통과하는 것은 확인했다 (doctor 의 `codex(codex): 사용 가능`). 샌드박스 안에서 명령이 실제로 도는지는 아직 확인하지 못했다.

### Claude 샌드박스 준비 (Linux)

내장 리뷰어는 `exec: none` 이라 샌드박스를 쓰지 않는다. 이 절은 Claude 프로필로 `exec: sandboxed` 리뷰어를 쓸 때만 해당한다.

Claude Code 의 샌드박스는 Linux 에서 bubblewrap 과 socat 을 쓴다. 호스티드 Ubuntu 에는 socat 이 없다. 없으면 그 실행은 `unavailable`(`sandbox_required_unavailable`)로 실패한다. review 잡에 위 "샌드박스 준비" 스텝과 함께 다음 스텝을 둔다.

```bash
sudo apt-get update -qq && sudo apt-get install -y --no-install-recommends socat
```

- doctor 의 `live` 가 `명령 실행: claude` 줄로 알려 준다. 없으면 이 줄이 건너뜀으로 남고 사유에 `socat not installed` 가 나온다.
- **설치해도 호스티드 러너에서는 아직 명령이 실행되지 않는다.** 샌드박스(bwrap)가 작업 디렉터리 안에 보호할 경로(`.git`, `scripts` 등)의 자리를 만들려다 `Read-only file system` 으로 실패한다. 이 액션이 작업 디렉터리를 읽기 전용으로 묶기 때문이다. 고칠 때까지 Claude 프로필에는 `exec: sandboxed` 를 쓰지 않는다.

## 사용자 정의 어댑터 쓰기

사내 게이트웨이나 자체 호스팅 모델을 부르려면 어댑터를 직접 쓴다. 내장 어댑터도 같은 계약을 따르고 같은 로더로 읽는다.

시작점은 [templates/config/backends/example-backend.mjs](../../templates/config/backends/example-backend.mjs)다. OpenAI 호환 Chat Completions API 를 `fetch`로 부르는 최소 어댑터다.

### 모듈의 모양

모듈은 `default export`로 객체 하나를 낸다.

1. 로더가 `apiVersion`, `family`, `create`를 확인한다.
2. 리뷰를 시작할 때 프로필마다 `create(context)`를 한 번 부른다.
3. 받은 백엔드의 `check()`를 한 번 부른다. 실패하면 그 프로필은 막힌다.
4. 에이전트를 돌릴 때마다 `run(request)`를 부른다. 동시에 여러 번 불린다.
5. 리뷰가 끝나면 `dispose()`가 있으면 부른다.

다음은 `src/backends/types.ts`의 계약이다. 다른 저장소에서는 이 저장소의 타입을 import 할 수 없으므로 여기 그대로 싣는다. JSDoc 이나 `.d.ts`로 옮겨 쓴다.

```ts
type BackendAuth = 'subscription' | 'api-key';
type ExecPolicy = 'none' | 'sandboxed';

type AgentFailureReason =
  | 'rate_limited' // 구독 한도나 rate limit
  | 'auth' // 자격 증명이 없거나 거부됨
  | 'overloaded' // 서비스 과부하
  | 'timeout' // 제한 시간을 넘김
  | 'aborted' // 취소 신호로 중단됨
  | 'invalid_output' // 출력이 스키마에 맞지 않음
  | 'max_turns' // 턴 수 상한
  | 'unavailable' // 런타임을 시작하지 못함
  | 'error'; // 그 밖의 오류

type AgentUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** 모르면 null. */
  costUsd: number | null;
  turns: number | null;
};

/** 에이전트에 붙일 MCP 서버 하나. 헤더의 환경변수 치환은 끝난 상태다. */
export type McpServerSpec = {
  name: string;
  /** https 주소 (Streamable HTTP). */
  url: string;
  /** 값에 시크릿이 들어 있을 수 있다. 로그나 명령줄 인자로 내보내지 않는다. */
  headers: Readonly<Record<string, string>>;
  /** 허용할 도구 이름. 이 목록에 없는 도구는 에이전트가 쓸 수 없어야 한다. */
  tools: readonly string[];
  /** 도구 호출 한 번의 제한 시간(초). */
  timeoutSeconds: number;
};

export type AgentRequest = {
  /** 실행을 구분하는 이름. 로그에 쓴다. 예: `security`, `orchestrator-finalize`. */
  label: string;
  systemPrompt: string;
  prompt: string;
  /** 에이전트의 작업 디렉터리. 저장소 체크아웃이다. */
  cwd: string;
  /** cwd 밖에서 읽기를 허용할 디렉터리 (에이전트가 읽을 diff 파일이 있는 곳 등). */
  readableDirs: readonly string[];
  /**
   * 출력이 따라야 할 JSON Schema. 최상위는 객체이고, 모든 프로퍼티가 required 이며,
   * additionalProperties 는 false 다.
   */
  outputSchema: Readonly<Record<string, unknown>>;
  /**
   * 명령 실행 정책.
   * - none: 파일 읽기와 검색만 허용한다.
   * - sandboxed: 읽기 전용 샌드박스 안에서 명령 실행을 허용한다.
   * 어느 쪽이든 파일 쓰기는 허용하지 않는다. none 을 지킬 수 없는 런타임은 sandboxed 로 동작해도 된다
   * (읽기 전용이고 네트워크가 막혀 있다면).
   */
  exec: ExecPolicy;
  /**
   * 웹 검색과 웹 가져오기 도구를 허용하는지. MCP 서버 접속은 이 값과 상관없이 허용한다.
   * 명령 실행(셸)의 네트워크는 이 값과 상관없이 항상 막는다.
   */
  network: boolean;
  /**
   * 붙일 MCP 서버. 헤더 값(시크릿)은 명령줄 인자나 로그로 나가지 않게 넘겨야 하고,
   * 에이전트가 실행하는 명령의 환경변수에도 보이지 않아야 한다.
   */
  mcpServers: readonly McpServerSpec[];
  /** 최대 턴 수. 턴 수를 제한할 수 없는 런타임은 무시해도 된다 (제한 시간이 상한이 된다). */
  maxTurns: number;
  /**
   * 깊이 따져야 하는 실행인지. 오케스트레이터의 마무리처럼 지적의 전제를 하나씩 확인해야 하는 실행이다.
   * 런타임이 추론 강도를 고를 수 있고 프로필이 강도를 정하지 않았으면, 어댑터가 강도를 올린다. 무시해도 된다.
   */
  deep: boolean;
  /** 제한 시간(ms). 넘기면 백엔드가 스스로 멈추고 timeout 으로 답한다. */
  timeoutMs: number;
  /** 취소 신호. 켜지면 실행을 멈추고 aborted 로 답한다. */
  signal: AbortSignal;
  /**
   * 실행 중 일어난 일을 알린다. 트랜스크립트로 저장된다.
   * 어댑터는 문자열을 자르지 않는다. 실행기가 시크릿을 가린 뒤 자른다 (자른 뒤 가리면 경계의 조각이 남는다).
   */
  onEvent: (event: TranscriptEvent) => void;
};

/**
 * 트랜스크립트 한 줄. 프롬프트를 다듬을 때 에이전트가 무엇을 했는지 보는 용도다.
 * 어댑터는 자르지 않는다. 실행기가 가린 뒤 자른다.
 *
 * - tool_call: 에이전트가 저장소나 바깥을 보려고 한 호출. 실행기는 이 입력으로 에이전트가 무엇을 읽었는지 본다.
 * - answer: 에이전트가 낸 구조화된 답. 런타임이 답을 도구 호출로 받더라도(Claude 의 StructuredOutput)
 *   tool_call 로 알리지 않는다. 답에는 읽지 않은 파일의 경로도 적히므로, 읽은 것과 섞이면 안 된다.
 */
export type TranscriptEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; tool: string; input: string }
  | { type: 'answer'; text: string }
  | { type: 'tool_result'; tool: string; output: string; isError: boolean }
  | { type: 'info'; message: string }
  | { type: 'error'; message: string };

export type AgentRunResult =
  | {
      status: 'ok';
      /** 구조화 출력. JSON 으로 파싱된 값이다. 스키마 검증은 부르는 쪽이 한다. */
      output: unknown;
      usage: AgentUsage | null;
    }
  | {
      status: 'failed';
      /**
       * 실패 종류. 부르는 쪽이 이것으로 다음 동작을 정한다.
       * rate_limited, auth, unavailable 은 이번 리뷰에서 그 프로필을 더 쓰지 않게 한다.
       */
      reason: AgentFailureReason;
      /**
       * 사람이 읽는 설명. 시크릿을 넣지 않는다. 붙이는 stderr 도 자르지 않는다.
       * 실행기가 가린 뒤 줄인다.
       */
      message: string;
      usage: AgentUsage | null;
    };

export type BackendCheck =
  | { ok: true }
  | {
      ok: false;
      /** missing_credentials = 필요한 환경변수가 없다. unavailable = 런타임을 쓸 수 없다. */
      reason: 'missing_credentials' | 'unavailable';
      message: string;
    };

/** 프로필 하나에 대응하는 백엔드 인스턴스. */
export interface AgentBackend {
  /** 모델을 부르지 않고 쓸 수 있는지 점검한다. 리뷰를 시작할 때 프로필마다 한 번 부른다. */
  check(): Promise<BackendCheck>;

  /**
   * 에이전트를 한 번 돌린다. 예외를 던지지 않고 실패를 결과로 돌려준다.
   * 동시에 여러 번 불릴 수 있다. 실행끼리 상태를 공유하지 않는다.
   */
  run(request: AgentRequest): Promise<AgentRunResult>;

  /** 임시 파일 같은 자원을 정리한다. 리뷰가 끝날 때 한 번 부른다. */
  dispose?(): Promise<void>;
}

/** 백엔드 인스턴스를 만들 때 받는 것. 설정의 프로필 하나에 해당한다. */
export type BackendContext = {
  /** 프로필 이름. */
  profile: string;
  /** 내장 어댑터가 쓸 자격 증명 종류. */
  auth: BackendAuth;
  /** 모델 이름. null 이면 런타임 기본값. */
  model: string | null;
  /** 추론 강도. null 이면 어댑터가 정한다 (내장 claude 는 high, 내장 codex 는 런타임 기본값). */
  effort: string | null;
  /** 프로필의 `options`. 뜻은 어댑터가 정한다. */
  options: Readonly<Record<string, unknown>>;
  /**
   * 이 프로필에 허용된 환경변수. 모듈의 credentialEnv 와 프로필의 `env` 에 적힌 이름 중 값이 있는 것만 들어 있다.
   * 에이전트 프로세스에는 이것과 systemEnv 만 넘긴다.
   */
  env: Readonly<Record<string, string>>;
  /** PATH, HOME 같은 시스템 변수. 자격 증명은 없다. */
  systemEnv: Readonly<Record<string, string>>;
  /** 이 프로필이 쓸 수 있는 빈 임시 디렉터리. 리뷰가 끝나면 지워진다. */
  tempDir: string;
  /** 진행 상황을 로그에 남긴다. */
  log: (message: string) => void;
  /**
   * 로그와 결과물에서 가려야 할 값을 등록한다.
   * 어댑터는 자격 증명에서 꺼내거나 만들어 낸 값(인증 파일 안의 토큰, 교환해 받은 토큰)도 각각 등록해야 한다.
   * context.env 로 받은 값은 이미 등록돼 있다.
   */
  maskSecret: (value: string) => void;
};

/** 백엔드 모듈. 내장 어댑터와 사용자 정의 어댑터가 default export 로 내보내는 모양이다. */
export type BackendModule = {
  apiVersion: 1;
  /**
   * 런타임 계열. 실행 기록과 로그에 남고, doctor 가 계열마다 명령 실행을 점검하는 데 쓴다.
   * 내장 어댑터는 `claude`, `codex` 다. 소문자·숫자·하이픈만 쓴다.
   */
  family: string;
  /**
   * 이 어댑터가 읽는 자격 증명 환경변수 이름. 여기 적힌 이름만 BackendContext.env 로 들어온다.
   * 사용자 정의 어댑터는 생략하고 프로필의 `env` 를 써도 된다.
   */
  credentialEnv?(auth: BackendAuth): readonly string[];
  create(context: BackendContext): AgentBackend | Promise<AgentBackend>;
};
```

### 지켜야 할 것

- **예외를 던지지 않는다.** `run`은 모든 실패를 `{ status: 'failed' }`로 돌려준다. 던지면 `error`로 기록되고 다음 프로필로 넘어가지만 계약 위반이다.
- **`signal`과 `timeoutMs`를 지킨다.** 신호가 켜지면 멈추고 `aborted`로, 시간을 넘기면 `timeout`으로 답한다. 무시하면 30초 뒤 부르는 쪽이 끊는다.
- **`outputSchema`에 맞는 JSON 을 낸다.** `output`에는 파싱한 값을 넣는다. 검증은 부르는 쪽이 한다. 맞지 않으면 `invalid_output`으로 기록된다. 스키마는 실행마다 다르다 (리뷰어, 선별, 마무리, 재리뷰, 메타 리뷰, 그림 고치기). 역할마다 답을 따로 만드는 어댑터는 모르는 스키마에 `invalid_output` 으로 답한다.
- **변경은 diff 파일로 온다.** 기본 설정에서는 프롬프트에 diff 가 없고, diff 파일의 경로만 있다 (`request.readableDirs` 아래). 어댑터의 에이전트가 파일을 읽을 수 있어야 한다. 읽은 호출은 `onEvent`의 `tool_call`로 알린다. 그 입력으로 어느 파일을 읽었는지 확인한다. 전체를 보는 리뷰어가 읽지 않은 파일은 그 diff 를 프롬프트에 넣어 다시 맡긴다 (보충 리뷰). 그래도 남은 파일은 "리뷰하지 못한 파일"로 리뷰 본문에 알린다. `tool_call` 을 알리지 않는 어댑터는 diff 파일을 하나도 읽지 않은 것으로 세어져, 리뷰마다 보충 리뷰가 돈다. 파일을 읽지 못하는 어댑터(도구가 없는 모델 호출)를 쓰는 저장소는 `limits.promptDiffBytes`를 양수로 두어 diff 를 프롬프트에 넣게 한다.
- **파일을 쓰지 않는다.** 저장소에도, 작업 디렉터리에도 쓰지 않는다. 임시 파일이 필요하면 `context.tempDir`만 쓴다.
- **`context.env`로 받은 것만 쓴다.** `process.env`를 읽지 않는다. 에이전트 프로세스를 띄운다면 그 환경도 `systemEnv`와 `env`로만 만든다.
- **만든 시크릿을 등록한다.** 자격 증명에서 꺼내거나 교환해 받은 값(인증 파일 안의 토큰, 새로 받은 토큰)은 `context.maskSecret(value)`로 하나씩 등록한다.
- **`message`에 시크릿을 넣지 않는다.** 오류 응답 본문을 그대로 붙일 때도 조심한다.
- **문자열을 자르지 않는다.** `onEvent`로 보내는 트랜스크립트와 실패 `message`는 실행기가 시크릿을 가린 뒤 자른다. 어댑터가 먼저 자르면 잘린 경계에 걸친 시크릿의 조각이 가려지지 않고 남는다.
- **실패 사유를 맞게 고른다.** 사유가 다음 동작을 정한다.

| 사유 | 쓸 때 | 결과 |
| --- | --- | --- |
| `auth` | 401, 403. 토큰이 없거나 만료됐다 | 이번 리뷰에서 프로필을 막는다 |
| `rate_limited` | 429. 한도에 걸렸다 | 이번 리뷰에서 프로필을 막는다 |
| `unavailable` | 서버나 런타임에 닿지 못한다 | 이번 리뷰에서 프로필을 막는다 |
| `overloaded` | 5xx. 잠깐의 과부하다 | 이번 실행만 다음 프로필로 |
| `timeout` | `timeoutMs`를 넘겼다 | 이번 실행만 다음 프로필로 |
| `aborted` | `signal`이 켜졌다 | 체인을 멈춘다 |
| `invalid_output` | 응답이 JSON 이 아니다 | 이번 실행만 다음 프로필로 |
| `max_turns` | 턴 상한에 닿았다 | 이번 실행만 다음 프로필로 |
| `error` | 그 밖의 오류 | 이번 실행만 다음 프로필로 |

- `check()`는 모델을 부르지 않는다. 자격 증명이 없으면 `missing_credentials`, 런타임을 쓸 수 없으면 `unavailable`로 답한다. 내장 claude 어댑터는 네이티브 바이너리가 없을 때, codex 어댑터는 Linux 샌드박스를 쓸 수 없을 때 `unavailable`로 답한다.
- `create()`가 예외를 던지면 그 프로필은 `unavailable`로 막힌다.
- MCP 를 지원하지 않는 어댑터는 `mcpServers`를 무시해도 된다. 지식 도구 없이 리뷰한다. 지원한다면 `tools`에 없는 도구를 막아야 한다.

### 제약

- 모듈은 Node 내장 모듈과 설정 디렉터리 안의 파일만 import 한다. npm 패키지를 쓸 수 없다. 꼭 필요하면 한 파일로 번들해서 설정 디렉터리에 커밋한다.
- 모듈은 base 브랜치에서 읽는다. 새 어댑터나 어댑터 수정은 기본 브랜치에 머지된 뒤부터 쓰인다.
- `use`는 `./`로 시작하는 설정 디렉터리 기준 경로다. 설정 디렉터리 밖을 가리키면 `E_EXTENSION_INVALID`다.
- 계약에 맞지 않는 모듈(`apiVersion`이 1 이 아님, `family`가 이름 규칙에 맞지 않음, `create`가 함수가 아님)은 `E_EXTENSION_INVALID`로 리뷰가 멈춘다.
- `family`는 내장 계열(`claude`, `codex`)과 다른 이름을 준다. 같은 이름을 쓰면 실행 기록과 doctor 가 그 계열과 같은 것으로 본다.

### 설정에 연결한다

1. 모듈을 설정 디렉터리에 둔다: `.github/code-review/backends/in-house.mjs`.
2. `config.yml`에 프로필을 적고 체인에 넣는다.

   ```yaml
   backends:
     in-house:
       use: ./backends/in-house.mjs
       model: my-model
       env: [IN_HOUSE_LLM_TOKEN]
       options:
         baseUrl: https://llm.example.internal/v1
   chains:
     default: [in-house, claude]
   ```

3. review 스텝의 `env`에 `IN_HOUSE_LLM_TOKEN`을 시크릿으로 준다. `env`에 적은 이름만 `context.env`로 들어온다.
4. 기본 브랜치에 머지한다.
5. `doctor`로 프로필이 "사용 가능"인지 본다. `local`로 실제 PR 에 돌려 본다. [local.md](local.md)

- `auth`는 사용자 정의 어댑터에도 전달되지만 뜻은 어댑터가 정한다. 예시 어댑터는 무시한다.
- `options`는 그대로 `context.options`로 전달된다.

## 계약 버전

`apiVersion`은 지금 `1`이다. 계약을 호환되지 않게 바꾸면 올린다. 로더는 `apiVersion`이 다른 모듈을 읽지 않고 `E_EXTENSION_INVALID`로 멈춘다. 이 저장소의 새 버전으로 올릴 때 이 문서의 타입 정의가 바뀌었는지 확인한다.
