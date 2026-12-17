// 목적: 학원 명부 연동을 실행합니다. 바뀐 기록을 밀린 칸(pending)으로 표시하고, 쓸 때를 정하고, 명부를 읽어 규칙대로 고친 뒤 백업하고 바꿔 씁니다.
// 사용처: lib/records.ts가 기록이 바뀔 때 markPending과 noteChange를, 학생을 지울 때 dropPendingOf를 부릅니다. server.ts가 시작할 때 startSync, 꺼질 때 flushRegister를 부릅니다.
// 근거: 명부 연동 5단계(ACADEMY-REGISTER §9 "흐름"). 명부 규칙(lib/register.ts)과 엑셀 엔진(lib/workbook.ts)은 fs를 쓰지 않으므로, 파일 읽기와 쓰기, 타이머, 알림 상태를 여기에 모읍니다.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  BACKUP_DIR, REGISTER_BACKUP_KEEP, REGISTER_BACKUP_LAST, REGISTER_BACKUP_NAME_RE, REGISTER_FILE_MAX,
  REGISTER_IDLE_MS, REGISTER_RETRY_MS, REGISTER_TMP_SUFFIX,
} from './config.ts';
import { DomainError } from './errors.ts';
import {
  blockOf, ensureBlock, findLayout, matchBlock, placeStudent, planCell, readTimes, rosterCheck, timeRef, writeVisits,
  type RegisterLayout, type SideKind,
} from './register.ts';
import { getDb, persist } from './store.ts';
import { localDate, localTime } from './time.ts';
import type { RegisterReason, RegisterStatus, Visit } from './types.ts';
import { openWorkbook, readCell, saveWorkbook, type Workbook } from './workbook.ts';

// 쓰기 하나에서 명부에 쓰거나 맞다고 본 칸. 쓰기가 끝난 뒤 pending과 기록을 이것으로 정리합니다
interface Done {
  date: string;
  id: number;
  visits: Visit[]; // 명부 칸에 남은 방문
  basedOn: Visit[]; // 계획할 때의 data.json 방문
  adopt: boolean; // data.json도 visits로 바꿀지
}

const DAY_MS = 86_400_000;

let status: RegisterStatus = emptyStatus();
let running: Promise<void> | null = null; // 지금 도는 쓰기. 한 번에 하나만 돕니다
let again = false; // 쓰는 동안 들어온 요청. 끝나면 한 번 더 씁니다
let idleTimer: NodeJS.Timeout | null = null; // 마지막 기록 변경 뒤 REGISTER_IDLE_MS
let retryTimer: NodeJS.Timeout | null = null; // 엑셀이 잡고 있을 때 REGISTER_RETRY_MS 뒤 다시
const placements = new Map<number, { side: SideKind; grade: string }>(); // 현황판에서 고른 부와 학년. 쓰고 나면 지웁니다

// 목적: 비어 있는 알림 상태를 만듭니다.
// 이유: 처음 시작할 때와 명부를 새로 첨부할 때 이전 파일의 알림을 지웁니다.
// 방법: 실패 없음, 확인할 칸·새 학생·자리 없는 학생 없음.
function emptyStatus(): RegisterStatus {
  return { failure: null, written: null, cells: [], newStudents: [], unplaced: [] };
}

// 목적: 명부 쓰기의 지금 상태를 돌려줍니다.
// 이유: 현황판(teacherState.register)이 밀린 쓰기, 확인할 칸, 새 학생을 보여 줍니다.
// 방법: 메모리의 상태를 필드별로 복사합니다. 경로와 학생 이름(새 학생 제외)은 담지 않습니다.
export function registerStatus(): RegisterStatus {
  return {
    failure: status.failure && { ...status.failure },
    written: status.written,
    cells: status.cells.map((c) => ({ ...c })),
    newStudents: status.newStudents.map((s) => ({ ...s, links: [...s.links] })),
    unplaced: [...status.unplaced],
  };
}

