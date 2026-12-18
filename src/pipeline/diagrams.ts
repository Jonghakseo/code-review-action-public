import {
  type DiagramEdit,
  renameReservedParticipants,
  rewriteMermaidBlocks,
} from '../core/diagram.ts';
import { findMermaidBlocks, MERMAID_LIMITS, mermaidViolation } from '../core/sanitize.ts';
import { DiagramFixOutputSchema } from '../core/schema/agent-io.ts';
import type { ContextBundle } from '../core/schema/bundle.ts';
import { enabledAgent, type FlowDeps, type FlowOutcome, failureReason } from './flow.ts';
import { buildDiagramFixPrompt } from './prompt.ts';

/**
 * 게시할 글의 mermaid 다이어그램을 GitHub 가 그릴 수 있는지 확인하고, 그릴 수 없는 것을 고친다.
 *
 * GitHub 는 문법이 틀린 다이어그램을 빨간 오류 상자와 코드로 보여 준다 ("Unable to render rich display").
 * 예전에는 주소와 태그가 없는지만 봤다 (sanitize.ts). 문법은 보지 않았다. picky 의 PR #103 에서 참여자 이름이
 * `Loop` 인 sequenceDiagram 이 그렇게 게시됐다 (2026-12-16. `loop` 는 mermaid 의 예약어다).
 *
 * 다이어그램마다 이 순서로 한다:
 * 1. 그릴 수 있는지 확인한다: 안전 검사(mermaidViolation), 그다음 실제 파서(deps.checkDiagram). 그릴 수 있으면 건드리지 않는다.
 * 2. 그릴 수 없으면 sequenceDiagram 의 예약어인 참여자 이름을 바꿔 본다 (core/diagram.ts). 모델 없이 고쳐지는, 실제로 본
 *    원인이다. 바꾼 것이 1 을 지나면 그것을 쓴다.
 * 3. 그래도 그릴 수 없는 것들은 그 이유와 함께 모델에게 한 번 맡긴다 (오케스트레이터의 프로필로 도는 실행 하나).
 *    모델이 처음 쓴 코드를 준다. 돌아온 코드는 1, 2 를 다시 지나야 쓴다.
 * 4. 그래도 그릴 수 없으면 정보 문자열을 `text` 로 바꾼다. 내용은 모델이 처음 쓴 그대로 코드 글자로 게시된다.
 *
 * 그릴 수 있는 다이어그램은 이름도 바꾸지 않는다. 이름 바꾸기는 줄의 꼴로 참여자를 가려내므로 드물게 틀릴 수 있다.
 * 파서가 받은 다이어그램에는 그 위험을 질 까닭이 없다.
 *
 * 보는 글은 게시되는 여러 줄짜리 글이다: 변경 요약, 버리지 않은 지적의 본문과 확인 메모, 이전 지적의 판정 글, 설계 제안.
 *
 * 결론(concludeReview) 뒤에 부른다. 고치는 실행이 실패해도 리뷰의 상태와 판정은 달라지지 않는다.
 * 그림이 글자로 게시될 뿐이다. 파서를 쓸 수 없으면 (선택 의존성이 없음) 아무것도 바꾸지 않고 로그에 남긴다.
 */
