# 운영

리뷰를 붙인 뒤 결과를 읽고, 설정을 조정하고, 문제를 찾는 법이다. 설정 항목의 기본값과 전체 목록은 [설정](configuration.md)에 있다. 리뷰를 받는 사람이 보는 화면은 [리뷰 읽기와 답하기](reading-reviews.md)에 있다.

## 한 번의 리뷰를 읽는 법

리뷰 한 번이 남기는 것:

- **잡 요약의 보고서**: review 잡의 Summary 에 붙는 `report.md`. 가장 먼저 본다.
- **아티팩트** `code-review-result`: `result.json`(모든 지적과 처리 이유. publish 는 같은 내용을 review 잡의 출력 `result-data` 로 받는다), `report.md`, `transcripts/<실행 이름>.jsonl`(에이전트가 부른 도구와 결과). 실행 이름은 리뷰어 이름, `orchestrator-select`, `orchestrator-finalize`, `rereview`, `meta-review` 다. 보충 리뷰는 `<에이전트 이름>.catch-up-<순번>` 이다 (`general.catch-up-1`). 계정의 아티팩트 저장 한도가 차면 올라가지 않는다. 그래도 리뷰는 게시된다.
- **스텝 로그**: prepare 는 게이트와 리뷰 대상 파일을, review 는 리뷰 계획·선별·리뷰어별 결과·마무리·결론을, publish 는 게시한 수와 경고를 적는다.

review 스텝 로그의 흐름은 이렇다 (전체 리뷰).

```
리뷰 계획 (깊이 standard): 확정 general / 후보 concurrency, contracts, database, failure-scenarios, security, ui
  실행하지 않음: knowledge (no_knowledge)
리뷰어 실행: general (선별을 기다리지 않음)
  오케스트레이터 선택: concurrency — 재시도 예약과 취소가 같은 결제 상태를 건드림.
오케스트레이터: concurrency 를 더함 (도구 호출 4회, 23초)
리뷰어 실행: concurrency
  concurrency: 성공 (claude), 지적 1건, 도구 호출 18회, 64초, diff 5/12개 읽음
  general: 성공 (claude), 지적 4건, 도구 호출 21회, 71초, diff 12/12개 읽음
diff 파일 12개 중 읽지 않은 것: 0개.
마무리: 성공 (claude), 지적 5건 → 게시 4건, 중복 1건, 분류 바뀜 1건, 도구 호출 14회, 96초
  f_0f0e0d0c0b0a 버림: duplicate (f_1a2b3c4d5e6f) — 같은 재시도 경로를 짚었다.
지적 처리: 5건 — inline 2, dropped(duplicate) 1, file 1, summary(cap) 1
위험도: high (영역 high, medium)
결론: complete, 오케스트레이터 판정 request_changes, 게시 판정 comment (not_allowed)
그림: 다이어그램 3개를 확인했습니다. 참여자 이름을 바꿔 고침 1개, 모델이 고침 1개.
  f_1a2b3c4d5e6f 의 그림: 예약어인 참여자 이름을 바꿨습니다.
  변경 요약 의 그림: Parse error on line 4 → 모델이 고쳤습니다.
```

