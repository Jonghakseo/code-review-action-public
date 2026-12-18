import { gunzipSync, gzipSync } from 'node:zlib';
import { UserError } from '../core/errors.ts';

/**
 * review 잡의 결과(`result.json`)를 잡 출력으로 publish 잡에 넘기는 인코딩.
 *
 * 처음에는 아티팩트로만 넘겼다. 계정의 아티팩트 저장 한도가 차면 올리기가 실패하고 리뷰가 게시되지 않았다
 * (실제 계정에서 겪었다: "Artifact storage quota has been hit"). 잡 출력은 저장 한도와 상관이 없다.
 * 아티팩트는 사람이 볼 보고서와 실행 기록용으로 남기고, 게시는 이 출력으로 한다.
 *
 * 형식: gzip 한 뒤 base64. 글자는 `A-Za-z0-9+/=` 뿐이다.
 */

/**
 * 인코딩한 글의 최대 길이.
 * 이 값은 액션 입력으로 들어가고, 러너는 입력을 환경변수(`INPUT_RESULT-DATA`)로 넘긴다.
 * Linux 는 환경변수 하나를 128KiB 로 제한한다. 넘으면 액션 프로세스를 띄우지 못한다. 여유를 두고 자른다.
 * 지적 17건인 결과가 6,500자쯤이라 보통은 한참 못 미친다.
 */
export const RESULT_DATA_MAX_CHARS = 100_000;

/** 풀었을 때의 최대 크기. 작은 입력이 아주 큰 글로 풀리는 것을 막는다. */
const RESULT_JSON_MAX_BYTES = 16 * 1024 * 1024;

/** `result.json` 의 글을 잡 출력에 실을 글로 바꾼다. 너무 커서 실을 수 없으면 null. */
export function encodeResultData(json: string): string | null {
  const data = gzipSync(Buffer.from(json, 'utf8'), { level: 9 }).toString('base64');
  return data.length > RESULT_DATA_MAX_CHARS ? null : data;
}

/**
 * 잡 출력으로 받은 글을 `result.json` 의 글로 되돌린다.
 * 이 글은 모델이 돈 잡에서 온다. 믿지 않는다. 여기서는 풀기만 하고, 내용의 검증은 게시 단계가 한다.
 */
export function decodeResultData(data: string): string {
  const invalid = (detail: string) =>
    new UserError(
      'E_BUNDLE_INVALID',
      `result-data 입력을 읽을 수 없습니다 (${detail}). review 잡의 result-data 출력을 그대로 넘겼는지 확인하세요.`,
    );
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw invalid('base64 가 아닙니다');
  try {
    return gunzipSync(Buffer.from(data, 'base64'), {
      maxOutputLength: RESULT_JSON_MAX_BYTES,
    }).toString('utf8');
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : String(error));
  }
}
