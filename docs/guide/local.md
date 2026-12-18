# 로컬 실행과 점검

`local` 과 `doctor` 명령을 내 기계에서 쓰는 법이다. 프롬프트, 에이전트 정의, 설정을 고치면서 실제 PR 에 돌려 볼 때 쓴다. 게시는 하지 않는다.

## 준비

이 저장소를 받아 의존성을 설치한다. Node 24 이상이 필요하다.

```bash
git clone https://github.com/YOUR-ORG/code-review-action.git
cd code-review-action
npm ci
```

명령은 이 저장소에서 `node src/cli.ts <명령>` 으로 돌린다. 리뷰할 저장소는 `--repo-path` 로 가리킨다. 입력은 `--이름 값`, `--이름=값` 으로 준다. 값 없는 `--이름` 은 `true` 다. 그 명령이 받지 않는 옵션을 주면 실행하지 않고 받는 옵션을 알려 준다 (오타로 기본값이 쓰이는 것을 막는다).

```bash
node src/cli.ts --help          # 모든 명령과 입력
node src/cli.ts doctor --help   # 그 명령의 입력만
```

## local

prepare 와 review 를 이어서 돌린다. 결과물은 작업 디렉터리에 남고, 보고서는 표준 출력에 나온다. GitHub 에 쓰지 않는다.

| 입력 | 기본값 | 뜻 |
| --- | --- | --- |
| `--pr` | | 볼 PR 번호. HEAD 가 그 PR 의 head 커밋이어야 한다 |
| `--base` | | PR 없이 현재 브랜치(HEAD)와 이 ref 의 차이를 본다 |
| `--repo` | origin 원격 주소 | `owner/name` |
| `--repo-path` | `.` | 리뷰할 저장소 경로 |
| `--config-dir` | `.github/code-review` | 설정 디렉터리 |
| `--config-ref` | `worktree` | 설정을 읽을 곳. `worktree` 나 `base` |
| `--mode` | `auto` | `auto`, `full`, `rereview` 중 하나 |
| `--backend` | `real` | `fake` 면 모델을 부르지 않는다 |
| `--out` | 새 임시 디렉터리 | 작업 디렉터리. 저장소 밖이어야 한다 |
| `--github-token` | `GITHUB_TOKEN`, `GH_TOKEN`, `gh auth token` 순 | `--pr` 에 쓸 토큰 |

`--pr` 과 `--base` 중 정확히 하나를 준다.

로컬에서는 Actions 와 두 가지가 다르다.

- **설정을 작업 트리에서 읽는다** (`--config-ref worktree`). 고친 설정과 에이전트 정의를 커밋하지 않고 바로 시험할 수 있다. Actions 처럼 base 에서 읽으려면 `--config-ref base` 를 준다.
- **작업 트리를 바꾸지 않는다.** `--pr` 일 때 HEAD 가 PR 의 head 커밋이 아니면 체크아웃하지 않고 멈춘다.

### 모델 없이 흐름만 보기

`--backend fake` 는 모든 프로필을 가짜 백엔드로 바꾼다. 가짜 백엔드는 출력 스키마의 가장 작은 값(지적 없음)을 돌려준다. 자격 증명 없이 설정, 게이트, 리뷰 계획, 보고서까지 흐르는지 본다.

```bash
node src/cli.ts local --base HEAD~1 --backend fake --out /tmp/crx-local
```

이 저장소에서 돌린 출력의 일부다.

```
[info] 작업 디렉터리: /tmp/crx-local
[info] 설정을 읽었습니다: .github/code-review/config.yml (작업 트리).
[info] 변경 파일 15개: 리뷰 대상 15개, 제외 0개.
[info] 게이트: 리뷰합니다.
[info] 방식 full, 깊이 standard, 1회차. 이 봇의 이전 리뷰 0건, 스레드 0건 (열린 것 0건).
...
[info] 리뷰 계획 (깊이 standard): 확정 general / 후보 concurrency, contracts, database, failure-scenarios, security, ui
[info]   실행하지 않음: knowledge (no_knowledge)
[info] 오케스트레이터: 추가로 고른 리뷰어 없음
[info] 리뷰어 실행: general
[info]   general: 성공 (claude), 지적 0건, 도구 호출 15회, 0초, diff 15/15개 읽음
[info] diff 파일 15개 중 읽지 않은 것: 0개.
[info] 마무리: 성공 (claude), 지적 0건 → 게시 0건, 도구 호출 15회, 0초
[info] 지적 처리: 지적 없음
[info] 결론: complete, 오케스트레이터 판정 approve, 게시 판정 comment (not_allowed)
...
[info] 결과: complete, 오케스트레이터 판정 approve, 게시 판정 comment, 남은 지적 0건 / 전체 0건. /tmp/crx-local/result
[notice] 리뷰어: general (항상). 오케스트레이터 판정 approve, 게시 판정 comment (not_allowed).
[notice] 보고서: /tmp/crx-local/result/report.md. 게시하지 않았다.
```

