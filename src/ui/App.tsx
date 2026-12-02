import { execFile } from 'node:child_process';
import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import { Store, VISIBLE_STATES, conflicts, isVisible } from '../store.js';
import type { AgentSession, State, Tool } from '../types.js';

const TOOLS: Tool[] = ['claude', 'codex'];
const TOOL_STYLE: Record<Tool, { label: string; color: string }> = {
  claude: { label: 'Claude Code', color: '#E07A50' },
  codex: { label: 'Codex', color: '#2BB58A' },
};
const SECTION: Record<State, string> = {
  running: '실행 중',
  waiting: '입력 대기',
  done: '완료 · 확인 전',
  stale: '응답 없음',
  aborted: '중단됨',
  idle: '대기',
};
const KEYS: [string, string][] = [
  ['tab', '패널 전환'],
  ['↑↓', '선택'],
  ['enter', '완료 확인'],
  ['o', '폴더 열기'],
  ['q', '종료'],
];
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const GREEN = '#3CC48C';
const AMBER = '#E5A23A';
/** 보조 글자: 터미널 dim 속성은 배경 셰이더 위에서 너무 흐려서 명시 색을 쓴다 */
const FG2 = '#C3C8D2';
const FG3 = '#9AA0AB';
const WAIT = '#F0715F';
const STATE_COLOR: Record<State, string | undefined> = {
  running: GREEN,
  waiting: WAIT,
  done: AMBER,
  stale: FG3,
  aborted: '#E5534B',
  idle: undefined,
};
const BADGE_FG = '#14171C';
const BADGE_ICON: Partial<Record<State, string>> = { running: '●', waiting: '?', done: '✓' };

function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 45) return '방금';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

function itemHeight(s: AgentSession): number {
  switch (s.state) {
    case 'running':
    case 'waiting':
      return s.prompt || s.lastAction ? 3 : 2;
    case 'done':
      return s.summary || s.lastMessage ? 3 : 2;
    case 'stale':
      return 2;
    default:
      return 1;
  }
}

type Row = { kind: 'section'; state: State } | { kind: 'item'; s: AgentSession };

function Icon({ s, tick }: { s: AgentSession; tick: number }) {
  switch (s.state) {
    case 'running':
      return <Text color={GREEN}>{SPINNER[tick % SPINNER.length]}</Text>;
    case 'waiting':
      return <Text color={AMBER}>?</Text>;
    case 'done':
      return <Text color={AMBER}>✓</Text>;
    case 'stale':
      return <Text color={FG3}>◌</Text>;
    case 'aborted':
      return <Text color="red">✕</Text>;
    default:
      return <Text color={FG3}>○</Text>;
  }
}

function Item({ s, selected, focused, tick, now }: { s: AgentSession; selected: boolean; focused: boolean; tick: number; now: number }) {
  const color = TOOL_STYLE[s.tool].color;
  const quiet = s.state === 'idle' || s.state === 'aborted' || s.state === 'stale';
  const active = s.state === 'running' || s.state === 'waiting' || s.state === 'done';
  const stateColor = STATE_COLOR[s.state];
  const elapsed = age(now - (s.state === 'idle' || s.state === 'stale' ? s.lastActivityAt : s.stateSince));
  const when =
    s.state === 'stale' ? `${elapsed} 조용` : s.state === 'done' ? (elapsed === '방금' ? '방금 완료' : `${elapsed} 전`) : elapsed;
  const where = [s.project, s.branch ?? s.worktree].filter(Boolean).join(' › ');
  const extras = [s.surface === 'cli' ? 'cli' : '', s.subagents ? `서브에이전트 ${s.subagents}` : ''].filter(Boolean).join(' · ');
  const oneLine = itemHeight(s) === 1;
  const lines = itemHeight(s);
  return (
    <Box flexShrink={0}>
      {/* 실행 중·입력 대기·완료 항목은 왼쪽에 상태 색 막대를 세운다 */}
      <Box flexDirection="column" flexShrink={0} width={1}>
        {Array.from({ length: lines }, (_, i) => (
          <Text key={i} color={stateColor}>
            {active ? '▌' : ' '}
          </Text>
        ))}
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
        <Box flexShrink={0}>
          <Box flexShrink={0} width={3}>
            <Text color={color}>{selected && focused ? '›' : ' '}</Text>
            <Icon s={s} tick={tick} />
          </Box>
          <Box flexGrow={1} flexShrink={1} minWidth={0}>
            <Text
              wrap="truncate-end"
              bold={selected || s.state === 'running' || s.state === 'waiting'}
              color={s.state === 'done' ? AMBER : quiet && !selected ? FG2 : undefined}
            >
              {s.title}
              {oneLine ? <Text color={FG3}>{`  ${s.project}`}</Text> : null}
            </Text>
          </Box>
          <Box flexShrink={0}>
            <Text color={active ? stateColor : FG2} bold={active}>{` ${when}`}</Text>
          </Box>
        </Box>
      {!oneLine && (
        <Box paddingLeft={3}>
          <Text wrap="truncate-end" color={FG2}>
            {where}
            {extras ? ` · ${extras}` : ''}
          </Text>
        </Box>
      )}
      {/* 진행 중: “내린 명령” 진행 중 (명령을 못 찾으면 마지막 도구 동작) */}
      {(s.state === 'running' || s.state === 'waiting') && (s.prompt || s.lastAction) && (
        <Box paddingLeft={3}>
          {s.prompt ? (
            <Text wrap="truncate-end">
              “{s.prompt}”{s.promptReply ? <Text color={FG2}>{` · ${s.promptReply}`}</Text> : null}<Text color={stateColor} bold>{s.state === 'running' ? '  진행 중' : '  답변 기다리는 중'}</Text>
            </Text>
          ) : (
            <Text wrap="truncate-end" color={color}>
              ↳ {s.lastAction}
            </Text>
          )}
        </Box>
      )}
      {/* 완료: 결과 한 줄 요약 */}
      {s.state === 'done' && (s.summary || s.lastMessage) && (
        <Box paddingLeft={3}>
          <Text wrap="truncate-end">
            <Text color={AMBER}>→ </Text>
            {s.summary ?? s.lastMessage}
          </Text>
        </Box>
      )}
      </Box>
    </Box>
  );
}

