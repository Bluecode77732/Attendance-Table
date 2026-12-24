// 목적: 학원 명부를 고르고 첨부하는 일(lib/filepick.ts)과 명부 교사 경로(/api/register/*)를 가짜 명부로 시험합니다.
// 사용처: `node --test "tests/*.test.js"`가 실행합니다. 앞쪽은 lib를 이 프로세스에 불러 직접 부르고, 뒤쪽은 서버를 띄워 교사 관문과 같은 요청 두 번을 봅니다.
// 근거: 명부 연동 5단계 후반(ACADEMY-REGISTER §9). 바탕 화면 등은 임시 폴더로, 파일 선택 창은 가짜 함수로 바꿔 끼워 사용자의 폴더를 뒤지거나 실제 창을 띄우지 않습니다. 서버 시험은 파일 선택 창이 뜰 수 있는 요청(pick, 못 찾는 find)을 보내지 않습니다.

'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeDir, storedZip, fakeRegisterParts, startServer, clients, request, lanAddress, FIXTURE_DATE, registerFixture } = require('./helpers');

// lib/config.ts는 불러올 때 DATA_FILE을 한 번 읽으므로, 불러오기 전에 임시 폴더를 가리킵니다.
const dir = makeTempDir();
process.env.DATA_FILE = path.join(dir, 'data.json');
const DESK = path.join(dir, '바탕');
const DOCS = path.join(dir, '문서');
const DOWN = path.join(dir, '받은 파일');

let store;
let teacher;
let sync;
let filepick;
let wb;
let reg;

// 가짜 파일 선택 창. answer를 돌려주고, gate가 있으면 그것이 풀릴 때까지 열려 있습니다
const dialog = { calls: [], answer: null, gate: null };

before(async () => {
  store = await import('../lib/store.ts');
  teacher = await import('../lib/teacher.ts');
  sync = await import('../lib/sync.ts');
  filepick = await import('../lib/filepick.ts');
  wb = await import('../lib/workbook.ts');
  reg = await import('../lib/register.ts');
  for (const d of [DESK, DOCS, DOWN]) fs.mkdirSync(d);
  filepick.setPickerForTest({
    folders: [{ dir: DESK, label: '바탕 화면' }, { dir: DOCS, label: '문서' }, { dir: DOWN, label: '다운로드' }],
    dialog: async (startDir) => {
      dialog.calls.push(startDir);
      if (dialog.gate) await dialog.gate;
      return dialog.answer;
    },
  });
});

after(() => removeDir(dir));

const isKind = (kind) => (e) => e?.kind === kind;
const registerBytes = () => storedZip(fakeRegisterParts());

// 목적: 시험마다 명부를 첨부한 data.json으로 다시 시작하고, 켜질 때처럼 한 번 읽습니다.
// 이유: 시험끼리 후보, 알림, 기록이 섞이지 않아야 합니다.
// 방법: 앞 쓰기와 저장을 기다리고, registerFixture로 파일을 만든 뒤 openStore, startSync, requestWrite 순서로 부릅니다. 후보와 가짜 창도 비웁니다.
async function fresh() {
  await sync.requestWrite();
  await store.flush();
  filepick.clearCandidates();
  dialog.calls = [];
  dialog.answer = null;
  dialog.gate = null;
  const fixture = registerFixture(dir);
  store.openStore();
  sync.startSync();
  await sync.requestWrite();
  return fixture;
}

// 목적: 명부 파일에서 그 날짜 블록의 학생 시각 칸 글자를 읽습니다.
// 이유: 충돌 칸을 고른 쪽으로 맞춘 결과를 명부 파일로 확인합니다.
// 방법: 양식을 찾아 이름이 같은 첫 줄의 시각 칸을 읽습니다. 빈칸은 ''입니다.
async function timeText(file, date, name) {
  const book = await wb.openWorkbook(fs.readFileSync(file));
  const found = await reg.findLayout(book);
  const block = reg.blockOf(found.layout, date);
  const row = block.sides.flatMap((s) => reg.sideRows(book, found.layout.sheet, block, s)).find((r) => r.name === name);
  const value = wb.readCell(book, found.layout.sheet, reg.timeRef(block, row)).value;
  return value.kind === 'empty' ? '' : value.text;
}

