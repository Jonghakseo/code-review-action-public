# code-review-action

비공개 저장소의 PR 을 AI 가 리뷰하는 GitHub Action 이다. PR 이 열리면 오케스트레이터가 이 PR 에 필요한 리뷰어를 고르고, 리뷰어들이 저장소를 읽으며 지적을 낸다. 오케스트레이터가 지적을 묶고 코드로 다시 확인한 뒤 판정하고, 코드가 그 결과에 한계를 걸어 GitHub 리뷰 한 건으로 게시한다. 모델은 Claude Code 구독 토큰, ChatGPT 로그인(Codex), API 키 중 있는 것을 쓴다.

## 어떻게 동작하는가

```mermaid
flowchart LR
  A[PR 열림 / review 코멘트] --> B[prepare]
  B --> C[오케스트레이터 선별]
  C --> D[리뷰어 병렬 실행]
  D --> E[오케스트레이터 마무리]
  E --> F[코드가 한계를 건다]
  F --> G[publish: 리뷰 1건]
```

```
review 잡  (읽기 토큰 + 모델 자격)                       publish 잡  (쓰기 토큰, 모델 자격 없음)
  checkout → prepare → review ──────── 잡 출력 ───────→ publish → GitHub 리뷰 1건
             context.json  선별 → 리뷰어 → 마무리
                           → result.json (압축)
```

1. **prepare** (코드): 리뷰할지 정한다. PR, 변경 파일, 이전 리뷰, base 브랜치의 설정을 모은다. 모델을 부르지 않는다.
2. **선별** (오케스트레이터): 규칙(`always`, `paths`, `labels`)으로 정해지지 않은 리뷰어 중 이 PR 에 필요한 것을 고른다. 작은 변경이면 건너뛴다.
3. **리뷰** (리뷰어들): 고른 리뷰어가 병렬로 돈다. 체크아웃한 저장소에서 diff 와 주변 코드를 직접 읽고 지적을 낸다.
4. **마무리** (오케스트레이터): 같은 문제의 지적을 묶고, 지적마다 코드를 다시 읽어 체크리스트(참/거짓 다섯 개)에 답하고, 분류를 정하고, 요약을 쓰고, 판정한다.
5. **한계** (코드): 인용문으로 확인한 줄에만 단다. 체크리스트를 통과하지 못한 지적을 버린다. 개수 상한을 건다. 판정은 낮추기만 한다: 리뷰가 온전히 끝나지 않았거나 버그 지적이 남았으면 승인하지 않는다.
6. **publish** (코드): 다른 잡에서 결과를 다시 검증하고 리뷰 한 건으로 게시한다. 같은 결과를 두 번 게시하지 않는다.

이전 리뷰가 있는 PR 은 재리뷰로 돈다. 재리뷰 에이전트가 이전 지적이 해결됐는지, 작성자의 답글이 맞는지 보고, 끝난 스레드를 닫는다. 그 뒤의 마무리와 한계는 같다.

## 리뷰가 어떻게 보이는가

리뷰 본문은 판정과 건수 뱃지로 시작한다. 글은 "~함", "~됨" 으로 끝나는 말투로 짧게 쓰인다. 아래는 실제 모델이 시험용 PR 에 단 리뷰다 (2026-12-14).

![리뷰 본문: 판정 뱃지, 분류별 건수, 판정 근거, 변경 요약, 지적 표](docs/guide/images/review-body.png)

줄 코멘트에는 분류 뱃지와 제목, 왜 문제인지, 다이어그램, 고친 코드, 접힌 "근거와 확인"이 들어간다. 코멘트가 달린 줄을 바꾸면 끝나는 수정은 GitHub 의 제안(Suggested change)으로 나온다.

![줄 코멘트: 분류 뱃지와 그 아래의 제목, 순서 다이어그램, GitHub 의 제안, 근거와 오케스트레이터의 확인](docs/guide/images/finding-comment.png)

리뷰 본문의 마크다운 예시다.

````markdown
### AI 코드 리뷰

