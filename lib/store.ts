// 목적: data.json을 읽고, 검사하고, 업그레이드하고, 원자적으로 저장하고, 매일 백업합니다.
// 사용처: server.ts가 시작할 때 openStore()를 부르고, 업무 파일은 getDb()로 데이터를 읽고 바꾼 뒤 persist()를 부릅니다.
// 근거: 학원 기록을 지키는 코드라 다른 기능과 섞이지 않게 server.js에서 따로 뺐습니다(DEC-06, DEC-11, DEC-14).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DATA_FILE, BACKUP_DIR, DATA_VERSION, BACKUP_KEEP, DATE_RE, TIME_RE, PHONE_RE, HASH_RE, BACKUP_NAME_RE } from './config.ts';
import { localDate, localTime } from './time.ts';
import type { Db, V1Db, V2Db, V3Db } from './types.ts';

let db: Db = defaultDb();
let rev = Date.now(); // 변경 때마다 +1. 재시작해도 줄어들지 않게 시각에서 시작합니다.
let writeQueue: Promise<void> = Promise.resolve();
let backupDay: string | null = null; // 오늘 백업을 이미 했는지. 재시작하면 파일 이름으로 다시 확인합니다
let saveErrorTime: string | null = null; // 마지막 저장이 실패했으면 처음 실패한 시각(HH:MM). 저장이 다시 성공하면 비웁니다
let fileMark: string | null = null; // 출석부가 마지막으로 읽거나 쓴 data.json의 크기와 수정 시각. null이면 파일이 없었습니다

// 목적: 저장된 데이터를 읽어 옵니다. 없으면 빈 명단, 예전 형식이면 새 형식으로 바꾸고, 깨졌으면 파일을 보존한 채 빈 명단으로 시작합니다.
// 이유: 첫 실행이나 파일 손상에도 서버는 떠야 하고, 손상된 기록을 조용히 덮어써서 잃으면 안 됩니다(DEC-06, DEC-11).
// 방법: JSON 파싱 후 지금 형식(버전 4) → 명부 칸만 틀린 버전 4(그 칸만 null로) → 버전 3(upgradeV3) → 버전 2(upgradeV2 뒤 upgradeV3) → 버전 1(upgradeV1) 순서로 봅니다. 모두 아니면 data.json.broken-<시각>으로 옮기고 경고합니다. 명부 칸은 원본이 아닌 바깥 파일의 연결 정보라, 그것 때문에 명단을 broken으로 옮기지 않습니다(2026-12-17 개발자 승인). change는 무엇을 바꿨는지(형식을 올림, 명부 연결만 비움)이고, openStore가 그에 맞는 안내를 찍습니다(2026-12-18 개발자 승인).
function loadDb(): { data: Db; change: 'format' | 'register' | null } {
  let raw: string;
  try {
    raw = fs.readFileSync(DATA_FILE, 'utf8');
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code !== 'ENOENT') console.warn('데이터 파일을 읽지 못해 새로 시작합니다.', err.message);
    return { data: defaultDb(), change: null };
  }
  try {
    const data: unknown = JSON.parse(raw);
    if (isValidDb(data)) return { data, change: null };
    if (isPlainObject(data) && data.version === DATA_VERSION) {
      const reset = { ...data, register: null };
      if (isValidDb(reset)) {
        console.warn('명부 연결 정보가 올바르지 않아 비웠습니다. 명단과 기록은 그대로입니다. 현황판에서 명부를 다시 첨부해 주세요.');
        return { data: reset, change: 'register' };
      }
    }
    if (isValidV3(data)) return { data: upgradeV3(data), change: 'format' };
    if (isValidV2(data)) return { data: upgradeV3(upgradeV2(data)), change: 'format' };
    if (isValidV1(data)) return { data: upgradeV1(data), change: 'format' };
    throw new Error('형식이 올바르지 않습니다');
  } catch (e) {
    const broken = `${DATA_FILE}.broken-${Date.now()}`;
    try {
      fs.renameSync(DATA_FILE, broken);
      console.warn(`데이터 파일이 손상되어 ${path.basename(broken)}로 옮기고 새로 시작합니다. (${(e as Error).message})`);
    } catch (renameError) {
      console.warn('손상된 데이터 파일을 옮기지 못했습니다.', (renameError as Error).message);
    }
    return { data: defaultDb(), change: null };
  }
}

