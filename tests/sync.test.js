// 목적: 학원 명부 연동 실행(lib/sync.ts)과 밀린 칸 표시(lib/records.ts)를 가짜 명부로 시험합니다.
// 사용처: `node --test "tests/*.test.js"`가 실행합니다. 앞쪽은 lib를 이 프로세스에 불러 직접 부르고, 뒤쪽은 서버를 띄워 시작과 종료 때의 쓰기를 봅니다.
// 근거: 명부 연동 5단계(ACADEMY-REGISTER §9 "흐름"). 쓸 때(5분, 모두 하원, 1분 뒤 다시, 종료)는 타이머라 node:test의 가짜 타이머로 기다리지 않고 시험하고, 엑셀이 잡은 파일(EPERM, EBUSY)은 fs/promises를 바꿔 끼워 재현합니다.

'use strict';

const { describe, it, before, after, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { makeTempDir, removeDir, storedZip, fakeRegisterParts, startServer, clients } = require('./helpers');

// lib/config.ts는 불러올 때 DATA_FILE을 한 번 읽으므로, 불러오기 전에 임시 폴더를 가리킵니다.
const dir = makeTempDir();
process.env.DATA_FILE = path.join(dir, 'data.json');
const REGISTER = path.join(dir, '학원 명부.xlsx');
const BACKUP = path.join(dir, 'backup');

let store;
let records;
let sync;
let wb;
let reg;
let config;

before(async () => {
  config = await import('../lib/config.ts');
  store = await import('../lib/store.ts');
  records = await import('../lib/records.ts');
  sync = await import('../lib/sync.ts');
  wb = await import('../lib/workbook.ts');
  reg = await import('../lib/register.ts');
});

after(() => removeDir(dir));

const NAMES = ['가온', '나래', '한별(초)', '다솜', '라온', '마루', '바다', '한별(중)', '사랑', '아라'];
const at = (date, hh, mm) => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d, hh, mm).getTime();
};
const visits = (...times) => {
  const list = [];
  for (let i = 0; i < times.length; i += 2) list.push({ in: times[i], out: times[i + 1] ?? null });
  return list;
};
const D = '2026-12-15';

// 목적: 시험마다 새 명단과 새 가짜 명부로 시작하고 명부를 첨부합니다.
// 이유: 시험끼리 기록, 밀린 칸, 백업이 섞이지 않아야 합니다.
// 방법: 저장 큐를 비우고 data.json(버전 4, 명부 없음)을 새로 쓴 뒤 openStore로 다시 읽습니다. 백업 폴더와 명부를 새로 만들고, attachRegister로 since 날 아침에 첨부합니다.
async function fresh({ names = NAMES, parts = fakeRegisterParts(), since = D } = {}) {
  await sync.requestWrite();
  await store.flush();
  fs.rmSync(BACKUP, { recursive: true, force: true });
  const students = names.map((name, i) => ({ id: i + 1, name, phone: null, classIds: [], leftOn: null }));
  const db = { version: 4, academyName: '', classes: [], nextClassId: 1, students, nextId: students.length + 1, devices: [], nextDeviceId: 1, records: {}, register: null };
  fs.writeFileSync(process.env.DATA_FILE, JSON.stringify(db));
  store.openStore();
  fs.writeFileSync(REGISTER, storedZip(parts));
  sync.attachRegister(REGISTER, at(since, 9, 0));
  await store.flush();
}

const student = (id) => store.getDb().students.find((s) => s.id === id);
const pending = () => store.getDb().register.pending;

// 목적: 명부 파일에서 그 날짜 블록의 학생 시각 칸 글자를 읽습니다.
// 이유: 쓴 결과를 앱의 엔진이 아닌 칸 값으로 확인합니다.
// 방법: 파일을 열어 양식을 찾고, 블록에서 이름이 같은 줄의 시각 칸을 읽습니다. 빈칸은 ''입니다.
async function timeText(date, name, file = REGISTER) {
  const book = await wb.openWorkbook(fs.readFileSync(file));
  const found = await reg.findLayout(book);
  assert.ok(found.ok, found.message);
  const block = reg.blockOf(found.layout, date);
  assert.ok(block, `${date} 블록이 있어야 해요`);
  const row = block.sides.flatMap((s) => reg.sideRows(book, found.layout.sheet, block, s)).find((r) => r.name === name);
  assert.ok(row, `${date} 블록에 줄이 있어야 해요`);
  const value = wb.readCell(book, found.layout.sheet, reg.timeRef(block, row)).value;
  return value.kind === 'empty' ? '' : value.kind === 'text' ? value.text : value;
}

// 목적: 원장이 엑셀에서 칸을 고친 것처럼 명부 파일의 시각 칸 하나를 바꿔 저장합니다.
// 이유: 원장이 고친 칸이 이기는지(설계 나) 시험합니다.
// 방법: 엔진으로 열어 그 칸에 글자를 쓰고 저장합니다.
async function ownerTypes(date, name, text) {
  const book = await wb.openWorkbook(fs.readFileSync(REGISTER));
  const found = await reg.findLayout(book);
  const block = reg.blockOf(found.layout, date);
  const row = block.sides.flatMap((s) => reg.sideRows(book, found.layout.sheet, block, s)).find((r) => r.name === name);
  wb.setCell(book, found.layout.sheet, reg.timeRef(block, row), text);
  fs.writeFileSync(REGISTER, await wb.saveWorkbook(book));
}

const blockDates = async () => {
  const book = await wb.openWorkbook(fs.readFileSync(REGISTER));
  return (await reg.findLayout(book)).layout.blocks.map((b) => b.date);
};
const errno = (code) => Object.assign(new Error(code), { code });

