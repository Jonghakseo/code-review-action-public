/**
 * GitHub 가 mermaid 다이어그램을 그릴 때 쓰는 버전을 읽는다. 읽지 못하면 null.
 *
 * GitHub 는 다이어그램을 `viewscreen.githubusercontent.com` 의 iframe 에서 그린다. 그 페이지가 읽는 스크립트에
 * mermaid 가 묶여 있고, mermaid 는 그릴 때 자기 버전을 넘긴다 (`renderer.draw(text, id, "12.3.0", …)`).
 * 문서에 없는 구조라 언제든 바뀔 수 있다. 바뀌면 null 이 되고, 부르는 쪽은 "읽지 못했다"고만 알린다.
 *
 * fetchText 는 주소의 본문을 글로 돌려준다. 실패하면 예외를 던진다.
 */
export async function readGitHubMermaidVersion(
  fetchText: (url: string) => Promise<string>,
): Promise<string | null> {
  try {
    const page = await fetchText(
      `${VIEWSCREEN}/markdown/mermaid?docs_host=https%3A%2F%2Fdocs.github.com`,
    );
    const asset = /mermaidMarkdown-[0-9a-f]+\.js/.exec(page)?.[0];
    if (asset === undefined) return null;
    const bundle = await fetchText(`${VIEWSCREEN}/static/assets/${asset}`);
    return /renderer\.draw\(\w+,\w+,"(\d+\.\d+\.\d+)"/.exec(bundle)?.[1] ?? null;
  } catch {
    return null;
  }
}

const VIEWSCREEN = 'https://viewscreen.githubusercontent.com';
