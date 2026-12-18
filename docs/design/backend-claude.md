# Claude 어댑터

`src/backends/claude.ts`가 Claude Agent SDK(`@anthropic-ai/claude-agent-sdk` 0.3.337, 번들된 Claude Code 2.1.337)의 옵션을 어떻게 골랐는지 적는다.
줄 번호는 `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` 기준이다. "바이너리"는 `@anthropic-ai/claude-agent-sdk-darwin-arm64/claude`의 문자열에서 이름을 확인했다는 뜻이다. 실행해 보지는 않았다.

| 요구 사항 | SDK 옵션 | 근거 |
| --- | --- | --- |
| 프로세스 환경을 허용 목록으로 | `env` = systemEnv + context.env + 고정 변수 | 1841: env 는 환경을 통째로 바꾼다 |
| 고르지 않은 자격 증명 빼기 | 구독이면 `ANTHROPIC_API_KEY`, API 키면 `CLAUDE_CODE_OAUTH_TOKEN`을 env 에서 지운다 | 설계 8절 |
| 하위 프로세스에서 자격 증명 지우기 | `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` | changelog 10433, `cca-docs-security.md` 19, 바이너리 |
| 텔레메트리·자동 업데이트 끄기 | `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_AUTOUPDATER` | changelog 9653, 바이너리 |
| 파일 기억·CLAUDE.md 끄기 | `CLAUDE_CODE_DISABLE_AUTO_MEMORY`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS` | 바이너리 (settingSources 와 겹치는 이중 방어) |
| 설정 디렉터리 격리 | `CLAUDE_CONFIG_DIR` = 실행마다 `tempDir` 아래 새 디렉터리. 끝나면 지운다 | 2003, 7623 |
| 파일 설정을 읽지 않음 | `settingSources: []` | 2500: `[]` 은 SDK 격리 모드. CLAUDE.md 도 안 읽는다 |
| `.mcp.json` 등 다른 MCP 무시 | `strictMcpConfig: true` | 2549 |
| 세션을 디스크에 남기지 않음 | `persistSession: false` | 2000 |
| 프롬프트를 글자 그대로 | `verbatimPrompts: true` | 2076: `@경로` 펼치기와 슬래시 명령을 끈다. PR 본문이 들어가므로 켠다 |
| 시스템 프롬프트 | `systemPrompt: request.systemPrompt` (문자열. 프리셋 안 씀) | 2651 |
| 도구 기본값 | `tools: ['Read','Grep','Glob']` | 1821, 1818: Grep/Glob 을 `tools`에 적어야 Bash 검색으로 대체되지 않는다. 이름은 234 `BUILTIN_TOOL_NAMES` |
| 쓰기·하위 에이전트 금지 | `tools`에 없음 + `disallowedTools: Agent, Edit, Write, NotebookEdit` | 1784 |
| 명령 실행 (sandboxed) | `tools`에 `Bash`, `sandbox: { enabled, failIfUnavailable, autoAllowBashIfSandboxed, allowUnsandboxedCommands: false }` | 2426, 2378: 샌드박스를 못 쓰면 오류 결과로 끝난다 |
| 셸 네트워크 차단 | `sandbox.network: { allowedDomains: [], strictAllowlist: true }` | 3155, 바이너리 설명: 목록에 없는 호스트는 묻지 않고 거부 |
| 셸 쓰기 차단 | `sandbox.filesystem.denyWrite: [cwd, ...readableDirs, 백엔드 임시 루트]` | 3170. 임시 루트(`dirname(tempDir)`)에는 다른 프로필의 `codex-home`(설정, 인증 파일)이 있다. 쓰기 허용 목록을 비우는 옵션은 없다 (9927 `allowWrite`는 더하기만 한다) |
| 셸 읽기 차단 | `sandbox.filesystem.denyRead: [백엔드 임시 루트]` | 3171. 이 프로필의 설정 디렉터리도 그 아래지만, 쓰는 것은 샌드박스 밖의 claude 프로세스다 |
| 셸에서 자격 증명 변수 숨김 | `sandbox.credentials.envVars: [{ name, mode: 'deny' }]` | 3176 |
| 웹 도구 (network) | `WebSearch`, `WebFetch`를 tools 에 | 234 |
| 묻지 않고 거부 | `permissionMode: 'dontAsk'`, `permissionPrompts: 'none'`. `bypassPermissions` 안 씀 | 2200, 2226, 2730 |
| 읽기 범위 | `cwd`, `additionalDirectories: readableDirs`, `settings.permissions.blockReadsOutsideWorkingDirectories: true` | 1711, 7935: 작업 디렉터리 밖 파일 도구 읽기를 거부한다 |
| 민감 경로 읽기 차단 | `settings.permissions.deny: Read(//proc/**)`, `Read(~/.claude/**)` 등 | 2374: Read 규칙은 샌드박스에도 적용된다. `//`는 절대 경로 (changelog 10271) |
| MCP | `mcpServers[name] = { type: 'http', url, headers, timeout(ms), alwaysLoad: true }` | 1325. ToolSearch 를 주지 않으므로 도구를 미루지 않는다 (1339) |
| MCP 허용 도구 | `allowedTools`에 `mcp__<서버>__<도구>`. 나머지는 dontAsk 로 거부 | 1784, 2730 |
| 헤더를 명령줄에 안 드러냄 | `mcpServersDelivery: 'initialize'` | 2163: stdin 으로 넘긴다 |
| 구조화 출력 | `outputFormat: { type: 'json_schema', schema }` → 결과의 `structured_output` | 2181, 6736 |
| 한도 | `maxTurns`. `model`은 null 이 아닐 때만. `fallbackModel` 안 씀 | 2110, 1865 |
| 추론 강도 | `effort`를 언제나 넘긴다. 프로필에 없으면 `high` (`DEFAULT_EFFORT`) | 2096. 런타임 기본값으로는 리뷰어가 저장소를 읽지 않았다 (아래 "추론 강도의 기본값") |
| effort 값 | `low, medium, high, xhigh, max` 밖이면 `E_CONFIG_INVALID` | 772 `EffortLevel` |
| 취소·제한 시간 | `abortController` + `Query.close()` (정상 종료에도 부른다). 취소 리스너는 첫 await 보다 먼저 등록한다 | 1706, 3695 |
| 바이너리 점검 | `check()`가 SDK 와 같은 방법으로 플랫폼 패키지 `@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude`를 찾는다. 없으면 `unavailable` | `sdk.mjs`: SDK 파일 기준 `createRequire().resolve()`. 없으면 `query()`가 실행마다 동기로 던진다 |
| 트랜스크립트·stderr | 자르지 않고 넘긴다. stderr 는 1MB 를 넘으면 앞쪽을 줄 단위로 버린다 | 실행기가 시크릿을 가린 뒤 자른다. 자른 뒤 가리면 경계의 조각이 남는다 |
| 시작 실패를 결과로 받기 | `CLAUDE_CODE_STARTUP_FAILURE_RESULTS=1`, `startup_failure_reason` | 6555 |
| 실패 분류 | `SDKAssistantMessage.error`, `rate_limit_event`의 `status: 'rejected'`, 결과 `subtype`, `startup_failure_reason`, `api_retry`의 error 순 | 4134, 6482, 6496, 6526 |
| 사용량 | `modelUsage` 합계, `total_cost_usd`, `num_turns`. inputTokens 는 캐시 읽기·쓰기 포함 | 6537: modelUsage 를 권한다 |

## 추론 강도의 기본값

프로필에 `effort`가 없으면 `high`를 넘긴다 (`DEFAULT_EFFORT`). 런타임 기본값에 맡기지 않는다.

- **본 것** (2026-12-07): 런타임 기본값으로 돌린 실제 PR 5건에서 리뷰어들이 10~23초 만에 끝냈다. 그중 하나(파일 26개, +1970줄)를 같은 입력으로 다시 돌려 실행 기록을 봤다.

  | `effort` | 리뷰어 한 명의 도구 호출 | 시간 | 비용 (API 요금 환산) | 찾은 지적 |
  | --- | --- | --- | --- | --- |
  | 런타임 기본값 | 0~2회 | 6~17초 | $0.24~0.27 | 없음 |
  | `high` | 10~15회 | 41~52초 | $0.38~0.44 | 1건 |

  - 런타임 기본값의 리뷰어는 요약에 "열어서 확인한 주변 코드도 없습니다"라고 적었다. 프롬프트의 도구 절에는 "diff 만 보고 판단하지 않는다"가 이미 있었다.
  - `high`의 리뷰어는 지워진 이름의 남은 참조와 호출하는 쪽을 검색해 읽었고, 기본값이 놓친 지적을 찾았다.
  - 늘어난 턴은 프롬프트를 캐시로 읽는다. 그래서 비용은 턴 수만큼 늘지 않았다.
- **프롬프트로는 풀리지 않았다.** "할 일"에 조사 절차를 순서대로 적고 "저장소를 한 번도 읽지 않고 결론을 내지 않는다"고 못박아 봤다. 런타임 기본값에서 도구 호출은 0~2회 그대로였다. 이 변경은 넣지 않았다.
- **프로필의 기본값이 아니라 어댑터의 기본값으로 둔 이유**: 설정에 같은 이름의 프로필을 적으면 내장 프로필을 통째로 대신한다. 모델만 바꾸려고 `claude` 프로필을 적은 저장소에서 강도가 런타임 기본값으로 돌아가면 리뷰가 다시 얕아진다.
- **남은 것**: 한 PR 을 한 번씩 돌린 값이다. 오케스트레이터의 선별도 같은 강도로 돈다. codex 의 기본 강도로 리뷰가 얼마나 깊은지는 재지 못했다.
- **깊이 따지는 실행은 `xhigh`** (`DEEP_EFFORT`): 실행 요청의 `deep`이 켜져 있고 프로필에 `effort`가 없으면 `xhigh`를 넘긴다. 부르는 쪽이 오케스트레이터의 마무리에서 지적이 하나라도 있을 때만 `deep`을 켠다.
  - 아래는 지적마다 따로 확인 세션을 돌리던 구조에서 잰 것이다 ([decisions.md](decisions.md) D35). 지적의 전제를 확인하는 일의 강도에 대한 근거라 마무리에 그대로 쓴다. 한 세션이 지적 여럿을 볼 때의 값은 재지 않았다.
  - 본 것 (2026-12-07): 실제 PR 에서 리뷰어 셋이 낸 지적 넷이 같은 틀린 전제에 기댔다 ("바뀌기 전에는 백그라운드에서 돌았다. `await` 를 붙여 메인 액터로 옮겨졌다"). 앞선 회차에 작성자가 같은 지적 하나를 근거와 함께 설명했고 재리뷰가 받아들였던 것이다. 근거는 PR 본문과 PR 이 고친 문서에 있었다. `high`의 확인 세션은 넷을 모두 통과시켰다.
  - 같은 곳을 짚은 지적 셋을 정해 두고(정해진 답을 내는 어댑터) 확인 세션만 강도를 바꿔 두 번씩 돌렸다. `high`: 6번 모두 confirmed (도구 호출 2~6회, 11~15초). `xhigh`: 6번 중 5번 refuted (7~12회, 35~63초). `max`: 끝난 5번 모두 refuted (25~37회, 285~473초).
  - 맞는 지적 하나(문서가 바뀐 화면을 예전대로 설명한다)는 `xhigh`에서도 두 번 모두 confirmed 였다.
  - 확인 세션의 지침을 고치는 것으로는 부족했다. "바뀌기 전의 동작도 확인한다", "본문이 든 근거를 읽는다"를 더한 지침은 `high`에서 15번 중 3번만 걸렀다.
  - 강도는 프로필의 값이다. 같은 프로필을 쓰는 실행은 강도가 같다. 그래서 요청에 "깊이 따져야 하는 실행"이라는 표시를 두고, 강도의 값은 어댑터가 고른다. 프로필에 적은 `effort`가 언제나 먼저다.
- 얼마나 읽었는지는 실행마다 로그에 남긴다 (`도구 호출 N회, M초`). 답을 내는 도구(`StructuredOutput`)의 호출은 세지 않는다. 트랜스크립트에는 `answer` 로 남긴다.

## 확인하지 못한 것

실제 실행으로만 확인된다. `doctor --live`와 첫 실행에서 본다.

1. `tools`로 고른 도구만 보이는지. 트랜스크립트의 `세션 시작` 줄(init 메시지의 tools)로 확인한다.
2. `dontAsk` + `allowedTools`에서 목록에 없는 MCP 도구가 실제로 거부되는지.
3. `blockReadsOutsideWorkingDirectories`와 `Read(//proc/**)`가 `/proc/<pid>/environ` 읽기를 막는지 (설계 11절 10번).
4. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`가 구조화 출력 같은 기능을 끄지 않는지.
5. Linux 러너에서 bubblewrap 이 없을 때 `sandbox_required_unavailable` 결과가 실제로 오는지. **확인함** (2026-12-07): 호스티드 Ubuntu 에는 bubblewrap 은 있고 socat 이 없다. 그때 이 결과가 오고 어댑터는 `unavailable` 로 분류한다 (`socat not installed`). socat 을 설치하면 시작은 하지만 명령이 실패한다. bwrap 이 읽기 전용으로 묶인 작업 디렉터리 안에 보호 경로(`.git`, `scripts` 등)의 마운트 지점을 만들지 못한다 (`Read-only file system`). `denyWrite` 로 저장소 전체를 읽기 전용으로 만드는 지금의 설정과 샌드박스의 보호 경로 처리가 맞지 않는다. 아직 고치지 못했다.
6. `network: true`와 `sandboxed`를 함께 켰을 때 WebFetch 허용이 셸 네트워크를 열지 않는지.
7. `denyWrite`가 저장소와 백엔드 임시 루트를 읽기 전용으로 만드는지, `denyRead`가 임시 루트 읽기를 막는지. 그 밖의 임시 디렉터리 쓰기는 막지 않는다 (샌드박스의 기본 쓰기 허용 경로가 무엇인지 확인하지 못했다).
8. 구독 한도 초과가 `rate_limit_event` 또는 `error: 'rate_limit'`로 오는지 (설계 11절 7번).
9. 취소 뒤 `close()`가 하위 프로세스를 남기지 않는지.
