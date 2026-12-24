// 목적: 학생과 반을 찾고, 이름·번호·반 입력을 다듬고, 붙여넣은 명단을 검사해 학생을 추가하거나 번호와 반을 바꿉니다.
// 사용처: lib/teacher.ts, lib/records.ts가 불러 씁니다.
// 근거: 명단 규칙이 교사 API 처리와 섞여 있던 것을 server.js를 나누면서 따로 뺐습니다(DEC-12, DEC-14).

import { NAME_MAX, CLASS_NAME_MAX, MAX_STUDENTS, MAX_CLASSES, PHONE_RE } from './config.ts';
import { DomainError, invalid, notFound, conflict } from './errors.ts';
import { getDb, persist } from './store.ts';
import type { ClassInfo, ImportPlan, Student } from './types.ts';

// 목적: id로 학생을 찾고 없으면 "없음" 업무 오류를 던집니다.
// 이유: 교사 쪽 쓰기 동작이 같은 "없는 학생" 처리를 반복하지 않게 합니다.
// 방법: id가 정수인지 확인 후 find.
export function mustFindStudent(id: unknown): Student {
  const student = Number.isInteger(id) ? getDb().students.find((s) => s.id === id) : undefined;
  if (!student) throw notFound('해당 학생을 찾을 수 없습니다.');
  return student;
}

// 목적: id로 반을 찾고 없으면 "없음" 업무 오류를 던집니다.
// 이유: 반 이름 변경과 삭제가 같은 "없는 반" 처리를 씁니다.
// 방법: id가 정수인지 확인 후 find.
export function mustFindClass(id: unknown): ClassInfo {
  const found = Number.isInteger(id) ? getDb().classes.find((c) => c.id === id) : undefined;
  if (!found) throw notFound('해당 반을 찾을 수 없습니다.');
  return found;
}

// 목적: 이름 입력값을 저장 가능한 형태로 다듬습니다. 학생 이름과 반 이름에 같이 씁니다.
// 이유: 빈 이름, 너무 긴 이름, 제어 문자가 TV 칸과 표를 망가뜨리지 않게 합니다.
// 방법: 문자열이 아니면 "잘못된 입력", 제어 문자 제거 후 trim, 비었거나 max자 초과면 "잘못된 입력".
export function cleanName(value: unknown, max = NAME_MAX): string {
  if (typeof value !== 'string') throw invalid('이름이 올바르지 않습니다.');
  const name = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (name.length === 0 || [...name].length > max) {
    throw invalid(`이름은 1~${max}자로 입력해 주세요.`);
  }
  return name;
}

// 목적: 휴대폰번호 입력값을 숫자만 남긴 형태로 다듬습니다. 빈 값은 "번호 없음"입니다.
// 이유: 010-1234-5678처럼 하이픈이나 공백을 넣어 입력해도 같은 번호로 봐야 합니다.
// 방법: 숫자 외 문자를 지운 뒤 9~11자리인지 확인합니다. 원래 값이 비었으면 null.
export function cleanPhone(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw invalid('휴대폰번호가 올바르지 않습니다.');
  if (value.trim() === '') return null;
  const digits = value.replace(/\D/g, '');
  if (!PHONE_RE.test(digits)) throw invalid('휴대폰번호는 숫자 9~11자리로 입력해 주세요.');
  return digits;
}

// 목적: 학생에게 넣을 반 id 목록을 확인합니다.
// 이유: 없는 반이나 같은 반이 두 번 들어가면 현황판 반 선택이 어긋납니다.
// 방법: 배열인지, 모두 있는 반의 id인지 확인하고 중복을 없앱니다.
export function cleanClassIds(value: unknown): number[] {
  if (!Array.isArray(value)) throw invalid('반 목록이 올바르지 않습니다.');
  const ids = [...new Set(value as unknown[])];
  return ids.map((id) => mustFindClass(id).id);
}