// 목적: 처음 실행할 때 쓸 빈 데이터를 만듭니다.
// 이유: 첫 명단은 스프레드시트에서 붙여넣으니(DEC-12), 지워야 할 예시 학생을 미리 넣어 두지 않습니다.
// 방법: 새 형식의 빈 목록과 1부터 시작하는 다음 id들. 학원 이름은 빈칸이고 명부는 첨부 전(null)입니다.
function defaultDb(): Db {
  return { version: DATA_VERSION, academyName: '', classes: [], nextClassId: 1, students: [], nextId: 1, devices: [], nextDeviceId: 1, records: {}, register: null };
}

// 목적: 예전(QR 출석) 형식의 데이터인지 확인합니다.
// 이유: QR 버전에서 쓰던 data.json을 새 형식으로 옮겨야 명단이 사라지지 않습니다.
// 방법: students 배열의 각 항목 타입과 nextId, id 중복 여부를 예전 규칙 그대로 검사합니다.
function isValidV1(data: unknown): data is V1Db {
  if (!isPlainObject(data) || data.version !== undefined) return false;
  if (!Array.isArray(data.students) || !Number.isInteger(data.nextId)) return false;
  const ids = new Set<unknown>();
  for (const s of data.students as unknown[]) {
    if (!isPlainObject(s)) return false;
    if (!Number.isInteger(s.id) || ids.has(s.id)) return false;
    if (typeof s.name !== 'string' || typeof s.present !== 'boolean') return false;
    if (s.deviceHash !== null && typeof s.deviceHash !== 'string') return false;
    ids.add(s.id);
  }
  return true;
}

// 목적: 예전 형식의 데이터를 새 형식으로 바꿉니다.
// 이유: 이름과 id는 살리고, QR 출석에만 쓰던 값(present, deviceHash)은 버립니다.
// 방법: 학생마다 번호·반·퇴원 없이 옮기고, 반·기기·기록과 학원 이름은 비워 둡니다. 저장은 부른 쪽에서 한 번 합니다.
function upgradeV1(old: V1Db): Db {
  return {
    ...defaultDb(),
    students: old.students.map((s) => ({ id: s.id, name: s.name, phone: null, classIds: [], leftOn: null })),
    nextId: old.nextId,
  };
}

// 목적: 학원 이름이 없던 버전 2의 데이터인지 확인합니다.
// 이유: 학원 이름 칸을 더하면서 버전을 3으로 올렸습니다(DEC-17). 버전 2 파일과 그 백업도 그대로 열려야 합니다.
// 방법: 버전 번호가 2이고, 나머지는 지금 형식과 같은 규칙(hasValidBody)으로 검사합니다.
function isValidV2(data: unknown): data is V2Db {
  return isPlainObject(data) && data.version === 2 && hasValidBody(data);
}

// 목적: 버전 2의 데이터를 버전 3으로 바꿉니다.
// 이유: 명단·기기·기록은 그대로 두고 학원 이름 칸만 더하면 됩니다. 버전 4로는 upgradeV3이 이어서 올립니다.
// 방법: 필드를 하나씩 옮기고 학원 이름은 빈칸으로 둡니다. 저장은 부른 쪽에서 한 번 합니다.
function upgradeV2(old: V2Db): V3Db {
  return {
    version: 3,
    academyName: '',
    classes: old.classes,
    nextClassId: old.nextClassId,
    students: old.students,
    nextId: old.nextId,
    devices: old.devices,
    nextDeviceId: old.nextDeviceId,
    records: old.records,
  };
}