/** 섹션 제목. 실행 중·입력 대기·완료는 색 배경 배지로 눈에 띄게 */
function SectionLabel({ state, count }: { state: State; count: number }) {
  const bg = STATE_COLOR[state];
  if (state === 'running' || state === 'waiting' || state === 'done') {
    return (
      <Text>
        <Text backgroundColor={bg} color={BADGE_FG} bold>
          {` ${BADGE_ICON[state]} ${SECTION[state]} ${count} `}
        </Text>
      </Text>
    );
  }
  return (
    <Text bold color={FG2}>
      {SECTION[state]} <Text color={FG3}>{count}</Text>
    </Text>
  );
}

function Pane(props: {
  tool: Tool;
  sessions: AgentSession[];
  focused: boolean;
  selectedKey?: string;
  width: number;
  height: number;
  tick: number;
  now: number;
}) {
  const { tool, sessions, focused, selectedKey, width, height, tick, now } = props;
  const style = TOOL_STYLE[tool];
  const count = (st: State) => sessions.filter((s) => s.state === st).length;

  const rows: Row[] = [];
  for (const st of VISIBLE_STATES) {
    const list = sessions.filter((s) => s.state === st);
    if (!list.length) continue;
    rows.push({ kind: 'section', state: st });
    for (const s of list) rows.push({ kind: 'item', s });
  }

  // 선택한 항목이 보이도록 위에서부터 잘라낼 줄 수를 정한다
  const budget = Math.max(1, height - 3);
  const heights = rows.map((r) => (r.kind === 'section' ? 1 : itemHeight(r.s)));
  const starts: number[] = [];
  heights.reduce((acc, h, i) => ((starts[i] = acc), acc + h), 0);
  const totalLines = heights.reduce((a, b) => a + b, 0);
  const avail = totalLines <= budget ? budget : budget - 1; // 넘치면 "더 있음" 한 줄을 남긴다
  const sel = rows.findIndex((r) => r.kind === 'item' && r.s.key === selectedKey);
  let skip = 0;
  if (sel >= 0) {
    const end = starts[sel] + heights[sel];
    if (end > avail) skip = end - avail;
  }
  const visible: Row[] = [];
  let used = 0;
  let hidden = 0;
  let full = false;
  rows.forEach((r, i) => {
    const show = starts[i] >= skip && !full && used + heights[i] <= avail;
    if (show) {
      visible.push(r);
      used += heights[i];
    } else {
      if (starts[i] >= skip) full = true;
      if (r.kind === 'item') hidden++;
    }
  });

  return (
    <Box
      flexDirection="column"
      width={width}
      height={height}
      borderStyle="round"
      borderColor={style.color}
      borderDimColor={!focused}
      paddingX={1}
      overflow="hidden"
    >
      <Box flexShrink={0}>
        <Box flexGrow={1}>
          <Text color={style.color} bold>
            ▌{style.label}
          </Text>
        </Box>
        <Text color={style.color}>
          ● {count('running') + count('waiting') + count('stale')} · ✓ {count('done')}
        </Text>
      </Box>
      {rows.length === 0 && (
        <Box marginTop={1}>
          <Text color={FG3}>진행 중이거나 완료된 작업이 없어요</Text>
        </Box>
      )}
      {visible.map((r) =>
        r.kind === 'section' ? (
          <Box key={`sec-${r.state}`} flexShrink={0}>
            <SectionLabel state={r.state} count={sessions.filter((x) => x.state === r.state).length} />
          </Box>
        ) : (
          <Item key={r.s.key} s={r.s} selected={r.s.key === selectedKey} focused={focused} tick={tick} now={now} />
        ),
      )}
      {hidden > 0 && <Text color={FG3}>{`  … ${hidden}개 더`}</Text>}
    </Box>
  );
}