가짜 백엔드의 오케스트레이터는 후보를 고르지 않고 승인으로 판정한다. 설정이 승인 게시를 켜지 않았으므로 게시 판정은 코멘트로 낮춰진다 (`not_allowed`). 실제 모델이면 고른 리뷰어와 이유가 `오케스트레이터 선택:` 줄로 나온다.

`--base main` 은 기본 브랜치에서 돌리면 차이가 없어 건너뛴다 (`no_reviewable_files`). 기능 브랜치에서 돌리거나 `--base HEAD~1` 처럼 커밋을 준다. `--base` 일 때 PR 제목과 본문은 HEAD 커밋의 메시지다. 커밋하지 않은 변경은 보지 않는다.

### 실제 모델로 PR 보기

1. 리뷰할 저장소에서 PR 의 head 커밋을 체크아웃한다.

   ```bash
   cd ~/work/my-service
   gh pr checkout 123
   ```

2. 모델 자격을 환경변수로 준다. 쓸 것만 준다.

   ```bash
   export CLAUDE_CODE_OAUTH_TOKEN=...
   ```

3. 이 저장소에서 돌린다.

   ```bash
   node ~/work/code-review-action/src/cli.ts local --pr 123 --repo-path ~/work/my-service
   ```

- PR 을 읽는 데 GitHub 토큰이 필요하다. `gh auth login` 이 되어 있으면 그 토큰을 쓴다.
- 이전 리뷰는 토큰의 계정과 설정 `identity.botLogins` 의 계정이 쓴 것만 이 봇의 것으로 본다. 로컬 토큰은 내 계정이라서, 보통 Actions 가 단 리뷰를 알아보지 못하고 전체 리뷰로 돈다.
- 구독 한도를 쓴다. 같은 PR 을 여러 번 돌릴 때 주의한다.

### 결과물

작업 디렉터리(`--out`)에 남는다.