// 목적: 명부 칸이 없던 버전 3의 데이터인지 확인합니다.
// 이유: 학원 명부 연동으로 버전을 4로 올렸습니다(ACADEMY-REGISTER §9 결정 가). 버전 3 파일과 그 백업도 그대로 열려야 합니다.
// 방법: 버전 번호가 3이고 학원 이름이 문자열이며, 나머지는 hasValidBody로 검사합니다.
function isValidV3(data: unknown): data is V3Db {
  return isPlainObject(data) && data.version === 3 && typeof data.academyName === 'string' && hasValidBody(data);
}

// 목적: 버전 3의 데이터를 지금 형식(버전 4)으로 바꿉니다.
// 이유: 명단·기기·기록·학원 이름은 그대로 두고, 명부는 첨부 전(null)으로 둡니다.
// 방법: 필드를 하나씩 옮기고 register: null을 더합니다. 저장은 부른 쪽에서 한 번 합니다.
function upgradeV3(old: V3Db): Db {
  return {
    version: DATA_VERSION,
    academyName: old.academyName,
    classes: old.classes,
    nextClassId: old.nextClassId,
    students: old.students,
    nextId: old.nextId,
    devices: old.devices,
    nextDeviceId: old.nextDeviceId,
    records: old.records,
    register: null,
  };
}

// 목적: 읽어 온 데이터가 지금 형식(버전 4)에 맞는지 확인합니다.
// 이유: 손으로 고친 파일이 들어와도 서버가 요청 도중에 죽지 않아야 합니다.
// 방법: 버전 번호와 학원 이름이 문자열인지 보고, 반·학생·기기·기록은 hasValidBody에, 명부 칸은 isValidRegister에 맡깁니다.
function isValidDb(data: unknown): data is Db {
  return isPlainObject(data) && data.version === DATA_VERSION && typeof data.academyName === 'string' && hasValidBody(data)
    && isValidRegister(data.register);
}

// 목적: 명부 칸(register)이 맞는 모양인지 확인합니다.
// 이유: 명부 연동 코드가 읽는 값이라, 틀린 값으로 요청 도중에 죽지 않아야 합니다.
// 방법: null이거나, path가 절대 경로이고 since가 날짜이며, pending의 날짜마다 학생 항목이 null(모름)이거나 기록과 같은 규칙의 방문 목록이어야 합니다. 학생 id가 실제 학생인지는 records처럼 보지 않습니다.
function isValidRegister(value: unknown): boolean {
  if (value === null) return true;
  if (!isPlainObject(value) || typeof value.path !== 'string' || !path.isAbsolute(value.path)) return false;
  if (typeof value.since !== 'string' || !DATE_RE.test(value.since) || !isPlainObject(value.pending)) return false;
  for (const [date, day] of Object.entries(value.pending)) {
    if (!DATE_RE.test(date) || !isPlainObject(day)) return false;
    for (const visits of Object.values(day)) {
      if (visits !== null && !isValidVisits(visits)) return false;
    }
  }
  return true;
}

// 목적: 하루치 방문 목록의 모양을 검사합니다.
// 이유: 기록(records)과 명부의 기준값(register.pending)이 같은 규칙을 씁니다.
// 방법: 배열이고, 방문마다 등원이 HH:MM이며 하원은 null이거나 HH:MM이어야 합니다.
function isValidVisits(visits: unknown): boolean {
  if (!Array.isArray(visits)) return false;
  for (const v of visits as unknown[]) {
    if (!isPlainObject(v) || typeof v.in !== 'string' || !TIME_RE.test(v.in)) return false;
    if (v.out !== null && (typeof v.out !== 'string' || !TIME_RE.test(v.out))) return false;
  }
  return true;
}

