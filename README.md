# code-review-action

GitHub Actions에서 Claude Code나 Codex로 PR을 검토하고 한국어로 리뷰를 남깁니다.

## 설치 (Claude Code)

1. `claude setup-token`으로 발급한 토큰을 저장소의 Actions 시크릿 `CLAUDE_CODE_OAUTH_TOKEN`에 등록합니다.
2. [워크플로 템플릿](templates/workflows/code-review.yml)을 `.github/workflows/code-review.yml`로 복사합니다.
3. `uses:` 세 곳의 `YOUR-ORG/code-review-action`을 `Jonghakseo/code-review-action-public`으로 바꿉니다.
4. 공개 저장소에서는 [PR 작성자 조건](docs/guide/security.md#포크-pr-과-dependabot-pr)을 추가합니다.
5. 워크플로를 기본 브랜치에 머지합니다.

## 사용법

PR을 열거나 초안을 `Ready for review`로 전환하면 자동으로 리뷰합니다. 포크에서 온 PR은 제외합니다.

새 커밋을 푸시한 뒤에는 PR 댓글로 리뷰를 다시 요청합니다.

- `/review`: 이전에 지적한 문제가 해결됐는지 확인하고 새 변경 사항을 검토합니다.
- `/review full`: PR 전체를 다시 검토합니다.

[Codex 및 API 키 설정](docs/guide/authentication.md) · [리뷰어 및 모델 설정](docs/guide/recipes.md) · [전체 문서](docs/README.md) · [MIT](LICENSE)