describe('밀린 칸 표시', () => {
  it('등하원과 기록 고침은 바뀌기 전 방문을 기준값으로 남기고, 이미 밀린 칸은 기준값을 바꾸지 않아요', async () => {
    await fresh();
    assert.deepEqual(pending(), {});
    records.advanceVisit(student(1), at(D, 15, 0), true);
    assert.deepEqual(pending(), { [D]: { 1: [] } });
    records.advanceVisit(student(1), at(D, 17, 0), true);
    assert.deepEqual(pending()[D][1], [], '이미 밀린 칸이면 기준값은 그대로예요');
    records.advanceVisit(student(1), at(D, 17, 1), true);
    assert.deepEqual(pending()[D][1], [], '반복(already)은 아무것도 바꾸지 않아요');
    records.editRecords(D, 2, visits('15:10', '16:00'));
    assert.deepEqual(pending()[D][2], []);
    records.editRecords('2026-12-14', 3, visits('15:00'));
    assert.equal(pending()['2026-12-14'], undefined, '첨부한 날(since) 앞 날짜는 쓰지 않아요');
    records.editRecords(D, 4, []);
    assert.equal(pending()[D][4], undefined, '바뀌지 않은 고침은 표시하지 않아요');
    records.removeRecordsOf(1);
    assert.deepEqual(pending(), { [D]: { 2: [] } }, '학생을 지우면 밀린 칸도 지워요');
  });

  it('첨부한 날의 기록은 기준값을 모름(null)으로 둬요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    sync.attachRegister(REGISTER, at(D, 16, 0));
    assert.deepEqual(pending(), { [D]: { 1: null } });
    await store.flush();
    const saved = JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8'));
    assert.equal(saved.register.path, REGISTER);
    assert.equal(saved.register.since, D);
    assert.deepEqual(saved.register.pending, { [D]: { 1: null } });
  });
});