// 목적: 붙여넣은 명단 행을 검사해, 추가할 학생, 번호나 반을 바꿀 학생, 그대로 둘 학생, 시트에 없는 학생, 읽지 못한 행을 나눕니다. 저장은 하지 않습니다.
// 이유: 저장 전에 미리보기를 보여 주고(DEC-12), 적용할 때도 같은 계산을 다시 써서 미리보기와 결과가 어긋나지 않게 합니다. 다시 붙여넣으면 기존 학생의 반과 번호를 바꾸되 빈칸은 그대로 둡니다(2026-12-14 "가"안, 2026-12-16 답).
// 방법: 행은 [이름, 번호, 반] 문자열 배열입니다. 반 칸은 쉼표로만 나눕니다. `5시-7:30(화/목)`처럼 이름 안의 `/`는 구분이 아니라 이름의 일부입니다(2026-12-25 R10). 시트 안에서 겹친 이름과 형식이 틀린 행은 사유와 함께 모읍니다. 같은 이름의 재원생이 하나면 채워진 칸 중 다른 값만 바꿀 것으로 두고, 둘 이상이면 고를 수 없어 읽지 못한 행으로 둡니다. 퇴원생은 바꾸지 않습니다(2026-12-16 답). 시트에 이름이 없는 재원생은 알리기만 합니다. 학생 수와 반 수 한도를 넘으면 "상태와 맞지 않음" 업무 오류입니다.
export function planImport(rows: unknown): ImportPlan {
  const db = getDb();
  if (!Array.isArray(rows) || rows.length === 0) throw invalid('붙여넣은 명단이 없습니다.');
  if (rows.length > MAX_STUDENTS) throw invalid(`한 번에 ${MAX_STUDENTS}명까지 붙여넣을 수 있습니다.`);
  const classNameOf = new Map(db.classes.map((c) => [c.id, c.name]));
  const knownClasses = new Set(db.classes.map((c) => c.name));
  const newClasses = new Set<string>();
  const seen = new Set<string>();
  const plan: ImportPlan = { add: [], update: [], exists: [], left: [], missing: [], bad: [] };
  (rows as unknown[]).forEach((row, index) => {
    const line = index + 1;
    if (!Array.isArray(row) || !row.every((cell) => typeof cell === 'string')) {
      plan.bad.push({ line, reason: '읽을 수 없는 행입니다.' });
      return;
    }
    const cells = row as string[];
    try {
      const name = cleanName(cells[0] ?? '');
      if (seen.has(name)) {
        plan.bad.push({ line, reason: '위 줄과 이름이 같아 건너뜁니다.' });
        return;
      }
      seen.add(name);
      const sameName = db.students.filter((s) => s.name === name);
      const enrolled = sameName.filter((s) => s.leftOn === null);
      if (enrolled.length > 1) {
        plan.bad.push({ line, reason: '같은 이름의 학생이 여럿이라 바꾸지 않습니다. 이름을 서로 다르게 고친 뒤 다시 붙여넣어 주세요.' });
        return;
      }
      if (enrolled.length === 0 && sameName.length > 0) {
        plan.left.push(name);
        return;
      }
      const phone = cleanPhone(cells[1] ?? '');
      const classNames = [...new Set((cells[2] ?? '').split(',').map((n) => n.trim()).filter(Boolean))]
        .map((n) => cleanName(n, CLASS_NAME_MAX));
      const student = enrolled[0];
      if (student) {
        const current = student.classIds.map((id) => classNameOf.get(id)).sort();
        const sameClasses = classNames.length === current.length && [...classNames].sort().every((n, i) => n === current[i]);
        const change = {
          id: student.id,
          name,
          phone: phone !== null && phone !== student.phone ? phone : null,
          classNames: classNames.length > 0 && !sameClasses ? classNames : null,
        };
        if (change.phone === null && change.classNames === null) {
          plan.exists.push(name);
          return;
        }
        plan.update.push(change);
      } else {
        plan.add.push({ name, phone, classNames });
      }
      for (const n of classNames) if (!knownClasses.has(n)) newClasses.add(n);
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      plan.bad.push({ line, reason: e.message });
    }
  });
  plan.missing = db.students.filter((s) => s.leftOn === null && !seen.has(s.name)).map((s) => s.name);
  if (db.students.length + plan.add.length > MAX_STUDENTS) {
    throw conflict(`학생은 최대 ${MAX_STUDENTS}명까지 둘 수 있습니다. 지금 ${db.students.length}명입니다.`);
  }
  if (db.classes.length + newClasses.size > MAX_CLASSES) {
    throw conflict(`반은 최대 ${MAX_CLASSES}개까지 만들 수 있습니다.`);
  }
  return plan;
}

// 목적: planImport가 정한 학생을 실제로 추가하고, 기존 학생의 번호와 반을 바꿉니다.
// 이유: 미리보기를 확인한 뒤에만 명단이 바뀌어야 합니다.
// 방법: 없는 반은 이름으로 새로 만들고, 새 학생은 명단 끝에 붙이며, 바꿀 학생은 null이 아닌 칸만 바꿉니다. 바뀐 것이 있을 때만 한 번 persist합니다. 붙여넣기는 아무도 지우거나 퇴원 처리하지 않습니다.
export function applyImport(plan: ImportPlan): void {
  const db = getDb();
  const classIdsOf = (names: string[]): number[] => names.map((n) => {
    let found = db.classes.find((c) => c.name === n);
    if (!found) {
      found = { id: db.nextClassId, name: n };
      db.nextClassId += 1;
      db.classes.push(found);
    }
    return found.id;
  });
  for (const entry of plan.add) {
    db.students.push({ id: db.nextId, name: entry.name, phone: entry.phone, classIds: classIdsOf(entry.classNames), leftOn: null });
    db.nextId += 1;
  }
  for (const entry of plan.update) {
    const student = mustFindStudent(entry.id);
    if (entry.phone !== null) student.phone = entry.phone;
    if (entry.classNames !== null) student.classIds = classIdsOf(entry.classNames);
  }
  if (plan.add.length > 0 || plan.update.length > 0) persist();
}
