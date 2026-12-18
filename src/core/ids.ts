import { createHash } from 'node:crypto';

/**
 * 지적의 ID 를 만든다.
 *
 * 같은 커밋에서 같은 리뷰어가 같은 위치에 같은 분류·같은 제목으로 낸 지적은 같은 ID 를 갖는다.
 * 그래서 같은 결과를 다시 게시할 때 이미 달린 코멘트를 알아볼 수 있다.
 * 커밋이 달라지면 ID 도 달라진다. 회차를 넘어 "같은 문제"를 알아보는 일은 ID 가 아니라
 * 위치 겹침으로 한다. (src/core/synth.ts 의 duplicate_existing)
 */
export function findingId(input: {
  headSha: string;
  reviewer: string;
  path: string;
  side: 'new' | 'old';
  startLine: number;
  endLine: number;
  category: string;
  title: string;
}): string {
  const key = [
    input.headSha,
    input.reviewer,
    input.path,
    input.side,
    String(input.startLine),
    String(input.endLine),
    input.category,
    input.title,
  ].join('\n');
  return `f_${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}
