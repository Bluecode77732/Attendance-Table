// 목적: 교사가 현황판과 기록 화면에서 하는 동작(출석 바꾸기, 학생·반·번호·퇴원, 붙여넣기, 기록 수정, 기기 관리)과 현황판 상태를 맡습니다.
// 사용처: lib/http.ts의 교사 API가 경로마다 여기 함수를 하나씩 부릅니다.
// 근거: 이 동작들이 HTTP 처리(switch) 안에 섞여 있던 것을 server.js를 나누면서 꺼냈습니다(DEC-14). http.ts는 받고 알리기만 합니다.

import path from 'node:path';
import { PORT, MAX_STUDENTS, MAX_CLASSES, MAX_VISITS_PER_DAY, CLASS_NAME_MAX, ACADEMY_NAME_MAX, PAGE_CLOSE_GRACE_MS, MAX_OPEN_PAGES, PAGE_ID_RE, DATE_RE, REGISTER_DETACH_WAIT_MS } from './config.ts';
import { conflict, invalid } from './errors.ts';
import { getDb, getRev, getSaveError, isPlainObject, persist } from './store.ts';
import { localDate } from './time.ts';
import * as roster from './roster.ts';
import * as records from './records.ts';
import * as devices from './devices.ts';
import * as network from './network.ts';
import * as sync from './sync.ts';
import * as filepick from './filepick.ts';
import { gradeRank, nameKey, visitTimes } from './register.ts';
import type { RegisterDetachResult, RegisterStatus, RegisterView, Student, TeacherState } from './types.ts';

export { planImport as previewImport } from './roster.ts';
export { monthRecords, monthXlsx, editRecords } from './records.ts';
export { startPairing as openPairing, cancelPairing as closePairing, revokeDevice, renameDevice } from './devices.ts';
export { nextAddress } from './network.ts';

// 목적: 교사 화면(TV)에 보낼 전체 상태를 만듭니다.
// 이유: TV가 2초마다 이 하나만 읽어 칸, 반 선택, 출석 기기 창을 모두 그립니다.
// 방법: 학생마다 오늘 상태를 계산해 필드를 하나씩 담습니다. 기기는 해시 없이 이름과 등록일만, 등록 코드는 열려 있을 때만 담습니다. 저장이 실패한 채이면 그 시각도 담습니다. 학원 명부 상태는 registerView가 경로 없이 만듭니다.
export function teacherState(now: number): TeacherState {
  const db = getDb();
  const { address, count } = network.currentAddress();
  return {
    rev: getRev(),
    today: localDate(now),
    academyName: db.academyName,
    students: db.students.map((s) => ({
      id: s.id,
      name: s.name,
      phone: s.phone,
      classIds: [...s.classIds],
      left: s.leftOn !== null,
      ...records.todayStatus(s, now),
    })),
    classes: db.classes.map((c) => ({ id: c.id, name: c.name })),
    devices: db.devices.map((d) => ({ id: d.id, label: d.label, pairedOn: d.pairedOn })),
    pairing: devices.pairingView(now),
    kioskUrl: address ? `http://${address}:${PORT}/k` : null,
    address,
    addressCount: count,
    saveError: getSaveError(),
    register: registerView(),
  };
}

// 목적: 현황판에 보낼 학원 명부 상태를 만듭니다.
// 이유: 첨부한 파일, 파일 고르기, 밀린 쓰기, 켜자마자 몰아서 쓴 것, 확인할 칸, 새 학생, 줄 없는 학생을 현황판이 알립니다(ACADEMY-REGISTER §9, 2026-12-18 질문 2, 2026-12-23 요청 1). 명부의 경로는 교사 PC 화면에도 보내지 않습니다.
// 방법: 파일은 이름만 담습니다. 확인할 칸 중 읽을 수 없는 칸(unreadable)은 알리지 않으므로 빼고, 나머지는 출석부 기록과 명부 칸의 시각 목록을 함께 담습니다.
function registerView(): RegisterView {
  const db = getDb();
  const status = sync.registerStatus();
  const pick = filepick.pickState();
  return {
    file: db.register ? path.basename(db.register.path) : null,
    picking: pick.picking,
    candidates: pick.candidates,
    pending: status.failure,
    written: status.written,
    carried: status.carried,
    cells: status.cells.flatMap((c) => (c.reason === 'unreadable' ? [] : [{
      date: c.date,
      id: c.id,
      reason: c.reason,
      app: visitTimes(db.records[c.date]?.[c.id] ?? []),
      register: c.cell ? visitTimes(c.cell) : [],
    }])),
    newStudents: status.newStudents,
    unplaced: status.unplaced,
  };
}