export function App({ store }: { store: Store }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [sessions, setSessions] = useState<AgentSession[]>(() => store.collect().filter(isVisible));
  const [now, setNow] = useState(Date.now());
  const [tick, setTick] = useState(0);
  const [focus, setFocus] = useState<Tool>('claude');
  const [selected, setSelected] = useState<Record<Tool, string | undefined>>({ claude: undefined, codex: undefined });
  const [size, setSize] = useState({ cols: stdout.columns || 100, rows: stdout.rows || 30 });

  const refresh = () => {
    setSessions(store.collect().filter(isVisible));
    setNow(Date.now());
  };

  useEffect(() => {
    const id = setInterval(refresh, 1500);
    return () => clearInterval(id);
  }, []);

  const anyRunning = sessions.some((s) => s.state === 'running');
  useEffect(() => {
    if (!anyRunning) return;
    const id = setInterval(() => setTick((t) => t + 1), 120);
    return () => clearInterval(id);
  }, [anyRunning]);

  useEffect(() => {
    const onResize = () => setSize({ cols: stdout.columns, rows: stdout.rows });
    stdout.on('resize', onResize);
    return () => {
      stdout.off('resize', onResize);
    };
  }, [stdout]);

  const byTool = useMemo(
    () => ({
      claude: sessions.filter((s) => s.tool === 'claude'),
      codex: sessions.filter((s) => s.tool === 'codex'),
    }),
    [sessions],
  );

  // 각 패널의 표시 순서(섹션 순서와 같게)
  const ordered = (tool: Tool) => VISIBLE_STATES.flatMap((st) => byTool[tool].filter((s) => s.state === st));
  const currentKey = (tool: Tool) => {
    const list = ordered(tool);
    const k = selected[tool];
    return list.some((s) => s.key === k) ? k : list[0]?.key;
  };

  useInput((input, key) => {
    if (input === 'q' || key.escape || (key.ctrl && input === 'c')) {
      exit();
      return;
    }
    if (key.tab || key.leftArrow || key.rightArrow || input === 'h' || input === 'l') {
      setFocus((f) => (f === 'claude' ? 'codex' : 'claude'));
      return;
    }
    const list = ordered(focus);
    const idx = list.findIndex((s) => s.key === currentKey(focus));
    if (key.upArrow || input === 'k') {
      const next = list[Math.max(0, idx - 1)];
      if (next) setSelected((p) => ({ ...p, [focus]: next.key }));
    } else if (key.downArrow || input === 'j') {
      const next = list[Math.min(list.length - 1, idx + 1)];
      if (next) setSelected((p) => ({ ...p, [focus]: next.key }));
    } else if (key.return) {
      const s = list[idx];
      if (s?.state === 'done') {
        store.ack(s.key);
        refresh();
      }
    } else if (input === 'o') {
      const s = list[idx];
      if (s) execFile('open', [s.cwd], () => {});
    } else if (input === 'r') {
      refresh();
    }
  });

  const total = (st: State) => sessions.filter((s) => s.state === st).length;
  const warn = conflicts(sessions);
  const cols = size.cols;
  const side = cols >= 100;
  const paneArea = Math.max(8, size.rows - 2 - (warn.length ? 1 : 0) - 1);
  const paneWidth = side ? Math.floor((cols - 1) / 2) : cols;
  const paneHeight = side ? paneArea : Math.floor(paneArea / 2);
  const clock = new Date(now).toTimeString().slice(0, 5);

  return (
    <Box flexDirection="column" width={cols}>
      <Box paddingX={1}>
        <Box flexGrow={1}>
          <Text bold>ai-status</Text>
        </Box>
        <Text>
          {(['running', 'waiting', 'done'] as State[])
            .filter((st) => st !== 'waiting' || total(st) > 0)
            .map((st) => (
              <Text key={st} color={total(st) ? STATE_COLOR[st] : FG3} bold={total(st) > 0}>
                {`${BADGE_ICON[st]} ${st === 'done' ? '완료' : SECTION[st]} ${total(st)}   `}
              </Text>
            ))}
          <Text color={FG2}>{clock}</Text>
        </Text>
      </Box>
      <Box flexDirection={side ? 'row' : 'column'} columnGap={1}>
        {TOOLS.map((tool) => (
          <Pane
            key={tool}
            tool={tool}
            sessions={byTool[tool]}
            focused={focus === tool}
            selectedKey={currentKey(tool)}
            width={paneWidth}
            height={paneHeight}
            tick={tick}
            now={now}
          />
        ))}
      </Box>
      {warn.length > 0 && (
        <Box paddingX={1}>
          <Text color="red" wrap="truncate-end">
            ▲ {warn.join(', ')}에서 Claude Code와 Codex가 동시에 작업 중
          </Text>
        </Box>
      )}
      <Box paddingX={1}>
        <Text wrap="truncate-end" color={FG3}>
          {KEYS.map(([k, label], i) => (
            <Text key={k}>
              {i ? '   ' : ''}
              <Text bold color={FG2}>
                {k}
              </Text>{' '}
              {label}
            </Text>
          ))}
        </Text>
      </Box>
    </Box>
  );
}