export async function settleDiagrams(
  bundle: ContextBundle,
  deps: Pick<FlowDeps, 'runner' | 'checkDiagram' | 'signal' | 'remainingMs' | 'log' | 'redact'>,
  outcome: FlowOutcome,
): Promise<FlowOutcome> {
  const draft: FlowOutcome = {
    ...outcome,
    findings: outcome.findings.map((finding) => ({
      ...finding,
      verification: { ...finding.verification },
    })),
    previous: outcome.previous.map((previous) => ({ ...previous })),
  };
  const slots = slotsOf(draft);
  const diagrams = slots.flatMap((slot) =>
    findMermaidBlocks(slot.read()).map(
      (block, index): Diagram => ({
        slot,
        index,
        original: block.code,
        code: block.code,
        unclosed: block.end === 'eof',
        problem: null,
        unknown: null,
        fixed: null,
        fixedBy: null,
      }),
    ),
  );
  if (diagrams.length === 0) return outcome;

  for (const diagram of diagrams) {
    const checked = await diagnose(deps, diagram.original);
    if (checked.status === 'unavailable') {
      deps.log(
        `그림: mermaid 파서를 쓸 수 없어 다이어그램의 문법을 확인하지 않습니다 (${checked.message}).`,
      );
      return outcome;
    }
    diagram.code = checked.code;
    diagram.problem = checked.problem;
    diagram.unknown = checked.unknown;
    if (checked.problem === null && checked.code !== diagram.original) diagram.fixedBy = 'rename';
  }

  const broken = diagrams.filter((diagram) => diagram.problem !== null);
  if (broken.length > 0) {
    const answers = await askModel(bundle, deps, broken.filter(fitsLimits).slice(0, MAX_ASKED));
    for (const [diagram, answer] of answers) {
      const checked = await diagnose(deps, answer);
      if (checked.status === 'unavailable' || checked.problem !== null) continue;
      diagram.code = checked.code;
      diagram.unknown = checked.unknown;
      diagram.fixed = diagram.problem;
      diagram.problem = null;
      diagram.fixedBy = 'model';
    }
  }

  for (const slot of slots) {
    const edits = new Map<number, DiagramEdit>();
    for (const diagram of diagrams) {
      if (diagram.slot !== slot) continue;
      if (diagram.problem !== null) edits.set(diagram.index, { kind: 'demote' });
      else if (diagram.code !== diagram.original || diagram.unclosed) {
        edits.set(diagram.index, { kind: 'replace', code: diagram.code });
      }
    }
    if (edits.size > 0) slot.write(rewriteMermaidBlocks(slot.read(), edits));
  }

  report(deps.log, diagrams);
  return diagrams.some(changed) ? draft : outcome;
}

/** 모델에게 다이어그램을 고쳐 달라고 하는 실행에 주는 시간. 글 몇 줄을 고치는 일이다. */
const FIX_BUDGET_MS = 3 * 60_000;
/** 한 번에 맡기는 다이어그램 수. 넘는 것은 글자로 내린다. 리뷰 하나에 깨진 그림이 이만큼 나온 적은 없다. */
const MAX_ASKED = 10;

/** 게시되는 글 하나. where 는 로그에 적는 자리다. */
type Slot = { where: string; read: () => string; write: (text: string) => void };

type Diagram = {
  slot: Slot;
  /** 그 글 안에서 몇 번째 mermaid 블록인가 (findMermaidBlocks 의 순서). */
  index: number;
  /** 모델이 처음 쓴 코드. */
  original: string;
  /** 지금까지 고친 코드. 고친 것이 없으면 original 과 같다. */
  code: string;
  /** 글의 끝까지 코드 블록이 닫히지 않았다. 그대로 두면 무력화가 글자로 내린다. */
  unclosed: boolean;
  /** 그릴 수 없는 이유. 그릴 수 있으면 null. */
  problem: string | null;
  /** 파서가 이 다이어그램을 확인하지 못한 이유 (DiagramSyntax 의 unknown). 그릴 수 있는 것으로 치고 그대로 둔다. */
  unknown: string | null;
  /** 모델이 고쳤을 때, 고치기 전의 이유. 로그에 적는다. */
  fixed: string | null;
  fixedBy: 'rename' | 'model' | null;
};