describe('명부 쓰기', () => {
  afterEach(() => mock.restoreAll());

  it('밀린 칸을 모아 그날 블록을 맨 위에 만들어 쓰고, 백업 둘을 남기고, 밀린 칸을 비워요', async () => {
    await fresh();
    const original = fs.readFileSync(REGISTER);
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(2), at(D, 15, 5), true);
    records.advanceVisit(student(7), at(D, 16, 0), true);
    records.advanceVisit(student(1), at(D, 17, 0), true);
    records.advanceVisit(student(1), at(D, 18, 0), true);
    assert.ok(original.equals(fs.readFileSync(REGISTER)), '쓸 때가 오기 전에는 명부를 건드리지 않아요');
    await sync.requestWrite();
    assert.deepEqual(await blockDates(), [D, '2026-12-14', '2026-12-11', '2026-12-10']);
    assert.equal(await timeText(D, '가온'), '15:00\n17:00\n18:00');
    assert.equal(await timeText(D, '나래'), '15:05');
    assert.equal(await timeText(D, '바다'), '16:00');
    assert.equal(await timeText(D, '다솜'), '');
    assert.equal(await timeText('2026-12-14', '가온'), '15:00\n17:10', '지난 블록은 그대로예요');
    assert.deepEqual(pending(), {});
    assert.equal(sync.registerStatus().failure, null);
    assert.ok(original.equals(fs.readFileSync(path.join(BACKUP, config.REGISTER_BACKUP_LAST))), '직전 백업은 쓰기 전 파일이에요');
    const weekly = fs.readdirSync(BACKUP).filter((n) => config.REGISTER_BACKUP_NAME_RE.test(n));
    assert.equal(weekly.length, 1);
    assert.ok(original.equals(fs.readFileSync(path.join(BACKUP, weekly[0]))));
    assert.ok(!fs.existsSync(REGISTER + config.REGISTER_TMP_SUFFIX), '임시 파일이 남지 않아요');
    await store.flush();
    assert.deepEqual(JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8')).register.pending, {});
  });

  it('같은 칸을 다시 써도 같은 값이고, 바뀐 칸이 없으면 파일을 쓰지 않아요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    await sync.requestWrite();
    const first = fs.readFileSync(REGISTER);
    const stat = fs.statSync(REGISTER);
    sync.markPending(D, 1, visits('15:00'));
    await sync.requestWrite();
    assert.equal(await timeText(D, '가온'), '15:00');
    assert.deepEqual(pending(), {});
    assert.ok(first.equals(fs.readFileSync(REGISTER)));
    assert.equal(fs.statSync(REGISTER).mtimeMs, stat.mtimeMs, '바뀐 칸이 없으면 파일을 쓰지 않아요');
    records.advanceVisit(student(1), at(D, 17, 0), true);
    await sync.requestWrite();
    assert.equal(await timeText(D, '가온'), '15:00\n17:00');
    assert.deepEqual(await blockDates(), [D, '2026-12-14', '2026-12-11', '2026-12-10'], '블록을 다시 만들지 않아요');
  });

  it('원장이 고친 칸은 data.json으로 가져오고, 그 뒤 생긴 시각을 이어 써요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(1), at(D, 17, 0), true);
    await sync.requestWrite();
    await ownerTypes(D, '가온', '3-10\n17:00');
    records.advanceVisit(student(1), at(D, 18, 0), true);
    await sync.requestWrite();
    assert.equal(await timeText(D, '가온'), '15:10\n17:00\n18:00');
    assert.deepEqual(store.getDb().records[D][1], visits('15:10', '17:00', '18:00'));
    assert.deepEqual(pending(), {});
  });

  it('첨부한 날 원장이 이미 적은 칸은 가져와요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    await sync.requestWrite();
    await ownerTypes(D, '나래', '14:55');
    records.advanceVisit(student(2), at(D, 15, 0), true);
    sync.attachRegister(REGISTER, at(D, 15, 30));
    await sync.requestWrite();
    assert.equal(await timeText(D, '나래'), '14:55');
    assert.deepEqual(store.getDb().records[D][2], visits('14:55'));
  });

  it('첨부한 날 원장이 등원만 적은 칸은 앱의 하원 시각을 이어 붙여요(2026-12-19 결함 1)', async () => {
    await fresh();
    records.advanceVisit(student(2), at(D, 15, 0), true);
    await sync.requestWrite();
    await ownerTypes(D, '가온', '15:00');
    records.advanceVisit(student(1), at(D, 15, 2), true);
    records.advanceVisit(student(1), at(D, 17, 0), true);
    sync.attachRegister(REGISTER, at(D, 17, 30));
    assert.equal(pending()[D][1], null);
    await sync.requestWrite();
    assert.equal(await timeText(D, '가온'), '15:00\n17:00');
    assert.deepEqual(store.getDb().records[D][1], visits('15:00', '17:00'), '하원 시각을 잃지 않아요');
    assert.deepEqual(pending(), {});
  });

  it('앱이 쓴 오전 시각을 다음 날 다시 읽어도 오후로 바꾸지 않아요(2026-12-19 결함 2)', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 9, 30), true);
    records.advanceVisit(student(1), at(D, 12, 0), true);
    await sync.requestWrite();
    assert.equal(await timeText(D, '가온'), '09:30\n12:00');
    records.editRecords(D, 1, visits('09:30', '12:10'));
    await sync.requestWrite();
    assert.deepEqual(sync.registerStatus().cells, []);
    assert.equal(await timeText(D, '가온'), '09:30\n12:10');
    assert.deepEqual(pending(), {});
  });

  it('지난 날짜 블록에 줄이 없는 학생의 칸은 쓰지 않고 row로 알려요(2026-12-19 결함 3)', async () => {
    await fresh({ names: [...NAMES, '여름'], since: '2026-12-14' });
    records.advanceVisit(student(11), at(D, 15, 0), true);
    sync.setPlacement(11, '초', 'G3');
    await sync.requestWrite();
    assert.equal(await timeText(D, '여름'), '15:00', '가장 최근 블록에는 줄이 생겨요');
    records.editRecords('2026-12-14', 11, visits('15:00', '17:00'));
    await sync.requestWrite();
    const status = sync.registerStatus();
    assert.deepEqual(status.cells, [{ date: '2026-12-14', id: 11, reason: 'row' }]);
    assert.deepEqual(status.unplaced, []);
    assert.deepEqual(pending()['2026-12-14'][11], [], '알린 칸은 밀린 채로 남아요');
    assert.deepEqual(store.getDb().records['2026-12-14'][11], visits('15:00', '17:00'), '기록은 그대로예요');
  });

  it('가장 최근 블록에도 줄이 없는 학생은 row가 아니라 unplaced로 알리고, 부·학년을 고르면 지난 날짜 블록에도 줄을 넣어요', async () => {
    await fresh({ names: [...NAMES, '여름'], since: '2026-12-14' });
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.editRecords('2026-12-14', 11, visits('15:00', '17:00'));
    await sync.requestWrite();
    let status = sync.registerStatus();
    assert.deepEqual(status.cells, []);
    assert.deepEqual(status.unplaced, [11]);
    sync.setPlacement(11, '초', 'G3');
    await sync.requestWrite();
    status = sync.registerStatus();
    assert.equal(await timeText('2026-12-14', '여름'), '15:00\n17:00');
    assert.deepEqual(status.cells, []);
    assert.deepEqual(status.unplaced, []);
    assert.deepEqual(pending(), {});
  });

  it('기록 화면에서 고친 시각은 명부에 써요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(1), at(D, 17, 0), true);
    await sync.requestWrite();
    records.editRecords(D, 1, visits('15:02', '17:00'));
    await sync.requestWrite();
    assert.equal(await timeText(D, '가온'), '15:02\n17:00');
    assert.deepEqual(pending(), {});
  });

  it('읽을 수 없는 칸과 둘 다 고친 칸은 쓰지 않고 알리며, 다른 학생은 써요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(1), at(D, 17, 0), true);
    records.advanceVisit(student(2), at(D, 15, 0), true);
    await sync.requestWrite();
    await ownerTypes(D, '가온', '15:10\n17:00');
    await ownerTypes(D, '나래', '늦음');
    records.editRecords(D, 1, visits('15:02', '17:00'));
    records.advanceVisit(student(2), at(D, 17, 0), true);
    records.advanceVisit(student(4), at(D, 16, 0), true);
    await sync.requestWrite();
    assert.deepEqual(sync.registerStatus().cells, [
      { date: D, id: 1, reason: 'conflict', cell: visits('15:10', '17:00') },
      { date: D, id: 2, reason: 'unreadable' },
    ], '둘 다 고친 칸은 그때 읽은 명부 칸을 함께 남겨요');
    assert.equal(await timeText(D, '가온'), '15:10\n17:00');
    assert.equal(await timeText(D, '나래'), '늦음');
    assert.equal(await timeText(D, '다솜'), '16:00');
    assert.deepEqual(Object.keys(pending()[D]).sort(), ['1', '2'], '알린 칸은 밀린 채로 남아요');
    assert.deepEqual(store.getDb().records[D][1], visits('15:02', '17:00'), '기록은 그대로예요');
  });

  it('충돌 칸은 꺼내면 알림에서 빠지고, 기준값을 명부 칸으로 바꾸면 출석부 시각을 써요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(1), at(D, 17, 0), true);
    await sync.requestWrite();
    await ownerTypes(D, '가온', '15:10\n17:00');
    records.editRecords(D, 1, visits('15:02', '17:00'));
    await sync.requestWrite();
    const cell = sync.takeConflict(D, 1);
    assert.deepEqual(cell, visits('15:10', '17:00'));
    assert.equal(sync.takeConflict(D, 1), null, '한 번 꺼낸 칸은 다시 꺼낼 수 없어요');
    assert.deepEqual(sync.registerStatus().cells, []);
    sync.rebaseCell(D, 1, cell);
    await sync.requestWrite();
    assert.equal(await timeText(D, '가온'), '15:02\n17:00');
    assert.deepEqual(pending(), {});
  });

  it('첨부하자마자 밀린 칸이 없어도 명부를 읽어 새 학생을 알리고, 명부 파일은 바꾸지 않아요', async () => {
    await fresh({ names: NAMES.filter((n) => n !== '아라') });
    const before = fs.readFileSync(REGISTER);
    await sync.requestWrite();
    assert.deepEqual(sync.registerStatus().newStudents.map((s) => s.key), ['중:아라']);
    assert.ok(fs.readFileSync(REGISTER).equals(before));
    assert.equal(fs.existsSync(BACKUP) && fs.readdirSync(BACKUP).some((n) => n.startsWith('명부')), false, '쓰지 않았으니 명부 백업도 없어요');
  });

  it('고른 학년은 그 부의 다른 줄과 같은 표기(G3)로 적어요', async () => {
    await fresh({ names: [...NAMES, '여름'] });
    records.advanceVisit(student(11), at(D, 15, 0), true);
    sync.setPlacement(11, '초', '초3');
    await sync.requestWrite();
    const book = await wb.openWorkbook(fs.readFileSync(REGISTER));
    const found = await reg.findLayout(book);
    const block = reg.blockOf(found.layout, D);
    const row = block.sides.flatMap((s) => reg.sideRows(book, found.layout.sheet, block, s)).find((r) => r.name === '여름');
    assert.equal(row.grade, 'G3');
  });

  it('지난 날짜는 날짜 순서 자리에 블록을 만들어 써요', async () => {
    await fresh({ since: '2026-12-12' });
    records.advanceVisit(student(1), at('2026-12-12', 15, 0), true);
    records.advanceVisit(student(2), at(D, 15, 0), true);
    await sync.requestWrite();
    assert.deepEqual(await blockDates(), [D, '2026-12-14', '2026-12-12', '2026-12-11', '2026-12-10']);
    assert.equal(await timeText('2026-12-12', '가온'), '15:00');
    assert.equal(await timeText(D, '나래'), '15:00');
    assert.equal(await timeText(D, '가온'), '');
  });

  it('명부에만 있는 학생과 명부에 줄이 없는 학생을 알리고, 고른 자리에 줄을 넣어요', async () => {
    await fresh({ names: [...NAMES.filter((n) => n !== '아라'), '여름'] });
    const summer = store.getDb().students.find((s) => s.name === '여름');
    records.advanceVisit(summer, at(D, 15, 0), true);
    records.advanceVisit(student(1), at(D, 15, 0), true);
    await sync.requestWrite();
    let status = sync.registerStatus();
    assert.deepEqual(status.newStudents.map((s) => [s.key, s.grade, s.links]), [['중:아라', 'H2', []]], '여름은 지난 블록에도 없어 이름 잇기 후보가 아니에요');
    assert.deepEqual(status.unplaced, [summer.id]);
    assert.ok(pending()[D][summer.id] !== undefined, '줄이 없는 학생의 칸은 밀린 채로 남아요');
    assert.deepEqual(status.cells, []);
    sync.setPlacement(summer.id, '초', 'G3');
    await sync.requestWrite();
    status = sync.registerStatus();
    assert.equal(await timeText(D, '여름'), '15:00');
    assert.deepEqual(status.unplaced, []);
    assert.deepEqual(pending(), {});
  });

  it('학원 양식(2026-12-17 실제 명부)에도 써요', async () => {
    const left = [['G1', '가온'], ['G3', '나래'], ['', '화/목반'], ['M2', '마루']];
    const right = [['M1', '바다', '새솔중'], ['H1', '아라', '푸른고']];
    const parts = fakeRegisterParts({ academy: true, blocks: [{ date: '2026-12-14', left, right, leftTimes: ['15:00\n17:10'] }] });
    await fresh({ names: ['가온', '나래', '마루', '바다', '아라'], parts });
    records.advanceVisit(student(2), at(D, 15, 0), true);
    records.advanceVisit(student(4), at(D, 16, 0), true);
    await sync.requestWrite();
    assert.equal(await timeText(D, '나래'), '15:00');
    assert.equal(await timeText(D, '바다'), '16:00');
    assert.equal(await timeText(D, '가온'), '');
    const book = await wb.openWorkbook(fs.readFileSync(REGISTER));
    const sheet = (await reg.findLayout(book)).layout.sheet;
    assert.deepEqual(wb.readCell(book, sheet, 'B1').value, { kind: 'text', text: '2026/12/15 화요일' });
    assert.deepEqual(wb.readCell(book, sheet, 'F3').value, { kind: 'text', text: 'ORT 1' }, '다른 칸 값은 본떠요');
    assert.deepEqual(pending(), {});
  });

  it('지운 학생과 줄이 없는 퇴원생의 밀린 칸은 버려요', async () => {
    await fresh({ names: [...NAMES, '여름'] });
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(11), at(D, 15, 0), true);
    student(11).leftOn = D;
    sync.markPending(D, 99, []);
    await sync.requestWrite();
    assert.deepEqual(pending(), {});
    assert.deepEqual(sync.registerStatus().unplaced, []);
  });

  it('쓰는 동안 같은 칸이 다시 바뀌면 방금 쓴 값을 기준값으로 남겨요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(2), at(D, 15, 0), true); // 남은 학생이 있어 모두 하원(바로 쓰기)이 되지 않습니다
    const rename = fsp.rename;
    mock.method(fsp, 'rename', async (from, to) => {
      if (String(to) === REGISTER) records.advanceVisit(student(1), at(D, 17, 0), true);
      return rename(from, to);
    });
    await sync.requestWrite();
    mock.restoreAll();
    assert.equal(await timeText(D, '가온'), '15:00');
    assert.deepEqual(pending()[D][1], visits('15:00'));
    await sync.requestWrite();
    assert.equal(await timeText(D, '가온'), '15:00\n17:00');
    assert.deepEqual(pending(), {});
  });

  it('읽은 뒤 원장이 저장했으면 덮어쓰지 않고 다시 읽어 써요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    const writeFile = fsp.writeFile;
    let once = true;
    mock.method(fsp, 'writeFile', async (file, ...rest) => {
      if (once && String(file).endsWith(config.REGISTER_TMP_SUFFIX)) {
        once = false;
        await ownerTypes('2026-12-14', '나래', '14:40');
      }
      return writeFile(file, ...rest);
    });
    await sync.requestWrite();
    mock.restoreAll();
    assert.equal(await timeText(D, '가온'), '15:00');
    assert.equal(await timeText('2026-12-14', '나래'), '14:40', '원장이 그사이 저장한 칸이 남아요');
    assert.deepEqual(pending(), {});
  });
});

