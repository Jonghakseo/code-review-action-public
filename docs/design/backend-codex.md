# Codex 어댑터와 토큰 갱신

`src/backends/codex.ts`와 `src/codex-auth/`가 무엇을 어떻게 골랐는지 적는다.
기준 버전은 `@openai/codex-sdk` 0.174.0, codex-cli 0.174.0이다.
"SDK"는 `node_modules/@openai/codex-sdk/dist/index.js`, "소스"는 `openai/codex` 저장소의 `rust-v0.174.0` 태그다.
설정 키는 모두 `codex app-server --strict-config --print-startup-config -c ...`로 검증했다. 모르는 키나 틀린 타입은 이 명령이 거부한다.

## 어댑터

| 요구 사항 | 쓴 옵션·설정 키 | 근거 |
| --- | --- | --- |
| 환경을 허용 목록으로 | SDK `env` = systemEnv + `CODEX_HOME` + 자격 증명 + MCP 헤더 변수 | SDK: `env`가 있으면 `process.env`를 물려받지 않는다 |
| API 키 | `CODEX_API_KEY` 환경변수 (`OPENAI_API_KEY`면 이 이름으로 옮긴다) | SDK의 `apiKey`도 같은 변수를 쓴다. `doc-noninteractive.md` 124 |
| 구독 인증 | `tempDir/codex-home/auth.json` (0600, refresh 토큰을 빈 문자열로) | 설계 8절 |
| 인증 저장소 고정 | `cli_auth_credentials_store="file"` | 키링에 쓰거나 읽지 않게 한다. 소스 `config_toml.rs` |
| 시스템 프롬프트 | `developer_instructions` | SDK에 옵션이 없다. `instructions`는 예약 키, `model_instructions_file`은 내장 지침을 대체한다 (`doc-config-reference.md` 1214, 1275, 1336) |
| AGENTS.md 무시 | `project_doc_max_bytes=0` | 소스 `core/src/agents_md.rs` 67: 0이면 읽지 않는다 |
| 저장소 스킬 무시 | `skills.include_instructions=false` | 끄지 않으면 PR 의 `.agents/skills/*/SKILL.md`와 `.codex/skills/*/SKILL.md` 설명이 developer 메시지의 `<skills_instructions>`에 들어간다. 아래 "저장소가 주입할 수 있는 경로" |
| `.codex/` 설정 무시 | 새 `CODEX_HOME`이라 프로젝트가 신뢰되지 않는다 | `doc-noninteractive.md` 53: exec 는 신뢰한 프로젝트의 설정만 읽는다. 실행하면 `Untrusted project-local configuration is disabled` 경고가 나온다 |
| 세션 기록 | `history.persistence="none"`. 세션 파일은 `CODEX_HOME`째 dispose 에서 지운다 | `--ephemeral`은 CLI 플래그라 SDK로 넘길 수 없다 |
| 샌드박스 | `sandboxMode: 'read-only'`, `approvalPolicy: 'never'` | `exec`가 none 이어도 셸로 읽는다. 계약이 허용한다. 아래 "명령 실행" |
| 셸 네트워크 | `networkAccessEnabled: false` | SDK: `sandbox_workspace_write.network_access` |
| 셸 환경변수 | `shell_environment_policy.inherit="core"`, `ignore_default_excludes=false` | 소스 `protocol/src/shell_environment.rs`: PATH·HOME 등 11개만 남기고 KEY·SECRET·TOKEN 이름을 지운다 |
| 웹 검색 | `network`면 `webSearchMode: 'live'`, 아니면 `'disabled'` | 기본값 `cached`도 끈다 |
| 바깥 통로 | `features.apps=false` | 앱 트래픽은 샌드박스 네트워크 차단을 받지 않는다 (`doc-config-reference.md` 1218) |
| MCP | `-c mcp_servers.<이름>={url, env_http_headers, enabled_tools, tool_timeout_sec}` | 헤더 값은 `CRA_MCP_<i>_HEADER_<j>` 변수에 두고 이름만 넘긴다. 실제 exec 로 헤더가 서버에 닿는 것을 확인했다 |
| 추론 강도 | `model_reasoning_effort` 설정 키 | SDK 의 `modelReasoningEffort`와 같은 키다. SDK 의 `ModelReasoningEffort` 값 밖이면 create 에서 `E_CONFIG_INVALID` (실행마다 `error`로 실패하면 프로필이 막히지 않는다) |
| 구조화 출력 | `runStreamed(prompt, { outputSchema, signal })`, 마지막 `agent_message`를 JSON 으로 | SDK `--output-schema` |
| 턴 수 | 쓰지 않는다 | Codex 에 턴 수 제한이 없다. 제한 시간이 상한이다 |
| 취소·제한 시간 | `AbortSignal.any([request.signal, AbortSignal.timeout])` | SDK 가 신호를 `spawn`에 넘겨 프로세스를 죽인다 |
| 사용량 | `turn.completed.usage` → input, cached_input, output. 비용 null | SDK 타입 `Usage` |
| 트랜스크립트·실패 메시지 | 자르지 않고 넘긴다 | 실행기가 시크릿을 가린 뒤 자른다. 자른 뒤 가리면 경계의 조각이 남는다 |