function slotsOf(draft: FlowOutcome): Slot[] {
  const slots: Slot[] = [
    {
      where: '변경 요약',
      read: () => draft.overview,
      write: (text) => {
        draft.overview = text;
      },
    },
  ];
  for (const finding of draft.findings) {
    if (finding.disposition === 'dropped') continue;
    slots.push({
      where: finding.id,
      read: () => finding.body,
      write: (text) => {
        finding.body = text;
      },
    });
    // 오케스트레이터의 확인 메모도 여러 줄짜리 글로 게시된다 (접힌 "근거와 확인").
    const { verification } = finding;
    if (verification.reason !== null) {
      slots.push({
        where: `${finding.id} 의 확인 메모`,
        read: () => verification.reason ?? '',
        write: (text) => {
          verification.reason = text;
        },
      });
    }
  }
  for (const previous of draft.previous) {
    slots.push({
      where: `이전 지적 ${previous.findingId}`,
      read: () => previous.note,
      write: (text) => {
        previous.note = text;
      },
    });
  }
  if (draft.metaAdvice !== null) {
    slots.push({
      where: '설계 제안',
      read: () => draft.metaAdvice ?? '',
      write: (text) => {
        draft.metaAdvice = text;
      },
    });
  }
  return slots;
}

type Checked =
  | { status: 'checked'; code: string; problem: string | null; unknown: string | null }
  | { status: 'unavailable'; message: string };

/**
 * 그릴 수 있는지 확인하고, 그릴 수 없으면 예약어인 참여자 이름을 바꿔 다시 확인한다.
 * - 그릴 수 있으면 problem 이 null 이고 code 는 받은 그대로다.
 * - 이름을 바꿔서 그릴 수 있게 됐으면 problem 이 null 이고 code 는 바꾼 것이다.
 * - 그래도 그릴 수 없으면 code 는 받은 그대로이고 problem 은 받은 코드의 이유다.
 */
async function diagnose(deps: Pick<FlowDeps, 'checkDiagram'>, code: string): Promise<Checked> {
  const first = await check(deps, code);
  if (first.status === 'unavailable' || first.problem === null) return first;
  const renamed = renameReservedParticipants(code);
  if (renamed !== null) {
    const second = await check(deps, renamed);
    if (second.status === 'unavailable' || second.problem === null) return second;
  }
  return first;
}

/** 안전 검사를 지나는지 보고, 지나면 파서에 넣는다. 파서가 확인하지 못한 것(unknown)은 그릴 수 있는 것으로 친다. */
async function check(deps: Pick<FlowDeps, 'checkDiagram'>, code: string): Promise<Checked> {
  const violation = mermaidViolation(code.split('\n'));
  if (violation !== null) return { status: 'checked', code, problem: violation, unknown: null };
  const syntax = await deps.checkDiagram(code);
  if (syntax.status === 'unavailable') return syntax;
  return {
    status: 'checked',
    code,
    problem: syntax.status === 'invalid' ? syntax.message : null,
    unknown: syntax.status === 'unknown' ? syntax.message : null,
  };
}

/** 상한을 넘는 다이어그램은 맡기지 않는다. 줄이려면 내용을 빼야 하고, 그것은 문법을 고치는 일이 아니다. */
function fitsLimits(diagram: Diagram): boolean {
  return (
    diagram.code.split('\n').length <= MERMAID_LIMITS.lines &&
    diagram.code.length <= MERMAID_LIMITS.chars
  );
}

/**
 * 그릴 수 없는 다이어그램을 이유와 함께 모델에게 맡긴다. 돌아온 코드를 다이어그램에 짝지어 돌려준다.
 * 오케스트레이터가 꺼져 있거나 시간이 다 됐으면 부르지 않는다. 실패하면 빈 목록이다.
 */