// 목적: 버전 2, 3, 4가 함께 쓰는 부분(반, 학생, 기기, 기록)을 검사합니다.
// 이유: 세 버전은 학원 이름과 명부 칸만 다르니 같은 검사를 여러 번 적지 않습니다.
// 방법: 목록마다 id가 겹치지 않고 다음 id보다 작은지, 각 필드의 타입과 날짜 형식이 맞는지, 기록의 방문은 isValidVisits로 검사합니다.
function hasValidBody(data: Record<string, unknown>): boolean {
  if (!Array.isArray(data.classes) || !Array.isArray(data.students) || !Array.isArray(data.devices)) return false;
  if (!hasUniqueIds(data.classes, data.nextClassId, (c) => typeof c.name === 'string')) return false;
  const studentOk = (s: Record<string, unknown>) => typeof s.name === 'string'
    && (s.phone === null || (typeof s.phone === 'string' && PHONE_RE.test(s.phone)))
    && Array.isArray(s.classIds) && s.classIds.every(Number.isInteger)
    && (s.leftOn === null || (typeof s.leftOn === 'string' && DATE_RE.test(s.leftOn)));
  if (!hasUniqueIds(data.students, data.nextId, studentOk)) return false;
  const deviceOk = (d: Record<string, unknown>) => typeof d.label === 'string' && typeof d.tokenHash === 'string' && HASH_RE.test(d.tokenHash)
    && typeof d.pairedOn === 'string' && DATE_RE.test(d.pairedOn);
  if (!hasUniqueIds(data.devices, data.nextDeviceId, deviceOk)) return false;
  if (!isPlainObject(data.records)) return false;
  for (const [date, day] of Object.entries(data.records)) {
    if (!DATE_RE.test(date) || !isPlainObject(day)) return false;
    for (const visits of Object.values(day)) {
      if (!isValidVisits(visits)) return false;
    }
  }
  return true;
}

// 목적: 배열이 아닌 일반 객체인지 확인합니다.
// 이유: JSON의 null과 배열도 typeof가 object라 따로 걸러야 합니다.
// 방법: typeof, null, Array.isArray를 함께 봅니다.
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 목적: 목록의 각 항목이 객체이고, id가 정수로 겹치지 않으며 다음 id보다 작은지 확인합니다.
// 이유: 다음 id가 이미 쓴 id보다 작으면 새 항목이 옛 항목의 id를 다시 쓰게 됩니다.
// 방법: id를 Set에 모으며 검사하고, 항목별 나머지 검사는 check 함수에 맡깁니다.
function hasUniqueIds(list: unknown[], nextId: unknown, check: (item: Record<string, unknown>) => boolean): boolean {
  if (typeof nextId !== 'number' || !Number.isInteger(nextId)) return false;
  const ids = new Set<number>();
  for (const item of list) {
    if (!isPlainObject(item) || typeof item.id !== 'number' || !Number.isInteger(item.id) || ids.has(item.id) || item.id >= nextId) return false;
    if (!check(item)) return false;
    ids.add(item.id);
  }
  return true;
}

// 목적: 서버를 시작할 때 data.json을 한 번 읽어 메모리에 올립니다. 예전 형식이거나 명부 연결만 비웠으면 원래 파일을 백업 폴더에 따로 남기고, 바꿔서 한 번 저장합니다.
// 이유: 데이터는 시작할 때 한 번만 읽고, 실행 중에는 메모리의 데이터가 기준입니다(DEC-06). 그날 백업이 이미 있으면 매일 백업은 업그레이드 직전 파일을 남기지 못합니다(ROADMAP §3). 파일을 불러오기만 해서는 읽지 않아야 시험에서 따로 쓸 수 있습니다.
// 방법: loadDb 결과를 db에 두고 지금 파일의 표시(markOf)를 기억합니다. 형식을 올렸거나 명부 연결만 비웠으면 원래 파일을 backup/data-before-upgrade-<시각>.json으로 복사하고 무엇을 바꿨는지에 맞게 알린 뒤 persist합니다. 이 이름은 BACKUP_NAME_RE에 맞지 않아 30개 정리에서 지워지지 않습니다. 시작 전이라 동기 fs를 씁니다.
export function openStore(): void {
  const loaded = loadDb();
  db = loaded.data;
  fileMark = markOf(fs.statSync(DATA_FILE, { throwIfNoEntry: false }));
  if (loaded.change) {
    const kept = path.join(BACKUP_DIR, `data-before-upgrade-${Date.now()}.json`);
    const register = loaded.change === 'register';
    try {
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
      fs.copyFileSync(DATA_FILE, kept, fs.constants.COPYFILE_EXCL);
      console.log(register
        ? `명부 연결을 비우기 전 파일은 backup 폴더에 ${path.basename(kept)}로 남겨요.`
        : `예전 형식의 데이터 파일을 새 형식으로 바꿨어요. 원래 파일은 backup 폴더에 ${path.basename(kept)}로 남겨요.`);
    } catch (e) {
      console.warn(register
        ? '명부 연결을 비웠지만, 비우기 전 파일을 backup 폴더에 남기지 못했습니다.'
        : '예전 형식의 데이터 파일을 새 형식으로 바꿨지만, 원래 파일을 backup 폴더에 남기지 못했습니다.', (e as Error).message);
    }
    persist();
  }
}