![판정: 코멘트](https://img.shields.io/badge/%ED%8C%90%EC%A0%95-%EC%BD%94%EB%A9%98%ED%8A%B8-57606a?style=for-the-badge)

![버그 1건](https://img.shields.io/badge/Must%20%EB%B2%84%EA%B7%B8-1-d1242f?style=flat-square) ![고쳐야 함 1건](https://img.shields.io/badge/Should%20%EA%B3%A0%EC%B3%90%EC%95%BC%20%ED%95%A8-1-bc4c00?style=flat-square) ![하면 좋음 2건](https://img.shields.io/badge/Nit%20%ED%95%98%EB%A9%B4%20%EC%A2%8B%EC%9D%8C-2-0969da?style=flat-square)

> **판정** 취소한 결제가 다시 청구되는 버그가 남아 있음.
>
> 판정은 **수정 요청**임. 저장소 설정상 이 판정은 코멘트로만 남김.

#### 변경 요약

결제가 실패하면 최대 3번 다시 시도하게 바꿈.

```mermaid
flowchart LR
  A[charge] -->|실패| B[재시도 예약]
  B --> C[charge]
```

#### 지적

| 지적 | 리뷰어 |
| --- | --- |
| ![Must · 버그](https://img.shields.io/badge/Must-%EB%B2%84%EA%B7%B8-d1242f?style=flat-square) 취소한 결제가 재시도에서 다시 청구될 수 있음<br>`src/pay/retry.ts` L42-L43 | concurrency, general |
…
````

| 부분 | 내용 |
| --- | --- |
| 판정 뱃지 | 승인, 코멘트, 수정 요청 |
| 건수 뱃지 | `Must`(버그), `Should`(고쳐야 함), `Nit`(하면 좋음) 의 건수 |
| 판정 근거 | 오케스트레이터가 쓴 이유. 코드가 판정을 낮췄으면 그 이유가 한 줄 더 붙는다 |
| 알림 | 판정 근거 바로 아래. 리뷰가 온전히 끝나지 않은 이유(끝내지 못한 리뷰어, 리뷰하지 못한 파일 등)와 게시 중에 생긴 일. 운영자용 알림은 본문 아래쪽에 접혀 있다 |
| 변경 요약 | 오케스트레이터가 쓴 요약. 흐름이 얽힌 변경이면 다이어그램이 들어간다 |
| 지적 표 | 줄 코멘트로 단 지적의 목록 |
| 리뷰 구성 (접힘) | 어느 리뷰어가 왜 돌았는지, 누가 돌지 않았는지 |

줄 코멘트는 분류 뱃지와 그 아래 줄의 제목, 무엇이·왜·어떻게 고치는지의 본문, 버튼으로 적용할 수 있는 제안 코드, 접힌 "근거와 확인"(근거, 함께 묶은 지적, 오케스트레이터의 확인 다섯 항목)으로 된다. 자세한 것은 [리뷰 읽기와 답하기](docs/guide/reading-reviews.md)에 있다.

## 무엇이 다른가

- **모델은 게시하지 않는다.** 모델이 도는 잡에는 쓰기 토큰이 없다. 모델은 구조화된 출력만 낸다.
- **판단은 모델이, 한계는 코드가.** 어느 리뷰어를 돌리고 어느 지적을 남길지, 판정은 오케스트레이터가 정한다. 코드는 점수가 아니라 체크리스트의 참/거짓으로 거르고, 판정을 낮추기만 한다.
- **줄 번호를 믿지 않는다.** 모델이 인용한 코드가 파일 내용과 맞을 때만 그 줄에 단다. 안 맞으면 파일 단위 코멘트나 본문 목록으로 내린다.
- **쓰는 쪽이 정한다.** 리뷰어마다 언제 돌지, 어느 모델로 돌지(폴백 포함), 어떤 지침을 덧붙일지 쓰는 쪽 저장소의 설정으로 정한다. 리뷰어(에이전트 정의), 백엔드(런타임 어댑터), 사내 지식(문서, 명령, MCP)도 파일로 넣는다. 이 저장소를 고치지 않는다.

## 빠른 시작

1. 이 저장소의 Settings > Actions > General > Access 에서 쓰는 쪽 저장소의 접근을 허용한다.
2. 쓰는 쪽 저장소에 시크릿 `CLAUDE_CODE_OAUTH_TOKEN` 을 넣는다 (`claude setup-token` 으로 발급).
3. [`templates/workflows/code-review.yml`](templates/workflows/code-review.yml) 을 `.github/workflows/` 에 복사하고 `YOUR-ORG` 를 이 저장소의 소유자로 바꾼다.
4. 기본 브랜치에 머지한다. 설정은 없어도 기본값으로 돈다.
5. PR 을 연다. 새 커밋 뒤에 다시 리뷰하려면 PR 에 `/review` 코멘트를 단다 (저장소 소유자, 조직 구성원, 협력자만). 처음부터 다시 보려면 `/review full`.

자세한 순서는 [시작하기](docs/guide/getting-started.md)에 있다.

## 자주 하는 일

- [리뷰에 쓸 모델을 정한다](docs/guide/recipes.md#1-리뷰에-쓸-모델을-정한다)
- [선호 모델이 실패하면 다른 모델로 넘어간다](docs/guide/recipes.md#2-선호-모델이-실패하면-다른-모델로-넘어간다)
- [리뷰어가 언제 돌지 정한다](docs/guide/recipes.md#5-리뷰어가-언제-돌지-정한다)
- [내장 리뷰어에 팀의 규칙을 덧붙인다](docs/guide/recipes.md#6-내장-리뷰어에-팀의-규칙을-덧붙인다)
- [승인과 수정 요청을 리뷰 상태로 게시한다](docs/guide/recipes.md#4-승인과-수정-요청을-리뷰-상태로-게시한다)
- [리뷰하지 않을 파일과 PR 을 정한다](docs/guide/recipes.md#10-리뷰하지-않을-파일과-pr-을-정한다)

전체 목록은 [자주 하는 설정](docs/guide/recipes.md)에 있다.

## 문서

- 리뷰를 받는 사람: [리뷰 읽기와 답하기](docs/guide/reading-reviews.md)
- 붙이는 사람: [시작하기](docs/guide/getting-started.md), [자주 하는 설정](docs/guide/recipes.md), [처음 돌릴 때 확인할 것](docs/guide/first-run.md), [인증](docs/guide/authentication.md), [보안](docs/guide/security.md), [운영](docs/guide/operations.md), [로컬 실행](docs/guide/local.md)
- 설정과 확장: [설정](docs/guide/configuration.md), [리뷰어와 오케스트레이터](docs/guide/reviewers.md), [프롬프트](docs/guide/prompting.md), [백엔드](docs/guide/backends.md), [지식 소스](docs/guide/knowledge.md)
- 설계: [설계](docs/design/architecture.md), [기술 선택](docs/design/decisions.md), [Claude 어댑터](docs/design/backend-claude.md), [Codex 어댑터](docs/design/backend-codex.md)
- 전체 목차: [docs/README.md](docs/README.md)

## 상태

v0.1 이다. 2026-12-08 에 리뷰의 구조를 오케스트레이터 기반으로 바꿨고, 2026-12-09 에 GitHub 호스티드 러너에서 바뀐 구조로 다시 돌렸다.

- Claude 구독 토큰과 실제 모델로: 전체 리뷰(선별, 리뷰어 병렬 실행, 마무리, 게시), 재리뷰(스레드 닫기, 답글), `/review full` (이미 달린 스레드와 같은 지적은 다시 달지 않음).
- 모델 없이 스모크 어댑터로: 수정 요청, 버그 지적이 남은 동안 수정 요청 유지, 판정 철회, 승인, 예전 구조가 단 리뷰의 재리뷰.
- 화면에서: 리뷰 본문과 줄 코멘트의 뱃지, 다이어그램, 제안 코드, 접힌 절.

바꾸기 전의 구조로는 다른 비공개 저장소에 붙여서도 돌렸다. 확인한 것과 아직 확인하지 못한 것(체크리스트로 오탐을 버리는 품질, 마무리 실패, 승인을 켠 저장소에서의 실제 모델, 더 큰 모델에서의 시간)은 [처음 돌릴 때 확인할 것](docs/guide/first-run.md)에 있다. 처음 붙일 때 그 문서의 순서를 따른다.

Codex 의 실제 계정 실행, Claude 프로필의 `exec: sandboxed`, 구독 한도 초과 때의 동작은 아직 확인하지 못했다. 아직 만들지 않은 것(대화형 수정, 포크 PR, Windows 러너 등)은 [AGENTS.md 의 범위 밖](AGENTS.md#범위-밖-v01)에 있다.

## 개발

```bash
npm ci
npm run check   # 타입 검사 + 린트 + 테스트
```

빌드 단계는 없다. Node 24 가 TypeScript 를 그대로 실행한다. 규칙과 디렉터리 구성은 [AGENTS.md](AGENTS.md)에 있다.

## 라이선스

[MIT](LICENSE)