| 경로 | 내용 |
| --- | --- |
| `context.json` | prepare 의 결과. 이 파일만 있으면 review 를 다시 돌릴 수 있다 |
| `diff/` | 에이전트가 읽는 파일별 diff (`NNNN-<이름>.diff`)와 그것을 이어 붙인 묶음 파일(`parts/`). 재리뷰면 지난 리뷰 이후의 변경이 `incremental/` 에 따로 있다 |
| `result/result.json` | 모든 지적과 처리 이유 |
| `result/report.md` | 보고서. 읽는 법은 [운영](operations.md#한-번의-리뷰를-읽는-법)에 있다 |
| `result/transcripts/` | 실행별 기록. 리뷰어 이름, `orchestrator-select`, `orchestrator-finalize`, `orchestrator-diagrams`(그릴 수 없는 다이어그램이 있었을 때), `rereview`, `meta-review` 의 `.jsonl` |

prepare 를 다시 돌리지 않고 review 만 다시 돌리려면 같은 작업 디렉터리를 준다. `review` 명령에는 가짜 백엔드가 없다. 모델 자격이 필요하다.

```bash
node src/cli.ts review --work-dir /tmp/crx-local
```

## doctor

설정, 에이전트 정의, 백엔드 자격, 체크아웃, GitHub 토큰을 점검하고 표를 낸다. 하나라도 실패하면 종료 코드가 1 이다.

| 입력 | 기본값 | 뜻 |
| --- | --- | --- |
| `--github-token` | `GITHUB_TOKEN`, `GH_TOKEN` | 계정을 확인할 토큰. 없으면 그 점검을 건너뛴다 |
| `--repo` | | `owner/name`. Actions 밖에서 `--pr-number` 를 줄 때 쓴다 |
| `--config-dir` | `.github/code-review` | 설정 디렉터리 |
| `--repo-path` | `GITHUB_WORKSPACE` 나 현재 디렉터리 | 점검할 저장소 |
| `--live` | `false` | 프로필마다 짧은 구조화 출력 요청을, 계열마다 샌드박스 안의 명령 실행 요청을 실제로 보낸다 |
| `--pr-number` | | 주면 그 PR 에 보류 리뷰를 만들고 파일 단위 스레드를 붙인 뒤 지워 게시 경로를 점검한다. 쓰기 토큰이 필요하다 |

설정은 작업 트리에서 읽는다.

```bash
node src/cli.ts doctor --repo-path ~/work/my-service
```

자격 증명 없이 이 저장소에서 돌린 결과다.

```
| 점검 | 결과 | 설명 |
| --- | --- | --- |
| Node | ✅ 통과 | v24.22.3 (TypeScript strip) |
| git | ✅ 통과 | git version 2.54.0 (Apple Git-157). ... 의 HEAD 는 e2ef3cb |
| 체크아웃 | ✅ 통과 | 저장된 자격 증명이 없고 이력이 온전하다. |
| 설정 | ✅ 통과 | 켜진 리뷰어 8개: concurrency(오케스트레이터가 판단), contracts(오케스트레이터가 판단), database(경로 **/migrations/**, … / 오케스트레이터가 판단), failure-scenarios(오케스트레이터가 판단), general(항상), knowledge(항상), security(오케스트레이터가 판단), ui(오케스트레이터가 판단) |
| 백엔드 | ❌ 실패 | 쓸 수 있는 프로필이 없다. claude(claude): 쓸 수 없음 [auth] CLAUDE_CODE_OAUTH_TOKEN 환경변수가 없습니다. ... |
| 지식 소스 | ⏭️ 건너뜀 | 설정에 지식 소스가 없다. |
| 다이어그램 확인 | ✅ 통과 | mermaid 12.3.0 으로 게시 전에 다이어그램의 문법을 확인한다. |
| GitHub 토큰 | ⏭️ 건너뜀 | 토큰이 없다. github-token 이나 GITHUB_TOKEN 으로 주면 계정을 확인한다. |
[error] [E_BACKEND_UNAVAILABLE] 점검 1개가 실패했다 (백엔드). 표의 설명대로 고친 뒤 다시 돌린다.
```

`CLAUDE_CODE_OAUTH_TOKEN` 을 주면 `백엔드` 줄이 `claude(claude): 사용 가능` 으로 통과한다. 이때는 토큰이 있는지만 본다. 토큰이 실제로 통하는지는 `--live` 로 본다.

```bash
CLAUDE_CODE_OAUTH_TOKEN=... node src/cli.ts doctor --repo-path ~/work/my-service --live
```

`--live` 는 두 가지 줄을 더한다. 요청마다 최대 2분을 기다린다. 구독 한도를 조금 쓴다.

- `실제 요청: <프로필>`: 쓸 수 있는 프로필마다 구조화 출력 요청 하나를 보낸다.
- `명령 실행: <프로필>`: 계열(claude, codex)마다 프로필 하나에, 샌드박스 안에서 `ls` 로 파일 목록을 보라는 요청을 보낸다. Codex 는 언제나 샌드박스 안에서 돌므로 실패하면 점검 실패다. claude 는 `exec: sandboxed` 리뷰어에만 필요하므로 실패해도 건너뜀이다.

`--pr-number` 는 시험용 PR 에만 준다. 보류 리뷰는 만든 계정에게만 보이고 알림도 가지 않는다. 그 계정의 보류 리뷰가 이미 있으면 다른 실행이 게시 중일 수 있어 건드리지 않고 건너뛴다.

```bash
node src/cli.ts doctor --repo-path ~/work/my-service --repo my-org/my-service --pr-number 123
```

점검 항목:

| 점검 | 보는 것 |
| --- | --- |
| Node | TypeScript 를 그대로 실행할 수 있는 Node 인가 |
| git | git 이 있는가, HEAD |
| 체크아웃 | 저장된 자격 증명(인증 헤더, 원격 URL 의 토큰, `core.sshCommand`)이 없는가, 이력이 얕지 않은가 |
| 설정 | 설정과 에이전트 정의를 읽을 수 있는가, 켜진 리뷰어와 실행 조건 |
| 백엔드 | 켜진 에이전트가 쓰는 프로필(체인과 `models`)마다 자격 증명과 런타임이 있는가. 쓸 수 있는 프로필이 하나도 없거나, 오케스트레이터가 쓸 수 있는 프로필이 없으면 실패다. 리뷰어만 쓸 수 없으면 통과로 두고 그 리뷰어를 적는다 |
| 실제 요청 (`--live`) | 프로필마다 구조화 출력 요청이 성공하는가 |
| 명령 실행 (`--live`) | 계열마다 샌드박스 안에서 명령을 실행할 수 있는가 |
| 지식 소스 | 명령을 실행할 수 있는가, MCP 헤더의 환경변수가 있는가 |
| 다이어그램 확인 | 게시 전에 mermaid 다이어그램의 문법을 확인하는 파서가 도는지. 실패로 치지 않는다. `--live true` 면 GitHub 가 그릴 때 쓰는 mermaid 의 버전과 견주고, 다르면 그 줄에 적는다 |
| GitHub 토큰 | 토큰의 계정, `identity.botLogins` |
| 게시 경로 (`--pr-number`) | 보류 리뷰 만들기, 파일 단위 스레드 붙이기, 보류 리뷰 지우기가 되는가 |

Actions 에서 돌리는 법은 [시작하기 5절](getting-started.md#5-점검)에 있다.