SDK 의 `config` 객체는 키를 점으로 잇는다. 점이 든 헤더 이름이 깨지므로 MCP 는 `configOverrides`에 인라인 테이블로 직접 쓴다.

### 저장소가 주입할 수 있는 경로

PR 체크아웃에 둔 파일이 모델에게 보이는 지시가 되는지 확인했다.
어댑터가 만드는 `-c` 설정 그대로 `CODEX_HOME=$(mktemp -d) codex debug prompt-input`을 돌렸다 (codex-cli 0.174.0).

| 경로 | 결과 | 막는 것 |
| --- | --- | --- |
| `AGENTS.md` | 들어가지 않는다 | `project_doc_max_bytes=0` |
| `.agents/skills/*/SKILL.md`, `.codex/skills/*/SKILL.md` | 끄지 않으면 설명이 developer 메시지의 `<skills_instructions>`에 들어간다 | `skills.include_instructions=false`. 켠 뒤에는 목록이 사라졌다 |
| `.codex/config.toml` (`developer_instructions` 등) | 들어가지 않는다 | 신뢰하지 않은 프로젝트라 읽지 않는다 |
| `.codex/hooks.json` | 실제 `codex exec`에서 `SessionStart` 훅이 돌지 않았다 | 신뢰하지 않은 프로젝트라 읽지 않는다 |
| `.codex/prompts/*.md` | 들어가지 않는다 | 대화형(TUI) 슬래시 명령용이다 |

`skills.include_instructions`는 `codex app-server --strict-config --print-startup-config`가 받는다. 틀린 키(`include_instructionz`)는 거부한다.

### 명령 실행

Codex 에는 파일을 읽는 도구가 따로 없다. 셸 명령(`exec_command`)으로 읽고 검색한다.
그래서 `exec: none`이어도 읽기 전용 샌드박스 안에서 명령이 실행된다. 계약이 이것을 허용한다 (none 을 지킬 수 없는 런타임은 sandboxed 로 동작한다).

이것이 뜻하는 것:

- PR 이 넣은 스크립트(`npm test`, `./build.sh`, `node x.js` 등)를 모델이 실행할 수 있다. 실행은 샌드박스 안에서 한다.
- 쓰기는 막혀 있다 (`sandbox_mode="read-only"`). 셸 네트워크도 막혀 있다 (`networkAccessEnabled: false`).
- 셸 환경에는 PATH, HOME 같은 기본 변수만 있다 (`shell_environment_policy.inherit="core"`).
- 스크립트는 읽기 가능한 파일을 모두 읽을 수 있다. 결과를 밖으로 보낼 통로(네트워크, 쓰기)는 막혀 있다.

셸 도구를 끄는 설정은 있다 (`features.shell_tool=false`, `codex features list`에 stable 로 나온다).
끄면 남는 도구가 `apply_patch`, `view_image`, MCP 리소스 도구, 시각 도구뿐이다 (`debug prompt-input`의 도구 목록으로 확인했다). 저장소 파일을 읽을 수 없게 된다.
계약의 none 은 "파일 읽기와 검색은 허용"이므로 끄지 않는다.

### 실패 분류

`turn.failed` 메시지를 먼저 본다. 없으면 마지막 `error` 이벤트, 그다음 던져진 예외(종료 코드와 stderr)를 본다.
`error` 이벤트는 재연결 경고(`Reconnecting... 2/5`)로도 오므로 그것만으로 실패로 보지 않는다.
패턴 표는 `codex.ts`의 `FAILURE_PATTERNS`에 있다. 문구는 소스 `protocol/src/error.rs`와 `login/src/auth/manager.rs`에서 가져왔다.
키 없이 실제로 돌린 exec 는 `unexpected status 401 Unauthorized`로 끝났고 `auth`로 분류됐다.

### Linux 샌드박스