// 목적: 전에 첨부한 명부가 든 폴더를 돌려줍니다.
// 이유: 파일 선택 창은 그 폴더에서 열고(결정 21), 끌어다 놓은 파일도 그 폴더에서 찾습니다(결정 22).
// 방법: 첨부한 명부가 없으면 null입니다.
function registerPath(): string | null {
  return getDb().register?.path ?? null;
}

// 목적: 학원 명부를 고를 파일 선택 창을 띄웁니다.
// 이유: 현황판의 "파일 고르기"입니다. 창은 서버가 띄우고, 고른 파일은 첨부 후보로 현황판에 보입니다(결정 21, 사).
// 방법: 창이 닫히기를 기다리지 않고 picking을 켠 채로 돌아갑니다. 이미 열려 있으면 새로 띄우지 않습니다. 돌려주는 Promise는 시험이 창이 닫히기를 기다릴 때만 씁니다.
export function registerPick(): Promise<void> {
  const file = registerPath();
  return filepick.pickRegister(file ? path.dirname(file) : null);
}

// 목적: 현황판에 끌어다 놓은 파일을 찾아 첨부 후보로 둡니다. 못 찾으면 파일 선택 창을 띄웁니다.
// 이유: 브라우저는 끌어다 놓은 파일의 경로를 알려 주지 않습니다(결정 22).
// 방법: findRegister로 이름, 크기, 수정 시각이 같은 파일을 찾습니다. 없으면 registerPick을 기다리지 않고 부릅니다. 찾았는지를 돌려줍니다.
export async function registerFind(name: unknown, size: unknown, mtimeMs: unknown): Promise<boolean> {
  const found = await filepick.findRegister(name, size, mtimeMs, registerPath());
  if (!found) void registerPick();
  return found;
}

// 목적: 승인한 후보 파일을 학원 명부로 첨부하고 곧바로 한 번 읽습니다.
// 이유: 첨부한 날부터 그 파일에 쓰고(결정 4), 첨부하자마자 새 학생과 줄 없는 학생을 알려야 합니다(결정 7, 8).
// 방법: 후보가 없으면(이미 첨부함) 아무것도 하지 않아 같은 요청이 두 번 와도 한 번만 첨부합니다. 첨부한 뒤 명부 쓰기를 기다리지 않고 부릅니다.
export function registerAttach(index: unknown, now: number): void {
  const file = filepick.takeCandidate(index);
  if (!file) return;
  sync.attachRegister(file, now);
  void sync.requestWrite();
}

// 목적: 첨부 후보를 버립니다.
// 이유: 현황판의 "취소"입니다.
// 방법: filepick의 후보를 비웁니다. 몇 번 와도 결과가 같습니다.
export function registerCancel(): void {
  filepick.clearCandidates();
}

