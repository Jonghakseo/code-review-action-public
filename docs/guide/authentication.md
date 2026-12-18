# 인증

모델 자격(구독 토큰, API 키)을 넣는 법과, 리뷰를 게시하는 GitHub 계정을 정하는 법을 다룬다.

## 프로필과 자격 증명

백엔드는 **프로필** 단위로 쓴다. 프로필은 어댑터, 자격 증명 종류, 모델을 묶은 것이다. 내장 프로필은 네 개이고 설정에 적지 않아도 있다.

| 프로필 | 어댑터 | 자격 증명 (review 스텝의 환경변수) |
| --- | --- | --- |
| `claude` | claude | `CLAUDE_CODE_OAUTH_TOKEN` (Claude 구독) |
| `codex` | codex | `CODEX_AUTH_JSON` (ChatGPT 로그인 파일) |
| `claude-api` | claude | `ANTHROPIC_API_KEY` |
| `codex-api` | codex | `OPENAI_API_KEY` (`CODEX_API_KEY` 도 받는다) |

- 기본 체인은 `claude` → `codex` → `claude-api` → `codex-api` 다. 앞 프로필이 실패하면 다음 프로필로 넘어간다.
- **있는 것만 쓴다.** 자격 증명이 없는 프로필은 건너뛴다. 시크릿을 넣고 review 스텝의 `env:` 로 넘기기만 하면 체인에 들어간다.
- 구독을 먼저, API 키를 폴백으로 두는 것이 기본 순서다. 구독 한도에 걸리면 그 프로필은 이번 리뷰에서 막히고 다음 프로필이 이어받는다.
- 프로필마다 그 프로필의 자격 증명만 에이전트에 넘긴다. 구독 토큰과 API 키를 함께 넣어도 구독이 먼저 쓰인다.

API 키를 폴백으로 더하려면 review 스텝의 `env:` 에 줄을 더한다.