describe('쓰지 못할 때', () => {
  afterEach(() => {
    mock.restoreAll();
    mock.timers.reset();
  });

  it('엑셀이 잡고 있으면(EPERM, EBUSY) locked로 알리고, 1분 뒤 다시 써서 성공 시각을 남겨요', async () => {
    await fresh();
    const original = fs.readFileSync(REGISTER);
    records.advanceVisit(student(1), at(D, 15, 0), true);
    mock.timers.enable({ apis: ['setTimeout'] });
    mock.method(fsp, 'rename', async () => { throw errno('EPERM'); });
    mock.method(fsp, 'open', async () => { throw errno('EBUSY'); });
    await sync.requestWrite();
    const status = sync.registerStatus();
    assert.equal(status.failure.reason, 'locked');
    assert.match(status.failure.since, /^\d{2}:\d{2}$/);
    assert.ok(original.equals(fs.readFileSync(REGISTER)), '명부는 그대로예요');
    assert.ok(!fs.existsSync(REGISTER + config.REGISTER_TMP_SUFFIX), '임시 파일을 지워요');
    assert.deepEqual(Object.keys(pending()), [D]);
    mock.restoreAll();
    mock.timers.tick(config.REGISTER_RETRY_MS - 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(original.equals(fs.readFileSync(REGISTER)), '1분이 되기 전에는 다시 쓰지 않아요');
    mock.timers.tick(1);
    await sync.requestWrite();
    assert.equal(await timeText(D, '가온'), '15:00');
    assert.equal(sync.registerStatus().failure, null);
    assert.match(sync.registerStatus().written, /^\d{2}:\d{2}$/);
    assert.deepEqual(pending(), {});
  });

  it('EPERM인데 쓰기로 열리면(권한 문제) missing이고 1분 뒤 다시 쓰지 않아요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    mock.timers.enable({ apis: ['setTimeout'] });
    mock.method(fsp, 'rename', async () => { throw errno('EPERM'); });
    await sync.requestWrite();
    assert.equal(sync.registerStatus().failure.reason, 'missing');
    mock.restoreAll();
    const before = fs.readFileSync(REGISTER);
    mock.timers.tick(config.REGISTER_RETRY_MS);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(before.equals(fs.readFileSync(REGISTER)));
  });

  it('파일이 없으면 missing, 엑셀 파일이 아니면 damaged, 양식을 모르면 layout, 수식이 있으면 unsupported예요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    fs.renameSync(REGISTER, REGISTER + '.moved');
    await sync.requestWrite();
    assert.equal(sync.registerStatus().failure.reason, 'missing');
    const since = sync.registerStatus().failure.since;
    fs.writeFileSync(REGISTER, 'not a zip');
    await sync.requestWrite();
    assert.equal(sync.registerStatus().failure.reason, 'damaged');
    assert.equal(sync.registerStatus().failure.since, since, '처음 실패한 시각은 그대로예요');
    const parts = fakeRegisterParts();
    const empty = parts.find(([name]) => name === 'xl/worksheets/sheet2.xml')[1];
    fs.writeFileSync(REGISTER, storedZip(parts.map(([name, xml]) => [name, name === 'xl/worksheets/sheet1.xml' ? empty : xml])));
    await sync.requestWrite();
    assert.equal(sync.registerStatus().failure.reason, 'layout');
    fs.writeFileSync(REGISTER, storedZip(parts.map(([name, xml]) => [name, name === 'xl/worksheets/sheet1.xml' ? xml.replace('<c r="D3" s="4" t="inlineStr"><is><t>O</t></is></c>', '<c r="D3" s="4"><f>1+1</f><v>2</v></c>') : xml])));
    await sync.requestWrite();
    assert.equal(sync.registerStatus().failure.reason, 'unsupported');
    fs.renameSync(REGISTER + '.moved', REGISTER);
    await sync.requestWrite();
    assert.equal(sync.registerStatus().failure, null);
    assert.equal(await timeText(D, '가온'), '15:00');
  });
});

