import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { parse } from 'yaml';

/**
 * 워크플로 템플릿(`templates/workflows/`)과 이 저장소의 워크플로(`.github/workflows/`)의 정적 검사.
 * 권한 분리(모델 잡에 쓰기 토큰 없음, 게시 잡에 모델 자격 없음)와 우리 액션의 입력·출력 이름을 확인한다.
 */

const ROOT = join(import.meta.dirname, '..');
const WORKFLOW_DIRS = ['templates/workflows', '.github/workflows'];

/** 모델 자격 증명. review 스텝의 env 에만 있어야 한다. */
const MODEL_ENV = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'CODEX_AUTH_JSON',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
];

type Step = {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
};

type Job = {
  if?: string;
  permissions?: Record<string, string> | string;
  concurrency?: unknown;
  env?: Record<string, unknown>;
  outputs?: Record<string, string>;
  steps: Step[];
};

type Workflow = {
  permissions?: Record<string, string> | string;
  concurrency?: unknown;
  env?: Record<string, unknown>;
  jobs: Record<string, Job>;
};

type ActionSpec = {
  inputs: Record<string, { required?: boolean; default?: unknown }>;
  outputs: Record<string, unknown>;
};

const workflows = WORKFLOW_DIRS.flatMap((dir) =>
  readdirSync(join(ROOT, dir))
    .filter((name) => name.endsWith('.yml'))
    .map((name) => {
      const path = `${dir}/${name}`;
      const text = readFileSync(join(ROOT, path), 'utf8');
      return { path, name, text, workflow: parse(text) as Workflow };
    }),
);

function loadAction(name: string): ActionSpec {
  const spec = parse(readFileSync(join(ROOT, 'actions', name, 'action.yml'), 'utf8')) as {
    inputs?: ActionSpec['inputs'];
    outputs?: ActionSpec['outputs'];
  };
  return { inputs: spec.inputs ?? {}, outputs: spec.outputs ?? {} };
}

/** 우리 액션을 부르는 스텝이면 액션 이름. */
function ourAction(uses: string | undefined): string | null {
  if (uses === undefined) return null;
  const match =
    /^YOUR-ORG\/code-review-action\/actions\/([\w-]+)@v1$/.exec(uses) ??
    /^\.\/action\/actions\/([\w-]+)$/.exec(uses);
  return match?.[1] ?? null;
}

/** 워크플로 식 `${{ 본문 }}`. */
const expr = (body: string) => `\${{ ${body} }}`;

const isCheckout = (step: Step) => step.uses?.startsWith('actions/checkout@') ?? false;

function permissionValues(permissions: Job['permissions']): string[] {
  if (permissions === undefined) return [];
  return typeof permissions === 'string' ? [permissions] : Object.values(permissions);
}

/** 문자열 값 전부 (키 포함). 이름이 어디에 나오는지 찾는 데 쓴다. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)]);
  }
  return [];
}

const mentions = (value: unknown, name: string) =>
  strings(value).some((text) => new RegExp(`\\b${name}\\b`).test(text));

describe('모든 워크플로', () => {
  for (const { path, text, workflow } of workflows) {
    test(`${path}: uses 의 자리표시자는 YOUR-ORG 다 (OWNER 는 조건식의 author_association 값과 겹친다)`, () => {
      const uses = text.split('\n').filter((line) => /^\s*(?:-\s+)?uses:|^\s*#\s*uses:/.test(line));
      for (const line of uses) assert.doesNotMatch(line, /OWNER\//, line);
    });

    test(`${path}: 아티팩트 올리기는 다시 돌려도 충돌하지 않는다 (overwrite)`, () => {
      for (const job of Object.values(workflow.jobs)) {
        for (const step of job.steps) {
          if (!step.uses?.startsWith('actions/upload-artifact@')) continue;
          assert.equal(step.with?.overwrite, true);
        }
      }
    });

    test(`${path}: YAML 로 읽히고 워크플로 수준 권한이 비었거나 읽기 전용이다`, () => {
      assert.equal(typeof workflow.jobs, 'object');
      assert.notEqual(workflow.permissions, undefined, '워크플로 수준 permissions 가 없다');
      for (const value of permissionValues(workflow.permissions)) {
        assert.ok(value === 'read' || value === 'none' || value === 'read-all', `권한 ${value}`);
      }
    });

    test(`${path}: 우리 액션에 주는 입력과 읽는 출력이 action.yml 에 있다`, () => {
      for (const [jobName, job] of Object.entries(workflow.jobs)) {
        const actionsById = new Map<string, string>();
        for (const step of job.steps) {
          const action = ourAction(step.uses);
          if (action === null) continue;
          const spec = loadAction(action);
          for (const input of Object.keys(step.with ?? {})) {
            assert.ok(input in spec.inputs, `${jobName}: ${action} 에 없는 입력 ${input}`);
          }
          for (const [input, def] of Object.entries(spec.inputs)) {
            if (def.required) {
              assert.ok(input in (step.with ?? {}), `${jobName}: ${action} 의 필수 입력 ${input}`);
            }
          }
          if (step.id !== undefined) actionsById.set(step.id, action);
        }
        for (const text of strings(job)) {
          for (const [, id = '', output = ''] of text.matchAll(
            /steps\.([\w-]+)\.outputs\.([\w-]+)/g,
          )) {
            const action = actionsById.get(id);
            if (action === undefined) continue;
            assert.ok(
              output in loadAction(action).outputs,
              `${jobName}: ${action} 에 없는 출력 ${output}`,
            );
          }
        }
      }
      for (const text of strings(workflow.jobs)) {
        for (const [, job = '', output = ''] of text.matchAll(
          /needs\.([\w-]+)\.outputs\.([\w-]+)/g,
        )) {
          assert.ok(
            output in (workflow.jobs[job]?.outputs ?? {}),
            `잡 ${job} 에 없는 출력 ${output}`,
          );
        }
      }
    });
  }
});

/** GitHub App 으로 게시하는 리뷰 워크플로. 게시 잡이 App 의 토큰을 만들어 쓴다. */
const APP_WORKFLOWS = ['code-review-app.yml', 'self-review.yml'];