// 목적: 첨부한 학원 명부를 앱에서 뗍니다. 원장의 엑셀 파일은 그대로입니다.
// 이유: 현황판의 "제거"입니다(R9 나). 떼면 아직 쓰지 못한 칸은 명부에 들어가지 않고 다시 첨부하면 그날부터 시작하므로, 먼저 한 번 쓰고 쓰지 못하면 교사에게 "그래도 떼기"를 묻습니다(2026-12-25 개발자 답).
// 방법: force는 없거나 true/false여야 합니다(없으면 false). 뗄지 정하는 일은 sync.detachRegister가 맡고, 여기서는 결과를 필드별로 새로 만들어 돌려줍니다. 명부가 없거나 이미 뗐으면 아무것도 하지 않습니다.
export async function registerDetach(force: unknown): Promise<RegisterDetachResult> {
  if (force !== undefined && typeof force !== 'boolean') throw invalid('떼는 방법이 올바르지 않습니다.');
  const result = await sync.detachRegister(force === true, REGISTER_DETACH_WAIT_MS);
  return { blocked: result.blocked, unwritten: result.unwritten, reason: result.reason };
}

// 목적: 새 학생 확인 창의 결과를 적용합니다. 명부에만 있는 학생을 새로 더하거나, 이름이 바뀐 학생으로 이어 이름을 바꿉니다.
// 이유: 명단은 명부가 이기지만, 새 학생은 원장이 확인한 뒤에만 더합니다(결정 3, 7). 고르지 않은 학생은 다음 쓰기에서 다시 묻습니다.
// 방법: 키 목록과 학생 id를 확인하고, 알림 상태에 없는 키(이미 처리함)는 건너뜁니다. 잇기는 후보에 있는 학생만 받습니다. 모든 이름을 먼저 정하고 확인한 뒤에 바꾸므로, 하나라도 틀리면 아무것도 바뀌지 않습니다. 바꾼 뒤 한 번 persist하고 알림 상태에서 뺍니다.
export function registerStudents(add: unknown, link: unknown): void {
  const db = getDb();
  if (!db.register) throw conflict('먼저 학원 명부를 첨부해 주세요.');
  if (!Array.isArray(add) || !Array.isArray(link) || add.length + link.length > MAX_STUDENTS) throw invalid('새 학생 목록이 올바르지 않습니다.');
  const links = (link as unknown[]).map((l) => {
    if (!isPlainObject(l) || typeof l.key !== 'string' || !Number.isInteger(l.id)) throw invalid('이름을 이을 학생이 올바르지 않습니다.');
    return { key: l.key, id: l.id as number };
  });
  const keys = [...(add as unknown[]), ...links.map((l) => l.key)];
  if (keys.some((k) => typeof k !== 'string') || new Set(keys).size !== keys.length) throw invalid('새 학생 목록이 올바르지 않습니다.');
  if (new Set(links.map((l) => l.id)).size !== links.length) throw invalid('한 학생에 이름 둘을 이을 수 없습니다.');

  const plans: { entry: RegisterStatus['newStudents'][number]; student: Student | null }[] = [];
  for (const key of add as string[]) {
    const entry = sync.newStudentOf(key);
    if (entry) plans.push({ entry, student: null });
  }
  for (const l of links) {
    const entry = sync.newStudentOf(l.key);
    if (!entry) continue;
    if (!entry.links.includes(l.id)) throw conflict('이름을 이을 학생이 바뀌었습니다. 새 학생 확인을 다시 열어 주세요.');
    const student = roster.mustFindStudent(l.id);
    if (student.leftOn !== null) throw conflict('퇴원한 학생입니다.');
    plans.push({ entry, student });
  }
  if (plans.length === 0) return;
  const adding = plans.filter((p) => p.student === null).length;
  if (db.students.length + adding > MAX_STUDENTS) throw conflict(`학생은 최대 ${MAX_STUDENTS}명까지 추가할 수 있습니다.`);
  const names = plans.map((p) => newStudentName(p.entry, p.student, plans.map((q) => q.entry), db.students));

  plans.forEach((p, i) => {
    if (p.student) {
      p.student.name = names[i];
      return;
    }
    db.students.push({ id: db.nextId, name: names[i], phone: null, classIds: [], leftOn: null });
    db.nextId += 1;
  });
  persist();
  sync.settleNewStudents(plans.map((p) => p.entry.key), plans.flatMap((p) => (p.student ? [p.student.id] : [])));
}

