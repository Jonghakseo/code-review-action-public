#!/bin/sh
# 지식 명령(knowledge.sources 의 type: command) 예시.
# 변경 파일의 디렉터리를 언급한 문서를 knowledge/notes/ 에서 찾아 그대로 출력한다.
#
# 설정 디렉터리(.github/code-review/)에 복사하고 실행 권한을 준 채로 커밋한다:
#   chmod +x .github/code-review/knowledge/example-search.sh
#   (Windows 에서 커밋하면) git update-index --chmod=+x .github/code-review/knowledge/example-search.sh
#
#   knowledge:
#     sources:
#       - name: notes
#         type: command
#         run: [./knowledge/example-search.sh]
#
# 작업 디렉터리는 base 브랜치에서 꺼낸 설정 디렉터리다. 그래서 knowledge/notes 는 설정 디렉터리 안을 가리킨다.
# stdin 으로 JSON 한 줄이 들어온다:
#   {"repo":{"owner":..,"name":..},"pr":{"number":..,"title":..,"author":..,"baseRef":..,"headRef":..,"headSha":..},
#    "files":["src/a.ts",...],"repoDir":"/home/runner/work/..."}
# stdout 이 그대로 프롬프트에 들어간다. 0 이 아닌 종료 코드는 실패다 (required 면 리뷰가 멈춘다).
#
# jq 없이 동작한다. 대신 경로에 쉼표, 큰따옴표, ] 가 든 파일은 잘못 읽는다.
# jq 가 있다면 (GitHub 호스티드 러너에는 있다) 아래 files= 줄을 이것으로 바꾼다:
#   files=$(printf '%s' "$input" | jq -r '.files[]')

set -eu

input=$(cat)
files=$(printf '%s' "$input" | sed -n 's/.*"files":\[\([^]]*\)\].*/\1/p' | tr ',' '\n' | sed 's/^"//; s/"$//')

notes=knowledge/notes
[ -d "$notes" ] || exit 0

# 변경 파일의 디렉터리마다 그 경로를 글자 그대로 담은 문서를 찾는다. 같은 문서는 한 번만 낸다.
matched=$(
  printf '%s\n' "$files" | while IFS= read -r path; do
    [ -n "$path" ] || continue
    dir=$(dirname "$path")
    [ "$dir" = "." ] && continue
    grep -rlF -- "$dir" "$notes" || true
  done | sort -u
)

[ -n "$matched" ] || exit 0
printf '%s\n' "$matched" | while IFS= read -r note; do
  printf '## %s\n\n' "${note#"$notes"/}"
  cat "$note"
  printf '\n\n'
done

# 사내 검색 API 를 부르는 변형. 받은 JSON 을 그대로 넘기고 응답 본문을 출력한다.
# 토큰은 설정의 env 에 적은 변수로만 들어온다 (예: env: [WIKI_TOKEN]). 읽기 전용 토큰을 쓴다.
#
#   input=$(cat)
#   printf '%s' "$input" | curl -fsS --max-time 30 \
#     -H "Authorization: Bearer ${WIKI_TOKEN}" \
#     -H 'Content-Type: application/json' \
#     --data-binary @- \
#     https://wiki.example.internal/api/review-context