describe('리뷰 워크플로 (code-review.yml, code-review-app.yml, self-review.yml)', () => {
  const reviewWorkflows = workflows.filter(
    ({ name }) => name === 'code-review.yml' || APP_WORKFLOWS.includes(name),
  );

  test('세 파일이 있다', () => {
    assert.deepEqual(reviewWorkflows.map((w) => w.name).sort(), [
      'code-review-app.yml',
      'code-review.yml',
      'self-review.yml',
    ]);
  });

  for (const { path, name, workflow } of reviewWorkflows) {
    const review = workflow.jobs.review;
    const publish = workflow.jobs.publish;

    test(`${path}: review 잡과 publish 잡이 있다`, () => {
      assert.ok(review, 'review 잡이 없다');
      assert.ok(publish, 'publish 잡이 없다');
    });
    if (review === undefined || publish === undefined) continue;

    test(`${path}: review 잡에는 쓰기 권한이 없다`, () => {
      const values = permissionValues(review.permissions);
      assert.ok(values.length > 0, 'review 잡의 permissions 가 없다');
      assert.ok(values.every((value) => value !== 'write' && value !== 'write-all'));
    });

    test(`${path}: 모델 자격 증명은 review 잡의 스텝 env 에만 있다`, () => {
      const reviewStep = review.steps.find((step) => ourAction(step.uses) === 'review');
      assert.ok(reviewStep, 'review 액션 스텝이 없다');
      assert.ok(
        MODEL_ENV.some((env) => env in (reviewStep.env ?? {})),
        'review 스텝에 모델 자격 증명이 없다',
      );
      for (const env of MODEL_ENV) {
        assert.ok(!mentions(workflow.env ?? {}, env), `워크플로 env 에 ${env}`);
        assert.ok(!mentions(review.env ?? {}, env), `review 잡 env 에 ${env}`);
        assert.ok(!mentions(publish, env), `publish 잡에 ${env}`);
        for (const step of review.steps) {
          if (step === reviewStep) continue;
          assert.ok(!mentions(step, env), `review 잡의 다른 스텝에 ${env}`);
        }
      }
    });

    test(`${path}: publish 잡은 리뷰 대상을 체크아웃하지 않는다`, () => {
      const checkouts = publish.steps.filter(isCheckout);
      if (name === 'self-review.yml') {
        // 셀프 리뷰는 액션 코드만 action/ 에 체크아웃한다.
        assert.ok(checkouts.every((step) => step.with?.path === 'action'));
        assert.ok(checkouts.every((step) => step.with?.['persist-credentials'] === false));
      } else {
        assert.equal(checkouts.length, 0);
      }
    });

    test(`${path}: review 잡의 체크아웃은 자격 증명을 남기지 않는다`, () => {
      const checkouts = review.steps.filter(isCheckout);
      assert.ok(checkouts.length > 0);
      for (const step of checkouts) assert.equal(step.with?.['persist-credentials'], false);
      assert.ok(checkouts.some((step) => step.with?.['fetch-depth'] === 0));
    });

    test(`${path}: concurrency 는 워크플로가 아니라 review 잡과 publish 잡에 있다`, () => {
      assert.equal(workflow.concurrency, undefined);
      assert.notEqual(review.concurrency, undefined);
      // 두 실행의 게시가 겹치면 서로의 보류 리뷰를 지운다. 진행 중인 게시는 취소하지 않는다.
      const concurrency = publish.concurrency as { group?: string; 'cancel-in-progress'?: boolean };
      // PR 번호는 이벤트에서 얻는다. 손으로 실행하는 워크플로는 입력(inputs.pr-number)도 본다.
      assert.match(
        concurrency.group ?? '',
        /publish-\$\{\{ github\.event\.pull_request\.number( \|\| github\.event\.issue\.number)?( \|\| inputs\.pr-number)? \}\}$/,
      );
      assert.equal(concurrency['cancel-in-progress'], false);
    });

    test(`${path}: review 잡이 건너뜀 사유와 알림 여부를 내보낸다`, () => {
      assert.equal(review.outputs?.['skip-reason'], expr('steps.prepare.outputs.skip-reason'));
      assert.equal(review.outputs?.['announce-skip'], expr('steps.prepare.outputs.announce-skip'));
    });

    test(`${path}: publish 잡은 게시할 결과가 있거나 건너뜀을 알릴 때 돈다`, () => {
      assert.equal(
        publish.if,
        "needs.review.outputs.publish == 'true' || needs.review.outputs.announce-skip == 'true'",
      );
      // 결과는 잡 출력(result-data)으로 온다. 아티팩트는 그것이 비었을 때만 내려받는다.
      const download = publish.steps.find((step) =>
        step.uses?.startsWith('actions/download-artifact@'),
      );
      assert.equal(
        download?.if,
        "needs.review.outputs.publish == 'true' && needs.review.outputs.result-data == ''",
      );
      const step = publish.steps.find((s) => ourAction(s.uses) === 'publish');
      assert.equal(
        step?.with?.['skip-reason'],
        expr(
          "needs.review.outputs.announce-skip == 'true' && needs.review.outputs.skip-reason || ''",
        ),
      );
      assert.ok(step?.with?.['result-dir']);
      assert.equal(step?.with?.['result-data'], expr('needs.review.outputs.result-data'));
    });

    test(`${path}: 결과를 잡 출력으로 넘기고, 아티팩트를 올리지 못해도 잡이 실패하지 않는다`, () => {
      // 계정의 아티팩트 저장 한도가 차면 올리기가 실패한다. 그래도 리뷰는 게시돼야 한다.
      assert.equal(review.outputs?.['result-data'], expr('steps.review.outputs.result-data'));
      const upload = review.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
      assert.ok(upload, '아티팩트 올리기 스텝이 없다');
      assert.equal((upload as { 'continue-on-error'?: boolean })['continue-on-error'], true);
    });

    if (APP_WORKFLOWS.includes(name)) {
      test(`${path}: App 의 개인 키는 publish 잡만 받고, 토큰은 리뷰 게시 권한으로 좁힌다`, () => {
        // 개인 키로는 언제든 쓰기 토큰을 만들 수 있다. 모델이 도는 잡에 주면 권한 분리가 무너진다.
        assert.ok(!mentions(review, 'CODE_REVIEW_APP_PRIVATE_KEY'), 'review 잡에 App 의 개인 키');
        assert.ok(!mentions(workflow.env ?? {}, 'CODE_REVIEW_APP_PRIVATE_KEY'));
        const token = publish.steps.find((step) =>
          step.uses?.startsWith('actions/create-github-app-token@'),
        );
        assert.ok(token, 'App 토큰을 만드는 스텝이 없다');
        assert.equal(token.id, 'app-token');
        const granted = Object.entries(token.with ?? {}).filter(([key]) =>
          key.startsWith('permission-'),
        );
        assert.deepEqual(Object.fromEntries(granted), {
          'permission-pull-requests': 'write',
          'permission-contents': 'write',
        });
        const step = publish.steps.find((s) => ourAction(s.uses) === 'publish');
        assert.equal(step?.with?.['github-token'], expr('steps.app-token.outputs.token'));
        // 게시는 App 의 토큰으로 한다. 잡의 GITHUB_TOKEN 에는 쓰기 권한을 주지 않는다.
        assert.ok(
          permissionValues(publish.permissions).every(
            (value) => value !== 'write' && value !== 'write-all',
          ),
        );
      });
    }

    test(`${path}: review 잡의 셸 스텝은 샌드박스 준비(sysctl)뿐이다`, () => {
      // 이 잡에서 PR 의 코드를 실행하면 그 잡의 시크릿과 번들이 PR 에 넘어간다 (설계 2절 "남는 위험" 3번).
      // 허용하는 셸 스텝은 커널 설정을 바꾸는 줄만 있는 것이다.
      for (const step of review.steps) {
        if (step.run === undefined) continue;
        const lines = step.run
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== '');
        assert.ok(
          lines.every((line) => /^sudo sysctl -w [a-z_.]+=[01]( \|\| true)?$/.test(line)),
          `허용하지 않는 셸 스텝: ${step.run}`,
        );
      }
    });
  }
});

describe('Codex 인증 갱신 워크플로', () => {
  const found = workflows.find(({ name }) => name === 'codex-auth-refresh.yml');
  const steps = found?.workflow.jobs.refresh?.steps ?? [];
  const named = (name: string) => steps.find((step) => step.name === name);

  test('완전한 파일은 codex-auth 스텝이 실패해도, 바뀌었으면 쓴다', () => {
    assert.equal(
      named('완전한 인증 파일 쓰기')?.if,
      "always() && steps.auth.outputs.changed == 'true'",
    );
  });

  test('리뷰용 시크릿은 매 실행 쓰고, 파일이 없을 때만 건너뛴다', () => {
    const step = named('리뷰용 시크릿 쓰기');
    assert.equal(step?.if, 'always()');
    assert.match(step?.run ?? '', /\[ ! -f "\$AUTH_DIR\/auth\.review\.json" \]/);
  });
});