// 목적: 명부의 새 학생에게 출석부에서 쓸 이름을 정합니다.
// 이유: 초등부와 중고등부에 같은 이름이 있으면 이름 끝의 (초)/(중)으로 부를 가립니다(결정 6). 표시가 없으면 명부에 쓸 때 어느 줄인지 정할 수 없습니다.
// 방법: 명부 이름에서 부 표시를 뗀 이름이 다른 재원생(이을 학생 제외)이나 같이 더하는 다른 부의 학생과 같으면 끝에 (부)를 붙입니다. cleanName을 거쳐 길이와 글자를 확인합니다.
function newStudentName(entry: RegisterStatus['newStudents'][number], self: Student | null, entries: RegisterStatus['newStudents'], students: Student[]): string {
  const key = nameKey(entry.name).key;
  const clash = students.some((s) => s !== self && s.leftOn === null && nameKey(s.name).key === key)
    || entries.some((e) => e.key !== entry.key && nameKey(e.name).key === key);
  return roster.cleanName(clash ? `${key}(${entry.side})` : entry.name);
}

// 목적: 명부에 줄이 없는 재원생의 부와 학년을 정합니다. 다음 명부 쓰기가 그 학년 순서 자리에 줄을 넣습니다.
// 이유: 현황판에서 추가한 학생과 명부에 없는 재원생은 원장이 고른 부와 학년 자리에 들어갑니다(결정 8, 설계 라).
// 방법: 명부를 첨부했는지, 재원생인지, 부가 초나 중인지, 학년이 그 부에 맞는지(초는 초1~초6, 중은 중1~고3) 확인합니다. 학년은 초3·중1·고2 꼴로 바꿔 기억합니다(명부의 표기는 쓸 때 맞춥니다). 같은 요청이 두 번 와도 같은 자리를 기억할 뿐입니다.
export function registerPlace(id: unknown, side: unknown, grade: unknown): void {
  if (!getDb().register) throw conflict('먼저 학원 명부를 첨부해 주세요.');
  const student = roster.mustFindStudent(id);
  if (student.leftOn !== null) throw conflict('퇴원한 학생입니다.');
  if (side !== '초' && side !== '중') throw invalid('부를 골라 주세요.');
  const rank = typeof grade === 'string' ? gradeRank(grade) : null;
  if (rank === null || (side === '초') !== (rank <= 6)) throw invalid('학년을 부에 맞게 골라 주세요.');
  const label = rank <= 6 ? `초${rank}` : rank <= 9 ? `중${rank - 6}` : `고${rank - 9}`;
  sync.setPlacement(student.id, side, label);
}

// 목적: 출석부와 명부의 시각이 다른 칸(conflict)을 교사가 고른 쪽으로 맞춥니다.
// 이유: 교사와 원장이 같은 칸을 서로 다르게 고치면 앱이 정하지 않고 현황판에서 고르게 합니다(2026-12-18 질문 2).
// 방법: 알림에서 그 칸을 꺼냅니다. 없으면(이미 맞춤) 아무것도 하지 않습니다. "명부 시각으로"면 그 시각으로 기록을 고치고(editRecords), "출석부 시각으로"면 밀린 칸의 기준값을 명부 칸으로 바꿔 persist합니다. 어느 쪽이든 바로 명부 쓰기를 불러 결과를 맞춥니다.
export function registerResolve(date: unknown, id: unknown, keep: unknown): void {
  if (typeof date !== 'string' || !DATE_RE.test(date)) throw invalid('날짜가 올바르지 않습니다.');
  const student = roster.mustFindStudent(id);
  if (keep !== 'app' && keep !== 'register') throw invalid('어느 시각으로 맞출지 골라 주세요.');
  const cell = sync.takeConflict(date, student.id);
  if (!cell) return;
  try {
    if (keep === 'register') {
      records.editRecords(date, student.id, cell);
    } else {
      sync.rebaseCell(date, student.id, cell);
      persist();
    }
  } finally {
    void sync.requestWrite();
  }
}