```yaml
env:
  CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
  CODEX_AUTH_JSON: ${{ secrets.CODEX_AUTH_JSON }}
  ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
  OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

순서를 바꾸거나 모델을 고르려면 설정의 `backends` 와 `chains`, 에이전트별로는 `agents.<이름>.models` 를 쓴다. [백엔드](backends.md)와 [자주 하는 설정](recipes.md#1-리뷰에-쓸-모델을-정한다)에 있다.

## Claude 구독

1. Claude Code 에 로그인한 기계에서 토큰을 발급한다.

   ```bash
   claude setup-token
   ```

2. 출력된 토큰을 쓰는 쪽 저장소의 시크릿 `CLAUDE_CODE_OAUTH_TOKEN` 으로 넣는다.

알아 둘 것:

- 토큰은 1년간 유효하다. 만료 전에 다시 발급해 바꾼다.
- 토큰은 **발급한 사람의 구독에 묶인다.** 리뷰가 그 사람의 사용량을 쓴다. 한 사람의 토큰을 여럿이 나눠 쓰면 그 사람의 한도에 걸려 리뷰가 멈추기 쉽다.
- 구독 한도에 걸리면 그 프로필은 이번 리뷰에서 막히고 체인의 다음 프로필로 넘어간다. 한도를 아끼는 설정은 [운영](operations.md#구독-한도)에 있다.
- 팀 공용 봇에 개인 구독 토큰을 쓰는 것이 약관에 맞는지는 조직에서 확인해야 한다. 공식 문서는 공유 시크릿에 API 키를 권한다. Anthropic 의 [법률·규정 문서](https://code.claude.com/docs/en/legal-and-compliance)는 Agent SDK 로 만든 제품이나 서비스에 API 키를 쓰라고 한다.

## Codex 구독

### 왜 까다로운가

Codex(ChatGPT 로그인)의 refresh 토큰은 1회용이다. 갱신하면 새 값으로 바뀌고 옛 값은 죽는다. 같은 `auth.json` 을 두 곳에서 쓰다가 한쪽이 갱신하면, 다른 쪽은 `refresh_token_reused` 로 멈춘다.

그래서 refresh 토큰을 쥔 곳을 하나로 한다.

- 갱신 워크플로만 완전한 `auth.json` 을 갖는다.
- 리뷰 잡은 refresh 토큰을 비운 파일만 받는다. 리뷰 잡은 갱신하지 못하고, 새어도 access 토큰뿐이다.

OpenAI 의 공식 가이드는 이 방식을 "신뢰된 비공개 자동화 전용"으로 한정한다. 공개 저장소에 쓰지 않는다. 공식 가이드도 자동화에는 API 키를 먼저 권한다.

### CI 전용 세션 만들기

사람이 쓰는 `~/.codex/auth.json` 을 그대로 쓰지 않는다. 별도 `CODEX_HOME` 에서 새로 로그인해 CI 전용 세션을 만든다.

1. 빈 디렉터리를 만들고 인증을 파일에 저장하게 설정한다. 키링에 저장되면 파일을 꺼낼 수 없다.

   ```bash
   mkdir -m 700 ~/codex-ci
   printf 'cli_auth_credentials_store = "file"\n' > ~/codex-ci/config.toml
   ```

2. 그 디렉터리로 로그인한다.

   ```bash
   CODEX_HOME=~/codex-ci codex login
   ```

3. 구독 로그인 파일인지 확인한다. `auth_mode` 가 `"chatgpt"` 이고 `has_refresh_token` 이 `true` 여야 한다.

   ```bash
   jq '{auth_mode, has_refresh_token: ((.tokens.refresh_token // "") != ""), last_refresh}' ~/codex-ci/auth.json
   ```

4. 이 파일을 아래 "갱신 워크플로 설치"의 3번으로 시크릿에 넣은 뒤, 로컬 디렉터리를 지운다. 이 세션을 로컬에서 다시 쓰면 refresh 토큰이 갈린다.

   ```bash
   rm -rf ~/codex-ci
   ```

### 시크릿 두 개

| 시크릿 | 위치 | 내용 | 누가 쓰나 |
| --- | --- | --- | --- |
| `CODEX_AUTH_JSON_FULL` | 갱신 워크플로 저장소의 Environment `codex-auth` | 완전한 `auth.json` | 갱신 워크플로만 읽고 쓴다 |
| `CODEX_AUTH_JSON` | 리뷰하는 저장소의 시크릿 (또는 조직 시크릿) | refresh 토큰을 비운 `auth.json` | 리뷰 잡이 읽는다. 갱신 워크플로가 쓴다 |

### 갱신 워크플로 설치

1. [`templates/workflows/codex-auth-refresh.yml`](../../templates/workflows/codex-auth-refresh.yml)을 `.github/workflows/` 에 복사하고 `YOUR-ORG` 를 이 액션 저장소의 소유자로 바꾼다. 6시간마다 돈다.
2. 저장소 Settings > Environments 에 `codex-auth` 를 만든다. 배포 브랜치를 기본 브랜치로 제한한다.
3. 그 Environment 에 `CODEX_AUTH_JSON_FULL` 을 넣는다.

   ```bash
   gh secret set CODEX_AUTH_JSON_FULL --env codex-auth --repo <owner>/<repo> < ~/codex-ci/auth.json
   ```

4. 시크릿을 쓸 토큰을 준비한다. 기본 `GITHUB_TOKEN` 으로는 시크릿을 쓸 수 없다. 둘 중 하나다.
   - **GitHub App** (템플릿의 기본): 권한 Secrets 쓰기, Environments 쓰기. 조직 시크릿을 쓰면 Organization secrets 쓰기도 준다. 저장소에 설치하고, 변수 `CODE_REVIEW_APP_CLIENT_ID` 에 Client ID 를, 시크릿 `CODE_REVIEW_APP_PRIVATE_KEY` 에 개인 키를 넣는다.
   - **fine-grained PAT**: 같은 권한으로 만든다. 템플릿의 `app-token` 스텝을 지우고 `GH_TOKEN` 에 `${{ secrets.CODE_REVIEW_SECRETS_PAT }}` 를 준다.
5. 리뷰용 시크릿을 쓸 대상을 고른다. 기본은 이 저장소다. 여러 저장소나 조직 시크릿은 템플릿의 "리뷰용 시크릿 쓰기" 스텝의 주석을 따른다.
6. 워크플로를 `workflow_dispatch` 로 한 번 돌린다. 갱신하지 않았어도 `CODEX_AUTH_JSON` 을 쓴다. 시크릿이 만들어졌는지 확인한다.

`CODEX_AUTH_JSON` 에 처음부터 같은 완전한 파일을 넣어도 리뷰는 돈다. codex 어댑터가 refresh 토큰을 지우고 쓰기 때문이다. 다만 그동안은 리뷰 잡의 시크릿에 refresh 토큰이 들어 있다. 6번으로 바로 덮어쓴다.

> **Codex 세션 하나에 갱신 워크플로는 한 곳이다.** 여러 저장소가 같은 세션을 쓰면, 한 저장소의 갱신 워크플로가 조직 시크릿이나 각 저장소의 시크릿을 쓴다. 두 저장소가 각자 갱신하면 서로의 refresh 토큰을 죽인다. `concurrency` 는 저장소 안에서만 직렬화한다.

갱신 워크플로의 동작:

- 다음 중 하나일 때 갱신한다.
  - access 토큰의 남은 시간이 `min-valid-hours`(기본 48시간) 이하다.
  - 만료 시각을 읽지 못한다.
  - 마지막 갱신(`last_refresh`)이 7일을 넘었다. Codex 는 마지막 갱신이 8일을 넘은 파일로 스스로 갱신을 시도하는데, 리뷰 잡의 파일은 refresh 토큰이 비어 그 갱신이 실패한다. 그래서 하루 앞서 갱신한다.
- 갱신하면 완전한 파일을 가장 먼저 쓴다. 갱신은 됐는데 시크릿을 못 쓰면 새 refresh 토큰을 잃기 때문이다. 쓰기는 다섯 번까지 다시 시도한다.
- 리뷰용 시크릿 `CODEX_AUTH_JSON` 은 갱신하지 않았어도 매 실행 쓴다. 한 번 쓰기에 실패해도 다음 실행이 다시 쓴다.
- 출력 `changed`, `expires-at`, `last-refresh`, `valid-hours` 로 상태를 본다.

### 갱신 워크플로 없이 쓰면

리뷰 잡은 갱신하지 못한다. `CODEX_AUTH_JSON` 의 access 토큰이 만료될 때까지만 codex 프로필이 돈다. 만료된 뒤에는 codex 프로필을 건너뛰고 체인의 다음 프로필로 넘어간다. 리뷰는 멈추지 않지만 codex 는 쓰이지 않는다.

### 장애가 났을 때

갱신 워크플로가 `E_CODEX_AUTH` 로 실패하고 메시지에 `refresh_token_reused` 가 있으면, 이 세션의 refresh 토큰이 이미 다른 곳에서 쓰였다는 뜻이다. 다른 갱신 워크플로나 사람이 같은 `auth.json` 으로 codex 를 돌렸을 때 생긴다. 이 세션은 되살릴 수 없다.

1. 같은 세션을 쓰는 다른 곳을 찾아 멈춘다. 다른 저장소의 갱신 워크플로, 그 파일을 쓰는 로컬 `CODEX_HOME` 등이다.
2. "CI 전용 세션 만들기"를 처음부터 다시 한다.
3. 새 파일로 `CODEX_AUTH_JSON_FULL` 을 바꾼다.
4. 갱신 워크플로를 `workflow_dispatch` 로 돌려 `CODEX_AUTH_JSON` 을 다시 쓴다.

그동안 리뷰는 `CODEX_AUTH_JSON` 의 access 토큰이 살아 있는 동안 codex 를 쓰고, 그 뒤에는 다음 프로필로 넘어간다.

"새 refresh 토큰을 잃었다" 오류는 갱신에 성공했지만 `CODEX_AUTH_JSON_FULL` 을 쓰지 못한 경우다. 이때도 위 2~4번을 한다. "리뷰용 시크릿 CODEX_AUTH_JSON 을 쓰지 못했다" 오류는 완전한 파일은 저장된 경우다. 다음 실행이 다시 쓴다. 급하면 워크플로를 `workflow_dispatch` 로 다시 돌린다.

## API 키

API 키는 자동화에 가장 단순한 자격이다. 구독 한도의 폴백으로 두기 좋다.

| 시크릿 | 프로필 |
| --- | --- |
| `ANTHROPIC_API_KEY` | `claude-api` |
| `OPENAI_API_KEY` | `codex-api` |

review 스텝의 `env:` 로 넘긴다. 다른 설정은 필요 없다.

## 봇 계정과 다시 요청하기

### 기본: `GITHUB_TOKEN`

템플릿은 기본 `GITHUB_TOKEN` 으로 게시한다. 리뷰 작성자는 `github-actions[bot]` 이다.

- 이 계정은 PR 리뷰어로 지정할 수 없다. 그래서 다시 리뷰를 요청할 때 PR 코멘트 `/review` 를 쓴다.
- 승인(`verdict.approve`)을 쓰려면 저장소 Settings > Actions > General > Workflow permissions 의 "Allow GitHub Actions to create and approve pull requests" 를 켠다. 승인이 거부되면 COMMENT 로 다시 게시된다. 다만 이 설정이 꺼져 있어도 승인이 통과하는 환경이 있다. 개인 계정의 비공개 저장소에서 그랬다 ([처음 돌릴 때 확인할 것](first-run.md#이미-확인한-것)). 이 설정을 승인을 막는 장치로 쓰지 않는다. 승인을 켜기 전에 [보안](security.md#승인을-켤-때)을 읽는다.

### 전용 계정으로 게시하기

전용 계정은 두 가지다. 무엇이 되는지가 다르다.

| | GitHub App | 머신 유저 (봇으로 쓰는 사용자 계정) |
| --- | --- | --- |
| 리뷰어 이름 | `<App 의 slug>[bot]` | 그 계정의 이름 |
| "Re-request review" 로 재리뷰 요청 | **안 된다** | 된다 |
| 재리뷰를 요청하는 법 | PR 코멘트 `/review` | 리뷰어 재요청, 또는 `/review` |
| 자격 증명 | App 의 개인 키. 잡마다 권한을 좁힌 토큰을 새로 만든다 | 그 계정의 토큰 (오래 산다) |
| 만드는 법 | 스크립트 한 번 | GitHub 계정을 하나 더 가입한다 |

GitHub 는 App 의 봇 계정을 리뷰어로 요청하는 것을 받지 않는다. 리뷰어 선택 창에 나오지 않고, 리뷰를 단 뒤에도 "Re-request review" 버튼이 생기지 않으며, API 요청은 오류 없이 무시된다 (실제 PR 에서 확인했다. `github-actions[bot]` 도 같다). 리뷰어로 요청할 수 있는 것은 사용자 계정뿐이다.

어느 쪽이든 두 가지를 한다.

1. publish 스텝에 그 계정의 토큰을 준다 (아래).
2. 설정의 `identity.botLogins` 에 그 계정을 적는다. prepare 는 읽기 토큰(`github-actions[bot]`)으로 돌기 때문에, 이 목록이 없으면 그 계정의 이전 리뷰를 이 봇의 것으로 알아보지 못한다. 재리뷰가 전체 리뷰로 돌고 같은 지적이 다시 달린다. 목록은 base 브랜치의 설정에서 읽으므로 머지해야 적용된다. App 이면 slug 를 적는다 (`[bot]` 은 붙이지 않아도 된다).

   ```yaml
   identity:
     botLogins: [my-code-review]
   ```

피드백 수집([운영](operations.md#피드백-수집과-지표))을 쓰면 그 워크플로의 `bot-logins` 에도 같은 계정을 적는다.

#### GitHub App 으로 게시하기

1. App 을 만든다. 이 저장소의 스크립트가 만들고, 개인 키를 쓰는 쪽 저장소의 시크릿에 바로 넣는다. 키는 화면에 나오지 않는다.

   ```bash
   node scripts/create-github-app.ts --name my-code-review --repo my-org/app
   ```

   - 출력된 주소를 브라우저로 열면 GitHub 의 확인 화면으로 간다. 만들기를 누르면 스크립트가 끝난다. GitHub 가 본인 확인(sudo)을 먼저 요구할 수 있다.
   - 조직 소유로 만들려면 `--org my-org` 를 준다. 시크릿을 넣을 저장소가 여럿이면 `--repo` 를 여러 번 준다.
   - 넣는 것: 시크릿 `CODE_REVIEW_APP_PRIVATE_KEY`, 변수 `CODE_REVIEW_APP_CLIENT_ID`.
   - App 의 권한: Pull requests 읽기·쓰기, Contents 읽기·쓰기(스레드 닫기용), Metadata 읽기. 웹훅은 받지 않는다.
2. 출력된 설치 주소(`https://github.com/apps/<slug>/installations/new`)에서 App 을 설치한다. "Only select repositories" 로 리뷰할 저장소만 고른다.
3. 워크플로는 [`templates/workflows/code-review-app.yml`](../../templates/workflows/code-review-app.yml)을 쓴다. publish 잡이 `actions/create-github-app-token` 으로 토큰을 만들어 게시한다. 토큰은 그 저장소에만 통하고, Pull requests 와 Contents 권한만 가지며, 잡이 끝나면 폐기된다.
4. App 의 개인 키는 publish 잡만 받게 한다. review 잡(모델이 도는 잡)에 주지 않는다. 개인 키가 있으면 언제든 쓰기 토큰을 만들 수 있다.

