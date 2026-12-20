# 자주 하는 설정

"이것을 하고 싶다 → 이렇게 쓴다 → 이렇게 확인한다"의 모음이다.

- YAML 은 모두 `.github/code-review/config.yml` 에 쓴다. 파일이 없으면 만든다. 여러 항목을 함께 쓰려면 같은 최상위 키(`agents:` 등) 아래로 합친다.
- **설정은 base 브랜치에서 읽는다.** 기본 브랜치에 머지한 뒤의 리뷰부터 쓰인다. 머지 전에 시험하려면 [16번](#16-설정을-머지하기-전에-시험한다)을 본다.
- 키의 전체 목록과 기본값은 [configuration.md](configuration.md)에 있다.

## 목차

1. [리뷰에 쓸 모델을 정한다](#1-리뷰에-쓸-모델을-정한다)
2. [선호 모델이 실패하면 다른 모델로 넘어간다](#2-선호-모델이-실패하면-다른-모델로-넘어간다)
3. [오케스트레이터를 리뷰어와 다른 모델로 돌린다](#3-오케스트레이터를-리뷰어와-다른-모델로-돌린다)
4. [승인과 수정 요청을 리뷰 상태로 게시한다](#4-승인과-수정-요청을-리뷰-상태로-게시한다)
5. [리뷰어가 언제 돌지 정한다](#5-리뷰어가-언제-돌지-정한다)
6. [내장 리뷰어에 팀의 규칙을 덧붙인다](#6-내장-리뷰어에-팀의-규칙을-덧붙인다)
7. [새 리뷰어를 만든다](#7-새-리뷰어를-만든다)
8. [판정 규칙을 바꾼다](#8-판정-규칙을-바꾼다)
9. [사소한 지적을 줄인다](#9-사소한-지적을-줄인다)
10. [리뷰하지 않을 파일과 PR 을 정한다](#10-리뷰하지-않을-파일과-pr-을-정한다)
11. [작은 변경은 가볍게 본다](#11-작은-변경은-가볍게-본다)
12. [재리뷰의 동작을 바꾼다](#12-재리뷰의-동작을-바꾼다)
13. [사람 리뷰를 권하는 조건을 정한다](#13-사람-리뷰를-권하는-조건을-정한다)
14. [전용 봇 계정으로 게시한다](#14-전용-봇-계정으로-게시한다)
15. [사내 문서를 리뷰어에게 준다](#15-사내-문서를-리뷰어에게-준다)
16. [설정을 머지하기 전에 시험한다](#16-설정을-머지하기-전에-시험한다)

## 1. 리뷰에 쓸 모델을 정한다

모델을 적지 않으면 런타임의 기본 모델로 돈다. 구독의 기본 모델이 기대와 다를 수 있다.

**모든 에이전트를 같은 모델로.** 내장 프로필 `claude` 를 같은 이름으로 다시 적는다.

```yaml
backends:
  claude:
    use: claude
    model: opus
    effort: high
```

**에이전트 하나만 다른 모델로.**

```yaml
agents:
  security:
    models: [claude/opus]
```

- `claude/opus` 는 프로필 `claude` 의 자격 증명으로 모델만 `opus` 로 바꾼 것이다. 모델 이름은 런타임이 받는 이름 그대로다 (claude 는 `opus`, `sonnet` 같은 별칭도 받는다).
- 확인하는 법: review 로그에서 그 에이전트의 `세션 시작: model=...` 줄을 본다. 리뷰어 줄의 괄호(`security: 성공 (claude-opus), …`)가 쓴 프로필이다.
- 자세한 것: [backends.md](backends.md), [reviewers.md 의 모델](reviewers.md#2-어느-모델로-도는가-models)

## 2. 선호 모델이 실패하면 다른 모델로 넘어간다

**구독이 한도에 걸리면 API 키로.**

```yaml
chains:
  default: [claude, claude-api]
```

review 스텝의 `env` 에 `CLAUDE_CODE_OAUTH_TOKEN` 과 `ANTHROPIC_API_KEY` 를 모두 준다. 한도에 걸리면 `claude` 가 그 리뷰 동안 막히고, 나머지 실행은 `claude-api` 로 간다.

**선호 모델, 다른 모델, 다른 런타임 순서로.**

```yaml
agents:
  general:
    models: [claude/opus, claude/sonnet, codex]
```

- 한도 초과, 인증 실패, 과부하, 시간 초과, 출력 형식 오류 같은 실패에 다음으로 넘어간다. 자격 증명이 없는 프로필은 건너뛴다.
- 확인하는 법: 보고서의 에이전트 실행 표 "시도" 칸에 `claude-opus: 실패 (rate_limited)` 와 다음 시도가 차례로 나온다.
- 자세한 것: [backends.md 의 폴백](backends.md#폴백과-막힌-프로필)

## 3. 오케스트레이터를 리뷰어와 다른 모델로 돌린다

리뷰어의 지적을 다른 계열의 모델이 다시 확인하게 한다. 같은 모델은 같은 오해를 함께 하기 쉽다.

```yaml
agents:
  orchestrator:
    models: [codex, claude]
```

- 리뷰어는 기본 체인(`claude` 먼저)으로, 오케스트레이터는 codex 먼저 돈다. `CODEX_AUTH_JSON` 이 없으면 codex 를 건너뛰고 claude 로 돈다.
- 선별과 마무리는 같은 모델로 돈다. 선별만 작은 모델로 돌릴 수는 없다.
- 이 효과는 아직 재지 못했다.
- 확인하는 법: review 로그의 `마무리: 성공 (codex), …` 줄.

## 4. 승인과 수정 요청을 리뷰 상태로 게시한다

기본은 판정을 본문에만 적고 COMMENT 로 게시한다. 켜면 오케스트레이터의 판정이 APPROVE, REQUEST_CHANGES 로 나간다.

```yaml
verdict:
  approve: true
  requestChanges: true
```

켜기 전에 할 것:

- **브랜치 보호의 필수 승인을 봇의 승인으로 채우지 않는다.** 봇의 승인은 참고용이다. 사람의 승인을 필수로 둔다.
- **브랜치 보호의 "Dismiss stale pull request approvals when new commits are pushed" 를 켠다.** 새 커밋에는 리뷰가 자동으로 다시 돌지 않는다. 이 설정이 없으면 봇이 보지 않은 커밋 위에 승인이 남는다.
- 기본 `GITHUB_TOKEN` 으로 게시하면 저장소 Settings > Actions > General 의 "Allow GitHub Actions to create and approve pull requests" 를 켠다. 꺼져 있어도 승인이 통과한 환경이 있었다. 이 설정에 기대어 승인을 막지 않는다.

알아 둘 것:

- 하나라도 켜면 버그(`must`) 지적은 작성자의 설명만으로 끝나지 않는다 (`rereview.mustSettlement: auto`). 그 줄이나 지적의 근거로 든 위치를 고치고 재리뷰가 해결로 판정하거나, 작성자가 아닌 사람이 스레드를 닫아야 끝난다.
- 켜도 승인이 나가지 않는 경우: 리뷰가 온전히 끝나지 않음(알림에 이유가 나온다), 끝나지 않은 버그 지적, 리뷰어의 버그 지적을 오케스트레이터가 버리거나 낮춤(끝났거나 더 가벼운 이전 스레드의 중복으로 돌린 것 포함), 리뷰 뒤 새 커밋.
- 리뷰어의 버그 지적을 버리거나 낮춘 것은 그 회차의 승인만 막는다. "사람 리뷰 권장"에 오른 지적은 그 회차에 사람이 확인한다. 다음 재리뷰에서 다시 나오지 않으면 승인될 수 있다.
- 버그 지적이 남아 있는 동안 이 봇의 예전 수정 요청은 거두지 않는다.
- 확인하는 법: 다음 리뷰의 판정 뱃지와 PR 의 리뷰 상태. 판정 근거 아래에 "이 저장소의 설정이 … 켜지 않아" 문장이 사라진다.
- 자세한 것: [security.md 의 승인을 켤 때](security.md#승인을-켤-때)

## 5. 리뷰어가 언제 돌지 정한다

`activation` 은 통째로 바뀐다. 적지 않은 키는 꺼진다.

**끈다.**

```yaml
agents:
  ui:
    enabled: false
```

**항상 돌린다.**

```yaml
agents:
  security:
    activation:
      always: true
```

**특정 경로가 바뀔 때만 돌린다.** 오케스트레이터에 맡기지 않는다.

```yaml
agents:
  database:
    activation:
      paths: ["db/migrations/**", "**/*.sql"]
```

**라벨이 붙었을 때 돌리고, 아니면 오케스트레이터에 맡긴다.**

```yaml
agents:
  failure-scenarios:
    activation:
      labels: [ops-risk]
      when: 외부 호출, 재시도, 큐 작업, 타임아웃을 건드릴 때.
```

**오케스트레이터가 고르는 조건을 우리 저장소에 맞춘다.**

```yaml
agents:
  ui:
    activation:
      when: "web/src/components/ 나 *.css 가 바뀌거나, 화면 문구(locales/*.json)가 바뀔 때."
```

- 확인하는 법: `doctor` 의 "설정" 줄에 리뷰어마다 조건이 나온다. 실제로 골라지는지는 리뷰 본문의 접힌 "리뷰 구성"과 로그의 `리뷰 계획` 줄을 본다.
- 자세한 것: [reviewers.md 의 언제 도는가](reviewers.md#1-언제-도는가-activation)

## 6. 내장 리뷰어에 팀의 규칙을 덧붙인다

프리셋은 그대로 두고 이 저장소의 규칙만 더한다.

```yaml
agents:
  general:
    instructions: |
      이 저장소의 공개 API 는 src/public/ 아래에만 있다. 그 밖의 export 는 내부용이라 하위 호환을 따지지 않는다.
      날짜는 언제나 UTC 로 저장한다. 로컬 시간으로 저장하는 코드는 지적한다.
  security:
    instructions: |
      결제 요청의 서명은 src/payments/signature.ts 의 verifySignature 로만 확인한다.
```

- 정의 본문 뒤에 `## 이 저장소의 추가 지침` 절로 붙는다. 이 액션을 올리면 프리셋은 새 것을 따라가고 이 글은 남는다.
- 규칙마다 이유를 한 줄 붙이면 모델이 경계 사례를 더 잘 판단한다.
- 확인하는 법: 그 규칙을 어기는 PR 하나에 `local` 을 돌려 지적이 나오는지 본다 ([16번](#16-설정을-머지하기-전에-시험한다)).

## 7. 새 리뷰어를 만든다

`.github/code-review/agents/api-compat.md` 를 만든다. 파일 이름이 리뷰어 이름이다.

```markdown
---
description: API 응답 형식의 하위 호환을 본다. 필드 삭제·이름 변경·타입 변경, 열거값 변경, 오류 형식 변경을 찾는다.
activation:
  paths: ["src/api/**"]
  when: 클라이언트가 받는 응답의 모양이 바뀔 때 (DTO, 직렬화 설정, 열거값, 오류 응답).
---

너는 API 응답 형식의 하위 호환을 지키는 리뷰어다. ...
```

설정에서 덮어쓸 때도 다른 리뷰어처럼 쓴다.

```yaml
agents:
  api-compat:
    models: [claude/opus]
```

- 시작점은 [templates/config/agents/example-reviewer.md](../../templates/config/agents/example-reviewer.md)다. 본문 쓰는 법은 [prompting.md](prompting.md)에 있다.
- 확인하는 법: `doctor` 의 "설정" 줄에 `api-compat(경로 src/api/** / 오케스트레이터가 판단)` 이 나온다.
- 자세한 것: [reviewers.md 의 새 리뷰어](reviewers.md#4-새-리뷰어를-만든다)

## 8. 판정 규칙을 바꾼다

기본 규칙은 내장 오케스트레이터 정의에 있다: 버그가 남으면 수정 요청, 고쳐야 함이 남거나 리뷰가 온전하지 않으면 코멘트, 하면 좋음만 남거나 지적이 없으면 승인. 끝나지 않은 이전 회차의 지적도 "남은 것"으로 센다. 이 규칙을 넓히거나 좁히려면 오케스트레이터에 지침을 덧붙인다.

**넓힌다.** 문서와 주석만 고치라는 지적은 승인을 막지 않게 한다.

```yaml
agents:
  orchestrator:
    instructions: |
      판정 규칙에 더한다: 남은 고쳐야 함(should)이 모두 문서나 주석을 고치라는 것이면 승인으로 판정한다.
```

**좁힌다.** 하면 좋음이 남아도 승인하지 않는다.

```yaml
agents:
  orchestrator:
    instructions: |
      판정 규칙에 더한다: 하면 좋음(nit)이 하나라도 남으면 승인하지 않고 코멘트로 판정한다.
```

- 덧붙인 글은 `# 이 저장소의 추가 지침` 절로 선별과 마무리 둘 다에 들어간다. 그래서 "판정 규칙에 더한다"처럼 무엇에 대한 말인지 밝혀 쓴다.
- **코드의 한계는 바뀌지 않는다.** 지침으로 무엇을 넓혀도 다음이면 승인이 나가지 않는다: `verdict.approve` 가 꺼져 있음, 리뷰가 온전히 끝나지 않음, 버그 지적이 남음, 리뷰어의 버그 지적을 오케스트레이터가 버리거나 낮춤(끝났거나 더 가벼운 이전 스레드의 중복으로 돌린 것 포함).
- 판정 규칙을 통째로 바꾸려면 `.github/code-review/agents/orchestrator.md` 를 둔다. `# 선별` 과 `# 마무리` 절 구조를 지킨다 ([reviewers.md 의 오케스트레이터](reviewers.md#오케스트레이터)).
- 확인하는 법: 보고서의 "오케스트레이터 판정"과 "판정 근거" 행. 리뷰 본문의 판정 근거.

## 9. 사소한 지적을 줄인다

```yaml
limits:
  maxNit: 0
  maxInlineComments: 10
```

- `maxNit` 은 줄이나 파일에 다는 하면 좋음의 수다. 넘친 것은 버리지 않고 본문의 "줄에 달지 못한 지적" 목록으로 간다.
- `maxInlineComments` 는 줄과 파일 코멘트를 모두 합친 수다. 분류 순서(버그 → 고쳐야 함 → 하면 좋음)로 앞의 것부터 단다.
- 리뷰어가 사소한 것을 너무 많이 내면 그 리뷰어에 지침을 덧붙인다 ([6번](#6-내장-리뷰어에-팀의-규칙을-덧붙인다)).
- 확인하는 법: 본문 목록의 항목에 `지적 수 상한을 넘음` 이 붙는다.

## 10. 리뷰하지 않을 파일과 PR 을 정한다

```yaml
gate:
  ignorePaths: ["**/__snapshots__/**", "docs/generated/**", "**/*.pb.ts"]
  skipLabels: [skip-ai-review, wip]
  skipAuthors: ["dependabot[bot]", "renovate[bot]", "release-bot"]
  maxChangedFiles: 100
  maxChangedLines: 5000
```

- 배열은 기본값과 합쳐지지 않는다. `skipAuthors`, `skipLabels` 에 하나를 더하려면 기본값도 함께 적는다 (위 예가 그렇다).
- `ignorePaths` 는 기본 무시 목록(잠금 파일, 빌드 산출물 등)에 더해진다.
- `requireLabels: [ai-review]` 를 적으면 그 라벨이 붙은 PR 만 리뷰한다.
- `maxChanged*` 를 넘으면 리뷰하지 않고 PR 에 건너뛰었다는 코멘트를 단다.
- 확인하는 법: prepare 스텝 로그의 `변경 파일 N개: 리뷰 대상 N개, 제외 N개.` 와 `게이트:` 줄.

## 11. 작은 변경은 가볍게 본다

작은 변경(light 깊이)은 상시 리뷰어(`general`, 지식이 붙었으면 `knowledge`)만 돌리고 오케스트레이터의 선별을 건너뛴다. 마무리는 돈다.

```yaml
depth:
  lightMaxChangedLines: 80
  lightMaxChangedFiles: 5
```

- 둘 다 그 값 이하일 때 light 다. 기본은 30줄, 3파일이다.
- 작은 변경에도 전문 리뷰어를 돌리려면 `lightMaxChangedLines: 0` 으로 light 를 끈다.
- 확인하는 법: 보고서의 "깊이" 행, 로그의 `리뷰 계획 (깊이 light)`.

## 12. 재리뷰의 동작을 바꾼다

```yaml
rereview:
  resolveThreads: true
  mustSettlement: strict
  metaReviewRounds: [3, 6]
```

| 키 | 뜻 |
| --- | --- |
| `resolveThreads` | 끝났다고 판정한 스레드를 봇이 닫는다. 끄면 사람이 닫는다. 끄면 publish 잡의 `contents` 권한을 `read` 로 낮춰도 된다 |
| `mustSettlement` | 버그 지적을 무엇으로 끝낼지. `agent` = 재리뷰의 판정으로. `strict` = 그 줄이나 근거로 든 위치가 바뀌었을 때만. 설명만으로는 끝나지 않고 작성자가 아닌 사람이 닫아야 한다. `auto`(기본) = 판정 게시를 켰으면 strict, 아니면 agent |
| `metaReviewRounds` | 이 회차의 재리뷰에 메타 리뷰를 함께 돌린다 |

- 확인하는 법: 재리뷰 본문의 "이전 지적" 절과 스레드의 답글.
- 자세한 것: [reading-reviews.md 의 버그 지적](reading-reviews.md#버그-지적은-더-엄격하게-끝난다)

## 13. 사람 리뷰를 권하는 조건을 정한다

```yaml
humanReview:
  paths: ["src/payments/**", "infra/**", "**/migrations/**"]
```

- 이 경로가 바뀌면 본문의 "사람 리뷰 권장"에 `사람 리뷰가 필요한 경로가 바뀌었습니다: …` 가 나온다.
- 버그 지적이 있을 때, 리뷰어의 버그 지적을 오케스트레이터가 버리거나 낮췄을 때, 에이전트가 요청했을 때는 이 설정 없이도 권한다.
- 판정에는 영향이 없다.

## 14. 전용 봇 계정으로 게시한다

GitHub App 이나 머신 유저로 게시하면 그 계정을 적는다. 이 목록이 없으면 다음 리뷰가 이전 리뷰를 알아보지 못해 같은 지적이 다시 달린다.

```yaml
identity:
  botLogins: [my-code-review]
```

- App 이면 slug 를 적는다. `[bot]` 은 붙이지 않아도 된다.
- 워크플로 쪽 준비(토큰, 권한)는 [authentication.md 의 전용 계정](authentication.md#전용-계정으로-게시하기)에 있다.
- 확인하는 법: `doctor` 의 "GitHub 토큰" 줄. 게시 계정이 목록에 없으면 리뷰 본문에 계정 불일치 알림이 붙는다.

## 15. 사내 문서를 리뷰어에게 준다

```yaml
knowledge:
  sources:
    - name: conventions
      type: files
      paths: ["docs/conventions/**/*.md", "CONTRIBUTING.md"]
      attachTo: all
    - name: incidents
      type: files
      paths: ["docs/postmortems/**/*.md"]
      attachTo: [knowledge]
```

- `files` 는 base 브랜치의 문서를 프롬프트에 넣는다. 명령이나 MCP 로 찾게 할 수도 있다.
- 지식 소스가 하나라도 붙으면 `knowledge` 리뷰어가 매 리뷰에 돈다.
- 오케스트레이터는 지식을 받지 않는다. 리뷰어와 재리뷰 에이전트가 받는다.
- 확인하는 법: `doctor` 의 "지식 소스" 줄. 리뷰 구성에 `knowledge` 가 "항상"으로 나온다.
- 자세한 것: [knowledge.md](knowledge.md)

## 16. 설정을 머지하기 전에 시험한다

설정은 base 브랜치에서 읽으므로, 설정을 바꾸는 PR 의 리뷰에는 바뀐 설정이 쓰이지 않는다. 머지 전에는 이렇게 시험한다.

1. **읽히는지**: 바꾼 저장소에서 `doctor` 를 돌린다. 설정은 작업 트리에서 읽는다. 키 이름이 틀리면 줄 번호와 쓸 수 있는 키가 나온다.

   ```bash
   node src/cli.ts doctor --repo-path ~/work/my-service
   ```

2. **흐름이 도는지** (모델 없이): 리뷰 계획과 보고서까지 흐르는지 본다.

   ```bash
   node src/cli.ts local --repo-path ~/work/my-service --base HEAD~1 --backend fake
   ```

3. **실제로**: 그 설정이 효과를 내야 하는 PR 하나에 실제 모델로 돌린다. 게시하지 않는다.

   ```bash
   node src/cli.ts local --repo-path ~/work/my-service --pr 123
   ```

명령은 이 액션 저장소를 받아 `npm ci` 한 뒤 그 디렉터리에서 돌린다 ([local.md](local.md)). Actions 에서 시험하려면 설정을 바꾸는 PR 의 워크플로에서 prepare 에 `config-ref: worktree` 를 준다. 이때도 판정 정책(`verdict.*`)은 base 의 것을 쓴다 ([operations.md](operations.md#자주-조정하는-설정)).
