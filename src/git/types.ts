/**
 * 로컬 저장소. 구현은 git 명령을 실행한다.
 * 줄 대조에 쓸 파일 내용과, base ref 의 설정·문서를 여기서 얻는다.
 */
export interface GitRepo {
  /** 작업 트리의 절대 경로. */
  readonly dir: string;

  /** HEAD 커밋의 SHA. */
  headSha(): Promise<string>;

  /** 로컬에 그 커밋이 있는지. */
  hasCommit(sha: string): Promise<boolean>;

  /** 두 커밋의 공통 조상. 없거나 이력이 얕아 찾지 못하면 null. */
  mergeBase(a: string, b: string): Promise<string | null>;

  /**
   * 원격에서 커밋을 가져온다. 얕은 저장소면 이력도 채운다.
   * token 이 있으면 이 명령에만 인증 헤더로 붙이고 저장소 설정에는 남기지 않는다.
   */
  fetchCommits(shas: readonly string[], token: string | null): Promise<void>;

  /**
   * 그 커밋의 파일들의 내용을 미리 받아 둔다. 부분 클론(`filter: blob:none`)이 아니면 아무것도 하지 않는다.
   * prepare 가 토큰이 있을 때 불러, 토큰이 없는 review 단계가 지난 커밋의 내용(줄 대조의 지운 쪽)을 읽을 수 있게 한다.
   * 받아 온 파일 내용의 수를 돌려준다.
   */
  prefetchFilesAt(sha: string, paths: readonly string[]): Promise<number>;

  /** 작업 트리를 그 커밋으로 바꾼다 (detached HEAD). */
  checkoutDetached(sha: string): Promise<void>;

  /**
   * git 설정에 저장된 자격 증명이 있는지. 에이전트가 읽을 수 있는 것을 다 본다:
   * 인증 헤더(actions/checkout 의 persist-credentials), 사용자 정보가 박힌 원격 URL,
   * 사용자 정보가 박힌 URL 치환(`url.<base>.insteadOf`, `pushInsteadOf`. 토큰이 키 이름에 들어 있다),
   * 설정된 core.sshCommand (actions/checkout 의 ssh-key 가 남긴다).
   */
  hasPersistedCredentials(): Promise<boolean>;

  /** 그 커밋의 파일 내용. 파일이 없으면 null. 부분 클론에서 빠졌고 받아 오지 않는 저장소(fetchMissing: false)여도 null. */
  readFileAt(sha: string, path: string): Promise<string | null>;

  /** 그 커밋의 모든 파일 경로. prefix 를 주면 그 디렉터리 아래만. */
  listFilesAt(sha: string, prefix?: string): Promise<string[]>;

  /** 그 커밋의 한 디렉터리를 대상 경로에 풀어 놓는다. 디렉터리가 없으면 false. */
  exportDirAt(sha: string, dir: string, targetDir: string): Promise<boolean>;

  /**
   * 두 커밋 사이의 파일별 diff. GitHub 없이 로컬 브랜치를 리뷰할 때 쓴다.
   * patch 는 GitHub API 와 같은 모양(`@@` 로 시작하는 hunk 들)이다.
   */
  diff(baseSha: string, headSha: string): Promise<LocalFileDiff[]>;

  /** 그 커밋의 제목과 본문. */
  commitMessage(sha: string): Promise<{ subject: string; body: string }>;

  /** 그 ref 가 가리키는 커밋. 없으면 null. */
  resolveRef(ref: string): Promise<string | null>;
}

export type LocalFileDiff = {
  path: string;
  previousPath: string | null;
  status: 'added' | 'removed' | 'modified' | 'renamed';
  additions: number;
  deletions: number;
  /** 바이너리면 null. */
  patch: string | null;
};

/**
 * 신뢰하는 ref(base)의 파일을 읽는 창구. 설정, 에이전트 정의, 지식 문서를 이것으로 읽는다.
 * PR 이 바꾼 작업 트리를 읽지 않게 하려는 것이다.
 * 로컬 실행에서는 작업 트리를 그대로 읽는 구현을 쓸 수 있다.
 */
export interface TrustedTree {
  /** 어디서 읽는지 설명하는 문자열. 오류 메시지에 쓴다. 예: `base(1a2b3c4)`, `작업 트리`. */
  readonly label: string;

  /** 파일 내용. 없으면 null. */
  read(path: string): Promise<string | null>;

  /** prefix 디렉터리 아래의 모든 파일 경로 (저장소 루트 기준). prefix 가 없으면 전체. */
  list(prefix?: string): Promise<string[]>;

  /** 디렉터리를 대상 경로에 풀어 놓는다. 디렉터리가 없으면 false. */
  export(dir: string, targetDir: string): Promise<boolean>;
}
