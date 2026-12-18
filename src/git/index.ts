/** 그 디렉터리의 git 저장소. 저장소가 아니면 메서드를 부를 때 UserError(E_CHECKOUT_INVALID). */
export { createGitRepo } from './git.ts';

/**
 * createCommitTree: 한 커밋의 파일을 읽는 TrustedTree.
 * createWorktreeTree: 작업 트리의 파일을 그대로 읽는 TrustedTree. 로컬 실행과 `config-ref: worktree` 에 쓴다.
 * `.git` 은 읽지 않는다.
 */
export { createCommitTree, createWorktreeTree } from './trusted-tree.ts';