async function askModel(
  bundle: ContextBundle,
  deps: Pick<FlowDeps, 'runner' | 'signal' | 'remainingMs' | 'log' | 'redact'>,
  broken: readonly Diagram[],
): Promise<Array<[Diagram, string]>> {
  const orchestrator = enabledAgent(bundle, 'orchestrator');
  const remaining = deps.remainingMs();
  if (broken.length === 0 || orchestrator === null || deps.signal.aborted || remaining <= 0) {
    return [];
  }
  const asked = new Map(broken.map((diagram, index) => [`d${index + 1}`, diagram]));
  const prompt = buildDiagramFixPrompt({
    diagrams: [...asked].map(([name, diagram]) => ({
      name,
      code: diagram.code,
      problem: diagram.problem ?? '',
    })),
  });
  const outcome = await deps.runner.run({
    agent: orchestrator,
    label: 'orchestrator-diagrams',
    systemPrompt: prompt.systemPrompt,
    prompt: deps.redact(prompt.prompt),
    schema: DiagramFixOutputSchema,
    mcpServers: [],
    deep: false,
    budgetMs: Math.min(FIX_BUDGET_MS, remaining),
  });
  if (outcome.status !== 'ok') {
    deps.log(`그림: 다이어그램을 고치는 실행이 실패했습니다 (${failureReason(outcome.record)}).`);
    return [];
  }
  return outcome.output.diagrams.flatMap((answer): Array<[Diagram, string]> => {
    const diagram = asked.get(answer.name.trim());
    const code = unwrap(answer.code);
    return diagram === undefined || code === null ? [] : [[diagram, code]];
  });
}

/**
 * 모델이 울타리로 감싸 답했으면 안의 코드를 꺼낸다. 앞뒤의 빈 줄을 뗀다.
 * 꺼낸 뒤에도 울타리 꼴의 줄이 남아 있으면 그 답은 쓰지 않는다 (null). 그 줄이 글에 들어가면 코드 블록을 먼저 닫아,
 * 다이어그램 뒤의 본문이 코드 블록에 갇힌다. 안전 검사와 파서는 그 줄을 막지 않는다.
 */
function unwrap(code: string): string | null {
  const [block] = findMermaidBlocks(code);
  const inner = (block?.code ?? code).replace(/\r\n?/g, '\n').replace(/^\n+/, '').trimEnd();
  return /^\s*(?:`{3,}|~{3,})/m.test(inner) ? null : inner;
}

function changed(diagram: Diagram): boolean {
  return diagram.problem !== null || diagram.code !== diagram.original || diagram.unclosed;
}

/**
 * 로그에 적는 이유. 파서의 오류 글은 첫 줄의 `Parse error on line N` 만 적는다. 뒤의 줄에는 다이어그램의 글이 있다.
 * 안전 검사의 사유는 한 줄이고 그대로 적는다.
 */
function brief(problem: string): string {
  return (problem.split('\n')[0] ?? '').replace(/:$/, '').slice(0, 120);
}

function report(log: (message: string) => void, diagrams: readonly Diagram[]): void {
  const of = (test: (diagram: Diagram) => boolean) => diagrams.filter(test).length;
  const counts = [
    ['참여자 이름을 바꿔 고침', of((d) => d.fixedBy === 'rename')],
    ['모델이 고침', of((d) => d.fixedBy === 'model')],
    ['닫는 울타리를 넣음', of((d) => d.fixedBy === null && d.problem === null && d.unclosed)],
    ['글자로 게시', of((d) => d.problem !== null)],
    ['확인하지 못함', of((d) => d.unknown !== null)],
  ] as const;
  const parts = counts
    .filter(([, count]) => count > 0)
    .map(([name, count]) => `${name} ${count}개`);
  log(
    `그림: 다이어그램 ${diagrams.length}개를 확인했습니다. ${parts.length === 0 ? '모두 그릴 수 있습니다' : parts.join(', ')}.`,
  );
  for (const diagram of diagrams) {
    const where = `  ${diagram.slot.where} 의 그림:`;
    if (diagram.problem !== null) {
      log(`${where} ${brief(diagram.problem)} → 고치지 못해 글자로 게시합니다.`);
    } else if (diagram.fixedBy === 'model') {
      log(`${where} ${brief(diagram.fixed ?? '')} → 모델이 고쳤습니다.`);
    } else if (diagram.fixedBy === 'rename') {
      log(`${where} 예약어인 참여자 이름을 바꿨습니다.`);
    } else if (diagram.unclosed) {
      log(`${where} 코드 블록이 닫히지 않아 닫았습니다.`);
    }
    if (diagram.unknown !== null) {
      log(`${where} 이 환경의 파서로는 확인하지 못해 그대로 둡니다 (${brief(diagram.unknown)}).`);
    }
  }
}