// 2026-12-23 요청 1: 명부를 연 채 꺼져 쓰지 못한 칸을 다시 켜자마자 몰아서 쓰면 현황판 가운데에 큰 안내를 띄웁니다(개발자 답 (다))
describe('켜자마자 몰아서 쓴 알림', () => {
  afterEach(() => {
    mock.restoreAll();
    mock.timers.reset();
  });

  it('지난번에 밀린 칸을 켜자마자 쓰면 carried를 켜고, 명부를 다시 첨부하면 꺼요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true); // 지난 실행에서 쓰지 못하고 남은 칸
    sync.startSync();
    await sync.requestWrite();
    assert.equal(await timeText(D, '가온'), '15:00');
    assert.equal(sync.registerStatus().carried, true);
    records.advanceVisit(student(2), at(D, 15, 5), true);
    await sync.requestWrite();
    assert.equal(sync.registerStatus().carried, true, '같은 실행 동안에는 그대로예요');
    sync.attachRegister(REGISTER, at(D, 15, 10));
    assert.equal(sync.registerStatus().carried, false);
  });

  it('밀린 칸이 없거나 확인을 기다리는 칸만 남았으면 켜도 carried가 꺼져 있어요', async () => {
    await fresh();
    sync.startSync();
    await sync.requestWrite();
    assert.equal(sync.registerStatus().carried, false, '밀린 칸 없음');
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(1), at(D, 17, 0), true);
    await sync.requestWrite();
    await ownerTypes(D, '가온', '15:10\n17:00');
    records.editRecords(D, 1, visits('15:02', '17:00'));
    await sync.requestWrite();
    assert.deepEqual(Object.keys(pending()[D]), ['1'], '둘 다 고친 칸이 밀린 채로 남아요');
    sync.startSync();
    await sync.requestWrite();
    assert.equal(sync.registerStatus().carried, false, '확인을 기다리는 칸만 남음');
  });

  it('켜진 뒤 처음 쓰기가 엑셀 때문에 실패하면, 1분 뒤 써도 carried를 켜지 않아요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    mock.timers.enable({ apis: ['setTimeout'] });
    mock.method(fsp, 'rename', async () => { throw errno('EPERM'); });
    mock.method(fsp, 'open', async () => { throw errno('EBUSY'); });
    sync.startSync();
    await sync.requestWrite();
    assert.equal(sync.registerStatus().failure.reason, 'locked');
    mock.restoreAll();
    mock.timers.tick(config.REGISTER_RETRY_MS);
    await sync.requestWrite();
    assert.equal(await timeText(D, '가온'), '15:00');
    assert.match(sync.registerStatus().written, /^\d{2}:\d{2}$/, '오른쪽 아래 성공 팝업은 그대로 떠요');
    assert.equal(sync.registerStatus().carried, false);
  });

  it('켜진 뒤 처음 쓰기 전에 들어온 출석은 지난번에 밀린 칸으로 세지 않아요', async () => {
    await fresh();
    sync.startSync();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    await sync.requestWrite();
    assert.equal(await timeText(D, '가온'), '15:00');
    assert.equal(sync.registerStatus().carried, false);
  });
});