// 목적: 현황판 칸을 눌렀을 때 학생의 오늘 기록을 한 단계 앞으로 보냅니다.
// 이유: 교사가 출석 기기 없이 직접 바꿀 수 있어야 하고, 앞으로만 가서 잘못 눌러도 시각이 지워지지 않습니다.
// 방법: 퇴원한 학생이면 "상태와 맞지 않음", 하루 방문 한도를 넘으면 같은 오류입니다. 출석 기기의 반복 구간(REPEAT_WINDOW_MIN)은 보지 않습니다.
export function toggle(id: unknown, now: number): void {
  const student = roster.mustFindStudent(id);
  if (student.leftOn !== null) throw conflict('퇴원한 학생입니다.');
  if (records.advanceVisit(student, now, false).state === 'already') {
    throw conflict(`하루 방문은 ${MAX_VISITS_PER_DAY}번까지 기록할 수 있습니다.`);
  }
}

// 목적: 학생 이름을 바꿉니다.
// 이유: 현황판 칸에서 이름을 바로 고칩니다.
// 방법: 이름을 다듬어 넣고 persist합니다.
export function rename(id: unknown, name: unknown): void {
  const student = roster.mustFindStudent(id);
  student.name = roster.cleanName(name);
  persist();
}

// 목적: "학생 N" 이름으로 학생 한 명을 명단 끝에 추가하고 그 id를 돌려줍니다.
// 이유: 붙여넣기 뒤에 한 명씩 추가하는 경로입니다(DEC-12). 반을 고른 상태면 그 반에 넣어야 바로 보입니다.
// 방법: 학생 수 한도를 먼저 보고, 반 id가 있으면 확인해 넣은 뒤 persist합니다.
export function addStudent(classId: unknown): number {
  const db = getDb();
  if (db.students.length >= MAX_STUDENTS) throw conflict(`학생은 최대 ${MAX_STUDENTS}명까지 추가할 수 있습니다.`);
  const classIds = classId === undefined || classId === null ? [] : roster.cleanClassIds([classId]);
  const student: Student = { id: db.nextId, name: `학생 ${db.students.length + 1}`, phone: null, classIds, leftOn: null };
  db.nextId += 1;
  db.students.push(student);
  persist();
  return student.id;
}

// 목적: 학생과 그 학생의 기록을 지웁니다.
// 이유: 잘못 등록한 학생을 지우는 용도입니다(DEC-11). 학원을 그만둔 학생은 퇴원으로 처리합니다.
// 방법: 명단에서 빼고, 모든 날짜의 기록을 지운 뒤 persist합니다.
export function deleteStudent(id: unknown): void {
  const db = getDb();
  const student = roster.mustFindStudent(id);
  db.students = db.students.filter((s) => s.id !== student.id);
  records.removeRecordsOf(student.id);
  persist();
}

// 목적: 학생 번호를 바꾸고, 같은 번호의 다른 학생이 있는지 알려 줍니다.
// 이유: 형제자매가 같은 번호를 쓸 수 있어서 막지 않고 알리기만 합니다.
// 방법: 번호를 다듬어 넣고 persist한 뒤, 같은 번호의 다른 학생이 있으면 true를 돌려줍니다.
export function setPhone(id: unknown, phone: unknown): boolean {
  const student = roster.mustFindStudent(id);
  student.phone = roster.cleanPhone(phone);
  persist();
  return student.phone !== null && getDb().students.some((s) => s.id !== student.id && s.phone === student.phone);
}

// 목적: 학생이 속한 반을 바꿉니다.
// 이유: 현황판의 "정보" 창에서 반을 체크하면 바로 저장됩니다.
// 방법: 반 id 목록을 확인해 넣고 persist합니다.
export function assignClasses(id: unknown, classIds: unknown): void {
  const student = roster.mustFindStudent(id);
  student.classIds = roster.cleanClassIds(classIds);
  persist();
}