// 목적: 명부를 첨부합니다. 오늘 기록이 있는 학생은 기준값을 모르는(null) 밀린 칸으로 둡니다.
// 이유: 첨부한 날부터 그 파일에 씁니다(2026-12-16 결정 4). 오늘 기록은 명부 칸이 이미 맞을 수도 있어 기준값을 모름으로 둡니다(설계 나).
// 방법: path, since(오늘), pending을 새로 두고 알림 상태와 고른 자리를 비운 뒤 persist합니다. 다른 파일로 바꿀 때도 같고, 이전 파일의 밀린 칸은 버립니다.
export function attachRegister(file: string, now: number): void {
  const db = getDb();
  const today = localDate(now);
  const day: Record<string, Visit[] | null> = {};
  for (const id of Object.keys(db.records[today] ?? {})) day[id] = null;
  db.register = { path: file, since: today, pending: Object.keys(day).length ? { [today]: day } : {} };
  status = emptyStatus();
  placements.clear();
  clearTimer('retry');
  persist();
}

// 목적: 기록이 바뀐 칸을 밀린 칸으로 표시합니다. persist는 부른 쪽에서 합니다.
// 이유: 쓸 때 명부 칸(C)을 기준값(B)과 비교해 원장이 고친 칸과 교사가 고친 시각을 가립니다(설계 나). 기준값은 명부와 마지막으로 맞았던 방문이라, 이미 밀린 칸이면 그대로 둡니다.
// 방법: 명부가 없거나 since보다 앞 날짜면 아무것도 하지 않습니다. 그 칸이 pending에 없을 때만 바뀌기 전 방문을 복사해 넣습니다.
export function markPending(date: string, id: number, before: Visit[]): void {
  const link = getDb().register;
  if (!link || date < link.since) return;
  const day = (link.pending[date] ??= {});
  if (!Object.hasOwn(day, id)) day[id] = before.map((v) => ({ in: v.in, out: v.out }));
}

// 목적: 지운 학생의 밀린 칸을 모두 뺍니다. persist는 부른 쪽에서 합니다.
// 이유: 학생 삭제는 기록도 지우므로(DEC-11) 쓸 것이 남지 않습니다.
// 방법: 날짜마다 그 학생 항목을 빼고, 빈 날짜는 pending에서 뺍니다. 고른 자리도 지웁니다.
export function dropPendingOf(id: number): void {
  placements.delete(id);
  const link = getDb().register;
  if (!link) return;
  for (const [date, day] of Object.entries(link.pending)) {
    delete day[id];
    if (Object.keys(day).length === 0) delete link.pending[date];
  }
}

// 목적: 명부에 줄이 없는 재원생의 부와 학년을 기억합니다. 다음 쓰기가 그 자리에 줄을 넣습니다.
// 이유: 현황판에서 추가한 학생과 명부에 없는 재원생은 고른 부와 학년의 순서 자리에 들어갑니다(설계 라).
// 방법: 메모리에만 둡니다. 재시작하면 그 학생은 다시 unplaced로 보입니다(설계 "메모리 상태").
export function setPlacement(id: number, side: SideKind, grade: string): void {
  placements.set(id, { side, grade });
}

// 목적: 기록이 바뀐 뒤 명부를 쓸 때를 다시 잡습니다.
// 이유: 등하원마다 쓰지 않고, 5분 동안 새 기록이 없을 때와 그날 온 학생이 모두 하원했을 때 한꺼번에 씁니다(2026-12-16 결정 1).
// 방법: 명부가 없으면 아무것도 하지 않습니다. 오늘 기록이 있는 학생이 모두 하원했으면 바로 쓰고, 아니면 REGISTER_IDLE_MS 타이머를 새로 겁니다.
export function noteChange(now: number): void {
  if (!getDb().register) return;
  clearTimer('idle');
  if (allLeft(localDate(now))) {
    void requestWrite();
    return;
  }
  idleTimer = setTimeout(() => {
    idleTimer = null;
    void requestWrite();
  }, REGISTER_IDLE_MS);
  idleTimer.unref();
}