// 목적: 폴더에 가짜 명부를 쓰고 이름, 크기, 수정 시각을 돌려줍니다.
// 이유: 끌어다 놓은 파일은 이 셋으로 찾습니다.
// 방법: 파일을 쓰고 수정 시각을 time(초 단위)으로 맞춘 뒤 stat합니다.
function placeFile(folder, name, bytes = registerBytes(), time = new Date('2026-12-10T09:00:00')) {
  const file = path.join(folder, name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(file, bytes);
  fs.utimesSync(file, time, time);
  const stats = fs.statSync(file);
  return { file, name, size: stats.size, mtimeMs: stats.mtimeMs };
}

describe('명부 파일 찾기와 고르기', () => {
  beforeEach(() => fresh());

  it('끌어다 놓은 파일은 이름, 크기, 수정 시각이 모두 같은 파일만, 하위 폴더 없이 찾아요', async () => {
    const f = placeFile(DESK, '찾기.xlsx');
    placeFile(path.join(DESK, '안쪽'), '안쪽만.xlsx');
    assert.equal(await filepick.findRegister(f.name, f.size + 1, f.mtimeMs, null), false, '크기가 다르면 아니에요');
    assert.equal(await filepick.findRegister(f.name, f.size, f.mtimeMs + 5000, null), false, '수정 시각이 다르면 아니에요');
    const inner = fs.statSync(path.join(DESK, '안쪽', '안쪽만.xlsx'));
    assert.equal(await filepick.findRegister('안쪽만.xlsx', inner.size, inner.mtimeMs, null), false, '하위 폴더는 보지 않아요');
    assert.deepEqual(filepick.pickState().candidates, []);
    assert.equal(await filepick.findRegister(f.name, f.size, f.mtimeMs, null), true);
    const [candidate] = filepick.pickState().candidates;
    assert.deepEqual(candidate, { file: '찾기.xlsx', folder: '바탕 화면', size: f.size, modified: '2026-12-10 09:00', summary: { blocks: 3, latest: '2026-12-14', students: 10 }, problem: null });
  });

  it('같은 파일이 여러 폴더에 있으면 모두 후보로 보이고, 전에 첨부한 명부의 폴더도 찾아요', async () => {
    const f = placeFile(DESK, '둘.xlsx');
    placeFile(DOCS, '둘.xlsx');
    assert.equal(await filepick.findRegister(f.name, f.size, f.mtimeMs, null), true);
    assert.deepEqual(filepick.pickState().candidates.map((c) => c.folder), ['바탕 화면', '문서']);
    const registerFolder = path.join(dir, '명부');
    const g = placeFile(registerFolder, '새 명부.xlsx');
    assert.equal(await teacher.registerFind(g.name, g.size, g.mtimeMs), true);
    assert.deepEqual(filepick.pickState().candidates.map((c) => c.folder), ['명부']);
    assert.equal(dialog.calls.length, 0, '찾았으면 창을 띄우지 않아요');
  });

  it('파일 이름은 폴더 없는 .xlsx만 받아요', async () => {
    for (const name of ['../찾기.xlsx', '명부.txt', 'a\\b.xlsx', ' 명부.xlsx', 7, null]) {
      await assert.rejects(filepick.findRegister(name, 10, 10, null), isKind('invalid'), String(name));
    }
    await assert.rejects(filepick.findRegister('명부.xlsx', -1, 10, null), isKind('invalid'));
    await assert.rejects(filepick.findRegister('명부.xlsx', 10, Number.NaN, null), isKind('invalid'));
  });

  it('못 찾으면 파일 선택 창을 띄우고, 창은 한 번에 하나만 열며, 명부 폴더에서 열어요', async () => {
    const fixture = await fresh();
    const f = placeFile(DOWN, '고른 명부.xlsx');
    let open;
    dialog.gate = new Promise((resolve) => { open = resolve; });
    dialog.answer = f.file;
    assert.equal(await teacher.registerFind('없는 파일.xlsx', 1, 1), false);
    assert.equal(filepick.pickState().picking, true);
    const waiting = teacher.registerPick();
    assert.equal(dialog.calls.length, 1, '열려 있으면 새로 띄우지 않아요');
    assert.equal(dialog.calls[0], path.dirname(fixture.register));
    assert.equal(teacher.teacherState(Date.now()).register.picking, true);
    open();
    await waiting;
    assert.equal(filepick.pickState().picking, false);
    assert.deepEqual(filepick.pickState().candidates.map((c) => [c.file, c.folder]), [['고른 명부.xlsx', '다운로드']]);
    dialog.answer = null;
    dialog.gate = null;
    await teacher.registerPick();
    assert.equal(filepick.pickState().candidates.length, 1, '창에서 취소하면 후보는 그대로예요');
  });

  it('쓸 수 없는 파일은 까닭과 함께 후보로 보이고 첨부할 수 없어요', async () => {
    const broken = placeFile(DESK, '깨짐.xlsx', Buffer.from('not a zip'));
    await filepick.findRegister(broken.name, broken.size, broken.mtimeMs, null);
    assert.deepEqual(filepick.pickState().candidates.map((c) => [c.problem, c.summary]), [['damaged', null]]);
    assert.throws(() => teacher.registerAttach(0, Date.now()), isKind('conflict'));
    const parts = fakeRegisterParts();
    const empty = parts.find(([name]) => name === 'xl/worksheets/sheet2.xml')[1];
    const plain = placeFile(DESK, '양식없음.xlsx', storedZip(parts.map(([name, xml]) => [name, name === 'xl/worksheets/sheet1.xml' ? empty : xml])));
    await filepick.findRegister(plain.name, plain.size, plain.mtimeMs, null);
    assert.equal(filepick.pickState().candidates[0].problem, 'layout');
    teacher.registerCancel();
    teacher.registerCancel();
    assert.deepEqual(filepick.pickState().candidates, [], '취소는 몇 번 와도 같아요');
  });
});

describe('첨부와 현황판 상태', () => {
  beforeEach(() => fresh());

  it('승인한 후보만 첨부하고, 같은 요청이 두 번 와도 한 번만 첨부해요', async () => {
    const f = placeFile(DESK, '첨부.xlsx');
    await filepick.findRegister(f.name, f.size, f.mtimeMs, null);
    assert.throws(() => teacher.registerAttach(3, Date.now()), isKind('invalid'));
    teacher.registerAttach(0, Date.now());
    const attached = store.getDb().register;
    assert.equal(attached.path, f.file);
    teacher.registerAttach(0, Date.now());
    assert.equal(store.getDb().register, attached, '두 번째 요청은 아무것도 바꾸지 않아요');
    await sync.requestWrite();
    const state = teacher.teacherState(Date.now()).register;
    assert.equal(state.file, '첨부.xlsx');
    assert.deepEqual(state.candidates, []);
  });

  it('teacherState.register에는 경로가 없고, 알릴 칸은 출석부와 명부의 시각을 함께 담아요', () => {
    const text = JSON.stringify(teacher.teacherState(Date.now()));
    assert.ok(!text.includes(JSON.stringify(dir).slice(1, -1)) && !text.includes(dir), '경로를 보내지 않아요');
    const state = teacher.teacherState(Date.now()).register;
    assert.equal(state.file, '학원 명부.xlsx');
    assert.deepEqual(state.cells, [
      { date: FIXTURE_DATE, id: 1, reason: 'conflict', app: ['15:02', '17:00'], register: ['15:10', '17:00'] },
      { date: FIXTURE_DATE, id: 2, reason: 'name', app: ['16:00', '18:00'], register: [] },
    ]);
    assert.deepEqual(state.newStudents.map((s) => [s.key, s.side, s.grade, s.links]), [['중:아라', '중', 'H2', [5]]]);
    assert.deepEqual(state.unplaced, [5, 6]);
    assert.equal(state.pending, null);
  });
});

// 2026-12-25 R9 나: 현황판의 학원 명부 "제거"(/api/register/detach). 엑셀 파일 자체는 건드리지 않습니다
describe('명부 떼기', () => {
  beforeEach(() => fresh());

  it('force는 없거나 true/false여야 해요', async () => {
    for (const force of ['yes', 1, null, [], {}]) {
      await assert.rejects(teacher.registerDetach(force), isKind('invalid'), JSON.stringify(force));
    }
    assert.ok(store.getDb().register, '잘못된 요청은 아무것도 떼지 않아요');
  });

  it('확인할 칸이 남으면 막고, 그래도 떼기는 떼며, 알림은 비우고 고르던 후보는 그대로 둬요', async () => {
    const f = placeFile(DESK, '다른 명부.xlsx');
    await filepick.findRegister(f.name, f.size, f.mtimeMs, null);
    const before = fs.readFileSync(f.file);
    const blocked = await teacher.registerDetach(undefined);
    assert.deepEqual(blocked, { blocked: true, unwritten: 2, reason: null });
    assert.equal(teacher.teacherState(Date.now()).register.file, '학원 명부.xlsx');
    const forced = await teacher.registerDetach(true);
    assert.deepEqual(forced, { blocked: false, unwritten: 2, reason: null });
    const state = teacher.teacherState(Date.now()).register;
    assert.equal(state.file, null);
    assert.deepEqual([state.pending, state.written, state.carried, state.cells, state.newStudents, state.unplaced], [null, null, false, [], [], []]);
    assert.deepEqual(state.candidates.map((c) => c.file), ['다른 명부.xlsx'], '고르던 후보는 그대로예요');
    assert.ok(before.equals(fs.readFileSync(f.file)));
    assert.throws(() => teacher.registerPlace(6, '초', '초3'), isKind('conflict'), '떼고 나면 명부가 필요한 동작은 먼저 첨부하라고 해요');
  });

  it('명부가 없을 때와 두 번째 요청은 아무것도 하지 않아요', async () => {
    await teacher.registerDetach(true);
    await store.flush();
    const saved = fs.readFileSync(process.env.DATA_FILE, 'utf8');
    for (const force of [true, false, undefined]) {
      assert.deepEqual(await teacher.registerDetach(force), { blocked: false, unwritten: 0, reason: null });
    }
    await store.flush();
    assert.equal(fs.readFileSync(process.env.DATA_FILE, 'utf8'), saved);
    assert.equal(JSON.parse(saved).register, null);
  });
});

describe('새 학생, 부·학년, 충돌 칸', () => {
  beforeEach(() => fresh());

  it('새 학생은 이을 학생의 이름을 바꾸거나 새로 더하고, 같은 결과가 두 번 와도 한 번만 바꿔요', () => {
    teacher.registerStudents([], [{ key: '중:아라', id: 5 }]);
    const db = store.getDb();
    assert.equal(db.students.find((s) => s.id === 5).name, '아라');
    assert.equal(db.students.length, 6);
    const state = teacher.teacherState(Date.now()).register;
    assert.deepEqual(state.newStudents, []);
    assert.deepEqual(state.unplaced, [6], '이은 학생은 줄 없는 학생에서 빠져요');
    teacher.registerStudents([], [{ key: '중:아라', id: 5 }]);
    teacher.registerStudents(['중:아라'], []);
    assert.equal(db.students.length, 6, '이미 처리한 학생은 건너뛰어요');
  });

  it('새로 더할 때 다른 학생과 이름이 같으면 끝에 부를 붙여요', async () => {
    store.getDb().students.find((s) => s.id === 3).name = '아라';
    teacher.registerStudents(['중:아라'], []);
    const added = store.getDb().students.at(-1);
    assert.deepEqual([added.id, added.name, added.phone, added.classIds, added.leftOn], [7, '아라(중)', null, [], null]);
    await store.flush();
    assert.equal(JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8')).students.length, 7);
  });

  it('새 학생 결과는 모양과 이을 학생을 확인해요', () => {
    assert.throws(() => teacher.registerStudents('중:아라', []), isKind('invalid'));
    assert.throws(() => teacher.registerStudents(['중:아라', '중:아라'], []), isKind('invalid'));
    assert.throws(() => teacher.registerStudents([], [{ key: '중:아라', id: 'x' }]), isKind('invalid'));
    assert.throws(() => teacher.registerStudents([], [{ key: '중:아라', id: 6 }]), isKind('conflict'), '후보가 아닌 학생과는 잇지 않아요');
    assert.equal(store.getDb().students.length, 6);
    teacher.registerStudents(['초:없는 학생'], []);
    assert.equal(store.getDb().students.length, 6);
  });

  it('줄 없는 학생의 부와 학년은 부에 맞는 학년만 받고, 고른 학생은 다시 묻지 않아요', () => {
    assert.throws(() => teacher.registerPlace(6, '고', '고1'), isKind('invalid'));
    assert.throws(() => teacher.registerPlace(6, '초', '중1'), isKind('invalid'));
    assert.throws(() => teacher.registerPlace(6, '중', '초6'), isKind('invalid'));
    assert.throws(() => teacher.registerPlace(6, '중', '4학년'), isKind('invalid'));
    assert.throws(() => teacher.registerPlace(99, '초', '초3'), isKind('notFound'));
    teacher.registerPlace(6, '중', '고2');
    teacher.registerPlace(6, '중', '고2');
    assert.deepEqual(teacher.teacherState(Date.now()).register.unplaced, [5]);
    store.getDb().students.find((s) => s.id === 5).leftOn = '2026-12-15';
    assert.throws(() => teacher.registerPlace(5, '중', '고2'), isKind('conflict'));
  });

  it('명부를 첨부하지 않았으면 새 학생과 부·학년을 받지 않아요', async () => {
    await store.flush();
    const db = JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8'));
    fs.writeFileSync(process.env.DATA_FILE, JSON.stringify({ ...db, register: null }));
    store.openStore();
    assert.throws(() => teacher.registerPlace(6, '초', '초3'), isKind('conflict'));
    assert.throws(() => teacher.registerStudents(['중:아라'], []), isKind('conflict'));
  });

  it('"명부 시각으로"는 기록을 명부 칸으로 고치고, 두 번 와도 한 번만 맞춰요', async () => {
    const { register } = await fresh();
    teacher.registerResolve(FIXTURE_DATE, 1, 'register');
    assert.deepEqual(store.getDb().records[FIXTURE_DATE][1], [{ in: '15:10', out: '17:00' }]);
    teacher.registerResolve(FIXTURE_DATE, 1, 'register');
    await sync.requestWrite();
    assert.equal(await timeText(register, FIXTURE_DATE, '가온'), '15:10\n17:00');
    assert.deepEqual(Object.keys(store.getDb().register.pending[FIXTURE_DATE]), ['2'], '맞춘 칸은 밀린 칸에서 빠져요');
    assert.deepEqual(teacher.teacherState(Date.now()).register.cells.map((c) => c.reason), ['name']);
  });

  it('"출석부 시각으로"는 명부 칸에 출석부 기록을 써요', async () => {
    const { register } = await fresh();
    teacher.registerResolve(FIXTURE_DATE, 1, 'app');
    await sync.requestWrite();
    assert.equal(await timeText(register, FIXTURE_DATE, '가온'), '15:02\n17:00');
    assert.deepEqual(store.getDb().records[FIXTURE_DATE][1], [{ in: '15:02', out: '17:00' }]);
    assert.deepEqual(Object.keys(store.getDb().register.pending[FIXTURE_DATE]), ['2']);
    assert.throws(() => teacher.registerResolve(FIXTURE_DATE, 1, 'both'), isKind('invalid'));
    assert.throws(() => teacher.registerResolve('12-14', 1, 'app'), isKind('invalid'));
  });
});

describe('명부 경로 서버', () => {
  const ROUTES = ['pick', 'find', 'attach', 'cancel', 'students', 'place', 'resolve', 'detach'].map((r) => `/api/register/${r}`);
  let sandbox;
  let server;
  let api;
  let register;

  before(async () => {
    sandbox = makeTempDir();
    ({ register } = registerFixture(sandbox));
    server = await startServer({ dataFile: path.join(sandbox, 'data.json') });
    api = clients(server.port);
  });

  after(async () => {
    await server.stop();
    removeDir(sandbox);
  });

  it('다른 Host나 LAN 주소에서 온 명부 요청은 막아요', async () => {
    for (const pathName of ROUTES) {
      const res = await api.raw({ pathName, body: {}, hostHeader: `evil.example:${server.port}` });
      assert.equal(res.status, 403, pathName);
    }
    const ip = lanAddress();
    if (!ip) return;
    for (const pathName of ROUTES) {
      const res = await request(server.port, { pathName, body: {}, host: ip, hostHeader: `${ip}:${server.port}` });
      assert.equal(res.status, 403, pathName);
    }
  });

  it('다시 켜면 밀린 칸을 쓰면서 알릴 것을 다시 세고, 경로는 보내지 않아요', async () => {
    let state;
    for (let i = 0; i < 50; i++) {
      state = (await api.teacher('/api/state')).json;
      if (state.register.newStudents.length) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(state.register.newStudents.map((s) => s.key), ['중:아라']);
    assert.deepEqual(state.register.cells.map((c) => [c.id, c.reason]), [[1, 'conflict'], [2, 'name']]);
    const text = (await api.teacher('/api/state')).text;
    assert.ok(!text.includes(JSON.stringify(path.dirname(register)).slice(1, -1)), '경로를 보내지 않아요');
  });

  it('같은 요청이 두 번 와도 결과가 같아요', async () => {
    for (let i = 0; i < 2; i++) {
      assert.equal((await api.teacher('/api/register/cancel', {})).status, 200);
      const attach = await api.teacher('/api/register/attach', { index: 0 });
      assert.equal(attach.status, 200, '후보가 없으면 아무것도 하지 않아요');
      assert.equal(attach.json.register.file, '학원 명부.xlsx');
    }
    for (let i = 0; i < 2; i++) {
      const res = await api.teacher('/api/register/students', { add: [], link: [{ key: '중:아라', id: 5 }] });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.students.map((s) => s.name), ['가온', '나래', '다솜', '바다', '아라', '여름']);
    }
    for (let i = 0; i < 2; i++) {
      const res = await api.teacher('/api/register/place', { id: 6, side: '초', grade: '초3' });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.register.unplaced, []);
    }
    for (let i = 0; i < 2; i++) {
      const res = await api.teacher('/api/register/resolve', { date: FIXTURE_DATE, id: 1, keep: 'register' });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.register.cells.filter((c) => c.reason === 'conflict'), []);
    }
    const records = await api.teacher(`/api/records?month=${FIXTURE_DATE.slice(0, 7)}`);
    assert.deepEqual(records.json.days[FIXTURE_DATE][1], [{ in: '15:10', out: '17:00' }]);
    assert.equal((await api.teacher('/api/register/place', { id: 6, side: '초', grade: '중1' })).status, 400);
  });

  it('떼기는 확인할 칸이 있으면 막고, 그래도 떼기를 받으면 떼며, 두 번 와도 같아요', async () => {
    assert.equal((await api.teacher('/api/register/detach', { force: 'yes' })).status, 400);
    const blocked = await api.teacher('/api/register/detach', {});
    assert.equal(blocked.status, 200);
    assert.equal(blocked.json.detach.blocked, true);
    assert.ok(blocked.json.detach.unwritten >= 1);
    assert.equal(blocked.json.register.file, '학원 명부.xlsx', '막히면 떼지 않아요');
    for (let i = 0; i < 2; i++) {
      const res = await api.teacher('/api/register/detach', { force: true });
      assert.equal(res.status, 200);
      assert.equal(res.json.register.file, null);
      assert.equal(res.json.detach.blocked, false);
    }
    const state = (await api.teacher('/api/state')).json;
    assert.deepEqual([state.register.cells, state.register.newStudents, state.register.unplaced], [[], [], []]);
    assert.ok(fs.existsSync(register), '엑셀 파일은 그대로 있어요');
  });
});