// 목적: 학생을 퇴원 처리합니다.
// 이유: 현황판과 출석 기기에서는 빼되 상담용 기록은 남깁니다. 번호는 더 필요 없는 개인정보라 지웁니다(DEC-11).
// 방법: 퇴원일을 오늘로 넣고 번호를 비운 뒤 persist합니다.
export function leaveStudent(id: unknown, now: number): void {
  const student = roster.mustFindStudent(id);
  student.leftOn = localDate(now);
  student.phone = null;
  persist();
}

// 목적: 퇴원한 학생을 다시 재원으로 돌립니다.
// 이유: 다시 다니게 된 학생을 새로 등록하지 않고 예전 기록을 이어 쓰게 합니다.
// 방법: 퇴원일을 비우고 persist합니다. 번호는 교사가 다시 넣습니다.
export function returnStudent(id: unknown): void {
  const student = roster.mustFindStudent(id);
  student.leftOn = null;
  persist();
}

// 목적: 새 반을 만듭니다.
// 이유: 타임(반)별로 현황판과 기록을 나눠 봅니다.
// 방법: 반 수 한도, 이름 다듬기, 이름 중복 순으로 확인하고 persist합니다.
export function addClass(name: unknown): void {
  const db = getDb();
  if (db.classes.length >= MAX_CLASSES) throw conflict(`반은 최대 ${MAX_CLASSES}개까지 만들 수 있습니다.`);
  const clean = roster.cleanName(name, CLASS_NAME_MAX);
  if (db.classes.some((c) => c.name === clean)) throw conflict('같은 이름의 반이 이미 있습니다.');
  db.classes.push({ id: db.nextClassId, name: clean });
  db.nextClassId += 1;
  persist();
}

// 목적: 반 이름을 바꿉니다.
// 이유: "3시 타임"처럼 반 이름이 바뀌어도 학생 배정은 그대로여야 합니다.
// 방법: 이름을 다듬고, 다른 반과 겹치면 "상태와 맞지 않음", 아니면 바꾸고 persist합니다.
export function renameClass(id: unknown, name: unknown): void {
  const found = roster.mustFindClass(id);
  const clean = roster.cleanName(name, CLASS_NAME_MAX);
  if (getDb().classes.some((c) => c.id !== found.id && c.name === clean)) throw conflict('같은 이름의 반이 이미 있습니다.');
  found.name = clean;
  persist();
}

// 목적: 현황판 머리줄에서 고친 학원 이름을 저장합니다. 빈칸이면 이름을 지웁니다.
// 이유: 원장이 학원 이름을 직접 넣고 바꿀 수 있어야 합니다(DEC-17).
// 방법: 제어 문자를 빼고 앞뒤 공백을 지운 뒤 ACADEMY_NAME_MAX자 이내인지 봅니다. 이름이 그대로면 저장하지 않아 같은 요청이 두 번 와도 결과가 같습니다.
export function renameAcademy(name: unknown): void {
  if (typeof name !== 'string') throw invalid('학원 이름이 올바르지 않습니다.');
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if ([...clean].length > ACADEMY_NAME_MAX) throw invalid(`학원 이름은 ${ACADEMY_NAME_MAX}자까지 입력해 주세요.`);
  const db = getDb();
  if (db.academyName === clean) return;
  db.academyName = clean;
  persist();
}

// 목적: 저장된 학원 이름을 돌려줍니다.
// 이유: 출석 기기 위쪽 띠에도 학원 이름을 보여 줍니다. 학원 이름은 숨길 정보가 아니라 등록된 기기에 보내도 됩니다.
// 방법: 메모리의 db에서 읽기만 합니다.
export function academyName(): string {
  return getDb().academyName;
}

// 목적: 반을 지우고, 모든 학생에게서 그 반을 뺍니다.
// 이유: 반이 없어져도 학생과 기록은 그대로 남아야 합니다.
// 방법: 반 목록과 학생들의 classIds에서 그 id를 빼고 persist합니다.
export function deleteClass(id: unknown): void {
  const db = getDb();
  const found = roster.mustFindClass(id);
  db.classes = db.classes.filter((c) => c.id !== found.id);
  for (const s of db.students) s.classIds = s.classIds.filter((classId) => classId !== found.id);
  persist();
}