- `그림:` 줄은 게시할 글의 mermaid 다이어그램을 GitHub 가 그릴 수 있는지 확인한 결과다. 다이어그램이 없으면 나오지 않는다. 그릴 수 없는 것은 코드가 고치고(예약어인 참여자 이름), 못 고치면 모델에게 오류와 함께 한 번 다시 맡기고(`orchestrator-diagrams` 실행), 그래도 안 되면 코드 글자로 게시한다. `확인하지 못함` 은 파서가 이 환경에서 볼 수 없는 문법(`box` 등)이라 그대로 둔 것이다 ([설계 5.7](../design/architecture.md#57-다이어그램-확인과-고치기)). `고치지 못해 글자로 게시합니다` 가 자주 보이면 그 실행의 트랜스크립트(`orchestrator-diagrams.jsonl`)에서 모델이 무엇을 돌려줬는지 본다.
- `위험도:` 줄은 오케스트레이터가 정한 단계와, 근거로 든 영역마다의 단계다. 영역의 이름과 근거는 보고서와 리뷰 본문에 있다. 마무리가 실패하면 이 줄이 없다.
- 리뷰어 줄 끝의 `diff 5/12개 읽음` 은 읽어야 하는 diff 파일 12개 중 그 리뷰어가 읽은 수다. 전문 리뷰어는 자기 관점과 관련된 것만 읽으므로 적어도 된다. 읽어야 하는 파일이 없으면 (diff 를 모두 프롬프트에 넣었으면) 붙지 않는다.
- `diff 파일 N개 중 읽지 않은 것: K개.` 의 K 는 전체를 보는 리뷰어(주인: 상시 리뷰어 중 지식이 필요하지 않은 것, 기본은 `general`)가 읽지 않은 수다. 주인이 모두 실패했으면 전부를 읽지 않은 것으로 세고 보충 리뷰가 맡는다. 주인이 없는 구성에서 성공한 리뷰어가 없으면 `(성공한 리뷰어가 없어 세지 않음)` 이 붙는다.

주인이 파일을 빠뜨렸거나 실패했으면 보충 리뷰가 돈다. 빠진 파일의 diff 를 프롬프트에 넣어 같은 리뷰어에게 다시 맡긴다 ([설계 5.1](../design/architecture.md#51-전체-리뷰-full)). 아래는 일반 리뷰어가 턴 수 상한으로 실패한 PR(파일 84개)을 다시 돌린 로그다 (2026-12-10. 첫 줄의 실패는 시험하려고 넣은 것이다).

```
general: claude 실패 (max_turns) 턴 수 상한에 닿았습니다
diff 파일 84개 중 읽지 않은 것: 84개.
보충 리뷰 (general): 읽지 않은 파일 84개를 3번에 나눠 다시 리뷰합니다.
  general.catch-up-3: 성공 (claude), 지적 0건, 도구 호출 8회, 25초
  general.catch-up-2: 성공 (claude), 지적 0건, 도구 호출 13회, 45초
  general.catch-up-1: 성공 (claude), 지적 0건, 도구 호출 15회, 69초
보충 리뷰 뒤 리뷰하지 못한 파일: 0개.
```

- 보충 실행의 줄은 끝난 순서대로 나온다. 실행 기록은 `transcripts/general.catch-up-1.jsonl` 처럼 라벨 이름으로 남는다.

- 한 번에 담지 못한 파일이 있으면 `보충 리뷰에 담지 못한 파일: N개.` 가 나온다. 보충 리뷰는 `limits.concurrency` 와 8 중 작은 수까지만 돈다.
- 시간이 모자라면 시작하지 않는다: `보충 리뷰를 돌릴 시간이 없습니다 (쓸 수 있는 시간 a분, 필요한 시간 3분). 읽지 않은 파일 n개는 보충하지 못합니다.` 쓸 수 있는 시간은 전체 제한 시간(`limits.totalTimeoutMinutes`)까지 남은 시간에서 마무리의 몫을 뺀 것이다. 마무리의 몫은 오케스트레이터의 제한 시간이다 (내장 15분). 3분보다 적으면 돌지 않는다.
- 보충 리뷰를 시작하면 쓸 수 있는 시간이 보충 실행 하나하나의 예산이 된다. 프로필 폴백까지 합쳐 그 안에서 끝난다. 예산이 다 되면 다음 프로필을 시도하지 않고 `timeout` 으로 실패한다.
- 재리뷰는 `재리뷰가 봐야 하는 diff 파일 중 N개를 읽지 않았습니다.` 뒤에 같은 꼴로 `rereview.catch-up-1` 이 돈다.

### 보고서의 표

| 절 | 내용 |
| --- | --- |
| 개요 | 방식(전체 리뷰, 재리뷰), 깊이(가볍게, 표준), 회차, 게시 판정, 오케스트레이터 판정, 판정 근거, 판정을 낮춘 이유, 상태(완료, 일부), 커밋, 실행 ID, 소요 시간 |
| 리뷰 구성 | 전체 리뷰에서 리뷰어마다 고른 방법(항상, 규칙, 오케스트레이터)과 그 이유, 지적 수. 실행하지 않은 리뷰어와 그 이유 |
| 에이전트 실행 | 실행마다 에이전트, 역할, 상태, 쓴 프로필, 시도(프로필별 성공·실패·건너뜀과 실패 사유), 시간, 토큰. 오케스트레이터는 선별과 마무리가 따로 한 줄씩이다: `orchestrator (orchestrator-select)`, `orchestrator (orchestrator-finalize)`. 그릴 수 없는 다이어그램을 모델에게 다시 맡겼으면 `orchestrator (orchestrator-diagrams)` 줄이 더 있다. 이 실행의 실패는 리뷰의 상태를 바꾸지 않는다. 에이전트 이름과 실행 이름이 다르면 괄호 안에 실행 이름을 적는다 |
| 지적 | 버린 것까지 모든 지적. ID, 심각도(바뀌었으면 `Should → Must`), 제목, 리뷰어, 위치, 확인(거짓으로 답한 체크 항목), 검증(오케스트레이터의 확인 상태와 note), 처리 |
| 지적으로 만들지 못한 출력 | 모델이 냈지만 형식이 맞지 않아 지적이 되지 못한 것과 이유 |
| 이전 지적의 판정 | 재리뷰에서 이전 지적마다 판정(해결됨, 설명 수용, 미해결), 끝났는지, 근거 |
| 알림 | 아래 "알림의 종류" |

지적 표의 **검증** 칸:

| 표기 | 뜻 |
| --- | --- |
| 오케스트레이터가 확인함 | 체크리스트를 통과했다 |
| 체크리스트에서 걸러짐 | 필수 항목이 거짓이라 버렸다 |
| 오케스트레이터가 확인하지 못함 | 마무리가 실패했거나, 그 지적을 빠뜨렸거나, 파일을 읽지 않고 답했다 |
| 중복으로 정리됨 | 다른 지적이나 이미 달린 스레드와 같은 문제로 묶였다 |

지적 표의 **위치** 칸은 줄 대조 결과다.

- 줄 위치 뒤의 괄호는 인용문을 어떻게 맞췄는지다. `exact` 일 때만 수정 제안을 "바로 적용" 블록으로 단다. 나머지는 일반 코드 블록으로 보여 준다.
  - `(exact)`: 인용문이 리뷰어가 말한 범위 전체를 정확히 덮는다. 범위가 빈 줄로 시작하거나 끝나면 `exact` 가 아니다 (그 빈 줄까지 바꾸려 한 것인지 확인할 수 없다).
  - `(anchored)`: 인용문이 말한 범위 안에서 시작한다. 범위의 끝은 리뷰어의 말이다.
  - `(relocated)`: 인용문을 다른 줄에서 찾아 그리로 옮겼다.
  - `}` 처럼 내용이 거의 없는 인용문(공백 아닌 글자 8개 미만)이 파일의 여러 곳에서 맞으면, `exact` 가 아닌 한 줄에 달지 않고 파일 단위로 내린다. 어느 곳을 말한 것인지 가릴 수 없기 때문이다.
  - `(clamped)`: 범위가 바뀐 줄(hunk) 밖으로 나가 잘랐다.
- `(file: ...)` 는 파일 단위 코멘트로 내린 것, `(none: ...)` 는 본문 목록으로 내린 것이다. 뒤에 이유가 붙는다: 이 PR 이 바꾼 파일이 아님, 인용한 코드를 파일에서 찾지 못함, 바뀐 줄 밖, GitHub 가 diff 를 주지 않음.

**처리** 칸은 지적을 어디에 보였는지(줄 코멘트, 파일 코멘트, 본문 목록, 버림)와 그 이유다. 묶인 지적은 `→` 뒤에 대표 지적의 ID 가 있다.

### 지적이 왜 빠졌는지 찾기

1. 보고서의 지적 표에서 제목으로 찾는다. 처리 칸의 이유를 아래 표에서 본다.
2. 표에 없으면 "지적으로 만들지 못한 출력" 표를 본다. 모델 출력이 형식에 맞지 않았다.
3. 거기도 없으면 에이전트 실행 표를 본다. 그 리뷰어가 실패했거나 돌지 않았다.
4. 리뷰어가 아예 돌지 않았으면 보고서의 "리뷰 구성"이나 review 로그의 `리뷰 계획` 줄을 본다.
5. 파일이 리뷰 대상이 아니었으면 prepare 스텝 로그의 변경 파일 줄을 본다. 기본 무시 목록이나 `gate.ignorePaths` 에 걸린 파일은 제외된다.

버린 지적마다 review 로그에 한 줄이 남는다: `<ID> 버림: <이유> (<거짓인 항목이나 대표 ID>) — <오케스트레이터의 note 앞부분>`.

| 처리 이유 | 뜻 | 조정할 곳 |
| --- | --- | --- |
| `check_failed` (체크리스트의 필수 항목이 거짓) | 오케스트레이터가 `codeMatches`, `causedByChange`, `unguarded`, `unintended` 중 하나를 거짓으로 답했다. 확인 칸에 거짓인 항목이, 검증 칸에 이유가 있다 | 오탐이면 정상이다. 맞는 지적이 자주 걸리면 오케스트레이터의 모델이나 지침을 본다 ([리뷰어](reviewers.md#체크리스트)) |
| `duplicate` (같은 리뷰의 다른 지적과 같은 문제) | 오케스트레이터가 같은 문제로 묶었다. `→` 뒤가 대표 지적이다. 대표 코멘트의 접힌 "근거와 확인"에 "함께 묶은 지적"으로 보인다. 마무리가 실패했을 때는 코드가 줄이 겹치는 지적만 묶는다 | 잘못 묶였으면 대표 코멘트에서 보인다. 반복되면 보고한다 |
| `duplicate_existing` (이미 달린 스레드와 같은 문제) | 오케스트레이터가 이 봇의 기존 스레드와 같은 문제로 봤다. 열린 스레드, 작성자가 닫은 버그 스레드, 닫혔지만 그 줄이 그대로인 스레드가 대상이다. 이번 재리뷰에서 끝난 스레드는 빼고 본다. 새 지적이 그 스레드보다 무거우면(스레드는 고쳐야 함인데 새 지적은 버그) 버리지 않고 새로 단다. 리뷰어가 버그로 낸 지적이 끝났거나 더 가벼운 스레드의 중복으로 버려지면 승인하지 않는다 (`must_overruled`) | 없음. `must_overruled` 면 "사람 리뷰 권장"의 제목을 사람이 확인한다 |
| `cap` (지적 수 상한을 넘음) | 개수 상한을 넘어 본문 목록으로 내렸다 | `limits.maxInlineComments`, `limits.maxNit` |
| `unanchored` (달 위치가 없음) | 지적한 파일이 이 PR 에 없다. 본문 목록에 적는다 | 없음. 반복되면 리뷰어 정의를 본다 |
| `outside_current_diff` (게시할 때의 diff 에 그 줄이 없음) | publish 가 게시 직전의 diff 와 다시 대조했는데 그 줄이 바뀐 줄 밖이다. 본문 목록에 적는다 | 없음. 드물다. 자주 보이면 보고한다 |
| `comment_rejected` (GitHub 가 코멘트를 받지 않음) | GitHub 가 그 줄 코멘트를 거부했다. 본문 목록에 적고 알림을 남긴다 | 없음. publish 로그의 거부 사유를 보고한다 |

본문 목록 "줄에 달지 못한 지적"의 항목에도 이 사유(`cap`, `unanchored`, `outside_current_diff`, `comment_rejected`)가 붙는다.

체크리스트의 `pathTraced` 가 거짓인 버그(`must`) 지적은 버리지 않고 고쳐야 함(`should`)으로 내린다. 심각도 칸에 `Must → Should` 로 보인다.

마무리 로그에 `파일을 읽지 않고 답한 항목 N건은 쓰지 않습니다` 가 있으면, 그 지적들은 체크리스트 답을 버리고 확인하지 못한 것으로 실었다.

### 알림의 종류

보고서의 "알림" 절에는 모두 나온다. 리뷰 본문에서는 읽는 사람에 따라 자리가 다르다 (`src/core/messages.ts` 의 `NOTE_AUDIENCE`).

- **작성자**(`author`): PR 작성자와 리뷰를 읽는 사람. 판정 근거 바로 아래 "알림" 절에 나온다. 본문이 길어도 잘리지 않는다.
- **운영자**(`operator`): 이 액션을 운영하는 사람. 리뷰 구성 다음의 접힌 절 "운영 알림 N건" 에 나온다. 본문이 길면 가장 먼저 빠진다. 보고서에는 남는다.

결과를 `partial` 로 만드는 알림은 모두 작성자 알림이다. "(게시)"는 publish 가 더한다. 작성자 알림의 문장은 PR 작성자가 읽는 말(리뷰의 글과 같은 "~함")이고, 실패 사유는 싣지 않는다. 사유는 review 로그(`  <이름>: 실패 (…)`, `지식 소스 X: 쓰지 못함 (…)`, `마무리: 실패 (…)`)와 보고서의 에이전트 실행 표에 있다.

| 종류 | 읽는 사람 | 뜻 | 결과에 미치는 것과 할 일 |
| --- | --- | --- | --- |
| `partial_failure` | 작성자 | 리뷰어(재리뷰면 재리뷰 에이전트)가 리뷰를 끝내지 못했다. 성공한 실행이 하나도 없는 리뷰어다. 첫 실행이 실패해도 보충 리뷰가 성공했으면 나오지 않는다. 리뷰어 이름이 붙는다 | `partial`. 승인하지 않는다. 사유는 로그와 에이전트 실행 표에 있다. 사유가 한도면 "구독 한도"를 본다 |
| `diff_unread` | 작성자 | 보충 리뷰 뒤에도 리뷰하지 못한 파일이 있다. 파일 이름이 붙는다. 통째로 지워진 파일, 읽을 diff 가 없는 파일(바이너리, 이름만 바뀜)은 세지 않는다 | `partial`. 승인하지 않는다. review 로그에서 남은 이유를 본다: `보충 리뷰를 돌릴 시간이 없습니다`(시간), `보충 리뷰에 담지 못한 파일`(실행 수 상한), 보충 실행의 실패. 리뷰할 필요가 없는 파일이면 `gate.ignorePaths` 에 넣는다. 도구가 없는 어댑터는 `limits.promptDiffBytes` 를 양수로 둔다 |
| `selection_fallback` | 운영자 | 오케스트레이터가 리뷰어를 고르지 못해 후보를 모두 돌렸다 | 없음 (`partial` 이 아니다). 시간과 한도를 더 쓴다. 자주 나오면 review 로그의 `오케스트레이터 선별 실패` 줄에서 사유를 본다 |
| `deadline` | 작성자 | 전체 제한 시간(`limits.totalTimeoutMinutes`)에 닿아 남은 실행을 멈췄다 | `partial`. 아래 "시간이 오래 걸린다" |
| `incremental_unavailable` | 작성자 | 지난 리뷰 이후의 변경을 구하지 못해 전체 diff 로 재리뷰했다 (force-push, rebase 등). 재리뷰 에이전트에게 새 지적은 버그만 내라고 지시한다 (코드가 거르지는 않는다) | 없음 |
| `incremental_truncated` | 운영자 | 지난 리뷰 이후 바뀐 파일의 목록이 잘렸다 | 없음 |
| `behind_base` | 작성자 | base 브랜치에 이 PR 과 같은 코드나 테스트 파일을 바꾼 커밋이 있다. 문서와 데이터(`.md`, `.json`, `.xcstrings` 등)만 겹치면 나오지 않는다 | 없음 (승인을 막지 않는다). 머지하기 전에 base 를 반영해 확인한다 |
| `previous_listed_unchecked` | 작성자 | (재리뷰) 지난 리뷰가 본문 목록으로만 알린 지적이 있다. 스레드가 없어 재리뷰가 다시 보지 않았다. 마지막 전체 리뷰부터 센다. 심각도별 건수가 붙는다 | 없음 (승인을 막지 않는다). 지난 리뷰 본문을 보고 반영했는지 확인한다. 다시 보게 하려면 전체 리뷰를 요청한다 |
| `knowledge_unavailable` | 작성자 | 지식 소스를 쓰지 못했다 | `partial`. 사유는 review 로그에 있다. [지식 소스](knowledge.md)를 본다 |
| `finalize_incomplete` | 작성자 | 오케스트레이터가 지적을 취합하지 못했다, 또는 일부 지적을 다루지 않았다 | `partial`. 승인하지 않는다. 다루지 못한 지적은 "오케스트레이터가 확인하지 못함"으로 실린다. 마무리가 실패했으면 줄이 겹치는 지적만 코드가 합친다. 사유는 review 로그의 `마무리: 실패` 줄에 있다 |
| `head_moved` | 작성자 | (게시) 리뷰 뒤에 새 커밋이 올라왔다 | 승인하지 않는다 |
| `comment_rejected` | 운영자 | (게시) GitHub 가 거부한 코멘트를 본문 목록으로 내렸다 | 없음 |
| `verdict_denied` | 운영자 | (게시) 승인이나 수정 요청이 거부돼 COMMENT 로 다시 게시했다 | 판정이 COMMENT 가 된다 |
| `dismiss_denied` | 작성자 | (게시) 이 봇의 예전 승인·수정 요청을 철회하지 못했다 | 예전 판정이 PR 에 남는다. 사람이 철회한다 |
| `changes_requested_kept` | 작성자 | (게시) 끝나지 않은 버그 지적이 있어 이 봇의 예전 수정 요청을 거두지 않았다 | 의도한 동작이다. 버그 지적이 끝나면 다음 리뷰에서 거둔다 |
| `bot_login_mismatch` | 운영자 | (게시) 게시 계정이 prepare 가 본 봇 계정에 없다 | 다음 리뷰가 이번 리뷰를 알아보지 못한다. `identity.botLogins` 에 그 계정을 넣는다. base 가 기본 브랜치가 아닌 PR(스택 PR)은 base 브랜치의 설정을 쓴다. 기본 브랜치에 이미 넣었다면 base 브랜치에 기본 브랜치를 머지한다 (알림에 브랜치 이름이 나온다) |
| `previous_must_open` | 작성자 | (게시) 끝나지 않은 이전 버그 지적이 있다. 건수와 스레드 링크가 붙는다 | 승인하지 않는다. 코드를 고친 뒤 `/review` 로 재리뷰를 받거나, 작성자가 아닌 사람이 확인하고 스레드를 닫으면 끝난다 |

리뷰어가 돌지 않은 사유 (보고서의 "리뷰 구성", 로그의 `실행하지 않음:` 줄):

| 사유 | 리뷰 구성의 표기 | 뜻 | 조정 |
| --- | --- | --- | --- |
| `disabled` | 꺼져 있음 | 정의가 꺼져 있다 | `agents.<이름>.enabled` |
| `no_knowledge` | 붙은 지식 소스 없음 | 지식이 필요한 리뷰어인데 붙은 지식 소스가 없다 (내장 `knowledge` 리뷰어) | `knowledge.sources` ([지식 소스](knowledge.md)) |
| `light_depth` | 작은 변경이라 상시 리뷰어만 실행 | light 깊이라 상시 리뷰어만 돈다 | `depth.*` |
| `no_rule_matched` | 맞는 규칙 없음 | 경로, 라벨에 걸리지 않았고 `when` 도 비어 있다 | `agents.<이름>.activation` |
| `not_selected` | 오케스트레이터가 고르지 않음 | 후보였지만 오케스트레이터가 이 PR 에 필요 없다고 봤다 | `when` 을 고치거나 `paths`, `labels` 로 확정한다 ([레시피 5](recipes.md#5-리뷰어가-언제-돌지-정한다)) |

## 자주 조정하는 설정

예와 확인하는 법은 [자주 하는 설정](recipes.md)에 있다.

| 설정 | 효과 |
| --- | --- |
| `gate.skipAuthors`, `gate.skipLabels`, `gate.requireLabels` | 어떤 PR 을 리뷰할지 |
| `gate.ignorePaths` | 리뷰 대상에서 뺄 파일. 생성물, 픽스처 등 |
| `gate.maxChangedFiles`, `gate.maxChangedLines` | 이보다 큰 PR 은 리뷰하지 않는다 |
| `depth.lightMaxChangedLines`, `depth.lightMaxChangedFiles` | 이 이하의 작은 PR 은 light 로 돈다: 상시 리뷰어만, 선별 없이 |
| `agents.<이름>.activation` | 리뷰어가 언제 도는지 |
| `agents.<이름>.models` | 에이전트가 쓸 모델과 폴백 |
| `agents.<이름>.instructions` | 프리셋에 덧붙일 이 저장소의 규칙 |
| `limits.maxInlineComments`, `limits.maxNit` | PR 에 다는 코멘트 수 |
| `limits.agentTimeoutMinutes`, `limits.totalTimeoutMinutes` | 시간 상한. 전체 상한(기본 30분)에 닿으면 그때까지의 결과로 마무리하고 `partial` 이 된다. 워크플로의 `timeout-minutes`(review 잡 35분)보다 작게 둔다 |
| `limits.concurrency` | 동시에 도는 에이전트 세션 수 |
| `verdict.approve`, `verdict.requestChanges` | 판정을 리뷰 상태로 게시할지 |

설정은 base 브랜치에서 읽는다. 바꾼 설정은 머지된 뒤의 리뷰부터 적용된다. 설정을 바꾸는 PR 을 그 설정으로 시험하려면 그 PR 의 워크플로에서 prepare 에 `config-ref: worktree` 를 준다. 이때도 판정 정책(`verdict.*`)은 base 의 것을 쓴다.

## 피드백 수집과 지표

이 봇이 단 지적이 어떻게 됐는지 모아 리뷰어별 지표를 낸다.

1. [`templates/workflows/code-review-feedback.yml`](../../templates/workflows/code-review-feedback.yml)을 `.github/workflows/` 에 복사하고 `YOUR-ORG` 를 바꾼다.
2. 게시 계정이 `github-actions[bot]` 이 아니면 `bot-logins` 에 그 계정을 적는다.
3. 하루 한 번 돈다. 데이터는 전용 브랜치 `code-review-data` 의 `feedback/` 에 커밋되고, 보고서는 `feedback/report.md` 와 잡 요약에 있다.

지적마다 결과와 근거를 남긴다. 위에서부터 처음 맞는 것을 쓴다.

| 결과 | 근거 | 조건 |
| --- | --- | --- |
| rejected | `thumbs_down` | 사람의 👎 가 👍 보다 많다 |
| addressed | `rereview` | 재리뷰가 해결됨으로 판정했다 |
| dismissed | `rereview` | 재리뷰가 설명 수용으로 판정했다 |
| addressed | `resolved_outdated` | 스레드가 닫혔고 그 줄이 바뀌었다 |
| dismissed | `resolved` | 스레드가 닫혔고 그 줄은 그대로다 |
| addressed | `outdated` | 스레드는 열려 있고 그 줄이 바뀌었다 |
| dismissed | `replied` | PR 이 닫혔고 사람의 답글이 있다 |
| ignored | `none` | PR 이 닫혔고 아무 신호가 없다 |
| pending | `none` | PR 이 아직 열려 있다 |

- 반영률은 addressed / (addressed + dismissed + rejected + ignored) 다. pending 은 빼고 센다.
- 건강 상태: 판정된 지적이 5건 미만이면 표본 부족. 👎 가 3건 이상이면서 👍 보다 많고 비율이 10% 이상이면 소음 많음. 반영률 20% 이하면 반영 낮음.

지표의 한계:

- 다른 파일에서 고친 지적은 `resolved` 근거의 dismissed 로 잡힌다. 실제보다 반영률이 낮게 나온다. 재리뷰를 거친 PR 에서는 재리뷰 판정이 이를 바로잡는다.
- `outdated` 는 약한 근거다. 그 줄이 다른 이유로 바뀌어도 addressed 가 된다.
- 👍/👎 를 누르는 사람이 적으면 rejected 가 거의 나오지 않는다. 팀에 반응을 남겨 달라고 알린다.
- 지표는 프롬프트와 설정을 고칠 곳을 찾는 용도다. 리뷰어 하나의 표본이 작을 때는 결론을 내리지 않는다.

## 구독 한도

한도에 걸렸을 때의 동작:

- 그 실행은 다음 프로필로 넘어간다. 기본 체인은 `claude` → `codex` → `claude-api` → `codex-api` 다. 에이전트에 `models` 를 적었으면 그 순서다.
- 한도 초과(`rate_limited`), 인증 실패(`auth`), 사용 불가(`unavailable`)로 실패한 프로필은 이번 리뷰에서 막힌다. 뒤따르는 에이전트는 그 프로필을 시도하지 않는다.
- 보고서의 에이전트 실행 표에서 볼 수 있다. 시도 칸에 `claude: 실패 (rate_limited)` 와 다음 프로필의 결과가 있고, 뒤 에이전트에는 `claude: 건너뜀` 이 있다.
- 같은 리뷰에서 동시에 도는 다른 에이전트도 시도 직전에 막혔는지 다시 본다. 그사이 막힌 프로필은 시도하지 않는다.
- 모든 프로필이 막혀 리뷰어 일부가 실패하면 결과가 `partial` 이 된다. 리뷰 본문과 보고서의 알림에 적히고, 승인하지 않는다. 리뷰어가 모두 실패하면 잡이 `E_REVIEW_FAILED` 로 실패한다.
- 오케스트레이터가 한도에 걸리면: 선별이면 후보를 모두 돌린다 (한도를 더 쓴다). 마무리면 지적을 확인 없이 싣고 `partial` 이 된다.

한 번의 전체 리뷰가 여는 세션은 선별 1 (후보가 있을 때) + 고른 리뷰어 수 + 마무리 1 이다. 재리뷰는 재리뷰 에이전트 1 + 마무리 1 (메타 리뷰 회차면 +1)이다.

한도를 아끼는 설정:

- **light 깊이**: `depth.lightMaxChangedLines`, `depth.lightMaxChangedFiles` 를 올리면 더 많은 PR 이 상시 리뷰어만으로 돈다.
- **후보 줄이기**: 오케스트레이터가 고르는 리뷰어는 고르면 그만큼 세션이 는다. 필요 없는 리뷰어는 `agents.<이름>.enabled: false` 로 끈다. 특정 경로에서만 필요하면 `when` 을 비우고 `paths` 로만 돌린다.
- **큰 PR 건너뛰기**: `gate.maxChangedLines`, `gate.ignorePaths`.
- **API 키 폴백**: 한도에 걸려도 리뷰가 끝나게 `ANTHROPIC_API_KEY` 나 `OPENAI_API_KEY` 를 체인 뒤에 둔다 ([인증](authentication.md#api-키)).
- 템플릿은 push 마다 리뷰하지 않는다. 트리거를 넓히지 않는다.

## 오류 코드

잡이 실패하면 로그에 `[E_코드] 메시지` 가 나온다. 메시지에 무엇을 고칠지 적혀 있다.

| 코드 | 뜻 | 흔한 원인 | 대처 |
| --- | --- | --- | --- |
| `E_CONFIG_INVALID` | 설정 파일이나 에이전트 정의가 스키마에 맞지 않는다 | 모르는 키(오타, 없어진 키: 아래 "올릴 때 고칠 것"), 값의 타입, `config.yml` 과 `config.yaml` 이 둘 다 있음, 설정에 없는 체인·프로필·에이전트 이름, `models` 의 단계가 `프로필` 이나 `프로필/모델` 꼴이 아님, 오케스트레이터를 끔, 잘못된 `effort` 값, MCP 헤더의 `${이름}` 에 대문자·숫자·밑줄 밖의 글자 | 메시지가 가리키는 줄을 고친다. 설정은 base 에서 읽으므로 고친 것을 기본 브랜치에 머지해야 풀린다 |
| `E_INPUT_INVALID` | 액션 입력이나 CLI 인자가 잘못됐다 | 이벤트에 PR 이 없음(`pr-number` 를 주지 않은 `workflow_dispatch`), 작업 디렉터리가 저장소 안, `config-dir` 가 절대 경로이거나 저장소 밖, 토큰 없음, 허용되지 않는 값, 터미널에서 그 명령이 받지 않는 옵션(오타) | 메시지대로 입력을 고친다. `work-dir` 는 저장소 밖(`$RUNNER_TEMP`)에 둔다 |
| `E_CHECKOUT_INVALID` | 체크아웃이 기대한 상태가 아니다 | `persist-credentials: false` 가 없음, `ssh-key` 입력(`core.sshCommand` 가 남는다), 원격 URL 이나 `url.*.insteadOf` 에 박힌 토큰, 얕은 이력, head 커밋으로 바꾸지 못함 | `actions/checkout` 에 `fetch-depth: 0`, `persist-credentials: false` 를 주고 `ssh-key` 는 쓰지 않는다 |
| `E_BUNDLE_INVALID` | 단계 사이 파일이 없거나 형식이 맞지 않다 | review 를 prepare 와 다른 잡이나 다른 `work-dir` 로 돌림, 스텝마다 다른 액션 버전, 다른 저장소나 다른 PR 의 아티팩트 (publish 가 PR 번호를 대조한다) | 템플릿대로 prepare 와 review 를 같은 잡에 둔다. 세 액션의 ref 를 같게 맞춘다 |
| `E_BACKEND_UNAVAILABLE` | 쓸 수 있는 백엔드 프로필이 없다 | 시크릿을 review 스텝의 `env:` 로 넘기지 않음(사유 `auth`), Codex 토큰 만료, 런타임의 네이티브 바이너리가 설치되지 않음(사유 `unavailable`), 샌드박스 준비 스텝 없음. doctor 는 오케스트레이터가 쓸 수 있는 프로필이 없을 때도 이 코드로 실패한다 (`오케스트레이터가 쓸 수 있는 프로필이 없습니다.`) | 메시지의 프로필별 사유와 그 아래 안내를 본다. `doctor` 를 돌린다 |
| `E_EXTENSION_INVALID` | 사용자 정의 확장이 계약을 지키지 않는다 | 백엔드 모듈 경로가 설정 디렉터리 밖, 모듈이 base 에 없음, 지식 명령의 경로가 설정 디렉터리 밖, `required: true` 인 지식 소스 실패 | [백엔드](backends.md), [지식 소스](knowledge.md)의 계약을 본다 |
| `E_PERMISSION` | 토큰 권한이 모자라다 | doctor 가 토큰으로 계정을 확인하지 못함, doctor 의 게시 경로 점검 실패, 건너뜀 알림 코멘트를 달지 못함 | 토큰이 유효한지, 잡의 `permissions` 에 `pull-requests: write` 가 있는지 확인한다 |
| `E_REVIEW_FAILED` | 리뷰어(재리뷰면 재리뷰 에이전트)가 모두 실패했다. 오케스트레이터의 실패로는 잡이 실패하지 않는다 | 모든 프로필의 한도 초과나 인증 실패, 제한 시간 | 오류 메시지에 실패한 실행마다의 사유가 나온다 (첫 실행과 보충 실행 모두). 자세한 것은 보고서의 에이전트 실행 표에 있다. 결과물은 아티팩트로 올라간다 |
| `E_CODEX_AUTH` | Codex 인증 파일이 없거나, 만료됐거나, 구독 로그인이 아니다 | 갱신 워크플로에 `CODEX_AUTH_JSON_FULL` 이 없음, refresh 토큰 없는 파일을 넣음, `refresh_token_reused` | [인증의 장애 대처](authentication.md#장애가-났을-때) |
| `E_ENVIRONMENT` | 실행 환경이 요구 사항에 맞지 않다 | Node 가 TypeScript 를 그대로 실행하지 못함, git 없음 (doctor 의 `Node`, `git` 줄) | 러너를 확인한다. 셀프 호스티드 러너면 Node 24 와 git 을 설치한다 |

액션의 설치 단계(bootstrap)가 실패하면 코드 없이 `::error::` 로 끝난다. Node 버전, npm 없음, 설치 실패(`의존성 설치(npm ci)가 실패했다`, 같은 잡의 앞 단계가 설치했으면 `npm install`), Windows 러너다.

GitHub API 가 요청을 거부하면 코드 없이 `GitHub 요청이 실패했다 (상태 요청)` 으로 시작하는 줄이 나오고, 그 아래에 원래 오류가 붙는다. 원인을 하나로 정할 수 없어서 코드를 붙이지 않는다.

| 상태 | 뜻 | 대처 |
| --- | --- | --- |
| 401 | 토큰이 만료됐거나 잘못됐다 | `github-token` 입력을 확인한다 |
| 403 | 토큰에 그 요청의 권한이 없다 | 잡의 `permissions` 를 확인한다 (review 잡: `contents: read`, `pull-requests: read`. publish 잡: `pull-requests: write`, `contents: read`, 스레드를 닫으려면 `contents: write`. feedback 잡: `contents: write`, `pull-requests: read`) |
| 403, 429 (rate limit) | 요청 한도에 걸렸다 | 잠시 뒤 다시 돌린다 |
| 404 | 저장소나 PR 이 없거나, 토큰이 그 저장소를 볼 수 없다 (비공개 저장소는 권한이 없어도 404 다) | `repo`, `pr-number` 입력과 토큰의 권한을 확인한다 |
| 5xx | GitHub 쪽 장애일 수 있다 | 잠시 뒤 다시 돌린다 |

## 버전 올리기

### 액션 버전 고정

템플릿은 `@v1` 을 쓴다. 바꿀 수 있는 태그라서 새 버전이 자동으로 들어온다. 재현할 수 있어야 하면 커밋 SHA 로 고정한다.

```yaml
uses: YOUR-ORG/code-review-action/actions/review@<40자 커밋 SHA>
```

- prepare, review, publish 는 **같은 ref** 를 쓴다. 단계 사이 파일의 형식이 버전마다 다를 수 있다.
- 올릴 때는 doctor 워크플로를 `live: "true"` 로 먼저 돌린다.

### mermaid 버전

게시 전에 다이어그램의 문법을 확인하는 파서는 npm 의 `mermaid` 다. GitHub 가 쓰는 버전에 맞춰 고정한다 (지금 12.3.0). 버전이 어긋나면 여기서 통과한 다이어그램이 GitHub 에서 깨질 수 있다. GitHub 의 버전은 이렇게 읽는다.

```bash
asset=$(curl -s 'https://viewscreen.githubusercontent.com/markdown/mermaid?docs_host=https%3A%2F%2Fdocs.github.com' | grep -o 'mermaidMarkdown-[0-9a-f]*\.js')
curl -s "https://viewscreen.githubusercontent.com/static/assets/$asset" | grep -o 'renderer.draw([a-z],[a-z],"[0-9.]*"' | head -1
```

`doctor` 를 `--live true` 로 돌리면 "다이어그램 확인" 줄이 같은 방법으로 읽어 견준다. 다르면 그 줄에 `⚠️ GitHub 는 … 으로 그린다` 가 나온다 (실패로 치지는 않는다).

다르면 `package.json` 의 `mermaid` 를 그 버전으로 바꾸고 `npm install`, `npm run check` 를 돌린다. `dompurify` 는 `mermaid` 가 쓰는 것과 같은 버전이어야 한다 (`npm ls dompurify` 에 하나만 나와야 한다). 테스트(`src/diagram/mermaid.test.ts`)가 네 종류의 다이어그램과 예약어 목록을 새 파서로 다시 확인한다.

### 에이전트 SDK 버전

이 저장소는 Claude Agent SDK 와 Codex SDK 의 버전을 정확히 고정한다. 두 SDK 는 거의 매일 새 버전이 나온다. 올리는 사람은 다음을 확인한다.

1. `package.json` 의 버전을 바꾸고 `npm install` 로 잠금 파일을 갱신한다.
2. `npm ci` 후 `npm run check` 를 돌린다.
3. `node src/cli.ts doctor --live true` 로 각 프로필이 실제로 응답하는지 본다.
4. 바꾼 이유를 [기술 선택](../design/decisions.md)에 적는다. 어댑터 옵션이 바뀌었으면 [Claude 어댑터](../design/backend-claude.md), [Codex 어댑터](../design/backend-codex.md)를 고친다.

## 실행 시간

picky 의 리뷰 48건을 나눠 본 값이다 (2026-12-13~16, Opus 5.5). 전체 리뷰는 평균 6분, 재리뷰는 평균 2.5분이다. 전체 리뷰의 3/4 이 모델 시간(리뷰어와 마무리)이다. 그 밖의 시간을 줄이려고 이렇게 한다.

- **설치**: 명령에 필요한 것만 설치한다. 게시와 준비는 패키지 30개다. review 는 자격 증명이 있는 런타임만 받는다. 설치 로그의 `--workspace runtimes/<이름>` 이 받은 런타임이다 ([D57](../design/decisions.md)).
- **체크아웃**: 템플릿은 `filter: blob:none` 으로 체크아웃한다. 이력이 큰 저장소일수록 빠르다 (700MB 인 picky 는 약 10초). prepare 로그의 `부분 클론: merge base 의 파일 내용 N개를 받았습니다.` 가 그 뒤에 받은 내용이다 ([D58](../design/decisions.md)).
  - 이 템플릿보다 먼저 붙인 저장소는 워크플로의 `actions/checkout` 에 `filter: blob:none` 을 더해야 빨라진다. 체크아웃은 쓰는 쪽 워크플로의 스텝이라 액션을 올려도 바뀌지 않는다.
  - Codex 로 도는 실행과 `exec: sandboxed` 리뷰어는 샌드박스에서 셸을 쓴다. 그 안의 `git log -p`, `git blame`, `git show <지난 커밋>:<파일>` 은 지난 내용이 없어 실패한다. 샌드박스에는 토큰이 없어 받아 오지 못한다. 그런 조회가 중요하면 `filter` 를 지운다.
  - prepare 가 받지 못하면 `E_CHECKOUT_INVALID` 로 멈춘다. 토큰의 `contents: read`, 러너의 git(2.31 이상)을 확인하거나 `filter` 를 뺀다.
- **확정 리뷰어**: 선별을 기다리지 않고 시작한다. 로그의 `리뷰어 실행: … (선별을 기다리지 않음)` 이 그것이다 ([D59](../design/decisions.md)).

## 문제 해결

### 리뷰가 돌지 않거나 게시되지 않는다

| 증상 | 원인 | 대처 |
| --- | --- | --- |
| 워크플로가 아예 돌지 않는다 | 초안 PR. `/review` 를 쓴 사람이 구성원이 아님 (조직 멤버십을 비공개로 둔 구성원도 `MEMBER` 로 보이지 않는다). 코멘트가 `/review` 로 시작하지 않음. 워크플로가 기본 브랜치에 없음 (`/review` 는 기본 브랜치의 워크플로로 돈다) | 조건을 확인한다. 워크플로를 기본 브랜치에 머지한다 |
| 새 커밋을 올렸는데 리뷰가 다시 돌지 않는다 | 템플릿은 PR 을 열 때와 초안에서 벗어날 때만 돈다 | `/review` 를 단다. 의도한 동작이다 (노이즈와 구독 한도) |
| 액션을 찾지 못한다는 오류로 바로 실패한다 | 이 저장소가 비공개인데 접근을 허용하지 않았다 | [시작하기 1절](getting-started.md#1-준비물)의 Access 설정을 한다 |
| 리뷰를 건너뛴다 | prepare 의 게이트. 출력 `skip-reason` 과 잡 요약에 사유가 있다: `not_open`, `fork`, `author`(`gate.skipAuthors`), `label`(`gate.skipLabels`), `missing_label`(`gate.requireLabels`), `no_reviewable_files`(모두 무시 목록), `too_many_files`, `too_many_lines`(`gate.maxChanged*`). `too_many_*` 이거나 `/review` 로 요청한 경우에는 PR 에도 코멘트 한 줄이 달린다 (prepare 출력 `announce-skip`) | 사유에 맞는 설정을 고친다 |
| 건너뜀 알림이 달리지 않는다 | 알리지 않는 사유다 (봇 작성자, 라벨 등을 `pull_request` 이벤트에서 건너뜀). 또는 같은 커밋에 같은 사유로 이미 알렸다 (publish 출력 `already_announced`). 또는 publish 잡이 `announce-skip` 을 받지 못한다 | 워크플로가 템플릿처럼 review 잡 출력으로 `skip-reason`, `announce-skip` 을 넘기고 publish 잡의 `if` 에 그 조건이 있는지 본다 |
| review 는 돌았는데 게시가 없다 | 실행할 리뷰어가 없었다 (review 출력 `publish` 가 `false`, 로그 `실행할 리뷰어가 없습니다`). 또는 publish 가 PR 이 닫혀 건너뛰었다(`skipped_closed`) | review 로그의 `리뷰 계획` 줄을 본다 |
| 설정을 바꿨는데 반영되지 않는다 | 설정은 base 브랜치에서 읽는다. PR 에서 바꾼 설정은 머지 뒤부터 쓰인다. 스택 PR 은 그 base 브랜치의 설정을 쓴다 | 기본 브랜치에 머지한다. prepare 로그에 어느 ref 에서 읽었는지 나온다 |
| 아티팩트 올리기 스텝에 `Artifact storage quota has been hit` 경고가 뜬다 | 계정의 Actions 저장 한도(아티팩트와 패키지가 함께 쓴다)가 찼다 | 리뷰 게시에는 영향이 없다 (결과는 잡 출력으로 넘어간다). 보고서는 review 잡의 Summary 에서 본다. 실행 기록(트랜스크립트)이 필요하면 계정의 저장 사용량을 비운다. review 로그에 `결과가 커서 ... 잡 출력으로 넘기지 못했습니다` 경고가 함께 있으면 게시도 실패한다 |
| 다른 PR 의 브랜치를 base 로 하는 PR(스택 PR)만 예전 계정으로 리뷰가 달리거나 예전 설정으로 돈다 | `pull_request` 로 도는 워크플로는 PR 을 base 브랜치와 합친 버전이고, 설정도 base 브랜치에서 읽는다. base 브랜치가 기본 브랜치에서 워크플로·설정을 바꾸기 전에 갈라졌다. prepare 로그에 `이 PR 의 base 는 기본 브랜치(...)가 아니라 ... 입니다` 줄이 있다 | base 브랜치에 기본 브랜치를 머지한다. 또는 부모 PR 이 머지돼 이 PR 의 base 가 기본 브랜치로 바뀐 뒤 `/review` 로 다시 요청한다. `/review` 는 언제나 기본 브랜치의 워크플로로 돌지만, 설정은 그때도 base 브랜치의 것을 읽는다 |

### 리뷰어와 모델

| 증상 | 원인 | 대처 |
| --- | --- | --- |
| 필요한 리뷰어가 골라지지 않는다 | 오케스트레이터가 고르지 않았다 (리뷰 구성의 "오케스트레이터가 고르지 않음"). light 깊이다. `when` 이 비어 있다 ("맞는 규칙 없음") | 확실한 경로가 있으면 `activation.paths` 로 확정한다. 아니면 `when` 을 이 저장소의 경로와 이름으로 구체적으로 고친다 ([레시피 5](recipes.md#5-리뷰어가-언제-돌지-정한다)). 그 PR 만 더 보려면 `/review full` |
| 필요 없는 리뷰어가 매번 돈다 | `when` 이 넓다. 오케스트레이터는 애매하면 넣으라는 지침을 받는다 | `when` 을 좁히거나 `paths` 로만 돌린다 |
| 리뷰가 어느 모델로 돌았는지 모르겠다 | 모델을 설정에 적지 않으면 런타임의 기본 모델을 쓴다. 구독 토큰의 기본 모델이 기대와 다를 수 있다 (실제로 Opus 를 기대했는데 Sonnet 으로 돌고 있었다) | review 로그에서 에이전트마다 나오는 `세션 시작: model=...` 줄을 본다. 모델을 정하려면 [레시피 1](recipes.md#1-리뷰에-쓸-모델을-정한다) |
| 리뷰가 10여 초 만에 끝나고 지적이 없다 | 리뷰어가 저장소를 읽지 않고 diff 만 보고 끝냈다. review 로그의 리뷰어 줄(`general: 성공 (claude), 지적 0건, 도구 호출 0회, 12초`)에서 도구 호출이 0회에 가깝다 | 프로필의 `effort` 를 낮췄으면 올린다. claude 는 적지 않으면 `high` 다. codex 나 사용자 정의 어댑터면 `effort: high` 를 적어 본다 ([백엔드](backends.md#추론-강도와-리뷰-깊이)) |
| codex 프로필이 늘 건너뛰어진다 | `CODEX_AUTH_JSON` 이 없거나 access 토큰 만료. 샌드박스 준비 스텝 없음 | 갱신 워크플로를 확인한다 ([인증](authentication.md#codex-구독)). doctor 로 사유를 본다 |
| 시간이 오래 걸린다, 제한 시간에 닿는다 (`deadline`) | 리뷰어가 많이 골라졌다. 큰 PR 이다. 마무리는 리뷰어가 끝난 뒤에 돌고, 지적이 많을수록 길다 (기본 제한 15분). 동시 실행 수(`limits.concurrency`, 기본 4)보다 리뷰어가 많으면 줄을 선다 | 보고서의 에이전트 실행 표에서 오래 걸린 실행을 찾는다. 리뷰어를 줄이거나 (`when`, `enabled`), `limits.concurrency` 를 올리거나, `gate.maxChangedLines` 로 큰 PR 을 건너뛴다. `limits.totalTimeoutMinutes` 를 올리면 워크플로의 `timeout-minutes` 도 함께 올린다 |

### 지적

| 증상 | 원인 | 대처 |
| --- | --- | --- |
| 지적이 줄에 안 달리고 파일 단위 코멘트로 달린다 | 인용문을 파일에서 찾지 못했거나, 바뀐 줄 밖이거나, GitHub 가 diff 를 주지 않았다 (큰 파일, 바이너리) | 코멘트 첫 줄과 보고서의 위치 칸에 이유가 있다. 의도한 동작이다 |
| 지적이 본문 목록에 나온다 | 항목마다 사유가 붙는다: 상한(`cap`), PR 에 없는 파일(`unanchored`), 게시할 때의 diff 에 그 줄이 없음(`outside_current_diff`), GitHub 가 줄 코멘트를 거부함(`comment_rejected`) | 상한이면 `limits.*` 를 조정한다 |
| 리뷰어가 낸 지적이 보이지 않는다 | 오케스트레이터가 버렸거나(`check_failed`) 다른 지적에 묶었다(`duplicate`) | 위 [지적이 왜 빠졌는지 찾기](#지적이-왜-빠졌는지-찾기) |
| 같은 지적이 또 달린다 | 게시 계정이 `identity.botLogins` 에 없어 이전 리뷰를 못 알아봄. 새 지적이 이전 스레드보다 무거움 (고쳐야 함이던 것을 이번에 버그로 봄). 이전 스레드가 닫혔고 그 줄이 바뀜. 오케스트레이터가 같은 문제로 알아보지 못함. 마무리가 실패해 코드가 줄 겹침만 봄. `/review full` 로 전체 리뷰를 다시 받음: 전체 리뷰의 리뷰어는 이전 스레드의 답글을 보지 않는다 | 다른 계정으로 게시하면 `identity.botLogins` 를 기본 브랜치에 넣는다. publish 의 경고를 본다. 평소에는 `/review`(재리뷰)를 쓴다 |
| 스레드가 안 닫힌다 | `rereview.resolveThreads: false`. `/review full`(전체 리뷰는 이전 지적을 판정하지 않는다). `rereview` 에이전트를 꺼 언제나 전체 리뷰로 돈다. 재리뷰가 아직 남았다고 판정했다 (스레드의 답글에 이유가 있다). 버그 지적을 엄격하게 보는 설정이다 (`rereview.mustSettlement` 가 `strict` 이거나, `auto` 인데 승인이나 수정 요청이 켜져 있다): 그때 버그 지적은 스레드가 outdated(그 줄이 바뀜)이거나 지적의 근거로 든 위치(`경로:줄` 범위)가 바뀌어야 닫고, 설명 수용(`accepted`)된 버그 지적은 작성자가 아닌 사람이 닫는다. 다른 계정(예전 게시 계정)이 단 스레드는 닫지 않는다. 권한 부족 (publish 경고) | 리뷰 본문의 "이전 지적" 절과 스레드의 답글을 본다. 권한 경고면 게시 토큰에 Contents 쓰기 권한이 있는지 확인한다 (기본 토큰이면 publish 잡의 `contents: write`, App 이면 `permission-contents: write`) |
| 뱃지 그림이 깨져 보인다 | GitHub 는 바깥 그림을 자기 서버(camo)로 대신 가져온다. shields.io 가 4초 안에 답하지 않으면 504 로 깨진다. 처음 쓰는 뱃지 주소가 20분쯤 모두 504 였다가 그 뒤 모두 열린 일이 있다. 한 번 열린 주소는 캐시된다 | 기다린다. 깨진 자리에는 대체 글(`Must · 버그`, `판정: 승인`)이 보이고 리뷰 내용은 빠지지 않는다. 사내망에서 shields.io 가 막혔으면 늘 대체 글로 보인다 |
| mermaid 다이어그램 자리에 빨간 오류 상자가 보인다 (`Unable to render rich display`, `Parse error on line N`) | 문법이 틀린 다이어그램이 그대로 게시됐다. 2026-12-16 전의 리뷰이거나, review 로그에 `그림: mermaid 파서를 쓸 수 없어 …` 가 있다 (선택 의존성 `mermaid` 가 설치되지 않았다). GitHub 가 mermaid 를 올려 문법이 달라졌을 수도 있다 | 로그에 그 줄이 있으면 설치 로그를 본다. 없으면 [mermaid 버전](#mermaid-버전)을 확인한다 |
| mermaid 다이어그램이 그림이 아니라 글자로 보인다 | 모델이 쓴 다이어그램을 그릴 수 없어 `text` 코드 블록으로 바꿨다. review 로그의 `그림:` 줄에 다이어그램마다 이유가 있다. 문법 오류면 `Parse error on line N`, 안전 조건이면 아래의 사유다. 모델에게 한 번 다시 맡긴 뒤에도 고쳐지지 않은 것이다. 주소나 스킴(`http:` 등), HTML 태그, `click`·`href`, `&`, 역슬래시, `@{`, `%%{`, `url(`, `image-set(` 같은 것이 들어 있었거나, 들여쓰기 밖에 탭이 있었거나, 종류가 허용 목록(`flowchart`, `graph`, `sequenceDiagram`, `stateDiagram`, `classDiagram`) 밖이거나, 60줄이나 4,000자를 넘었다 | 의도한 동작이다 ([보안](security.md#이-액션이-지켜-주는-것)). 자주 나오면 그 리뷰어의 지침에 다이어그램 규칙을 덧붙인다 |
| 리뷰 글에 `\n` 이 글자로 보이고, 코드 블록이나 그림이 한 줄로 뭉쳐 있다 | 모델이 그 글을 JSON 으로 한 번 더 인코딩해서 냈다. 줄바꿈이 글자 `\n` 으로, 따옴표가 `\"` 로 온다. 2026-12-10 까지의 리뷰에서 두 번 있었다 (사람 리뷰 권장, 변경 요약) | 지금은 모델 출력을 파싱할 때 되돌린다 ([설계 5.3](../design/architecture.md#53-에이전트-실행)). 되돌리면 review 로그에 `<실행 이름>: 한 번 더 인코딩된 글 N개를 되돌렸습니다 (필드)` 가 남는다. 얼마나 자주 일어나는지는 이 줄로 센다. 다시 보이면 그 실행의 결과(`result.json`)에서 어느 필드인지 본다. 진짜 줄바꿈과 섞여 온 글과 코드 필드는 되돌리지 않는다 |

### 판정

| 증상 | 원인 | 대처 |
| --- | --- | --- |
| 승인이 안 된다 | 판정 근거 아래의 문장이 이유다. `not_allowed`: `verdict.approve` 가 꺼져 있다 (기본). `partial`: 리뷰가 온전히 끝나지 않았다 (판정 근거 아래의 알림을 본다). `must_open`: 이번 버그 지적이나 끝나지 않은 이전 버그 지적이 있다 (알림 `previous_must_open` 에 스레드 링크). 작성자가 스스로 닫은 버그 스레드는 열린 것과 똑같이 센다. `must_overruled`: 리뷰어가 버그로 낸 지적을 오케스트레이터가 버리거나 낮췄다 ("사람 리뷰 권장"에 제목이 나온다). 끝났거나 더 가벼운 이전 스레드의 중복으로 돌린 것도 여기에 든다. 리뷰 뒤에 그 스레드가 닫혀도 게시할 때 이것이 된다. `risk`: 위험도가 `verdict.approveMaxRisk` 를 넘는다 (review 로그의 `위험도:` 줄을 본다). `risk_unknown`: 그 설정이 있는데 결과에 위험도가 없다 (위험도가 생기기 전의 결과). `no_reviewer`: 리뷰어가 모두 실패했다. `no_decision`: 오케스트레이터가 판정하지 못했다. `head_moved`: 리뷰 뒤에 새 커밋. `denied`: GitHub 가 승인을 거부했다 | 이유에 맞게 한다. 오케스트레이터 자체가 승인하지 않았으면 보고서의 "판정 근거"를 본다. 판정 규칙을 바꾸려면 [레시피 8](recipes.md#8-판정-규칙을-바꾼다). 승인을 켜기 전에 [보안](security.md#승인을-켤-때)을 읽는다 |
| 수정 요청이 풀리지 않는다 | 끝나지 않은 버그 지적이 남아 있는 동안 이 봇의 예전 수정 요청은 거두지 않는다 (알림 `changes_requested_kept`). 판정이 코멘트로 바뀌어도 그렇다 | 버그 지적을 끝낸다: 고치고 `/review`, 또는 작성자가 아닌 사람이 스레드를 닫는다. 그다음 리뷰에서 거둔다. 급하면 사람이 그 리뷰를 철회(dismiss)한다 |
| 예전 승인이 남아 있다 | 이번 판정이 COMMENT 일 때 제출 전에 철회를 시도한다. 권한이 없으면 리뷰 본문에 알리고(`dismiss_denied`) 넘어간다. 다른 계정의 승인은 철회하지 않는다 | 사람이 철회한다. 승인을 켜려면 브랜치 보호의 "새 커밋이 오면 승인 철회"를 켠다 ([보안](security.md#승인을-켤-때)) |
| 리뷰가 온전히 끝나지 않았다 (결과가 `partial`. 판정 근거 아래에 "리뷰가 온전히 끝나지 않아서" 문장과 알림이 나온다) | 리뷰어 실패(보충 리뷰까지 실패), 전체 제한 시간, 지식 소스 실패, 보충 리뷰 뒤에도 리뷰하지 못한 파일, 오케스트레이터의 마무리 실패나 누락, 파일을 읽지 않고 답한 마무리 항목 | 본문의 알림, 보고서의 알림과 에이전트 실행 표를 본다. 대개 `/review` 로 다시 받으면 된다. 2026-12-10 전의 리뷰에는 이때 `⚠️ 일부만 리뷰함` 이 붙었다 |

## 올릴 때 고칠 것

2026-12 에 리뷰의 구조를 바꿨다. 라우터와 지적마다 도는 교차 검증, 확신 점수, 코드 규칙의 중복 제거와 판정을 없애고, 오케스트레이터가 리뷰어를 고르고 결과를 취합하고 판정하게 했다. 그 전에 붙인 저장소는 이 액션을 올릴 때 아래를 고친다. 이 절에서만 없어진 것을 말한다.

없어진 키를 그대로 두면 리뷰가 `E_CONFIG_INVALID` 로 멈춘다. `doctor` 로 먼저 본다. 실제로 나오는 글은 이렇다.

```text
설정이 잘못됐습니다 (작업 트리에서 읽음).
- .github/code-review/config.yml 의 agents.security.activation.router (13번째 줄): 모르는 항목입니다. agents.security.activation 에 쓸 수 있는 항목: always, paths, labels, when. `router` 는 없어졌습니다. `when` 에 언제 이 리뷰어가 필요한지 한두 문장으로 적으세요. 오케스트레이터가 그 글을 읽고 고릅니다.
- .github/code-review/config.yml 의 limits.maxQuestion (7번째 줄): 모르는 항목입니다. limits 에 쓸 수 있는 항목: maxInlineComments, maxNit, concurrency, agentTimeoutMinutes, totalTimeoutMinutes, maxTurns, promptDiffBytes. 이 항목은 없어졌습니다. 지우세요. 질문 분류가 없어졌습니다.
- .github/code-review/config.yml 의 verify (2번째 줄): 모르는 항목입니다. 최상위에 쓸 수 있는 항목: version, gate, depth, backends, chains, agents, limits, verdict, rereview, knowledge, humanReview, identity. 이 항목은 없어졌습니다. 지우세요. 지적의 확인은 오케스트레이터가 합니다. 확인에 쓸 모델은 `agents.orchestrator.models` 로 정합니다.
- .github/code-review/config.yml 의 filters (4번째 줄): 모르는 항목입니다. 최상위에 쓸 수 있는 항목: version, gate, depth, backends, chains, agents, limits, verdict, rereview, knowledge, humanReview, identity. 이 항목은 없어졌습니다. 지우세요. 확신 점수 대신 오케스트레이터의 체크리스트로 거릅니다.
표시된 곳을 고친 뒤 다시 실행하세요. 항목 설명은 schema/config.schema.json 에 있습니다.
옮기는 방법: docs/guide/operations.md 의 "올릴 때 고칠 것"
```

설정에 `agents.router`, `agents.verifier`, `agents.dependencies` 를 남겨 두면 없는 에이전트라며 멈춘다. `router` 의 글은 이렇다. `dependencies` 에는 `contracts` 로 이름이 바뀌었다는 글이 붙는다.

```text
- .github/code-review/config.yml 의 agents.router: 에이전트 'router' 이 없습니다. 있는 에이전트: concurrency, contracts, database, failure-scenarios, general, knowledge, meta-review, orchestrator, rereview, security, ui. `router` / `verifier` 역할은 없어졌습니다. 리뷰어를 고르고 지적을 확인하는 일은 오케스트레이터가 합니다. 모델이나 지침은 `agents.orchestrator` 에 적으세요.
```

### 설정 (`config.yml`)

| 지울 것 | 대신 쓰는 것 |
| --- | --- |
| `verify` (`severities`, `maxFindings`) | 없음. 오케스트레이터가 마무리에서 모든 지적을 확인한다 |
| `filters` (`minConfidence`, `verifyMinConfidence`) | 없음. 확신 점수를 쓰지 않는다. 체크리스트로 거른다 ([리뷰어](reviewers.md#체크리스트)) |
| `limits.maxQuestion` | 없음. `question` 분류가 없어졌다. 물을 것은 "사람 리뷰 권장"으로 간다 |
| `agents.<이름>.activation.router: true` | `agents.<이름>.activation.when: <언제 필요한지 한두 문장>` |
| `agents.router` | `agents.orchestrator` (선별). 끌 수 없다 |
| `agents.verifier` | `agents.orchestrator` (마무리). 끌 수 없다. 다른 계열로 확인하려면 `agents.orchestrator.models` |
| `agents.dependencies` | `agents.contracts` |

```diff
 agents:
-  router:
-    chain: small
-  verifier:
-    chain: verify
+  orchestrator:
+    models: [codex, claude]
   security:
     activation:
       paths: ["src/auth/**"]
-      router: true
+      when: 인증, 권한, 외부 입력 처리가 바뀔 때.
-verify:
-  severities: [must]
-filters:
-  minConfidence: 75
 limits:
-  maxQuestion: 1
   maxNit: 2
```

### 리뷰어 이름

| 예전 | 지금 |
| --- | --- |
| `dependencies` | `contracts` (프로세스와 언어 사이의 경계, 저장 형식, 생성 코드까지 넓혔다) |
| 시스템 역할 `router`, `verifier` | `orchestrator` 의 선별과 마무리 |

내장 리뷰어에 `ui`, `concurrency` 가 더해졌다. 둘 다 오케스트레이터가 판단해 돈다 (`when`). 원하지 않으면 끈다.

### 사용자 정의 정의 파일 (`.github/code-review/agents/*.md`)

- **`router.md`, `verifier.md` 를 지운다.** 남겨 두면 리뷰가 `E_CONFIG_INVALID` 로 멈춘다: `.github/code-review/agents/verifier.md: router / verifier 역할은 없어졌습니다. … 이 파일은 지우세요.` 판정 규칙이나 선별 지침을 바꿨다면 `orchestrator.md` 로 옮긴다 (`# 선별`, `# 마무리` 절. [리뷰어](reviewers.md#오케스트레이터)). 설정의 `agents.orchestrator.instructions` 에 적어도 된다.
- **`dependencies.md` 는 `contracts.md` 로 이름을 바꾼다.** 남겨 두면 멈추지는 않는다. 사용자 정의 리뷰어 `dependencies` 로 돌고, doctor 와 리뷰 로그에 경고가 나온다: `내장 리뷰어 dependencies 는 contracts 로 이름이 바뀌었습니다. 이 파일은 사용자 정의 리뷰어 dependencies 로 돕니다. …` 내장 `contracts` 를 대신하던 파일이 아니게 된다.
- front matter 의 `activation.router: true` 를 `activation.when: <글>` 로 바꾼다. 남기면 `에이전트 정의가 잘못됐습니다 … activation.router … 모르는 항목입니다` 로 멈춘다.
- 본문에서 확신(confidence) 점수를 매기라는 지침과 `question` 분류를 지운다. 출력에 그 필드가 없다. 물을 것은 `humanReview` 에 쓰라고 바꾼다.
- 분류 기준이 바뀌었다: `must` 는 버그(일어나는 경로를 댈 수 있는 틀린 동작), `should` 는 고쳐야 함, `nit` 은 하면 좋음. 본문의 예시가 이 뜻과 맞는지 본다.
- 내장 정의를 통째로 대신한 파일이 있으면 새 내장 정의와 비교한다. 대신한 파일은 따라오지 않는다.

### 사용자 정의 어댑터

계약(`apiVersion: 1`)은 그대로다. 고칠 것은 없다.

- `deep` 은 이제 오케스트레이터의 마무리에서 켜진다. 예전에는 지적마다 도는 검증자였다.
- `family` 는 더 이상 교차 검증의 순서를 바꾸지 않는다. 실행 기록과 doctor 에만 쓴다.
- 마무리의 출력 스키마가 리뷰어보다 크다. 구조화 출력을 직접 파싱하는 어댑터는 시험해 본다.
- 2026-12-16 부터 실행이 하나 더 있다 (`orchestrator-diagrams`. 그릴 수 없는 mermaid 다이어그램이 있을 때만 돈다). 출력 스키마는 `{ diagrams: [{ name, code }] }` 다. `outputSchema` 를 그대로 런타임에 넘기는 어댑터는 고칠 것이 없다.

### 판정의 뜻

- 예전: 코드가 건수로 정했다 (must 가 남으면 수정 요청 등).
- 지금: 오케스트레이터가 정하고, 코드는 낮추기만 한다. 승인은 리뷰어의 버그 지적을 오케스트레이터가 버리거나 낮췄을 때도 나가지 않는다.
- 끝나지 않은 버그 지적이 있으면 이 봇의 예전 수정 요청을 거두지 않는다.
- 기본값(`verdict.*` 꺼짐)은 그대로다.

### 이미 달린 리뷰

예전 리뷰의 코멘트는 그대로 읽힌다. 다음 재리뷰가 예전 지적을 판정하고 닫는다.

- 예전 제목 줄도 읽는다: `**[Must] 제목**`, 그리고 뱃지와 제목이 한 줄에 나란한 것 (2026-12-10 까지).
- 예전 `Question` 지적은 하면 좋음(`nit`)으로 읽는다.
- 같은 PR 의 다음 리뷰부터 새 모양(뱃지, 접힌 절)으로 달린다.
