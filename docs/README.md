# 문서

code-review-action 의 문서 목차다. 읽는 사람에 따라 나눈다.

## 리뷰를 받는 사람

PR 에 이 액션의 리뷰가 달리는 저장소에서 일한다면 이것만 읽으면 된다.

- [리뷰 읽기와 답하기](guide/reading-reviews.md): 뱃지와 절의 뜻, 판정, 지적에 답하는 법, `/review` 와 `/review full`, 자주 묻는 것

## 붙이는 사람

자기 저장소에 이 액션을 붙이고 운영하는 사람을 위한 가이드다. 읽는 순서대로 적는다.

1. [시작하기](guide/getting-started.md): 쓰는 쪽 저장소에 붙여 첫 리뷰가 달릴 때까지
2. [자주 하는 설정](guide/recipes.md): 모델, 리뷰어의 실행 조건, 팀 규칙, 승인 켜기 등을 바로 붙여 넣을 수 있는 예로
3. [리뷰어와 오케스트레이터](guide/reviewers.md): 내장 리뷰어, 리뷰어가 골라지는 순서, 쓰는 쪽이 정할 수 있는 것, 체크리스트, 판정, 새 리뷰어 만들기
4. [처음 돌릴 때 확인할 것](guide/first-run.md): 실제 환경에서 확인한 것과 확인하지 못한 가정, 확인 순서
5. [인증](guide/authentication.md): Claude·Codex 구독, API 키, Codex 토큰 갱신, 봇 계정
6. [보안](guide/security.md): 모델이 정하는 것과 코드가 정하는 것, 이 액션이 막는 것과 막지 못하는 것, 승인을 켤 때
7. [운영](guide/operations.md): 보고서 읽기, 지적이 빠진 이유 찾기, 알림, 구독 한도, 오류 코드, 문제 해결, 올릴 때 고칠 것

필요할 때 찾아보는 참조:

- [설정](guide/configuration.md): `config.yml` 의 모든 항목과 기본값 (생성물)
- [백엔드](guide/backends.md): 프로필, 체인, `프로필/모델`, 폴백, 추론 강도, 사용자 정의 어댑터
- [프롬프트](guide/prompting.md): 프롬프트가 조립되는 방식, 분류와 글쓰기 지침, 정의 쓰는 법
- [지식 소스](guide/knowledge.md): 사내 문서, 명령, MCP 붙이기
- [로컬 실행](guide/local.md): `local` 과 `doctor` 명령

## 이 저장소를 고치는 사람

- [설계](design/architecture.md): 단계, 신뢰 모델, 잡 구성, 리뷰 흐름, 게시, 확장 지점, 확인하지 못한 가정
- [기술 선택](design/decisions.md): 선택마다 결정, 이유, 버린 대안
- [Claude 어댑터](design/backend-claude.md): Claude Agent SDK 옵션을 고른 근거
- [Codex 어댑터](design/backend-codex.md): Codex SDK 옵션과 토큰 갱신 경로를 고른 근거
- [AGENTS.md](../AGENTS.md): 이 저장소에서 일하는 규칙

## 그 밖

- [`templates/`](../templates): 쓰는 쪽 저장소에 복사할 워크플로와 설정 예시