// 목적: data.json의 크기와 수정 시각을 한 문자열로 돌려줍니다. 파일이 없으면 null입니다.
// 이유: 저장 직전에 파일이 출석부가 마지막으로 본 것과 같은지 비교해야 합니다.
// 방법: stat 결과로 "크기:수정 시각"을 만듭니다.
function markOf(stats: fs.Stats | undefined): string | null {
  return stats === undefined ? null : `${stats.size}:${stats.mtimeMs}`;
}

// 목적: data.json의 stat을 비동기로 읽습니다. 파일이 없으면 undefined입니다.
// 이유: 저장 큐는 요청 경로라 동기 fs를 쓸 수 없고, fsp.stat에는 throwIfNoEntry가 없습니다.
// 방법: ENOENT만 undefined로 바꾸고 다른 오류는 그대로 던집니다.
async function statData(): Promise<fs.Stats | undefined> {
  try {
    return await fsp.stat(DATA_FILE);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

// 목적: 출석부가 켜진 동안 밖에서 바꿔 넣은 data.json을 덮어쓰기 전에 data.json.replaced-<시각>으로 남깁니다.
// 이유: 실행 중에는 메모리의 데이터가 기준이라, 켜 둔 채 옮겨 넣은 파일은 다음 저장 때 지워지고 백업도 남지 않았습니다(ROADMAP §3).
// 방법: 지금 파일의 표시가 fileMark와 같으면 그대로 둡니다. 다르면 복사본을 만들고 콘솔에 알립니다. 복사가 실패하면 던져서 이번 저장을 멈춥니다. 바뀐 파일을 지우느니 저장 실패 안내가 뜨는 편이 낫습니다.
async function keepReplacedFile(): Promise<void> {
  if (markOf(await statData()) === fileMark) return;
  const kept = `${DATA_FILE}.replaced-${Date.now()}`;
  await fsp.copyFile(DATA_FILE, kept, fs.constants.COPYFILE_EXCL);
  console.warn(`출석부가 켜진 동안 data.json이 바뀌었습니다. 바뀐 파일은 ${path.basename(kept)}로 남기고, 화면의 명단으로 저장합니다.`);
}

// 목적: 지금 메모리에 있는 데이터를 돌려줍니다.
// 이유: 업무 파일이 같은 데이터 하나를 읽고 바꿔야 합니다.
// 방법: openStore가 올린 db를 그대로 돌려줍니다. 열기 전에는 빈 데이터입니다.
export function getDb(): Db {
  return db;
}

// 목적: 지금 변경 번호를 돌려줍니다.
// 이유: TV가 늦게 도착한 옛 응답을 버릴 때 이 번호를 비교합니다.
// 방법: persist마다 1씩 오르는 rev를 돌려줍니다.
export function getRev(): number {
  return rev;
}

// 목적: 현재 데이터를 디스크에 저장합니다. 그날 첫 저장이면 저장 전에 백업부터 합니다.
// 이유: 서버를 껐다 켜도 출석이 남아야 하고, 쓰는 도중 꺼져도 파일이 깨지면 안 됩니다. 하루가 시작될 때의 파일을 남겨 두면 그날 실수를 되돌릴 수 있습니다(DEC-11). 응답은 저장 전에 나가므로, 실패하면 교사가 현황판에서 알 수 있게 실패 시각을 남깁니다(ROADMAP §3).
// 방법: 지금 시점의 스냅샷을 만들어 순서대로 임시 파일에 쓴 뒤 rename으로 교체합니다(비동기 큐). 백업은 같은 큐 안에서 쓰기 직전에 하고, 그다음 밖에서 바뀐 data.json이 있으면 replaced로 남깁니다(keepReplacedFile). 쓴 뒤에는 파일의 표시를 기억합니다. 실패하면 처음 실패한 시각을 saveErrorTime에 두고, 다음 쓰기가 성공하면 비웁니다. 스냅샷은 db 전체라 그 성공이 앞서 못 쓴 변경까지 담습니다.
export function persist(): void {
  rev += 1;
  const snapshot = JSON.stringify(db);
  const tmp = `${DATA_FILE}.tmp`;
  const today = localDate(Date.now());
  writeQueue = writeQueue
    .then(async () => {
      if (backupDay !== today) {
        await backupDaily(today);
        backupDay = today;
      }
      await keepReplacedFile();
      await fsp.writeFile(tmp, snapshot, 'utf8');
      await fsp.rename(tmp, DATA_FILE);
      fileMark = markOf(await statData());
      saveErrorTime = null;
    })
    .catch((e: Error) => {
      saveErrorTime ??= localTime(Date.now());
      console.error('데이터를 저장하지 못했습니다.', e.message);
    });
}

// 목적: 저장이 실패한 채인지와 처음 실패한 시각을 알려 줍니다.
// 이유: 교사 화면이 "저장되지 않고 있음"을 보여 줘야 출석부를 끄기 전에 손쓸 수 있습니다.
// 방법: persist가 남긴 시각을 { time }으로 돌려주고, 실패 중이 아니면 null입니다.
export function getSaveError(): { time: string } | null {
  return saveErrorTime === null ? null : { time: saveErrorTime };
}

// 목적: 오늘 날짜로 data.json을 backup 폴더에 복사하고, 30개를 넘는 오래된 백업을 지웁니다.
// 이유: 파일 손상이나 잘못된 수정이 있어도 전날 상태로 돌아갈 수 있어야 합니다(DEC-11).
// 방법: 이미 오늘 백업이 있으면 덮어쓰지 않습니다(COPYFILE_EXCL). 원본이 아직 없으면 건너뜁니다. 실패해도 저장은 계속합니다.
async function backupDaily(today: string): Promise<void> {
  try {
    await fsp.mkdir(BACKUP_DIR, { recursive: true });
    await fsp.copyFile(DATA_FILE, path.join(BACKUP_DIR, `data-${today}.json`), fs.constants.COPYFILE_EXCL);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code !== 'ENOENT' && err.code !== 'EEXIST') {
      console.warn('백업을 만들지 못했습니다.', err.message);
      return;
    }
  }
  try {
    const names = (await fsp.readdir(BACKUP_DIR)).filter((n) => BACKUP_NAME_RE.test(n)).sort();
    for (const name of names.slice(0, Math.max(0, names.length - BACKUP_KEEP))) {
      await fsp.unlink(path.join(BACKUP_DIR, name));
    }
  } catch (e) {
    console.warn('오래된 백업을 지우지 못했습니다.', (e as Error).message);
  }
}

// 목적: 진행 중인 저장이 모두 끝날 때를 알려 줍니다.
// 이유: 종료 신호를 받았을 때 마지막 출석이 파일에 쓰인 뒤 꺼야 합니다.
// 방법: 저장 큐의 마지막 Promise를 돌려줍니다.
export function flush(): Promise<void> {
  return writeQueue;
}