// 목적: 그날 등원한 학생이 모두 하원했는지 봅니다.
// 이유: 모두 하원했으면 5분을 기다리지 않고 씁니다(결정 1).
// 방법: 그날 기록이 있고, 학생마다 마지막 방문의 하원 시각이 있어야 합니다.
function allLeft(date: string): boolean {
  const day = Object.values(getDb().records[date] ?? {});
  return day.length > 0 && day.every((visits) => visits.at(-1)?.out != null);
}

// 목적: 서버가 켜질 때 지난번에 쓰지 못한 칸이 있으면 씁니다.
// 이유: 엑셀이 잡고 있는 채로 꺼졌으면 다음 시작 때 씁니다(2026-12-16 결정 1).
// 방법: 밀린 칸이 있으면 requestWrite를 부릅니다.
export function startSync(): void {
  const link = getDb().register;
  if (link && Object.keys(link.pending).length) void requestWrite();
}

// 목적: 꺼지기 전에 밀린 칸을 한 번 쓰되, limitMs보다 오래 기다리지 않습니다.
// 이유: 콘솔 창을 닫으면 Windows가 약 10초 뒤 프로세스를 끝내므로, 쓰기가 늦으면 다음 시작에 맡깁니다(결정 18).
// 방법: 쓸 것이 없고 도는 쓰기도 없으면 바로 끝납니다. 아니면 requestWrite와 limitMs 타이머 중 먼저 끝나는 쪽을 기다립니다.
export async function flushRegister(limitMs: number): Promise<void> {
  clearTimer('idle');
  clearTimer('retry');
  const link = getDb().register;
  if (!running && (!link || (Object.keys(link.pending).length === 0 && placements.size === 0))) return;
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, limitMs);
  });
  try {
    await Promise.race([requestWrite(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

// 목적: 명부 쓰기를 한 번 돌립니다. 이미 돌고 있으면 끝난 뒤 한 번 더 돌게 합니다.
// 이유: 쓰기 둘이 같은 파일을 동시에 읽고 쓰면 한쪽이 다른 쪽을 덮습니다(§9 "흐름" 7).
// 방법: running이 있으면 again을 켜고 그 Promise를 돌려줍니다. 없으면 again이 꺼질 때까지 writeOnce를 되풀이합니다. 예상하지 못한 오류는 콘솔에 남기고 damaged로 알립니다.
export function requestWrite(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    try {
      do {
        again = false;
        try {
          await writeOnce();
        } catch (e) {
          console.error('명부에 쓰지 못했습니다.', (e as Error).message);
          fail('damaged');
        }
      } while (again);
    } finally {
      running = null;
    }
  })();
  return running;
}

// 목적: 타이머 하나를 멈춥니다.
// 이유: 새 기록, 성공, 종료 때 걸려 있던 타이머가 쓸데없이 다시 쓰지 않게 합니다.
// 방법: 이름에 맞는 타이머를 clearTimeout하고 비웁니다.
function clearTimer(which: 'idle' | 'retry'): void {
  if (which === 'idle' && idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (which === 'retry' && retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

// 목적: 쓰기가 실패한 이유와 처음 실패한 시각을 남깁니다. 엑셀이 잡고 있으면 1분 뒤 다시 씁니다.
// 이유: 현황판이 무엇을 고치면 되는지 알려야 하고(2026-12-17 질문 2), 엑셀을 닫으면 곧 써져야 합니다(결정 16). 몇 번까지 할지는 미정(§7)이라 한도 없이 다시 씁니다.
// 방법: 처음 실패한 시각은 성공할 때까지 그대로 두고 이유만 바꿉니다. locked면 retryTimer를 겁니다. 다른 이유는 다음 기록 변경이나 시작 때 다시 씁니다.
function fail(reason: RegisterReason): void {
  status.failure = { since: status.failure?.since ?? localTime(Date.now()), reason };
  if (reason !== 'locked') return;
  clearTimer('retry');
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void requestWrite();
  }, REGISTER_RETRY_MS);
  retryTimer.unref();
}

// 목적: 두 방문 목록이 같은지 봅니다.
// 이유: 쓰는 동안 기록이 다시 바뀌었는지 알아야 합니다(§9 "흐름" 8).
// 방법: 길이와 방문마다 등원·하원 시각을 비교합니다.
function sameVisits(a: Visit[], b: Visit[]): boolean {
  return a.length === b.length && a.every((v, i) => v.in === b[i].in && v.out === b[i].out);
}

// 목적: 오류의 코드(EPERM 등)를 꺼냅니다.
// 이유: 파일 오류는 코드로 이유를 가립니다.
// 방법: NodeJS.ErrnoException의 code, 없으면 빈 글자입니다.
function codeOf(e: unknown): string {
  return (e as NodeJS.ErrnoException)?.code ?? '';
}

// 목적: 명부를 한 번 읽고, 밀린 칸을 규칙대로 고치고, 바뀐 것이 있으면 백업한 뒤 바꿔 씁니다.
// 이유: 원장의 명부에 등하원 시각을 적되, 원장이 고친 칸과 양식을 지켜야 합니다(§9 "흐름" 1~8).
// 방법: 읽기(크기 확인) → 엔진으로 열기 → 양식 찾기 → 날짜마다 블록 만들기, 고른 자리 넣기, 짝짓기, 칸 비교와 쓰기 → 새 학생과 자리 없는 학생 찾기 → 바뀐 칸이 있으면 메모리에서 저장 → 주 1회 백업과 직전 백업 → 같은 폴더의 임시 파일에 쓰고 rename → 끝나면 pending과 기록을 정리하고 persist합니다. await 사이에 명부가 다시 첨부됐으면 그만둡니다.
async function writeOnce(): Promise<void> {
  const link = getDb().register;
  if (!link || (Object.keys(link.pending).length === 0 && placements.size === 0)) return;
  const now = Date.now();
  const file = link.path;
  let read: { bytes: Buffer; mark: string };
  try {
    read = await readRegister(file);
  } catch (e) {
    console.warn(`명부 파일을 읽지 못했습니다. (${codeOf(e) || (e as Error).message})`);
    fail('missing');
    return;
  }
  if (getDb().register !== link) return;
  let book: Workbook;
  let found: Awaited<ReturnType<typeof findLayout>>;
  try {
    book = await openWorkbook(read.bytes);
    found = await findLayout(book);
  } catch (e) {
    if (!(e instanceof DomainError)) throw e;
    console.warn('명부 파일을 엑셀 파일로 열 수 없습니다.', e.message);
    fail('damaged');
    return;
  }
  if (getDb().register !== link) return;
  if (!found.ok) {
    console.warn('명부 양식을 알아보지 못해 쓰지 않습니다.', found.message);
    fail(found.problem === 'layout' ? 'layout' : 'unsupported');
    return;
  }
  const planned = planWrite(book, found.layout, link.pending, now);
  if (planned === null) return; // 양식 문제로 그만둠. planWrite가 fail을 불렀습니다
  if (found.layout.sheet.dirty) {
    let out: Buffer;
    try {
      out = await saveWorkbook(book);
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      console.warn('명부를 저장할 모양으로 만들지 못했습니다.', e.message);
      fail('unsupported');
      return;
    }
    if (getDb().register !== link) return;
    await backupRegister(read.bytes, localDate(now));
    if (getDb().register !== link) return;
    const reason = await replaceRegister(file, out, read.mark);
    if (reason === 'changed') {
      again = true; // 원장이 그사이 저장했습니다. 다시 읽어 씁니다
      return;
    }
    if (reason !== null) {
      fail(reason);
      return;
    }
    if (getDb().register !== link) return;
  }
  commit(link.pending, planned);
}

// 목적: 명부 파일을 읽고, 읽을 때의 크기와 수정 시각을 함께 돌려줍니다.
// 이유: REGISTER_FILE_MAX보다 큰 바깥 파일은 메모리에 올리지 않고, 쓰기 직전에 그사이 원장이 저장했는지 비교해야 합니다.
// 방법: stat으로 크기를 보고 넘으면 던집니다. 읽은 뒤 다시 stat해 표시를 만듭니다.
async function readRegister(file: string): Promise<{ bytes: Buffer; mark: string }> {
  const before = await fsp.stat(file);
  if (!before.isFile() || before.size > REGISTER_FILE_MAX) throw new Error('파일이 아니거나 너무 큽니다');
  const bytes = await fsp.readFile(file);
  return { bytes, mark: await markOf(file) };
}

// 목적: 파일의 크기와 수정 시각을 한 글자로 만듭니다.
// 이유: 읽은 뒤 원장이 엑셀에서 저장했으면 그 저장을 덮어쓰지 않아야 합니다.
// 방법: "크기:수정 시각(ms)"입니다.
async function markOf(file: string): Promise<string> {
  const stats = await fsp.stat(file);
  return `${stats.size}:${stats.mtimeMs}`;
}

// 목적: 밀린 칸마다 할 일을 정하고, 명부 통합 문서(메모리)를 고칩니다. await가 없어 기록을 읽는 동안 바뀌지 않습니다.
// 이유: 날짜 블록 만들기, 고른 자리 넣기, 칸 비교를 한자리에서 해야 쓰는 동안 기록이 바뀐 칸을 가려낼 수 있습니다(Never Do 2).
// 방법: 날짜 순서로 ensureBlock 뒤 고른 자리(placements)를 넣고 matchBlock으로 짝짓습니다. 짝이 있으면 readTimes와 planCell로 keep·write·check를 정하고 write면 writeVisits합니다. 줄이 없는 재원생은 unplaced, 줄 문제(이름 중복, 학년 표시)는 cells의 name, 퇴원생이나 지운 학생은 밀린 칸을 버립니다. 블록을 만들 수 없으면 layout으로 알리고 null입니다. 마지막에 가장 최근 블록으로 새 학생과 unplaced를 다시 셉니다.
function planWrite(book: Workbook, start: RegisterLayout, pending: Record<string, Record<string, Visit[] | null>>, now: number): { done: Done[]; drop: { date: string; id: number }[]; cells: RegisterStatus['cells']; placed: number[] } | null {
  const db = getDb();
  const students = db.students;
  const byId = new Map(students.map((s) => [s.id, s]));
  let layout = start;
  const done: Done[] = [];
  const drop: { date: string; id: number }[] = [];
  const cells: RegisterStatus['cells'] = [];
  const placed = new Set<number>();
  const place = (date: string) => {
    for (const [id, p] of placements) {
      const student = byId.get(id);
      if (!student || student.leftOn !== null) continue;
      try {
        const before = layout;
        layout = placeStudent(book, layout, date, student, p.side, p.grade);
        if (layout !== before) placed.add(id);
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        console.warn('명부에 학생 줄을 넣지 못했습니다.', e.message);
      }
    }
  };
  for (const date of Object.keys(pending).sort()) {
    try {
      layout = ensureBlock(book, layout, date);
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      console.warn('명부에 날짜 블록을 만들지 못했습니다.', e.message);
      fail('layout');
      return null;
    }
    place(date);
    const block = blockOf(layout, date);
    if (!block) throw new Error('만든 날짜 블록을 찾을 수 없습니다.');
    const match = matchBlock(book, layout.sheet, block, students);
    for (const [key, baseline] of Object.entries(pending[date])) {
      const id = Number(key);
      const student = byId.get(id);
      const row = match.rows.get(id);
      if (!student || (!row && student.leftOn !== null)) {
        drop.push({ date, id });
        continue;
      }
      if (!row) {
        if (!match.missing.includes(id)) cells.push({ date, id, reason: 'name' });
        continue;
      }
      const ref = timeRef(block, row);
      const current = db.records[date]?.[id] ?? [];
      const plan = planCell(baseline, readTimes(readCell(book, layout.sheet, ref).value, date, now), current);
      if (plan.action === 'check') {
        cells.push({ date, id, reason: plan.reason });
        continue;
      }
      const basedOn = current.map((v) => ({ in: v.in, out: v.out }));
      if (plan.action === 'keep') {
        done.push({ date, id, visits: basedOn, basedOn, adopt: false });
        continue;
      }
      const written = plan.visits.map((v) => ({ in: v.in, out: v.out })); // planCell은 기록 배열을 그대로 돌려줄 수 있어, 쓰는 동안 바뀌어도 쓴 값이 남게 복사합니다
      writeVisits(book, layout.sheet, ref, written);
      done.push({ date, id, visits: written, basedOn, adopt: plan.adopt });
    }
  }
  if (placements.size) {
    const latest = [...layout.blocks].sort((a, b) => (a.date < b.date ? 1 : -1))[0];
    if (latest) place(latest.date);
  }
  const check = rosterCheck(book, layout, students);
  status.newStudents = check.newStudents.map((s) => ({ key: `${s.side}:${s.name}`, side: s.side, grade: s.grade, name: s.name, links: s.links }));
  status.unplaced = check.unplaced;
  return { done, drop, cells, placed: [...placed] };
}

// 목적: 쓰기를 마친 뒤 data.json의 기록과 pending을 정리하고 알림 상태를 바꿉니다.
// 이유: 쓴 칸은 pending에서 빼되, 쓰는 동안(await 사이) 다시 바뀐 칸은 방금 쓴 값을 기준값으로 남깁니다(§9 "흐름" 8). 원장이 고친 칸은 data.json에도 가져옵니다(설계 나).
// 방법: adopt면 기록이 계획 때와 같을 때만 기록을 바꿉니다. 그다음 기록이 명부 칸과 같으면 pending에서 빼고, 다르면 기준값을 명부 칸으로 둡니다. 퇴원생·지운 학생의 칸은 뺍니다. 바뀐 것이 있으면 persist합니다. 실패 중이었으면 성공 시각을 남깁니다.
function commit(pending: Record<string, Record<string, Visit[] | null>>, planned: { done: Done[]; drop: { date: string; id: number }[]; cells: RegisterStatus['cells']; placed: number[] }): void {
  const db = getDb();
  let changed = false;
  for (const d of planned.done) {
    const day = pending[d.date];
    if (!day || !Object.hasOwn(day, d.id)) continue; // 그사이 학생을 지웠습니다
    const records = db.records[d.date];
    const current = records?.[d.id] ?? [];
    if (d.adopt && sameVisits(current, d.basedOn) && !sameVisits(current, d.visits)) {
      if (d.visits.length) {
        db.records[d.date] = { ...records, [d.id]: d.visits.map((v) => ({ in: v.in, out: v.out })) };
      } else if (records) {
        delete records[d.id];
        if (Object.keys(records).length === 0) delete db.records[d.date];
      }
    }
    const after = db.records[d.date]?.[d.id] ?? [];
    if (sameVisits(after, d.visits)) delete day[d.id];
    else day[d.id] = d.visits.map((v) => ({ in: v.in, out: v.out }));
    changed = true;
  }
  for (const { date, id } of planned.drop) {
    const day = pending[date];
    if (!day || !Object.hasOwn(day, id)) continue;
    delete day[id];
    changed = true;
  }
  for (const [date, day] of Object.entries(pending)) {
    if (Object.keys(day).length === 0) delete pending[date];
  }
  for (const id of planned.placed) placements.delete(id);
  status.cells = planned.cells;
  if (status.failure) status.written = localTime(Date.now());
  status.failure = null;
  clearTimer('retry');
  if (changed) persist();
}

// 목적: 명부를 바꾸기 전에 읽은 그대로를 백업합니다. 주 1회 날짜 이름으로, 매번 직전 파일로 남깁니다.
// 이유: 쓰기가 명부를 망가뜨려도 직전으로 되돌리고, 오래 몰랐던 손상은 지난주로 되돌립니다(2026-12-16 결정 2, 결정 19).
// 방법: backup 폴더에 명부-직전.xlsx를 덮어쓰고, 이번 주(월요일부터) 날짜 백업이 없으면 명부-<오늘>.xlsx를 만든 뒤 REGISTER_BACKUP_KEEP개를 넘는 오래된 것을 지웁니다. 백업이 실패해도 명부 쓰기는 계속하고 콘솔에만 남깁니다(data.json의 backupDaily와 같은 방침).
async function backupRegister(bytes: Buffer, today: string): Promise<void> {
  try {
    await fsp.mkdir(BACKUP_DIR, { recursive: true });
    await fsp.writeFile(path.join(BACKUP_DIR, REGISTER_BACKUP_LAST), bytes);
    const names = (await fsp.readdir(BACKUP_DIR)).filter((n) => REGISTER_BACKUP_NAME_RE.test(n)).sort();
    const weekStart = mondayOf(today);
    if (!names.some((n) => n.slice(3, 13) >= weekStart && n.slice(3, 13) <= today)) {
      const name = `명부-${today}.xlsx`;
      await fsp.writeFile(path.join(BACKUP_DIR, name), bytes, { flag: 'wx' });
      names.push(name);
      names.sort();
    }
    for (const name of names.slice(0, Math.max(0, names.length - REGISTER_BACKUP_KEEP))) {
      await fsp.unlink(path.join(BACKUP_DIR, name));
    }
  } catch (e) {
    console.warn('명부 백업을 만들지 못했습니다. 명부 쓰기는 계속합니다.', codeOf(e) || (e as Error).message);
  }
}

// 목적: 날짜가 든 주의 월요일을 구합니다.
// 이유: 주 1회 백업은 그 주(월~일)에 백업이 없을 때 만듭니다.
// 방법: UTC 날짜로 요일을 구해 월요일까지 날수를 뺍니다.
function mondayOf(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const time = Date.UTC(y, m - 1, d);
  const back = (new Date(time).getUTCDay() + 6) % 7;
  return new Date(time - back * DAY_MS).toISOString().slice(0, 10);
}

// 목적: 고친 명부를 같은 폴더의 임시 파일에 쓰고 원래 파일 자리로 rename합니다.
// 이유: 쓰다가 꺼져도 엑셀이 열 수 없는 반쪽 파일이 남지 않게 합니다(2026-12-17 질문 1). 엑셀이 잡고 있으면 rename이 EPERM으로 실패하는데, 읽기 전용 파일도 EPERM이라 원래 파일을 쓰기로 열어 봐서 EBUSY일 때만 locked로 봅니다.
// 방법: 임시 파일 이름은 고정이라 멈춘 쓰기가 남긴 것은 다음 쓰기가 덮습니다. rename 직전에 원래 파일의 표시가 읽을 때와 다르면 'changed'입니다. 실패하면 임시 파일을 지우고 이유를 돌려주고, 성공하면 null입니다. 콘솔에는 경로를 찍지 않습니다.
async function replaceRegister(file: string, bytes: Buffer, mark: string): Promise<RegisterReason | 'changed' | null> {
  const tmp = `${file}${REGISTER_TMP_SUFFIX}`;
  try {
    await fsp.writeFile(tmp, bytes);
    if ((await markOf(file)) !== mark) {
      await removeTmp(tmp);
      return 'changed';
    }
    await fsp.rename(tmp, file);
    return null;
  } catch (e) {
    await removeTmp(tmp);
    const code = codeOf(e);
    if (code === 'ENOENT') {
      console.warn('명부 파일이 없어 쓰지 못했습니다.');
      return 'missing';
    }
    if (code === 'EBUSY') return 'locked';
    try {
      const handle = await fsp.open(file, fs.constants.O_RDWR);
      await handle.close();
    } catch (probe) {
      if (codeOf(probe) === 'EBUSY') return 'locked';
    }
    console.warn(`명부 파일을 쓸 권한이 없거나 바꿀 수 없습니다. (${code || (e as Error).message})`);
    return 'missing';
  }
}

// 목적: 남은 임시 파일을 지웁니다.
// 이유: 실패한 쓰기가 원장의 폴더에 임시 파일을 남기지 않게 합니다.
// 방법: 없으면(ENOENT) 그대로 두고, 다른 오류는 콘솔에만 남깁니다.
async function removeTmp(tmp: string): Promise<void> {
  try {
    await fsp.unlink(tmp);
  } catch (e) {
    if (codeOf(e) !== 'ENOENT') console.warn('명부 임시 파일을 지우지 못했습니다.', codeOf(e));
  }
}