describe('쓸 때', () => {
  afterEach(() => mock.timers.reset());

  it('5분 동안 새 기록이 없으면 쓰고, 그 안에 기록이 오면 다시 5분을 기다려요', async () => {
    await fresh();
    const original = fs.readFileSync(REGISTER);
    mock.timers.enable({ apis: ['setTimeout'] });
    records.advanceVisit(student(1), at(D, 15, 0), true);
    mock.timers.tick(config.REGISTER_IDLE_MS - 1);
    records.advanceVisit(student(2), at(D, 15, 4), true);
    mock.timers.tick(config.REGISTER_IDLE_MS - 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(original.equals(fs.readFileSync(REGISTER)));
    mock.timers.tick(1);
    await sync.requestWrite();
    assert.equal(await timeText(D, '나래'), '15:04');
  });

  it('그날 온 학생이 모두 하원하면 바로 써요', async () => {
    await fresh();
    const original = fs.readFileSync(REGISTER);
    mock.timers.enable({ apis: ['setTimeout'] });
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(2), at(D, 15, 0), true);
    records.advanceVisit(student(1), at(D, 17, 0), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(original.equals(fs.readFileSync(REGISTER)), '한 명이 남아 있으면 쓰지 않아요');
    records.advanceVisit(student(2), at(D, 17, 5), true);
    for (let i = 0; i < 20_000 && Object.keys(pending()).length; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await timeText(D, '나래'), '15:00\n17:05', '타이머를 넘기지 않아도 써요');
    assert.deepEqual(pending(), {});
  });

  it('꺼질 때(flushRegister) 쓰고, 정한 시간이 지나면 기다리지 않아요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    await sync.flushRegister(5_000);
    assert.equal(await timeText(D, '가온'), '15:00');
    records.advanceVisit(student(1), at(D, 17, 0), true);
    let release;
    const readFile = fsp.readFile;
    mock.method(fsp, 'readFile', async (...args) => {
      await new Promise((resolve) => { release = resolve; });
      return readFile(...args);
    });
    const started = Date.now();
    await sync.flushRegister(200);
    assert.ok(Date.now() - started < 2_000);
    mock.restoreAll();
    release();
    await sync.requestWrite();
    assert.equal(await timeText(D, '가온'), '15:00\n17:00');
  });
});