// 목적: 붙여넣은 명단을 적용하고 결과 수를 돌려줍니다.
// 이유: 미리보기와 같은 계산을 다시 해서, 그 사이 바뀐 명단에도 맞게 추가하고 바꿉니다(DEC-12, 2026-12-14 "가"안). 현황판은 시트에 없는 학생 수로 퇴원 안내를 띄웁니다.
// 방법: planImport로 다시 계산하고 applyImport로 적용한 뒤 추가·바꿈·그대로·퇴원생·시트에 없음·읽지 못함 수를 돌려줍니다.
export function importRows(rows: unknown): { added: number; updated: number; exists: number; left: number; missing: number; bad: number } {
  const plan = roster.planImport(rows);
  roster.applyImport(plan);
  return {
    added: plan.add.length,
    updated: plan.update.length,
    exists: plan.exists.length,
    left: plan.left.length,
    missing: plan.missing.length,
    bad: plan.bad.length,
  };
}

// 열려 있는 교사 화면(현황판, 기록)은 메모리에만 둡니다. 다시 켜면 비어 있고, 화면이 열리면서 다시 알립니다.
const openPages = new Set<string>();
let closeTimer: ReturnType<typeof setTimeout> | null = null;
let onAllClosed: (() => void) | null = null;

// 목적: 교사 화면이 모두 닫혔을 때 부를 함수를 정합니다.
// 이유: 서버를 끄는 일(연결 닫기, 저장 마치기)은 server.ts가 맡고, 여기서는 언제 끌지만 정합니다(DEC-16).
// 방법: 함수 하나를 기억해 둡니다.
export function onAllPagesClosed(handler: () => void): void {
  onAllClosed = handler;
}

// 목적: 화면이 보낸 id를 확인합니다.
// 이유: 아무 값이나 모음에 넣으면 메모리를 차지하고 다른 화면과 섞입니다.
// 방법: 32자리 16진수가 아니면 "잘못된 입력"입니다.
function cleanPageId(value: unknown): string {
  if (typeof value !== 'string' || !PAGE_ID_RE.test(value)) throw invalid('화면 id가 올바르지 않습니다.');
  return value;
}

// 목적: 교사 화면 하나가 열렸다고 기록합니다.
// 이유: 새로고침은 닫힘 바로 뒤에 열림이 오므로, 그사이 예약된 종료를 취소해야 합니다.
// 방법: id를 모음에 넣고 예약된 종료를 지웁니다. 같은 id가 두 번 와도 한 번으로 셉니다. 모음은 MAX_OPEN_PAGES까지만 받습니다.
export function pageOpen(pageId: unknown): void {
  const id = cleanPageId(pageId);
  if (!openPages.has(id) && openPages.size >= MAX_OPEN_PAGES) throw conflict('열린 교사 화면이 너무 많습니다. 안 쓰는 창을 닫아 주세요.');
  openPages.add(id);
  if (closeTimer) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
}

// 목적: 교사 화면 하나가 닫혔다고 기록하고, 모두 닫혔으면 잠시 뒤 종료를 예약합니다.
// 이유: 브라우저를 닫으면 출석부와 검은 창까지 꺼져야 합니다. 새로고침으로 꺼지지 않게 PAGE_CLOSE_GRACE_MS만큼 기다립니다(DEC-16).
// 방법: 모음에서 빼고, 비었으면 타이머를 겁니다. 시간이 지나도 비어 있으면 onAllPagesClosed로 정한 함수를 부릅니다. 같은 닫힘이 두 번 와도 타이머는 하나입니다.
export function pageClose(pageId: unknown): void {
  openPages.delete(cleanPageId(pageId));
  if (openPages.size > 0 || closeTimer) return;
  closeTimer = setTimeout(() => {
    closeTimer = null;
    if (openPages.size === 0 && onAllClosed) onAllClosed();
  }, PAGE_CLOSE_GRACE_MS);
}