#### 머신 유저로 게시하기

실제 계정으로 확인하지 못한 경로다. 리뷰어로 요청할 수 있는 것이 사용자 계정뿐이라는 것과, App 은 안 된다는 것까지만 확인했다.

1. 봇으로 쓸 GitHub 계정을 만들고 저장소의 협력자로 넣는다.
2. 그 계정의 토큰을 시크릿(예: `CODE_REVIEW_BOT_TOKEN`)으로 넣고 publish 스텝에 준다. 세분화된 토큰이면 Pull requests 읽기·쓰기와 Contents 읽기·쓰기를 준다.

   ```yaml
   - uses: YOUR-ORG/code-review-action/actions/publish@v1
     with:
       github-token: ${{ secrets.CODE_REVIEW_BOT_TOKEN }}
       result-data: ${{ needs.review.outputs.result-data }}
       result-dir: ${{ runner.temp }}/code-review-result
   ```

3. "리뷰어 재요청"을 트리거로 쓰려면 워크플로의 `pull_request` 에 `review_requested` 를 더하고, review 잡의 `if` 에 그 계정이 요청됐을 때만 도는 조건을 더한다. [`code-review.yml`](../../templates/workflows/code-review.yml) 템플릿의 `on:` 주석에 그대로 쓸 줄이 있다. 리뷰어로 요청해서 돈 리뷰는 건너뛰어도 PR 에 사유를 알린다 (`/review` 와 같다).

publish 는 토큰의 계정이 prepare 가 본 봇 계정(읽기 토큰의 계정과 `botLogins`)에 없으면 경고하고 리뷰 본문에도 알린다. 막는 지적을 셀 때는 `botLogins` 계정의 스레드도 보지만, 스레드 닫기·답글·판정 철회는 게시 토큰의 계정이 남긴 것만 한다. 게시 계정을 바꾼 뒤에는 예전 계정의 스레드를 사람이 닫는다. doctor 의 `GitHub 토큰` 줄도 이 설정을 보여 준다.