// 2026-12-25 R9 나: 현황판의 학원 명부 "제거". 명부를 앱에서 떼고, 원장의 엑셀 파일은 건드리지 않습니다
describe('명부 떼기', () => {
  const holds = []; // 붙잡아 둔 명부 파일 호출. 시험이 중간에 실패해도 다음 시험의 fresh()가 기다리지 않게 모두 풉니다
  afterEach(async () => {
    for (const hold of holds.splice(0)) hold.release();
    mock.restoreAll();
    mock.timers.reset();
    await sync.requestWrite();
  });

  const EMPTY = { failure: null, written: null, carried: false, cells: [], newStudents: [], unplaced: [] };
  const stamp = () => {
    const s = fs.statSync(REGISTER);
    return `${s.size}:${s.mtimeMs}`;
  };
  const settle = async () => {
    for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  const lockExcel = () => {
    mock.method(fsp, 'rename', async () => { throw errno('EPERM'); });
    mock.method(fsp, 'open', async () => { throw errno('EBUSY'); });
  };
  // 명부 파일을 다루는 fs 호출을 붙잡아 둡니다. held는 붙잡힌 때, release(오류)는 그 오류로, release()는 원래대로 끝냅니다. data.json도 rename을 쓰므로 명부 경로만 붙잡습니다
  const holdRegister = (name) => {
    const original = fsp[name];
    const hold = {};
    hold.held = new Promise((resolve) => { hold.reached = resolve; });
    const gate = new Promise((resolve) => { hold.release = resolve; });
    mock.method(fsp, name, async (...args) => {
      if (args.some((a) => String(a).startsWith(REGISTER))) {
        hold.reached();
        const error = await gate;
        if (error) throw error;
      }
      return original(...args);
    });
    holds.push(hold);
    return hold;
  };
  // 기다리는 시간의 한도가 없어지면 시험이 멈추지 않고 실패하게 합니다
  const soon = (promise) => {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, 3_000, '3초 안에 돌아오지 않음'); });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
  };

  it('떼면 명부와 알림과 밀린 칸이 비고, 다시 켜도 없고, 두 번 불러도 같아요', async () => {
    await fresh();
    const original = fs.readFileSync(REGISTER);
    const mark = stamp();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(2), at(D, 15, 0), true);
    const first = await sync.detachRegister(true, 5_000);
    assert.deepEqual(first, { blocked: false, unwritten: 2, reason: null });
    assert.equal(store.getDb().register, null);
    assert.deepEqual(sync.registerStatus(), EMPTY);
    assert.deepEqual(await sync.detachRegister(true, 5_000), { blocked: false, unwritten: 0, reason: null }, '두 번째는 아무것도 하지 않아요');
    assert.deepEqual(await sync.detachRegister(false, 5_000), { blocked: false, unwritten: 0, reason: null });
    await sync.requestWrite();
    await settle();
    assert.ok(original.equals(fs.readFileSync(REGISTER)), '엑셀 파일은 그대로예요');
    assert.equal(stamp(), mark, '크기와 수정 시각도 그대로예요');
    await store.flush();
    assert.equal(JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8')).register, null);
    store.openStore();
    assert.equal(store.getDb().register, null, '다시 켜도 없어요');
    assert.deepEqual(store.getDb().students.map((s) => s.name), NAMES, '학생은 그대로예요');
    assert.deepEqual(Object.keys(store.getDb().records[D]), ['1', '2'], '기록은 그대로예요');
  });

  it('같은 떼기 요청이 겹쳐 와도 한 번만 떼요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    const [a, b] = await Promise.all([sync.detachRegister(true, 5_000), sync.detachRegister(true, 5_000)]);
    assert.deepEqual([a.blocked, a.unwritten, b.blocked, b.unwritten], [false, 1, false, 0]);
    assert.equal(store.getDb().register, null);
  });

  it('밀린 칸은 먼저 한 번 쓰고 뗘요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(2), at(D, 15, 0), true);
    const result = await sync.detachRegister(false, 5_000);
    assert.deepEqual(result, { blocked: false, unwritten: 0, reason: null });
    assert.equal(await timeText(D, '가온'), '15:00');
    assert.equal(await timeText(D, '나래'), '15:00');
    assert.equal(store.getDb().register, null);
  });

  it('쓰지 못하면 떼지 않고 칸 수와 까닭을 알리며, 1분 뒤 다시 쓰는 타이머는 그대로예요', async () => {
    await fresh();
    const original = fs.readFileSync(REGISTER);
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(2), at(D, 15, 0), true);
    mock.timers.enable({ apis: ['setTimeout'] });
    lockExcel();
    const result = await sync.detachRegister(false, 5_000);
    assert.deepEqual(result, { blocked: true, unwritten: 2, reason: 'locked' });
    assert.ok(store.getDb().register, '떼지 않았어요');
    assert.deepEqual(Object.keys(pending()[D]).sort(), ['1', '2'], '밀린 칸이 그대로예요');
    assert.equal(sync.registerStatus().failure.reason, 'locked');
    assert.ok(original.equals(fs.readFileSync(REGISTER)));
    mock.restoreAll();
    mock.timers.tick(config.REGISTER_RETRY_MS);
    for (let i = 0; i < 20_000 && Object.keys(pending()).length; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await timeText(D, '가온'), '15:00', '막힌 뒤에도 1분 뒤 다시 써요');
  });

  it('쓰지 못해 막힌 뒤 "그래도 떼기"를 보내면 떼고, 엑셀 파일과 임시 파일은 그대로예요', async () => {
    await fresh();
    const original = fs.readFileSync(REGISTER);
    const mark = stamp();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(2), at(D, 15, 0), true);
    mock.timers.enable({ apis: ['setTimeout'] });
    lockExcel();
    assert.equal((await sync.detachRegister(false, 5_000)).blocked, true);
    const forced = await sync.detachRegister(true, 5_000);
    assert.deepEqual(forced, { blocked: false, unwritten: 2, reason: 'locked' });
    assert.equal(store.getDb().register, null);
    assert.deepEqual(sync.registerStatus(), EMPTY, '실패 알림도 함께 사라져요');
    mock.restoreAll();
    mock.timers.tick(config.REGISTER_RETRY_MS);
    await settle();
    assert.ok(original.equals(fs.readFileSync(REGISTER)), '1분이 지나도 다시 쓰지 않아요');
    assert.equal(stamp(), mark);
    assert.ok(!fs.existsSync(REGISTER + config.REGISTER_TMP_SUFFIX));
  });

  it('확인을 기다리는 칸만 남아도 막고, 그 칸 수를 알려요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(1), at(D, 17, 0), true);
    await sync.requestWrite();
    await ownerTypes(D, '가온', '15:10\n17:00');
    records.editRecords(D, 1, visits('15:02', '17:00'));
    const result = await sync.detachRegister(false, 5_000);
    assert.deepEqual(result, { blocked: true, unwritten: 1, reason: null });
    assert.ok(store.getDb().register);
    assert.deepEqual(sync.registerStatus().cells.map((c) => c.reason), ['conflict'], '알림도 그대로예요');
  });

  it('쓰기가 도는 중에 떼도 그 쓰기가 끝난 뒤에 떼고, 뗀 뒤에는 파일이 더 바뀌지 않아요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(2), at(D, 15, 0), true);
    let detaching = null;
    let atDetach = null;
    const writeFile = fsp.writeFile;
    mock.method(fsp, 'writeFile', async (file, ...rest) => {
      if (detaching === null && String(file).endsWith(config.REGISTER_TMP_SUFFIX)) {
        detaching = sync.detachRegister(true, 5_000).then((r) => {
          atDetach = stamp();
          return r;
        });
      }
      return writeFile(file, ...rest);
    });
    await sync.requestWrite();
    mock.restoreAll();
    const result = await detaching;
    assert.equal(result.blocked, false);
    assert.equal(store.getDb().register, null);
    assert.equal(await timeText(D, '가온'), '15:00', '돌던 쓰기는 끝까지 가요');
    await sync.requestWrite();
    await settle();
    assert.equal(stamp(), atDetach, '떼기가 끝난 뒤에는 파일이 바뀌지 않아요');
    assert.ok(!fs.existsSync(REGISTER + config.REGISTER_TMP_SUFFIX));
    assert.deepEqual(sync.registerStatus(), EMPTY);
  });

  it('떼고 5분이 지나도 타이머가 쓰지 않아요', async () => {
    await fresh();
    const original = fs.readFileSync(REGISTER);
    mock.timers.enable({ apis: ['setTimeout'] });
    records.advanceVisit(student(1), at(D, 15, 0), true);
    records.advanceVisit(student(2), at(D, 15, 0), true); // 5분 타이머가 걸립니다
    await sync.detachRegister(true, 5_000);
    mock.timers.tick(config.REGISTER_IDLE_MS);
    await settle();
    assert.ok(original.equals(fs.readFileSync(REGISTER)));
    assert.equal(sync.registerStatus().failure, null);
  });

  it('떼고 다시 첨부하면 그날부터 새로 시작해요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    await sync.detachRegister(true, 5_000);
    const next = '2026-12-16';
    sync.attachRegister(REGISTER, at(next, 9, 0));
    assert.equal(store.getDb().register.since, next);
    assert.deepEqual(pending(), {}, '떼어 둔 사이에 밀린 칸은 돌아오지 않아요');
    records.editRecords(D, 2, visits('15:10', '16:00'));
    assert.deepEqual(pending(), {}, '첨부한 날 앞 날짜는 쓰지 않아요');
    records.advanceVisit(student(3), at(next, 15, 0), true);
    assert.deepEqual(pending(), { [next]: { 3: [] } });
  });

  // 2026-12-26 떼기 검토의 결함 1
  for (const [what, call, error] of [['바꿔 쓰기가 막힌', 'rename', 'EPERM'], ['파일을 찾지 못한', 'stat', 'ENOENT']]) {
    it(`기다리는 시간을 넘겨 뗀 뒤에 ${what} 실패가 와도 알림이 남지 않아요`, async () => {
      await fresh();
      records.advanceVisit(student(1), at(D, 15, 0), true);
      mock.method(fsp, 'open', async () => { throw errno('EBUSY'); });
      const hold = holdRegister(call);
      const writing = sync.requestWrite();
      await hold.held;
      assert.deepEqual(await soon(sync.detachRegister(true, 50)), { blocked: false, unwritten: 1, reason: null });
      assert.deepEqual(sync.registerStatus(), EMPTY);
      hold.release(errno(error));
      await writing;
      assert.deepEqual(sync.registerStatus(), EMPTY, '뗀 명부의 실패를 알리지 않아요');
      assert.ok(!fs.existsSync(REGISTER + config.REGISTER_TMP_SUFFIX));
    });
  }

  // 결함 2
  it('기다리는 시간 안에 쓰기가 끝나지 않으면 아직 쓰는 중이라고 알리고, 끝난 뒤 다시 누르면 떼요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    lockExcel();
    await sync.requestWrite();
    assert.equal(sync.registerStatus().failure.reason, 'locked');
    mock.restoreAll();
    const hold = holdRegister('rename');
    assert.deepEqual(await soon(sync.detachRegister(false, 50)), { blocked: true, unwritten: 1, reason: 'writing' }, '앞선 실패가 있어도 지금 쓰는 중이면 그렇게 알려요');
    assert.ok(store.getDb().register, '떼지 않았어요');
    hold.release();
    await sync.requestWrite();
    assert.deepEqual(await sync.detachRegister(false, 5_000), { blocked: false, unwritten: 0, reason: null });
    assert.equal(await timeText(D, '가온'), '15:00');
  });

  // 결함 3
  it('쓰는 사이에 기록이 바뀌어 남은 칸은 확인할 칸과 가려 알리고, 다시 누르면 쓰고 떼요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    const hold = holdRegister('rename');
    const detaching = sync.detachRegister(false, 5_000);
    await hold.held;
    records.advanceVisit(student(2), at(D, 15, 1), true);
    hold.release();
    assert.deepEqual(await detaching, { blocked: true, unwritten: 1, reason: 'added' });
    assert.deepEqual(sync.registerStatus().cells, [], '확인할 칸은 없어요');
    assert.deepEqual(await sync.detachRegister(false, 5_000), { blocked: false, unwritten: 0, reason: null });
    assert.equal(await timeText(D, '나래'), '15:01');
  });

  it('명부에 줄이 없는 학생의 칸만 남으면 새로 바뀐 칸이 아니라 확인할 칸으로 알려요', async () => {
    await fresh({ names: [...NAMES, '새봄'] });
    records.advanceVisit(student(11), at(D, 15, 0), true);
    assert.deepEqual(await sync.detachRegister(false, 5_000), { blocked: true, unwritten: 1, reason: null });
    assert.deepEqual(sync.registerStatus().unplaced, [11]);
  });

  // 결함 6
  it('떼기가 기다리는 사이에 다시 첨부한 명부는 떼지 않아요', async () => {
    await fresh();
    records.advanceVisit(student(1), at(D, 15, 0), true);
    const hold = holdRegister('rename');
    void sync.requestWrite();
    await hold.held;
    const detaching = sync.detachRegister(true, 5_000);
    const next = '2026-12-16';
    sync.attachRegister(REGISTER, at(next, 9, 0));
    hold.release();
    assert.deepEqual(await detaching, { blocked: false, unwritten: 0, reason: null });
    assert.equal(store.getDb().register?.since, next, '새로 첨부한 명부가 남아 있어요');
  });
});

