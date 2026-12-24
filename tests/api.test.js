// 목적: 서버 API의 동작을 고정해 두는 시험입니다. 교사 관문, 명단, 기기 등록, 출석, 퇴원, 기록 수정, 기록 파일(엑셀)을 확인합니다.
// 사용처: `node --test "tests/*.test.js"`로 실행합니다. 가짜 이름만 쓰고, 임시 폴더의 데이터로 돕니다.
// 근거: 구조를 나누거나 타입을 달 때 동작이 그대로인지 확인할 기준이 필요합니다(ROADMAP §1). 일회용으로 쓰던 시험을 옮겨 왔습니다.

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, clients, setClock, removeDir, makeTempDir, lanAddress, pairDevice, request, readXlsx, sheetRows } = require('./helpers');

describe('서버 API', () => {
  let server;
  let api;
  let clockFile;
  let today;
  let dev1;
  let dev2;
  // 목적: 이름으로 학생의 지금 상태를 찾습니다.
  // 이유: id는 붙여넣기 순서로 정해져서, 시험에서는 이름으로 찾는 편이 읽기 쉽습니다.
  // 방법: /api/state를 불러 이름이 같은 첫 학생을 돌려줍니다.
  const byName = async (name) => (await api.teacher('/api/state')).json.students.find((s) => s.name === name);

  before(async () => {
    const dir = makeTempDir();
    clockFile = path.join(dir, 'clock.txt');
    fs.writeFileSync(clockFile, '0');
    server = await startServer({ dataFile: path.join(dir, 'data.json'), clockFile });
    api = clients(server.port);
    today = await setClock(clockFile, 0, 15, 0);
  });

  after(async () => {
    await server.stop();
    removeDir(server.dir);
  });

  describe('교사 관문과 정적 파일', () => {
    it('처음에는 빈 명단이에요', async () => {
      const state = (await api.teacher('/api/state')).json;
      assert.equal(state.students.length, 0);
      assert.equal(state.classes.length, 0);
      assert.equal(state.today, today);
    });

    it('localhost가 아닌 Host의 교사 요청은 막아요', async () => {
      const res = await api.raw({ pathName: '/api/state', hostHeader: `evil.example:${server.port}` });
      assert.equal(res.status, 403);
    });

    it('LAN 주소로 들어온 교사 요청과 교사 화면은 막고, 출석 화면은 내줘요', async (t) => {
      const ip = lanAddress();
      if (!ip) {
        t.skip('LAN 주소가 없어요');
        return;
      }
      const lan = (pathName) => request(server.port, { pathName, host: ip, hostHeader: `${ip}:${server.port}` });
      assert.equal((await lan('/api/state')).status, 403);
      assert.equal((await lan('/')).status, 403);
      assert.equal((await lan('/records')).status, 403);
      assert.equal((await lan('/vendor/qrcode.js')).status, 403);
      assert.equal((await lan('/js/board.js')).status, 403);
      assert.equal((await lan('/css/board.css')).status, 403);
      assert.equal((await lan('/js/records.js')).status, 403);
      assert.equal((await lan('/k')).status, 200);
      assert.equal((await lan('/js/common.js')).status, 200);
      assert.equal((await lan('/js/kiosk.js')).status, 200);
      assert.equal((await lan('/css/kiosk.css')).status, 200);
    });

    it('CSP는 HTML 안 스크립트와 스타일을 허용하지 않아요', async () => {
      const res = await new Promise((resolve, reject) => {
        require('node:http').get({ host: '127.0.0.1', port: server.port, path: '/k', headers: { Host: `localhost:${server.port}` } }, (r) => {
          r.resume();
          resolve(r);
        }).on('error', reject);
      });
      const csp = res.headers['content-security-policy'];
      assert.match(csp, /script-src 'self';/);
      assert.match(csp, /style-src 'self';/);
      assert.doesNotMatch(csp, /unsafe-inline/);
    });

    it('교사 PC에서는 기록 화면을 내주고, 없어진 QR 경로는 404예요', async () => {
      assert.equal((await api.teacher('/records')).status, 200);
      assert.equal((await api.teacher('/s')).status, 404);
      assert.equal((await api.raw({ pathName: '/api/student/enter', body: {} })).status, 404);
      assert.equal((await api.teacher('/api/reset', {})).status, 404);
      assert.equal((await api.teacher('/api/release', { id: 1 })).status, 404);
    });

    it('JSON이 아닌 요청은 415예요', async () => {
      const res = await api.raw({ pathName: '/api/kiosk/hello', body: 'a=1', contentType: 'application/x-www-form-urlencoded' });
      assert.equal(res.status, 415);
    });
  });

  describe('명단 붙여넣기', () => {
    const rows = [
      ['가나다', '01011112222', '3시 타임'],
      ['라마바', '010-3333-4444', '3시 타임, 7시 타임'],
      ['사아자', '', ''],
      ['차카타', '01055556666', '7시 타임'],
      ['파하가', '01055556666', '7시 타임'],
      ['가나다', '01099990000', ''],
      ['너무긴이름이에요열세글자다', '', ''],
      ['나다라', '12', ''],
    ];

    it('미리보기는 추가와 읽지 못한 줄을 나누고 저장하지 않아요', async () => {
      const preview = (await api.teacher('/api/import/preview', { rows })).json.preview;
      assert.deepEqual(preview.add.map((a) => a.name), ['가나다', '라마바', '사아자', '차카타', '파하가']);
      assert.deepEqual(preview.exists, []);
      assert.deepEqual(preview.bad.map((b) => b.line), [6, 7, 8], '시트 안에서 이름이 겹친 줄도 읽지 못한 줄이에요');
      assert.equal((await api.teacher('/api/state')).json.students.length, 0);
    });

    it('반 칸은 쉼표로만 나누고, 반 이름 안의 /는 그대로 둬요(2026-12-25 R10)', async () => {
      const preview = (await api.teacher('/api/import/preview', { rows: [
        ['가하', '', '5시-7:30(화/목)'],
        ['나하', '', '3시 타임, 5시-6:30(월/수/금)'],
        ['다하', '', '화/목반 , 3시 타임'],
      ] })).json.preview;
      assert.deepEqual(preview.add.map((a) => a.classNames), [
        ['5시-7:30(화/목)'],
        ['3시 타임', '5시-6:30(월/수/금)'],
        ['화/목반', '3시 타임'],
      ]);
      assert.equal((await api.teacher('/api/state')).json.students.length, 0, '미리보기는 저장하지 않아요');
    });

    it('적용하면 학생과 반이 생기고, 다시 붙여넣어도 늘지 않아요', async () => {
      const applied = (await api.teacher('/api/import/apply', { rows })).json;
      assert.equal(applied.imported.added, 5);
      assert.deepEqual(applied.classes.map((c) => c.name), ['3시 타임', '7시 타임']);
      const again = (await api.teacher('/api/import/apply', { rows })).json;
      assert.equal(again.imported.added, 0);
      assert.equal(again.students.length, 5);
      const ra = again.students.find((s) => s.name === '라마바');
      assert.equal(ra.phone, '01033334444');
      assert.equal(ra.classIds.length, 2);
    });
  });

  describe('번호와 반', () => {
    it('같은 번호는 막지 않고 알려 줘요', async () => {
      const sa = await byName('사아자');
      assert.equal((await api.teacher('/api/phone', { id: sa.id, phone: '010 1111 2222' })).json.duplicatePhone, true);
      assert.equal((await api.teacher('/api/phone', { id: sa.id, phone: '01077778888' })).json.duplicatePhone, false);
      assert.equal((await api.teacher('/api/phone', { id: sa.id, phone: 'abc' })).status, 400);
    });

    it('반을 만들고, 고른 반에 학생을 추가하고, 반을 지우면 학생에게서도 빠져요', async () => {
      const added = (await api.teacher('/api/classes/add', { name: '9시 타임' })).json;
      const nine = added.classes.find((c) => c.name === '9시 타임');
      assert.ok(nine);
      assert.equal((await api.teacher('/api/classes/add', { name: '9시 타임' })).status, 409);
      const withStudent = (await api.teacher('/api/add', { classId: nine.id })).json;
      assert.deepEqual(withStudent.students.find((s) => s.id === withStudent.id).classIds, [nine.id]);
      const removed = (await api.teacher('/api/classes/delete', { id: nine.id })).json;
      assert.ok(removed.students.every((s) => !s.classIds.includes(nine.id)));
      await api.teacher('/api/delete', { id: withStudent.id });
    });
  });

  describe('출석 기기 등록', () => {
    it('등록하지 않은 기기는 출석할 수 없어요', async () => {
      assert.equal((await api.kiosk('/api/kiosk/hello', {})).json.state, 'unpaired');
      assert.equal((await api.kiosk('/api/kiosk/checkin', { digits: '2222' })).json.state, 'unpaired');
      assert.equal((await api.kiosk('/api/kiosk/pair', { code: '000000' })).json.state, 'expired');
    });

    it('맞는 코드로 등록하면 쿠키를 받고, 코드는 한 번만 써요', async () => {
      const code = (await api.teacher('/api/devices/pair', {})).json.pairing.code;
      assert.match(code, /^\d{6}$/);
      const wrong = code === '000000' ? '111111' : '000000';
      assert.equal((await api.kiosk('/api/kiosk/pair', { code: wrong })).json.state, 'wrong');
      const paired = await api.kiosk('/api/kiosk/pair', { code });
      assert.equal(paired.json.state, 'paired');
      assert.match(paired.setCookie, /^kid=[0-9a-f]{32}; Path=\/; Max-Age=34560000; HttpOnly; SameSite=Lax$/);
      dev1 = paired.cookie;
      assert.equal((await api.kiosk('/api/kiosk/pair', { code })).json.state, 'expired');
      const hello = await api.kiosk('/api/kiosk/hello', {}, dev1);
      assert.equal(hello.json.state, 'ready');
      assert.ok(hello.setCookie, '쿠키를 다시 발급해요');
      assert.ok(!fs.readFileSync(server.dataFile, 'utf8').includes(dev1.slice(4)), '기기 식별자 원문은 저장하지 않아요');
    });

    it('5번 틀리면 코드를 버려요', async () => {
      const code = (await api.teacher('/api/devices/pair', {})).json.pairing.code;
      const wrong = code === '000000' ? '111111' : '000000';
      for (let i = 0; i < 4; i++) await api.kiosk('/api/kiosk/pair', { code: wrong });
      assert.equal((await api.kiosk('/api/kiosk/pair', { code: wrong })).json.state, 'expired');
      assert.equal((await api.kiosk('/api/kiosk/pair', { code })).json.state, 'expired');
    });

    it('두 번째 기기를 등록하고, 창을 닫으면 코드도 닫혀요', async () => {
      dev2 = await pairDevice(api);
      assert.equal((await api.teacher('/api/state')).json.devices.length, 2);
      await api.teacher('/api/devices/pair', {});
      assert.equal((await api.teacher('/api/devices/cancel', {})).json.pairing, null);
    });

    it('기기 이름을 바꾸고, 겹치거나 빈 이름은 거절하며, 같은 요청을 두 번 보내도 결과가 같아요', async () => {
      const [first, second] = (await api.teacher('/api/state')).json.devices;
      const rename = (id, name) => api.teacher('/api/devices/rename', { id, name });
      const renamed = await rename(first.id, '  입구 갤럭시 ');
      assert.equal(renamed.status, 200);
      assert.equal(renamed.json.devices.find((d) => d.id === first.id).label, '입구 갤럭시');
      const again = await rename(first.id, '입구 갤럭시');
      assert.equal(again.status, 200);
      assert.equal(again.json.rev, renamed.json.rev, '이름이 그대로면 저장하지 않아요');
      assert.equal((await rename(second.id, '입구 갤럭시')).status, 409);
      assert.equal((await rename(second.id, '   ')).status, 400);
      assert.equal((await rename(second.id, '가'.repeat(13))).status, 400);
      assert.equal((await rename(9999, '창가')).status, 404);
      assert.equal((await api.kiosk('/api/devices/rename', { id: second.id, name: '창가' }, dev2)).status, 403, '출석 기기에서는 이름을 바꿀 수 없어요');
      assert.equal((await api.teacher('/api/state')).json.devices.find((d) => d.id === second.id).label, second.label);
      assert.equal((await api.kiosk('/api/kiosk/hello', {}, dev1)).json.label, '입구 갤럭시');
    });
  });

  describe('출석', () => {
    it('없는 번호는 unknown, 4자리가 아니면 400이에요', async () => {
      assert.equal((await api.kiosk('/api/kiosk/checkin', { digits: '0000' }, dev1)).json.state, 'unknown');
      assert.equal((await api.kiosk('/api/kiosk/checkin', { digits: '12' }, dev1)).status, 400);
    });

    it('같은 번호의 학생이 여럿이면 이름만 보여 주고 고르게 해요', async () => {
      const choose = (await api.kiosk('/api/kiosk/checkin', { digits: '6666' }, dev1)).json;
      assert.equal(choose.state, 'choose');
      assert.deepEqual(Object.keys(choose.choices[0]).sort(), ['id', 'name']);
      const cha = choose.choices.find((c) => c.name === '차카타');
      const picked = (await api.kiosk('/api/kiosk/checkin', { digits: '6666', studentId: cha.id }, dev1)).json;
      assert.equal(picked.state, 'in');
      assert.equal(picked.time, '15:00');
    });

    it('3분 안에 다시 누르면 반복이고, 다른 기기에서도 같아요', async () => {
      assert.equal((await api.kiosk('/api/kiosk/checkin', { digits: '2222' }, dev1)).json.state, 'in');
      await setClock(clockFile, 0, 15, 2);
      const again = (await api.kiosk('/api/kiosk/checkin', { digits: '2222' }, dev2)).json;
      assert.equal(again.state, 'already');
      assert.equal(again.kind, 'in');
      assert.equal(again.time, '15:00');
    });

    it('3분이 지나면 하원, 하원 뒤 다시 오면 두 번째 등원이에요', async () => {
      await setClock(clockFile, 0, 15, 3);
      assert.equal((await api.kiosk('/api/kiosk/checkin', { digits: '2222' }, dev1)).json.state, 'out');
      await setClock(clockFile, 0, 15, 5);
      const repeat = (await api.kiosk('/api/kiosk/checkin', { digits: '2222' }, dev1)).json;
      assert.equal(repeat.state, 'already');
      assert.equal(repeat.kind, 'out');
      await setClock(clockFile, 0, 19, 0);
      assert.equal((await api.kiosk('/api/kiosk/checkin', { digits: '2222' }, dev1)).json.state, 'in');
      const ga = await byName('가나다');
      assert.equal(ga.status, 'in');
      assert.equal(ga.inTime, '19:00');
      const rec = (await api.teacher(`/api/records?month=${today.slice(0, 7)}`)).json;
      assert.deepEqual(rec.days[today][String(ga.id)], [{ in: '15:00', out: '15:03' }, { in: '19:00', out: null }]);
    });

    it('교사가 칸을 누르면 앞으로만 넘어가요', async () => {
      const sa = await byName('사아자');
      const seen = [];
      for (let i = 0; i < 3; i++) {
        const state = (await api.teacher('/api/toggle', { id: sa.id })).json;
        seen.push(state.students.find((s) => s.id === sa.id).status);
      }
      assert.deepEqual(seen, ['in', 'out', 'in']);
    });
  });

  describe('학원 이름', () => {
    it('처음에는 비어 있고, 고치면 앞뒤 공백을 지우고 저장해요', async () => {
      assert.equal((await api.teacher('/api/state')).json.academyName, '');
      const res = await api.teacher('/api/academy/rename', { name: '  한빛\t학원 ' });
      assert.equal(res.status, 200);
      assert.equal(res.json.academyName, '한빛학원');
      assert.equal((await api.teacher('/api/records?month=2026-01')).json.academyName, '한빛학원');
    });

    it('같은 이름을 다시 보내면 저장하지 않고, 빈칸이면 이름을 지워요', async () => {
      const before = (await api.teacher('/api/state')).json.rev;
      assert.equal((await api.teacher('/api/academy/rename', { name: '한빛학원' })).json.rev, before);
      assert.equal((await api.teacher('/api/academy/rename', { name: '   ' })).json.academyName, '');
      await api.teacher('/api/academy/rename', { name: '한빛학원' });
    });

    it('15자를 넘거나 문자열이 아니면 400이고, 교사 PC 밖에서는 403이에요', async () => {
      assert.equal((await api.teacher('/api/academy/rename', { name: '가'.repeat(15) })).status, 200);
      assert.equal((await api.teacher('/api/academy/rename', { name: '가'.repeat(16) })).status, 400);
      assert.equal((await api.teacher('/api/academy/rename', { name: 3 })).status, 400);
      assert.equal((await api.kiosk('/api/academy/rename', { name: '남의학원' }, dev1)).status, 403);
      await api.teacher('/api/academy/rename', { name: '한빛학원' });
    });

    it('등록된 출석 기기에는 hello·checkin에 학원 이름을 보내고, 등록 안 된 기기에는 보내지 않아요', async () => {
      assert.equal((await api.kiosk('/api/kiosk/hello', {}, dev1)).json.academyName, '한빛학원');
      assert.equal((await api.kiosk('/api/kiosk/checkin', { digits: '0000' }, dev1)).json.academyName, '한빛학원');
      const stranger = (await api.kiosk('/api/kiosk/hello', {})).json;
      assert.equal(stranger.state, 'unpaired');
      assert.ok(!('academyName' in stranger));
      const code = (await api.teacher('/api/devices/pair', {})).json.pairing.code;
      const paired = await api.kiosk('/api/kiosk/pair', { code });
      assert.equal(paired.json.academyName, '한빛학원');
      const id = (await api.teacher('/api/state')).json.devices.at(-1).id;
      await api.teacher('/api/devices/revoke', { id });
    });
  });

  describe('기기 취소, 퇴원, 삭제, 기록 수정', () => {
    it('등록을 취소한 기기는 다시 unpaired예요', async () => {
      const first = (await api.teacher('/api/state')).json.devices[0];
      await api.teacher('/api/devices/revoke', { id: first.id });
      assert.equal((await api.kiosk('/api/kiosk/checkin', { digits: '2222' }, dev1)).json.state, 'unpaired');
    });

    it('퇴원하면 번호가 지워지고 출석 대상에서 빠지며, 복귀할 수 있어요', async () => {
      const cha = await byName('차카타');
      const left = (await api.teacher('/api/leave', { id: cha.id })).json.students.find((s) => s.id === cha.id);
      assert.equal(left.left, true);
      assert.equal(left.phone, null);
      const res = (await api.kiosk('/api/kiosk/checkin', { digits: '6666' }, dev2)).json;
      assert.equal(res.state, 'in');
      assert.equal(res.name, '파하가');
      assert.equal((await api.teacher('/api/toggle', { id: cha.id })).status, 409);
      const back = (await api.teacher('/api/return', { id: cha.id })).json.students.find((s) => s.id === cha.id);
      assert.equal(back.left, false);
    });

    it('기록 수정은 형식과 순서를 확인해요', async () => {
      const ga = await byName('가나다');
      assert.equal((await api.teacher('/api/records?month=2026-13')).status, 400);
      assert.equal((await api.teacher('/api/records/edit', { date: today, id: ga.id, visits: [{ in: '15:00', out: '14:00' }] })).status, 400);
      assert.equal((await api.teacher('/api/records/edit', { date: today, id: ga.id, visits: [{ in: '10:00', out: null }, { in: '12:00', out: '13:00' }] })).status, 400);
      assert.equal((await api.teacher('/api/records/edit', { date: '2026-10-05', id: ga.id, visits: [{ in: '15:00', out: '17:00' }] })).status, 200);
      const month = (await api.teacher('/api/records?month=2026-10')).json;
      assert.ok(month.students.every((s) => !('phone' in s)), '기록에는 번호를 보내지 않아요');
    });

    it('학생을 지우면 그 학생의 기록도 지워져요', async () => {
      const ga = await byName('가나다');
      await api.teacher('/api/delete', { id: ga.id });
      assert.deepEqual((await api.teacher('/api/records?month=2026-10')).json.days, {});
    });
  });
});