읽기 전용 샌드박스도 bubblewrap 을 쓰고 unprivileged user namespace 가 필요하다 (`codex-action-readme.md` 178~181).
`check()`는 `/proc/sys`에서 codex-action 의 action.yml 스텝 "Enable Linux user namespaces for bubblewrap"과 같은 값을 읽는다.
막혀 있으면 `unavailable`로 답한다. 쓰는 쪽 워크플로에 다음 스텝을 둔다 (호스티드 Ubuntu 24.04):

```bash
sudo sysctl -w kernel.unprivileged_userns_clone=1 || true
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

## 토큰 갱신 (`codex-auth`)

강제 갱신 경로를 조사했다.

- `codex login --help`: 하위 명령은 `status`뿐이다. 갱신은 없다.
- `codex app-server generate-json-schema`: `account/read`의 `GetAccountParams.refreshToken`이 있다. 설명은 "requests a proactive token refresh before returning. In managed auth mode this triggers the normal refresh-token flow".
- 소스 `app-server/.../workspace_routing.rs` 267: `refresh_token_if_requested` 후 계정을 읽는다. 영구 실패(reused 등)면 `account`가 null 이다 (`tests/suite/v2/account.rs`).

그래서 `codex app-server`에 `initialize` → `initialized` → `account/read {refreshToken: true}`를 보낸다.
입력을 바로 닫으면 응답 전에 끝나서, 응답(id 2)을 받은 뒤 닫는다.
`CODEX_REFRESH_TOKEN_URL_OVERRIDE`(소스 `manager.rs` 243)로 로컬 가짜 OAuth 서버를 붙여 실제 바이너리로 돌려 봤다.
성공하면 auth.json 이 새 토큰으로 바뀌었다. `refresh_token_reused`를 주면 파일이 그대로였고 명령은 `E_CODEX_AUTH`로 끝났다.

갱신은 다음 중 하나일 때 한다.

- 남은 시간이 `min-valid-hours` 이하다.
- 만료 시각을 읽지 못한다.
- `last_refresh`가 7일보다 오래됐다. Codex 는 만료 시각을 읽지 못하면 `last_refresh`가 8일을 넘었을 때 갱신한다 (소스 `login/src/auth/manager.rs` 232행 `TOKEN_REFRESH_INTERVAL = 8`, 3721~3723행). 리뷰 잡의 파일은 refresh 토큰이 비어 있어 그 갱신이 실패하므로 하루 앞서 갱신한다.

갱신 뒤에는 codex 가 쓴 auth.json 원문을 가장 먼저 `auth.full.json`에 그대로 쓴다. 출력 디렉터리는 갱신 전에 만든다.
그다음 `changed` 출력을 낸다. 파싱과 판정은 그 뒤다.
옛 refresh 토큰은 이미 죽었다. 그 뒤 어디서 실패해도 회전된 토큰을 잃지 않게 하려는 것이다.
갱신된 파일을 파싱하지 못하면 `auth.review.json`은 쓰지 않고 `E_CODEX_AUTH`로 끝난다. 메시지가 완전한 파일로 시크릿을 갱신하라고 안내한다.
워크플로의 시크릿 쓰기 스텝은 `changed == 'true'`이면 이 스텝이 실패해도 돌아야 한다 (`if: always()`).

## 확인하지 못한 것

1. 실제 ChatGPT 계정으로 `codex exec`와 `account/read` 갱신이 도는지. 가짜 토큰으로는 시작과 실패 경로만 확인했다.
2. refresh 토큰이 빈 auth.json 으로 실제 리뷰가 끝까지 도는지. 소스상 빈 문자열은 파싱된다 (`token_data.rs`의 `refresh_token: String`). 가짜 토큰으로 띄우면 시작했고, 401 뒤 빈 토큰으로 갱신을 시도하다 `auth`로 끝났다.
3. access 토큰이 실행 중에 5분 안쪽으로 들어오면 codex 가 빈 토큰으로 갱신을 시도한다. 그 실행은 `auth`로 실패한다.
4. 호스티드 Ubuntu 에서 위 sysctl 만으로 읽기 전용 샌드박스가 도는지. Linux 패키지에 bubblewrap 이 들어 있는지.
5. 한도 초과 문구가 실제로 `turn.failed`에 실려 오는지. 소스의 Display 문구로만 맞췄다.
6. `developer_instructions`가 명령줄 인자라서 Linux 의 인자 하나 상한(128 KiB)을 넘는 시스템 프롬프트는 실행에 실패한다.
7. 가짜 토큰 실험에서 app-server 는 갱신 직후 401 복구로 한 번 더 갱신했다. 실제 토큰이면 일어나지 않을 것으로 본다.