describe('서버 시작과 종료', () => {
  const pageId = (c) => c.repeat(32);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let sandbox;
  beforeEach(() => { sandbox = makeTempDir(); });
  afterEach(() => removeDir(sandbox));

  it('켜질 때 밀린 칸을 쓰고, 교사 화면을 모두 닫아 꺼질 때도 써요', async () => {
    const dataFile = path.join(sandbox, 'data.json');
    const register = path.join(sandbox, '학원 명부.xlsx');
    fs.writeFileSync(register, storedZip(fakeRegisterParts()));
    const today = new Date();
    const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const students = NAMES.map((name, i) => ({ id: i + 1, name, phone: null, classIds: [], leftOn: null }));
    fs.writeFileSync(dataFile, JSON.stringify({
      version: 4, academyName: '', classes: [], nextClassId: 1, students, nextId: 11, devices: [], nextDeviceId: 1,
      records: { [date]: { 1: visits('15:00') } },
      register: { path: register, since: date, pending: { [date]: { 1: [] } } },
    }));
    const savedPending = () => {
      try {
        return JSON.parse(fs.readFileSync(dataFile, 'utf8')).register.pending;
      } catch {
        return { reading: true }; // 바꿔 쓰는 순간에 읽었습니다. 다시 읽습니다
      }
    };
    const server = await startServer({ dataFile });
    try {
      for (let i = 0; i < 50 && (await timeTextSafe(date, '가온', register)) !== '15:00'; i++) await wait(100);
      assert.equal(await timeText(date, '가온', register), '15:00', '켜질 때 써요');
      const api = clients(server.port);
      assert.equal((await api.teacher('/api/state')).json.register.carried, true, '현황판에 몰아서 쓴 것을 알려요');
      assert.equal((await api.teacher('/api/toggle', { id: 2 })).status, 200);
      await api.teacher('/api/page/open', { pageId: pageId('a') });
      await api.teacher('/api/page/close', { pageId: pageId('a') });
      for (let i = 0; i < 150 && Object.keys(savedPending()).length; i++) await wait(100);
      assert.match(server.log(), /교사 화면이 모두 닫혀 출석부를 끕니다/);
      assert.match(await timeText(date, '나래', register), /^\d{2}:\d{2}$/, '꺼질 때 써요');
      assert.deepEqual(savedPending(), {});
    } finally {
      await server.stop();
    }
  });
});

// 목적: 쓰는 도중이라 파일이 바뀌는 동안에도 시각 칸을 읽어 봅니다. 읽지 못하면 null입니다.
// 이유: 서버가 켜질 때의 쓰기를 기다리며 여러 번 읽습니다.
// 방법: timeText를 부르고, 실패하면 null을 돌려줍니다.
async function timeTextSafe(date, name, file) {
  try {
    return await timeText(date, name, file);
  } catch {
    return null;
  }
}