describe('기록 파일(엑셀)', () => {
  let server;
  let api;
  let device;
  const FILE_PATH = '/api/records/xlsx?month=2026-10';
  const HEADER = ['날짜', '이름', '반', '등원', '하원'];
  // 엑셀 날짜 값은 1899-12-30부터 센 날수, 시각 값은 하루의 몇 분의 몇인지입니다.
  const D = { '2026-10-01': 46296, '2026-10-02': 46297, '2026-10-03': 46298 };
  const t = (hh, mm) => (hh * 60 + mm) / 1440;

  // 목적: 기록 파일을 교사 PC처럼 받아 상태, 헤더, 본문 바이트를 돌려줍니다.
  // 이유: 내려받기 응답은 JSON이 아니고, 파일 이름과 zip 내용은 헤더와 바이트로만 확인할 수 있습니다.
  // 방법: 127.0.0.1로 fetch하고(Host도 127.0.0.1) 본문을 Buffer로 읽습니다.
  const download = async (pathName) => {
    const res = await fetch(`http://127.0.0.1:${server.port}${pathName}`);
    return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
  };

  before(async () => {
    server = await startServer();
    api = clients(server.port);
    device = await pairDevice(api);
    await api.teacher('/api/import/apply', { rows: [
      ['나가람', '010-1111-2222', '3시 타임, 5시 타임'],
      ['=1+2', '', ''],
      ['+더하기', '', ''],
      ['-빼기', '', ''],
      ['@골뱅이', '', ''],
      ['쉼,표"따옴', '', '7시 타임'],
      ['퇴원생', '010-3333-4444', ''],
    ] });
    const ids = Object.fromEntries((await api.teacher('/api/state')).json.students.map((s) => [s.name, s.id]));
    const edit = async (date, name, visits) => assert.equal((await api.teacher('/api/records/edit', { date, id: ids[name], visits })).status, 200);
    await edit('2026-10-02', '나가람', [{ in: '15:00', out: '17:00' }, { in: '19:00', out: null }]);
    for (const name of ['=1+2', '+더하기', '-빼기', '@골뱅이', '쉼,표"따옴']) await edit('2026-10-01', name, [{ in: '14:00', out: '15:00' }]);
    await edit('2026-10-03', '퇴원생', [{ in: '16:00', out: '18:00' }]);
    await edit('2026-11-01', '나가람', [{ in: '15:00', out: '16:00' }]);
    await api.teacher('/api/leave', { id: ids['퇴원생'] });
  });

  after(async () => {
    await server.stop();
    removeDir(server.dir);
  });

  it('그 달 방문을 한 줄씩 날짜, 명단 순으로 담고, 퇴원생 기록도 넣고 번호는 넣지 않아요', async () => {
    const { status, bytes } = await download(FILE_PATH);
    assert.equal(status, 200);
    const files = readXlsx(bytes);
    assert.deepEqual(sheetRows(files.get('xl/worksheets/sheet1.xml')), [
      HEADER,
      [D['2026-10-01'], '=1+2', '', t(14, 0), t(15, 0)],
      [D['2026-10-01'], '+더하기', '', t(14, 0), t(15, 0)],
      [D['2026-10-01'], '-빼기', '', t(14, 0), t(15, 0)],
      [D['2026-10-01'], '@골뱅이', '', t(14, 0), t(15, 0)],
      [D['2026-10-01'], '쉼,표"따옴', '7시 타임', t(14, 0), t(15, 0)],
      [D['2026-10-02'], '나가람', '3시 타임, 5시 타임', t(15, 0), t(17, 0)],
      [D['2026-10-02'], '나가람', '3시 타임, 5시 타임', t(19, 0)],
      [D['2026-10-03'], '퇴원생', '', t(16, 0), t(18, 0)],
    ]);
    // 시각 값(0.5833…)에 같은 숫자가 이어 나와서, 번호는 여덟 자리 이상으로 찾습니다.
    const text = [...files.values()].join('');
    assert.ok(!text.includes('11112222') && !text.includes('33334444'), '번호는 넣지 않아요');
  });

  it('엑셀 파일(zip)의 필수 부분을 모두 담아요', async () => {
    const files = readXlsx((await download(FILE_PATH)).bytes);
    assert.deepEqual([...files.keys()].sort(), [
      '[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml',
    ]);
    assert.match(files.get('xl/workbook.xml'), /<sheet name="2026-10" sheetId="1" r:id="rId1"\/>/);
  });

  it('날짜는 yyyy-mm-dd, 시각은 hh:mm 서식이고, 날짜 열은 #######가 나오지 않게 넓혀 둬요', async () => {
    const files = readXlsx((await download(FILE_PATH)).bytes);
    const sheet = files.get('xl/worksheets/sheet1.xml');
    const styles = files.get('xl/styles.xml');
    // 목적: 칸의 스타일 번호(s)가 가리키는 표시 형식을 찾습니다.
    // 이유: 날짜와 시각이 숫자로만 들어가면 엑셀에 46296, 0.58 같은 수로 보입니다.
    // 방법: cellXfs의 s번째 xf에서 numFmtId를 읽고, numFmts에서 그 번호의 formatCode를 찾습니다.
    const formatOf = (cell) => {
      const s = Number(new RegExp(`<c r="${cell}" s="(\\d+)"`).exec(sheet)[1]);
      const xf = [...styles.split('<cellXfs')[1].matchAll(/<xf numFmtId="(\d+)"/g)][s][1];
      return new RegExp(`<numFmt numFmtId="${xf}" formatCode="([^"]+)"`).exec(styles)[1];
    };
    assert.equal(formatOf('A2'), 'yyyy-mm-dd');
    assert.equal(formatOf('D2'), 'hh:mm');
    assert.equal(formatOf('E2'), 'hh:mm');
    const width = Number(/<col min="1" max="1" width="([\d.]+)"/.exec(sheet)[1]);
    assert.ok(width >= 11, `날짜 열 너비 ${width}`);
  });

  it('= + - @로 시작하는 이름도 글자 칸이라 엑셀이 수식으로 읽지 않아요', async () => {
    const sheet = readXlsx((await download(FILE_PATH)).bytes).get('xl/worksheets/sheet1.xml');
    assert.doesNotMatch(sheet, /<f>/);
    for (const name of ['=1+2', '+더하기', '-빼기', '@골뱅이']) {
      assert.ok(sheet.includes(`t="inlineStr"><is><t>${name}</t></is>`), name);
    }
  });

  it('한글 파일 이름(출석기록-YYYY-MM.xlsx)과 엑셀 형식으로 내려주고, 캐시하지 않아요', async () => {
    const { headers, bytes } = await download(FILE_PATH);
    assert.equal(headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const disposition = headers.get('content-disposition');
    assert.match(disposition, /^attachment;/);
    assert.ok(disposition.includes(`filename*=UTF-8''${encodeURIComponent('출석기록-2026-10.xlsx')}`), disposition);
    assert.equal(headers.get('cache-control'), 'no-store');
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    assert.equal(Number(headers.get('content-length')), bytes.length);
  });

  it('기록이 없는 달은 머리글 한 줄만이에요', async () => {
    const files = readXlsx((await download('/api/records/xlsx?month=2026-09')).bytes);
    assert.deepEqual(sheetRows(files.get('xl/worksheets/sheet1.xml')), [HEADER]);
  });

  it('달 형식이 틀리거나 없으면 400이에요', async () => {
    assert.equal((await download('/api/records/xlsx?month=2026-13')).status, 400);
    assert.equal((await download('/api/records/xlsx')).status, 400);
  });

  it('예전 CSV 주소로는 파일을 받을 수 없어요(모르는 GET 주소라 405)', async () => {
    assert.equal((await download('/api/records/csv?month=2026-10')).status, 405);
  });

  it('출석 기기, LAN 주소, localhost가 아닌 Host에서는 받을 수 없어요(403)', async () => {
    const fromDevice = await api.kiosk(FILE_PATH, undefined, device);
    assert.equal(fromDevice.status, 403);
    assert.ok(!fromDevice.text.includes('나가람'));
    assert.equal((await api.raw({ pathName: FILE_PATH, hostHeader: `evil.example:${server.port}` })).status, 403);
    const ip = lanAddress();
    if (ip) assert.equal((await request(server.port, { pathName: FILE_PATH, host: ip, hostHeader: `${ip}:${server.port}` })).status, 403);
  });
});

describe('다시 붙여넣기(2026-12-14 "가"안)', () => {
  let server;
  let api;
  // 목적: 지금 명단을 이름으로 찾을 수 있게 읽습니다.
  // 이유: 붙여넣기 전후의 번호, 반, 퇴원 여부를 이름으로 비교합니다.
  // 방법: /api/state를 불러 이름 → 학생, 반 id → 반 이름 표를 돌려줍니다.
  const snapshot = async () => {
    const state = (await api.teacher('/api/state')).json;
    const classOf = Object.fromEntries(state.classes.map((c) => [c.id, c.name]));
    const by = Object.fromEntries(state.students.map((s) => [s.name, { ...s, classNames: s.classIds.map((id) => classOf[id]).sort() }]));
    return { state, by };
  };
  const again = [
    ['가람', '010-2222-0001', ''],
    ['나래', '', '5시 타임'],
    ['다솜', '01011110003', '3시 타임'],
    ['라온', '01011110004', '7시 타임'],
    ['마루', '01099990005', '3시 타임'],
    ['사랑', '', '3시 타임'],
    ['가람', '01033330001', ''],
  ];

  before(async () => {
    server = await startServer();
    api = clients(server.port);
    await api.teacher('/api/import/apply', { rows: [
      ['가람', '01011110001', '3시 타임'],
      ['나래', '01011110002', '3시 타임, 7시 타임'],
      ['다솜', '', ''],
      ['라온', '01011110004', '7시 타임'],
      ['마루', '01011110005', ''],
      ['바다', '01011110006', '3시 타임'],
    ] });
    const { by } = await snapshot();
    await api.teacher('/api/leave', { id: by['마루'].id });
  });

  after(async () => {
    await server.stop();
    removeDir(server.dir);
  });

  it('미리보기는 추가, 바꿀 학생, 그대로인 학생, 퇴원생, 시트에 없는 학생을 나누고 저장하지 않아요', async () => {
    const before = await snapshot();
    const preview = (await api.teacher('/api/import/preview', { rows: again })).json.preview;
    assert.deepEqual(preview.add.map((a) => a.name), ['사랑']);
    assert.deepEqual(preview.update.map((u) => [u.name, u.phone, u.classNames]), [
      ['가람', '01022220001', null],
      ['나래', null, ['5시 타임']],
      ['다솜', '01011110003', ['3시 타임']],
    ]);
    assert.deepEqual(preview.exists, ['라온']);
    assert.deepEqual(preview.left, ['마루']);
    assert.deepEqual(preview.missing, ['바다']);
    assert.deepEqual(preview.bad.map((b) => b.line), [7]);
    assert.match(preview.bad[0].reason, /위 줄과 이름이 같/);
    const after = await snapshot();
    assert.equal(after.state.rev, before.state.rev);
    assert.deepEqual(after.by, before.by);
  });

  it('적용하면 채워진 칸만 바꾸고, 빈칸과 퇴원생과 시트에 없는 학생은 그대로 둬요', async () => {
    const imported = (await api.teacher('/api/import/apply', { rows: again })).json.imported;
    assert.deepEqual(imported, { added: 1, updated: 3, exists: 1, left: 1, missing: 1, bad: 1 });
    const { by } = await snapshot();
    assert.equal(by['가람'].phone, '01022220001');
    assert.deepEqual(by['가람'].classNames, ['3시 타임'], '반 칸이 비었으면 반을 그대로 둬요');
    assert.equal(by['나래'].phone, '01011110002', '번호 칸이 비었으면 번호를 그대로 둬요');
    assert.deepEqual(by['나래'].classNames, ['5시 타임'], '반은 시트의 반으로 바꿔요');
    assert.equal(by['다솜'].phone, '01011110003');
    assert.deepEqual(by['다솜'].classNames, ['3시 타임']);
    assert.equal(by['마루'].left, true);
    assert.equal(by['마루'].phone, null, '퇴원생의 지운 번호를 다시 넣지 않아요');
    assert.equal(by['바다'].left, false);
    assert.equal(by['바다'].phone, '01011110006');
    assert.equal(by['사랑'].left, false);
  });

  it('같은 시트를 다시 적용하면 아무것도 바뀌지 않고 저장하지 않아요', async () => {
    const before = await snapshot();
    const imported = (await api.teacher('/api/import/apply', { rows: again })).json.imported;
    assert.equal(imported.added, 0);
    assert.equal(imported.updated, 0);
    const after = await snapshot();
    assert.equal(after.state.rev, before.state.rev);
    assert.deepEqual(after.by, before.by);
  });

  it('같은 이름의 재원생이 둘이면 어느 쪽도 바꾸지 않고 읽지 못한 줄로 알려요', async () => {
    const { by } = await snapshot();
    await api.teacher('/api/rename', { id: by['사랑'].id, name: '가람' });
    const preview = (await api.teacher('/api/import/preview', { rows: [['가람', '01044440001', '7시 타임']] })).json.preview;
    assert.deepEqual(preview.update, []);
    assert.deepEqual(preview.bad.map((b) => b.line), [1]);
    assert.match(preview.bad[0].reason, /같은 이름/);
    assert.ok(!preview.missing.includes('가람'));
  });
});

describe('학원 밖 주소 거르기(DEC-20)', () => {
  it('루프백, 사설 대역, 링크 로컬만 학원 안쪽 주소로 봐요', async () => {
    const { isLocalAddress } = await import('../lib/network.ts');
    assert.equal(typeof isLocalAddress, 'function');
    for (const ip of ['127.0.0.1', '127.5.6.7', '::1', '::ffff:127.0.0.1', '10.2.0.2', '172.16.0.1', '172.31.255.255', '192.168.0.10', '::ffff:192.168.1.5', '169.254.3.4']) {
      assert.equal(isLocalAddress(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '203.0.113.5', '172.15.0.1', '172.32.0.1', '100.64.0.1', '11.0.0.1', '192.169.0.1', '1.2.3', '1.2.3.4.5', 'a.b.c.d', '', 'fe80::1', '2001:db8::1']) {
      assert.equal(isLocalAddress(ip), false, ip);
    }
  });
});
