// 목적: 세 화면(현황판, 출석 기기, 기록)이 실제 브라우저에서 동작하는지 고정해 두는 시험입니다.
// 사용처: `node --test "tests/*.test.js"`로 실행합니다. Chrome이나 Edge가 없는 PC에서는 건너뜁니다. 가짜 이름만 씁니다.
// 근거: 화면 스크립트를 파일로 나눌 때 붙여넣기 해석, 기기 등록, 출석 결과 화면이 그대로인지 확인해야 합니다. 일회용으로 쓰던 시험을 옮겨 왔습니다.

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { startServer, clients, removeDir, makeTempDir, fakeRoster, groupByLast4, pairDevice, readXlsx, sheetRows, registerFixture, storedZip, FIXTURE_DATE } = require('./helpers');

const BROWSERS = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const BROWSER = BROWSERS.find((p) => fs.existsSync(p));

// 목적: 잠깐 기다립니다.
// 이유: 화면은 요청을 보내고 결과를 그리는 데 시간이 걸립니다.
// 방법: setTimeout을 Promise로 감쌉니다.
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 목적: 비어 있는 포트를 하나 얻습니다.
// 이유: 브라우저 원격 제어(DevTools) 포트가 다른 프로그램과 겹치면 안 됩니다.
// 방법: 0번으로 잠깐 열어 받은 포트를 닫고 돌려줍니다.
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// 목적: 헤드리스 브라우저를 띄우고 DevTools 포트가 열릴 때까지 기다립니다.
// 이유: npm 패키지 없이 화면을 시험하려고 브라우저를 직접 원격 제어합니다(DEC-02).
// 방법: 임시 프로필로 --headless=new를 띄우고 /json/version이 답할 때까지 확인합니다. 출석 기기 탭을 연 뒤에는 현황판 탭이 뒤로 가는데, Chrome이 뒤에 있는 탭의 타이머를 늦춰 2초 폴링이 55초 만에 돈 적이 있어(2026-12-11) 그 제한을 끕니다. TV의 현황판은 늘 앞에 있으니 실제 사용과도 맞습니다.
async function startBrowser(profileDir) {
  const port = await freePort();
  const child = spawn(BROWSER, [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--disable-background-timer-throttling', '--disable-features=IntensiveWakeUpThrottling',
    'about:blank',
  ], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/json/version`);
      return { port, child };
    } catch {
      await wait(200);
    }
  }
  child.kill();
  throw new Error('브라우저가 켜지지 않았어요');
}

// 목적: 새 탭을 열어 주소로 이동하고, 그 탭에서 스크립트를 실행하는 도구를 돌려줍니다.
// 이유: 시험이 화면 안의 버튼을 누르고 글자를 읽어야 합니다.
// 방법: DevTools 프로토콜로 탭을 만들고 WebSocket으로 명령을 보냅니다. 페이지 예외는 errors에 모으고, confirm 창은 자동으로 확인합니다. 인쇄 시험이 쓰도록 send도 돌려줍니다.
async function openTab(cdpPort, url, { width, height, mobile }, errors) {
  const target = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }));
  let id = 0;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((resolve) => {
    id += 1;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
    if (msg.method === 'Runtime.exceptionThrown') errors.push(`${url}: ${msg.params.exceptionDetails.exception?.description}`);
    // CSP가 막은 스크립트·스타일은 예외가 아니라 콘솔 오류로만 나옵니다. 네트워크 오류(favicon 404, 일부러 낸 400)는 뺍니다.
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error' && msg.params.entry.source !== 'network') {
      errors.push(`${url}: ${msg.params.entry.text}`);
    }
    if (msg.method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true });
  });
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const go = async (to) => {
    await send('Page.navigate', { url: to });
    await wait(1500);
  };
  await go(url);
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.result.exceptionDetails) throw new Error(`${expression}: ${res.result.exceptionDetails.exception?.description}`);
    return res.result.result.value;
  };
  return { evaluate, go, send, close: () => ws.close() };
}

// 목적: 명단 파일 자리에 파일 하나를 놓고 결과가 나올 때까지 기다립니다. 명단 넣기 창은 열지 않습니다.
// 이유: 같은 파일을 두 번 놓아도 결과 팝업이 겹치지 않는지 보려면, 창을 다시 열지 않고 놓는 단계만 따로 필요합니다(2026-12-24 R7).
// 방법: 바이트를 base64로 넘겨 페이지 안에서 File을 만들고, DataTransfer에 담아 #roster-drop에 drop 이벤트로 보냅니다. 글자는 UTF-8로 보냅니다.
async function dropRoster(tab, name, content) {
  const b64 = Buffer.from(content).toString('base64');
  await tab.evaluate(`{
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob('${b64}'), (c) => c.charCodeAt(0))], ${JSON.stringify(name)}));
    document.getElementById('roster-drop').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }`);
  await wait(700);
}

// 목적: 현황판의 명단 넣기 창을 열고 명단 파일 자리에 파일 하나를 놓은 뒤 결과 글을 읽습니다.
// 이유: 명단은 붙여넣기 칸 대신 파일로 받고, 읽은 결과는 저절로 열리는 팝업(#roster-result)에 보입니다(2026-12-23 요청 4, 2026-12-24 R7). 여러 시험이 같은 순서를 씁니다.
// 방법: open-paste를 눌러 창을 연 뒤 dropRoster로 놓고, 창 안 한 줄(#paste-preview)과 팝업 본문(#roster-result)의 글을 이어 돌려줍니다. 팝업이 없으면 뒤쪽은 빈 글입니다.
async function attachRoster(tab, name, content) {
  await tab.evaluate(`document.getElementById('open-paste').click()`);
  await dropRoster(tab, name, content);
  return tab.evaluate(`[document.getElementById('paste-preview').textContent, document.getElementById('roster-result')?.textContent ?? ''].join(' ')`);
}

// 목적: 가짜 명단 엑셀 파일(.xlsx)을 만듭니다.
// 이유: 현황판이 엑셀이 쓰는 모양(deflate 압축, 공유 문자열, 읽는 법, 숫자 칸, 인라인 글자, 수식 결과 글자, 시트 순서와 다른 관계 id, 절대 경로 Target)을 읽는지 봐야 합니다.
// 방법: sheets는 통합 문서 순서의 [시트 이름, 시트 XML의 <sheetData> 안쪽]입니다. 첫 시트를 일부러 rId2(절대 경로)로 두고, strings를 공유 문자열로 넣어 storedZip의 deflate로 묶습니다.
function rosterXlsx(sheets, strings) {
  const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const ids = sheets.map((_, i) => (i === 0 ? 2 : i === 1 ? 1 : i + 1));
  const deflate = { deflate: true };
  return storedZip([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>', deflate],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`, deflate],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets>${sheets.map(([name], i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="rId${ids[i]}"/>`).join('')}</sheets></workbook>`, deflate],
    ['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${PKG}">${sheets.map((_, i) => `<Relationship Id="rId${ids[i]}" Type="${REL}/worksheet" Target="${i === 0 ? '/xl/' : ''}worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId9" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`, deflate],
    ['xl/sharedStrings.xml', `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="${MAIN}" count="${strings.length}" uniqueCount="${strings.length}">${strings.join('')}</sst>`, deflate],
    ...sheets.map(([, data], i) => [`xl/worksheets/sheet${i + 1}.xml`, `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${MAIN}"><sheetData>${data}</sheetData></worksheet>`, deflate]),
  ]);
}

describe('화면', { skip: BROWSER ? false : 'Chrome이나 Edge가 없어요' }, () => {
  let server;
  let api;
  let browser;
  let profileDir;
  let board;
  let kiosk;
  const errors = [];

  before(async () => {
    server = await startServer();
    api = clients(server.port);
    profileDir = makeTempDir();
    browser = await startBrowser(profileDir);
    board = await openTab(browser.port, `http://localhost:${server.port}/`, { width: 1920, height: 1080, mobile: false }, errors);
  });

  after(async () => {
    board?.close();
    kiosk?.close();
    if (browser) {
      browser.child.kill();
      await wait(500);
    }
    await server.stop();
    removeDir(server.dir);
    try {
      removeDir(profileDir);
    } catch {
      // 브라우저가 프로필 파일을 늦게 놓을 때가 있습니다. 임시 폴더라 남아도 해가 없습니다.
    }
  });

  // 목적: 표 글자를 UTF-8 텍스트 파일로 명단 파일 자리에 놓고 미리보기 결과를 읽습니다.
  // 이유: 명단 시험 여러 개가 같은 순서를 씁니다.
  // 방법: attachRoster에 '명단.txt'로 넘깁니다.
  const paste = (text) => attachRoster(board, '명단.txt', text);

  it('빈 명단에서도 학생 추가 칸을 그려요', async () => {
    assert.equal(await board.evaluate(`document.querySelectorAll('.cell.add').length`), 1);
  });

  it('입력칸은 크기를 끌어 바꿀 수 없어요', async () => {
    const resizable = await board.evaluate(`[...document.querySelectorAll('textarea, input, select')].filter((el) => getComputedStyle(el).resize !== 'none').map((el) => el.id)`);
    assert.deepEqual(resizable, []);
  });

  it('칸 색은 미등원 회색, 등원 초록, 하원 빨강이에요', async () => {
    const colours = await board.evaluate(`['absent', 'in', 'out'].map((k) => { const d = document.createElement('div'); d.className = 'cell ' + k; document.body.append(d); const c = getComputedStyle(d).backgroundColor; d.remove(); return c; })`);
    assert.deepEqual(colours, ['rgb(107, 107, 107)', 'rgb(23, 138, 72)', 'rgb(201, 60, 60)']);
  });

  it('머리줄 위 줄에 오늘 날짜와 시각을 보여 줘요', async () => {
    assert.match(await board.evaluate(`document.getElementById('clock').textContent`), /^\d{1,2}월 \d{1,2}일\([일월화수목금토]\) \d\d:\d\d$/);
  });

  it('머리줄을 접으면 위로 올라가 칸이 커지고, 다시 누르면 펼쳐져요', async () => {
    // 목적: 접기 버튼, 머리줄, 학생 칸 영역의 지금 모습을 읽습니다.
    // 이유: 접기 전후와 펼친 뒤를 같은 값으로 비교합니다.
    // 방법: 크기는 getBoundingClientRect, 숨김은 계산된 visibility로 봅니다.
    const read = () => board.evaluate(`(() => { const b = document.getElementById('head-toggle').getBoundingClientRect(); return { body: document.getElementById('head-body').getBoundingClientRect().height, grid: document.getElementById('grid').getBoundingClientRect().height, paste: getComputedStyle(document.getElementById('open-paste')).visibility, label: document.getElementById('head-toggle').textContent, expanded: document.getElementById('head-toggle').getAttribute('aria-expanded'), toggleTop: b.top, toggleBottom: b.bottom }; })()`);
    const open = await read();
    assert.ok(open.body > 50);
    assert.equal(open.label, '▲ 접기');
    await board.evaluate(`document.getElementById('head-toggle').click()`);
    await wait(250);
    const moving = await read();
    assert.ok(moving.body > 0 && moving.body < open.body, '한 번에 사라지지 않고 천천히 올라가요');
    await wait(700);
    const closed = await read();
    assert.equal(closed.body, 0);
    assert.equal(closed.paste, 'hidden', '접힌 버튼은 Tab으로도 잡히지 않아요');
    assert.equal(closed.label, '▼ 펼치기');
    assert.equal(closed.expanded, 'false');
    assert.ok(closed.toggleTop >= 0 && closed.toggleBottom > 10, '펼치기 버튼은 화면 맨 위에 남아요');
    assert.ok(closed.grid > open.grid + 50, '학생 칸 영역이 커져요');
    await board.evaluate(`document.getElementById('head-toggle').click()`);
    await wait(900);
    const reopened = await read();
    assert.equal(reopened.body, open.body);
    assert.equal(reopened.paste, 'visible');
    assert.equal(reopened.label, '▲ 접기');
  });

  it('키보드 ↑는 머리줄을 접고 ↓는 펴며, 이미 그 상태면 그대로예요', async () => {
    // 목적: 실제 키보드로 화살표 키 하나를 누르고, 접기 움직임이 끝난 뒤 머리줄이 접혔는지 읽습니다.
    // 이유: ↑와 ↓를 여러 번 눌러도 상태가 뒤집히지 않는지 같은 순서로 봅니다.
    // 방법: 포커스를 입력칸 밖으로 뺀 뒤 CDP로 keyDown·keyUp을 보내고 0.9초 기다립니다.
    const press = async (key, code) => {
      await board.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code });
      await board.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code });
      await wait(900);
      return board.evaluate(`document.getElementById('head').classList.contains('collapsed')`);
    };
    await board.evaluate(`document.activeElement.blur()`);
    assert.equal(await press('ArrowUp', 38), true, '↑로 접혀요');
    assert.equal(await press('ArrowUp', 38), true, '한 번 더 눌러도 접힌 채예요');
    assert.equal(await board.evaluate(`document.getElementById('head-toggle').textContent`), '▼ 펼치기');
    assert.equal(await press('ArrowDown', 40), false, '↓로 펴져요');
    assert.equal(await press('ArrowDown', 40), false, '한 번 더 눌러도 펴진 채예요');
  });

  it('접기 버튼은 머리줄이나 그 자리에 마우스를 올렸을 때만 천천히 보이고, 접힌 뒤에도 맨 위 가운데에 올리면 보여요', async () => {
    // 목적: 실제 마우스를 한 점으로 옮긴 뒤 접기 버튼이 얼마나 보이는지 읽습니다.
    // 이유: 숨김과 나타남은 hover로 정해져서 실제 마우스 위치가 필요합니다.
    // 방법: CDP로 마우스를 옮기고, 0.35초 나타남이 끝나도록 기다린 뒤 계산된 opacity를 봅니다.
    const opacityAt = async (x, y) => {
      await board.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await wait(600);
      return board.evaluate(`getComputedStyle(document.getElementById('head-toggle')).opacity`);
    };
    const toggleCenter = () => board.evaluate(`(() => { const r = document.getElementById('head-toggle').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    assert.equal(await opacityAt(960, 900), '0', '학생 칸 위에서는 숨어요');
    assert.equal(await opacityAt(960, 20), '1', '머리줄에 올리면 보여요');
    await board.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 960, y: 900 });
    await board.evaluate(`document.getElementById('head-toggle').click()`);
    await wait(900);
    assert.equal(await opacityAt(960, 900), '0', '접힌 뒤 학생 칸 위에서는 숨어요');
    const spot = await toggleCenter();
    assert.equal(await opacityAt(spot.x, spot.y), '1', '접힌 뒤 맨 위 가운데에 올리면 보여요');
    await board.evaluate(`document.getElementById('head-toggle').click()`);
    await wait(900);
    await board.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 1075 });
  });

  it('학원 이름이 없으면 옅은 안내가 보이고, 누르면 그 자리에서 고쳐 Enter로 저장하며 Esc는 취소해요', async () => {
    assert.equal(await board.evaluate(`document.getElementById('academy').textContent`), '학원 이름 넣기');
    assert.equal(await board.evaluate(`document.getElementById('academy').classList.contains('placeholder')`), true);
    // 목적: 학원 이름 입력칸을 열고 값을 넣은 뒤 키 하나를 누릅니다.
    // 이유: 저장(Enter)과 취소(Esc)를 같은 순서로 시험합니다.
    // 방법: 버튼을 눌러 입력칸을 열고, 값을 바꾼 뒤 그 입력칸에 keydown을 보냅니다.
    const type = (value, key) => board.evaluate(`{ document.getElementById('academy').click(); const i = document.querySelector('.academy-input'); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true })); }`);
    await board.evaluate(`document.getElementById('academy').click()`);
    assert.equal(await board.evaluate(`document.activeElement.className`), 'academy-input', '누르면 바로 입력할 수 있어요');
    await board.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    assert.equal(await board.evaluate(`document.querySelectorAll('.academy-input').length`), 0, 'Esc로 닫혀요');
    await type('한빛학원', 'Enter');
    await wait(600);
    assert.equal((await api.teacher('/api/state')).json.academyName, '한빛학원');
    assert.equal(await board.evaluate(`document.getElementById('academy').textContent`), '한빛학원');
    assert.equal(await board.evaluate(`document.getElementById('academy').classList.contains('placeholder')`), false);
    await type('다른학원', 'Escape');
    await wait(600);
    assert.equal((await api.teacher('/api/state')).json.academyName, '한빛학원', 'Esc는 저장하지 않아요');
    assert.equal(await board.evaluate(`document.querySelectorAll('.academy-input').length`), 0);
  });

  it('학생 줄 없이 제목 줄만 있는 파일이면 무엇을 확인할지 알려 줘요', async () => {
    const text = await paste('이름\t휴대폰\n');
    assert.match(text, /읽은 파일: 명단\.txt/);
    assert.match(text, /명단 파일에서 학생 이름을 찾지 못했습니다/);
    assert.match(text, /맨 위 5줄 안에 '이름' 칸 제목이 있고, 그 아래 줄에 학생 이름이 있는지 확인해 주세요/);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('창 안내 문구는 낱말 중간에서 줄을 바꾸지 않아요', async () => {
    assert.equal(await board.evaluate(`getComputedStyle(document.querySelector('dialog .note')).wordBreak`), 'keep-all');
  });

  it('엑셀에서 저장한 텍스트 형식(CRLF, 줄 번호 칸)을 읽어 휴대폰 칸을 골라요', async () => {
    const text = await paste('번호\t이름\t학교\t학년\t휴대폰 번호\t반\r\n1\t사아자\t가학교\t3\t010-5555-6666\t3시 타임\r\n2\t차카타\t가학교\t4\t01077778888\t7시 타임\r\n');
    assert.match(text, /가져올 칸: 이름, 번호, 반/);
    assert.match(text, /추가할 학생 2명/);
    assert.doesNotMatch(text, /읽지 못한/);
    await board.evaluate(`document.getElementById('roster-apply').click()`);
    await wait(800);
    const sa = (await api.teacher('/api/state')).json.students.find((s) => s.name === '사아자');
    assert.equal(sa.phone, '01055556666');
    assert.equal(await board.evaluate(`document.getElementById('paste-dialog').open`), false);
  });

  it('구글 스프레드시트 형식(LF)과 줄바꿈이 든 따옴표 칸을 읽어요', async () => {
    assert.match(await paste('이름\t휴대폰\t타임\n파하가\t01099990000\t3시 타임\n'), /추가할 학생 1명/);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
    const quoted = await paste('이름\t타임\n"하나\n둘"\t3시 타임\n');
    assert.match(quoted, /추가할 학생 1명/);
    assert.match(quoted, /하나 둘/);
    assert.doesNotMatch(quoted, /"/);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('엑셀 파일(.xlsx)은 첫 시트를 읽고, 숫자로 저장된 번호에 맨 앞 0을 붙이며, 줄 번호는 엑셀의 행 번호예요', async () => {
    const strings = [
      '<si><t>이름</t></si>',
      '<si><t xml:space="preserve"> 휴대폰 </t></si>',
      '<si><t>반</t></si>',
      '<si><t>누리</t><rPh sb="0" eb="2"><t>ヌリ</t></rPh></si>',
      '<si><r><t>3시</t></r><r><rPr><b/></rPr><t xml:space="preserve"> 타임</t></r></si>',
      '<si><t>다른시트</t></si>',
      '<si><t>가나다라마바사아자차카타파</t></si>',
    ];
    const roster = [
      '<row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>1</v></c><c r="C2" t="s"><v>2</v></c></row>',
      '<row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>1012340001</v></c><c r="C3" t="s"><v>4</v></c></row>',
      '<row r="4"><c r="A4" t="inlineStr"><is><t>보람</t></is></c><c r="B4" t="str"><f>"010-1234-0002"</f><v>010-1234-0002</v></c></row>',
      '<row r="5"><c r="A5" s="1"/></row>',
      '<row r="6"><c r="A6" t="s"><v>6</v></c><c r="C6" t="s"><v>4</v></c></row>',
    ].join('');
    const file = rosterXlsx([['명단', roster], ['다른', '<row r="1"><c r="A1" t="s"><v>5</v></c></row>']], strings);
    const text = await attachRoster(board, '명단.xlsx', file);
    assert.match(text, /읽은 파일: 명단\.xlsx/);
    assert.match(text, /가져올 칸: 이름, 번호, 반/);
    assert.match(text, /추가할 학생 2명/);
    assert.doesNotMatch(text, /ヌリ|다른시트/, '읽는 법과 다른 시트는 읽지 않아요');
    assert.match(text, /읽지 못한 줄 1개/);
    assert.match(text, /6번째 줄:/, '엑셀의 행 번호로 알려 줘요');
    assert.deepEqual(await board.evaluate('pastedRows'), [
      ['누리', '01012340001', '3시 타임'],
      ['보람', '010-1234-0002', ''],
      ['가나다라마바사아자차카타파', '', '3시 타임'],
    ]);
    assert.equal(await board.evaluate(`document.getElementById('roster-apply').disabled`), false);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('텍스트 파일은 UTF-16(엑셀의 유니코드 텍스트), euc-kr, 쉼표로 나눈 것도 읽어요', async () => {
    const tsv = '이름\t휴대폰\t반\r\n누리\t01012340009\t3시 타임\r\n';
    await attachRoster(board, '유니코드.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(tsv, 'utf16le')]));
    assert.deepEqual(await board.evaluate('pastedRows'), [['누리', '01012340009', '3시 타임']]);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
    // 위 tsv를 Windows의 949 코드 페이지(euc-kr)로 바꾼 바이트입니다
    await attachRoster(board, '한글.txt', Buffer.from('c0ccb8a709c8deb4ebc6f909b9dd0d0ab4a9b8ae0930313031323334303030390933bdc320c5b8c0d30d0a', 'hex'));
    assert.deepEqual(await board.evaluate('pastedRows'), [['누리', '01012340009', '3시 타임']]);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
    await attachRoster(board, '쉼표.txt', `${String.fromCodePoint(0xfeff)}이름,휴대폰,반\n누리,01012340009,"3시 타임, 7시 타임"\n`);
    assert.deepEqual(await board.evaluate('pastedRows'), [['누리', '01012340009', '3시 타임, 7시 타임']]);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('"파일 고르기"는 브라우저의 파일 창을 열고, 고른 파일을 읽어요', async () => {
    await board.evaluate(`document.getElementById('open-paste').click()`);
    const opens = await board.evaluate(`{ const input = document.getElementById('roster-input'); let opened = false; input.click = () => { opened = true; }; document.getElementById('roster-pick').click(); delete input.click; [opened, input.accept]; }`);
    assert.deepEqual(opens, [true, '.xlsx,.txt']);
    const dir = makeTempDir();
    try {
      const file = path.join(dir, '고른 명단.txt');
      fs.writeFileSync(file, '이름\t휴대폰\n누리\t010-1234-0009\n');
      const { result } = await board.send('Runtime.evaluate', { expression: `document.getElementById('roster-input')` });
      await board.send('DOM.enable');
      await board.send('DOM.getDocument');
      await board.send('DOM.setFileInputFiles', { files: [file], objectId: result.result.objectId });
      await wait(700);
      const text = await board.evaluate(`[document.getElementById('paste-preview').textContent, document.getElementById('roster-result').textContent].join(' ')`);
      assert.match(text, /읽은 파일: 고른 명단\.txt/);
      assert.match(text, /추가할 학생 1명/);
      assert.equal(await board.evaluate(`document.getElementById('roster-input').value`), '', '같은 파일을 다시 골라도 읽게 비워 둬요');
    } finally {
      removeDir(dir);
    }
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('명단 파일 자리에 놓은 파일은 브라우저가 열지 않고, 엑셀·텍스트가 아니거나 읽을 수 없는 파일은 안내만 해요', async () => {
    assert.deepEqual(await board.evaluate(`[document.getElementById('open-paste').textContent, document.getElementById('paste-title').textContent]`), ['명단 넣기', '명단 넣기'], '붙여넣을 칸이 없어 이름도 "명단 넣기"예요(2026-12-23)');
    await board.evaluate(`document.getElementById('open-paste').click()`);
    assert.deepEqual(
      await board.evaluate(`[...document.querySelectorAll('#paste-dialog .section-title')].map((el) => el.textContent)`),
      ['학원 명부', '전화번호, 반 명부 추가'],
      '명단 파일 칸의 제목은 "전화번호, 반 명부 추가"예요(2026-12-24)',
    );
    const prevented = await board.evaluate(`{
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], '명단.xls'));
      const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true });
      document.getElementById('roster-drop').dispatchEvent(ev);
      ev.defaultPrevented;
    }`);
    assert.equal(prevented, true);
    await wait(300);
    assert.match(await board.evaluate(`document.getElementById('paste-preview').textContent`), /엑셀 파일\(\.xlsx\)이나 텍스트 파일\(\.txt\)만 첨부할 수 있습니다/);
    assert.equal(await board.evaluate(`location.pathname`), '/');
    const broken = await attachRoster(board, '깨진 명단.xlsx', 'not a zip file');
    assert.match(broken, /엑셀 파일을 읽을 수 없습니다\. 암호가 걸려 있으면 풀고/);
    assert.equal(await board.evaluate(`document.getElementById('roster-apply').disabled`), true);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('현황판이 학생 칸, 이름 위 반 이름, 번호 없음 표시, 반 선택을 그려요', async () => {
    await board.go(`http://localhost:${server.port}/`);
    assert.equal(await board.evaluate(`document.querySelectorAll('.cell[data-id]').length`), 2);
    assert.deepEqual(await board.evaluate(`[...document.querySelectorAll('.cell[data-id]')].map((c) => c.querySelector('.classes')?.textContent ?? '')`), ['3시 타임', '7시 타임']);
    assert.equal(await board.evaluate(`document.querySelector('.cell[data-id] .classes').nextElementSibling.className`), 'name', '반 이름은 이름 바로 위에 있어요');
    assert.equal(await board.evaluate(`[...document.getElementById('class-filter').options].map((o) => o.text).join('|')`), '반 전체|3시 타임|7시 타임');
    await board.evaluate(`document.querySelector('.cell[data-id] .toggle').click()`);
    await wait(500);
    assert.match(await board.evaluate(`document.querySelector('.cell[data-id] .status').textContent`), /^등원 \d\d:\d\d$/);
    assert.match(await board.evaluate(`document.querySelector('.cell[data-id] .toggle').getAttribute('aria-label')`), /^사아자\(3시 타임\) 등원 \d\d:\d\d\. /, '화면 읽기에도 반 이름이 들어가요');
  });

  it('학원 이름을 고치다 학생 칸을 눌러 끝내도 그 학생 출석은 바뀌지 않고, 끝난 뒤의 클릭은 출석을 바꿔요', async () => {
    const id = Number(await board.evaluate(`document.querySelectorAll('.cell[data-id]')[1].dataset.id`));
    const status = async () => (await api.teacher('/api/state')).json.students.find((s) => s.id === id).status;
    // 목적: 두 번째 학생 칸 가운데를 실제 마우스로 한 번 누릅니다.
    // 이유: 고치던 입력칸이 포커스를 잃는 순서까지 실제 클릭과 같아야 합니다.
    // 방법: 칸의 가운데 좌표를 구해 CDP로 이동, 누름, 뗌을 보냅니다.
    const clickCell = async () => {
      const box = await board.evaluate(`(() => { const r = document.querySelectorAll('.cell[data-id]')[1].getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await board.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await wait(600);
    };
    const before = await status();
    await board.evaluate(`document.getElementById('academy').click()`);
    await clickCell();
    assert.equal(await status(), before, '입력을 끝낸 클릭이 출석을 바꿨어요');
    await board.evaluate(`document.querySelector('.academy-input')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await clickCell();
    assert.notEqual(await status(), before, '편집이 끝난 뒤의 클릭은 출석을 바꿔야 해요');
    const today = (await api.teacher('/api/state')).json.today;
    await api.teacher('/api/records/edit', { date: today, id, visits: [] });
    await wait(2500);
  });

  it('출석 기기 창이 등록 코드와 QR을 보여 주고, 기기 화면에서 등록돼요', async () => {
    await board.evaluate(`document.getElementById('open-devices').click(); document.getElementById('pair-start').click()`);
    await wait(500);
    const code = await board.evaluate(`document.getElementById('pair-code').textContent`);
    assert.match(code, /^\d{6}$/);
    assert.ok(await board.evaluate(`Boolean(document.querySelector('#device-qr svg'))`));

    kiosk = await openTab(browser.port, `http://127.0.0.1:${server.port}/k`, { width: 412, height: 915, mobile: true }, errors);
    assert.equal(await kiosk.evaluate(`document.getElementById('entry-title').textContent`), '출석 기기 등록');
    await kiosk.evaluate(`${JSON.stringify(code)}.split('').forEach((d) => document.querySelector('.key[data-key="' + d + '"]').click())`);
    await wait(600);
    assert.match(await kiosk.evaluate(`document.getElementById('entry-message').textContent`), /등록됐어요/);
    assert.equal(await kiosk.evaluate(`document.getElementById('entry-message').classList.contains('ok')`), true, '등록 성공 안내는 경고색이 아니에요');
    assert.equal(await kiosk.evaluate(`(() => { const r = document.getElementById('result'); const before = r.className; r.className = 'screen out'; const c = getComputedStyle(r).backgroundColor; r.className = before; return c; })()`), 'rgb(201, 60, 60)', '출석 기기의 하원 결과도 빨강이에요');
    await kiosk.go(`http://127.0.0.1:${server.port}/k`);
    assert.equal(await kiosk.evaluate(`document.getElementById('entry-title').textContent`), '출석', '새로고침해도 등록이 남아요');
    assert.equal(await kiosk.evaluate(`document.getElementById('brand').hidden`), false);
    assert.equal(await kiosk.evaluate(`document.getElementById('brand').textContent`), '한빛학원 출석', '위쪽 띠에 학원 이름이 보여요');
    assert.ok(await kiosk.evaluate(`document.documentElement.scrollHeight <= innerHeight`), '폰 화면에서 스크롤이 없어요');
    assert.equal(await kiosk.evaluate(`document.getElementById('entry-text').textContent`), '휴대폰번호 뒷 4자리 입력');
    assert.deepEqual(await kiosk.evaluate(`['1', 'clear'].map((k) => getComputedStyle(document.querySelector('.key[data-key="' + k + '"]')).backgroundColor)`), ['rgb(227, 223, 214)', 'rgb(35, 49, 63)'], '숫자 키와 지우기 키는 색이 달라요');

    await wait(2500);
    assert.equal(await board.evaluate(`document.getElementById('pair-code').textContent`), '');
    assert.equal(await board.evaluate(`document.querySelectorAll('#device-list li').length`), 1);
    await board.evaluate(`document.getElementById('devices-dialog').close()`);
  });

  it('출석 기기 창에서 등록 취소 왼쪽의 이름 수정으로 기기 이름을 바꾸고, Esc는 창을 닫지 않고 취소만 해요', async () => {
    // 목적: 선택자로 찾은 요소의 가운데를 실제 마우스로 한 번 누릅니다.
    // 이유: 입력칸이 포커스를 얻고 잃는 순서가 실제 클릭과 같아야 합니다. 사람 손처럼 누른 채 잠깐 있어야 누르는 사이에 생기는 일까지 드러납니다.
    // 방법: 가운데 좌표를 구해 CDP로 이동, 누름, holdMs만큼 기다림, 뗌을 보냅니다.
    const clickAt = async (selector, holdMs = 0) => {
      const box = await board.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      const mouse = (type) => board.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await mouse('mouseMoved');
      await mouse('mousePressed');
      await wait(holdMs);
      await mouse('mouseReleased');
      await wait(300);
    };
    const key = async (keyName, code) => {
      await board.send('Input.dispatchKeyEvent', { type: 'keyDown', key: keyName, code: keyName, windowsVirtualKeyCode: code });
      await board.send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code: keyName, windowsVirtualKeyCode: code });
      await wait(600);
    };
    await board.evaluate(`document.getElementById('open-devices').click()`);
    await wait(300);
    assert.deepEqual(await board.evaluate(`[...document.querySelectorAll('#device-list li button')].map((b) => b.textContent)`), ['이름 수정', '등록 취소']);

    await clickAt('#device-list button[data-act="rename"]');
    assert.equal(await board.evaluate(`document.activeElement.value`), '기기 1');
    await board.send('Input.insertText', { text: '입구 갤럭시' });
    await wait(2500);
    assert.equal(await board.evaluate(`document.activeElement.value`), '입구 갤럭시', '입력 중에는 폴링이 목록을 다시 그리지 않아요');
    await key('Enter', 13);
    assert.equal((await api.teacher('/api/state')).json.devices[0].label, '입구 갤럭시');
    assert.match(await board.evaluate(`document.querySelector('#device-list span.grow').textContent`), /^입구 갤럭시 \(등록일 /);

    await clickAt('#device-list button[data-act="rename"]');
    await board.send('Input.insertText', { text: '창가' });
    await key('Escape', 27);
    assert.equal(await board.evaluate(`document.getElementById('devices-dialog').open`), true, 'Esc는 창을 닫지 않아요');
    assert.equal(await board.evaluate(`document.querySelectorAll('#device-list input').length`), 0);
    assert.equal((await api.teacher('/api/state')).json.devices[0].label, '입구 갤럭시', 'Esc는 저장하지 않아요');

    // 이름을 고치다 다른 줄 버튼을 누르면, 누른 사이에 저장 응답이 와도 그 클릭이 사라지지 않아야 한다(2026-12-11 재현).
    await pairDevice(api);
    await wait(2500);
    assert.equal(await board.evaluate(`document.querySelectorAll('#device-list li').length`), 2);
    await clickAt('#device-list li:nth-child(1) button[data-act="rename"]');
    await board.send('Input.insertText', { text: '입구' });
    await clickAt('#device-list li:nth-child(2) button[data-act="rename"]', 150);
    assert.equal((await api.teacher('/api/state')).json.devices[0].label, '입구', '고치던 이름은 저장돼요');
    assert.equal(await board.evaluate(`document.querySelectorAll('#device-list li:nth-child(2) input').length`), 1, '누른 버튼의 클릭이 사라지지 않아요');
    await key('Escape', 27);
    const extra = (await api.teacher('/api/state')).json.devices.at(-1).id;
    await api.teacher('/api/devices/revoke', { id: extra });
    await board.evaluate(`document.getElementById('devices-dialog').close()`);
  });

  it('출석 기기에서 출석하면 결과를 보여 주고 현황판에 나타나요', async () => {
    // 목적: 출석 기기 화면에서 숫자 키를 차례로 누릅니다.
    // 이유: 학생이 키패드를 누르는 것과 같은 경로로 시험합니다.
    // 방법: 숫자마다 data-key가 같은 버튼을 클릭합니다.
    const press = (digits) => kiosk.evaluate(`'${digits}'.split('').forEach((d) => document.querySelector('.key[data-key="' + d + '"]').click())`);
    // 사아자는 앞 시험에서 현황판으로 등원시켰으니 반복 구간(3분)에 걸릴 수 있습니다. 아직 오지 않은 차카타로 시험합니다.
    await press('8888');
    await wait(600);
    assert.equal(await kiosk.evaluate(`document.getElementById('result-big').textContent`), '차카타 등원했어요');
    await kiosk.evaluate(`document.getElementById('result').click()`);
    await press('0000');
    await wait(600);
    assert.equal(await kiosk.evaluate(`document.getElementById('result-big').textContent`), '등록되지 않은 번호예요');
    await kiosk.evaluate(`document.getElementById('result').click()`);

    await wait(2500);
    const cls = await board.evaluate(`[...document.querySelectorAll('.cell[data-id]')].find((c) => c.textContent.includes('차카타')).className`);
    assert.match(cls, /\bin\b/);
  });

  // 목적: 정보 창의 오늘 시각 시험들이 함께 쓰는 도구입니다.
  // 이유: 세 시험이 같은 학생(차카타)의 정보 창을 열고, 창의 줄과 서버의 오늘 방문을 비교합니다.
  // 방법: 오늘 날짜와 학생 id는 서버 상태에서 읽고, 방문은 기록 API에서, 창의 줄은 입력칸 값에서 읽습니다.
  const todayTools = async () => {
    const { today, students } = (await api.teacher('/api/state')).json;
    const id = students.find((s) => s.name === '차카타').id;
    return {
      id,
      visits: async () => (await api.teacher(`/api/records?month=${today.slice(0, 7)}`)).json.days[today]?.[id] ?? [],
      rows: () => board.evaluate(`[...document.querySelectorAll('#today-rows .visit-row')].map((r) => [r.querySelector('[data-role="in"]').value, r.querySelector('[data-role="out"]').value])`),
      error: () => board.evaluate(`document.getElementById('today-error').textContent`),
      open: async () => {
        await board.evaluate(`document.querySelector('.cell[data-id="${id}"] [data-act="info"]').click()`);
        await wait(600);
      },
      setIn: (value) => board.evaluate(`document.querySelector('#today-rows [data-role="in"]').value = '${value}'`),
      setOut: (value) => board.evaluate(`document.querySelector('#today-rows [data-role="out"]').value = '${value}'`),
      save: async () => {
        await board.evaluate(`document.getElementById('today-save').click()`);
        await wait(800);
      },
    };
  };

  it('정보 창에서 오늘 시각을 고치면 현황판과 기록에 반영되고, 잘못된 순서는 창 안에 사유를 보여 줘요', async () => {
    const t = await todayTools();
    await t.open();
    assert.deepEqual(await t.rows(), (await t.visits()).map((v) => [v.in, v.out ?? '']), '창을 열면 오늘 방문이 줄로 보여요');
    assert.equal((await t.rows()).length, 1);

    await t.setIn('00:01');
    await t.save();
    assert.deepEqual(await t.visits(), [{ in: '00:01', out: null }]);
    assert.equal(await t.error(), '');
    assert.equal(await board.evaluate(`document.querySelector('.cell[data-id="${t.id}"] .status').textContent`), '등원 00:01', '현황판 칸에도 고친 시각이 보여요');

    await t.setOut('00:00');
    await t.save();
    assert.match(await t.error(), /하원 시각이 등원 시각보다 빠릅니다/);
    assert.deepEqual(await t.visits(), [{ in: '00:01', out: null }], '틀린 시각은 저장되지 않아요');

    for (let i = 0; i < 12; i++) await board.evaluate(`document.getElementById('today-add').click()`);
    assert.equal((await t.rows()).length, 10, '방문 줄은 10줄까지예요');
    await board.evaluate(`document.getElementById('student-dialog').close()`);
  });

  it('정보 창을 연 사이 출석 기기로 출석하면 저장하지 않고 창을 다시 열라고 알려 줘요', async () => {
    const t = await todayTools();
    await t.open();
    assert.equal(await t.error(), '', '다시 열면 앞의 오류 문구는 지워져요');
    assert.deepEqual(await t.rows(), [['00:01', '']]);

    await kiosk.evaluate(`'8888'.split('').forEach((d) => document.querySelector('.key[data-key="' + d + '"]').click())`);
    await wait(600);
    assert.equal(await kiosk.evaluate(`document.getElementById('result-big').textContent`), '차카타 하원했어요');
    await kiosk.evaluate(`document.getElementById('result').click()`);
    const [{ out }] = await t.visits();
    assert.match(out, /^\d\d:\d\d$/);

    await t.setIn('00:05');
    await t.save();
    assert.equal(await t.error(), '수정 도중 학생이 출결을 한 관계로, 수정하는 창을 닫고 다시 열어 수정해 주세요.');
    assert.deepEqual(await t.visits(), [{ in: '00:01', out }], '출석 기기로 찍은 하원이 지워지지 않아요');

    await board.evaluate(`document.getElementById('student-dialog').close()`);
    await t.open();
    assert.deepEqual(await t.rows(), [['00:01', out]], '다시 열면 새 출석이 보여요');
    await t.setIn('00:05');
    await t.save();
    assert.equal(await t.error(), '');
    assert.deepEqual(await t.visits(), [{ in: '00:05', out }]);
    await board.evaluate(`document.getElementById('student-dialog').close()`);
  });

  it('정보 창에서 오늘 방문을 모두 지우고 저장하면 먼저 묻고, 확인하면 오늘 기록을 지워요', async () => {
    const t = await todayTools();
    await t.open();
    await board.evaluate(`{ window.askedConfirm = []; window.confirm = (text) => { window.askedConfirm.push(text); return true; }; }`);
    await board.evaluate(`document.querySelectorAll('#today-rows .visit-row button').forEach((b) => b.click())`);
    await t.save();
    assert.deepEqual(await board.evaluate(`window.askedConfirm`), ['오늘 기록을 모두 지울까요?']);
    assert.deepEqual(await t.visits(), []);
    assert.match(await board.evaluate(`document.querySelector('.cell[data-id="${t.id}"]').className`), /\babsent\b/, '현황판 칸이 미등원으로 돌아가요');
    await board.evaluate(`document.getElementById('student-dialog').close()`);
  });

  // 목적: 정보 창을 "닫기"와 Esc로 닫는 시험들이 함께 쓰는 도구입니다.
  // 이유: 번호와 오늘 시각을 쓰고 저장 버튼 없이 닫는 원장의 손동작(2026-12-23 피드백)을 실제 마우스와 키 입력으로 재현합니다.
  // 방법: 오늘 시각 도구에 서버의 번호 읽기, 번호 칸 쓰기, 실제 클릭, 실제 Esc, confirm 답 정하기를 더합니다.
  const infoTools = async () => {
    const t = await todayTools();
    const student = async () => (await api.teacher('/api/state')).json.students.find((s) => s.id === t.id);
    return {
      ...t,
      phone: async () => (await student()).phone,
      rev: async () => (await api.teacher('/api/state')).json.rev,
      phoneValue: () => board.evaluate(`document.getElementById('phone-input').value`),
      phoneError: () => board.evaluate(`document.getElementById('phone-error').textContent`),
      dialogOpen: () => board.evaluate(`document.getElementById('student-dialog').open`),
      typePhone: async (text) => {
        await board.evaluate(`{ const i = document.getElementById('phone-input'); i.focus(); i.select(); }`);
        await board.send('Input.insertText', { text });
      },
      answerConfirm: (answer) => board.evaluate(`{ window.askedConfirm = []; window.confirm = (text) => { window.askedConfirm.push(text); return ${answer}; }; }`),
      asked: () => board.evaluate(`window.askedConfirm`),
      clickClose: async () => {
        const box = await board.evaluate(`(() => { const r = document.querySelector('#student-dialog [data-close]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await board.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
        await wait(900);
      },
      pressEsc: async () => {
        await board.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await board.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await wait(900);
      },
    };
  };

  it('정보 창에서 번호를 쓰고 번호 저장 없이 닫기나 Esc로 닫아도 번호가 저장돼요', async () => {
    const t = await infoTools();
    const original = await t.phone();
    try {
      await t.open();
      await t.typePhone('010-2222-3333');
      await t.clickClose();
      assert.equal(await t.dialogOpen(), false, '저장되면 창이 닫혀요');
      assert.equal(await t.phone(), '01022223333', '닫기만 눌러도 번호가 저장돼요');

      await t.open();
      assert.equal(await t.phoneValue(), '01022223333', '다시 열면 저장된 번호가 보여요');
      await t.typePhone('01044445555');
      await t.pressEsc();
      assert.equal(await t.dialogOpen(), false);
      assert.equal(await t.phone(), '01044445555', 'Esc로 닫아도 번호가 저장돼요');
    } finally {
      await api.teacher('/api/phone', { id: t.id, phone: original });
    }
  });

  it('정보 창에서 잘못된 번호는 창 안에 사유를 보이고 닫히지 않으며, 바뀐 것이 없으면 요청 없이 닫혀요', async () => {
    const t = await infoTools();
    const original = await t.phone();
    await t.open();
    await t.typePhone('123');
    await t.clickClose();
    assert.equal(await t.dialogOpen(), true, '저장하지 못하면 창이 열린 채 남아요');
    assert.match(await t.phoneError(), /숫자 9~11자리/, '사유가 창 안에 보여요');
    assert.equal(await t.phone(), original, '잘못된 번호는 저장되지 않아요');
    await t.pressEsc();
    assert.equal(await t.dialogOpen(), true, 'Esc도 같은 이유로 닫히지 않아요');

    await t.typePhone(original);
    const rev = await t.rev();
    await t.clickClose();
    assert.equal(await t.dialogOpen(), false, '번호를 되돌리면 닫혀요');
    assert.equal(await t.rev(), rev, '바뀐 것이 없으면 서버에 쓰지 않아요');
    assert.equal(await t.phone(), original);

    await t.open();
    assert.equal(await t.phoneError(), '', '다시 열면 앞의 사유는 지워져요');
    await board.evaluate(`document.getElementById('phone-input').value = ''`);
    await t.clickClose();
    assert.equal(await t.dialogOpen(), false);
    assert.equal(await t.phone(), original, '번호 칸을 비운 채 닫아도 번호는 지워지지 않아요. 지우려면 번호 저장이에요');
  });

  it('정보 창에서 고친 시각을 시각 저장 없이 닫으려 하면 먼저 묻고, 저장하거나 저장하지 않고 닫아요', async () => {
    const t = await infoTools();
    try {
      await api.teacher('/api/records/edit', { date: (await api.teacher('/api/state')).json.today, id: t.id, visits: [] });
      await t.open();
      await t.answerConfirm(true);
      await t.setIn('00:07');
      await t.clickClose();
      assert.equal((await t.asked()).length, 1);
      assert.match((await t.asked())[0], /저장하지 않은 시각이 있어요/);
      assert.equal(await t.dialogOpen(), false);
      assert.deepEqual(await t.visits(), [{ in: '00:07', out: null }], '저장을 고르면 저장하고 닫아요');

      await t.open();
      await t.answerConfirm(false);
      await t.setIn('00:09');
      await t.pressEsc();
      assert.equal((await t.asked()).length, 1, 'Esc도 같이 물어요');
      assert.equal(await t.dialogOpen(), false);
      assert.deepEqual(await t.visits(), [{ in: '00:07', out: null }], '취소를 고르면 저장하지 않고 닫아요');

      await t.open();
      await t.answerConfirm(true);
      await t.clickClose();
      assert.deepEqual(await t.asked(), [], '고친 것이 없으면 묻지 않아요');
      assert.equal(await t.dialogOpen(), false);

      await t.open();
      await t.answerConfirm(true);
      await t.setOut('00:00');
      await t.clickClose();
      assert.equal((await t.asked()).length, 1);
      assert.equal(await t.dialogOpen(), true, '저장하지 못하면 창이 열린 채 남아요');
      assert.match(await t.error(), /하원 시각이 등원 시각보다 빠릅니다/, '사유가 창 안에 보여요');
      assert.deepEqual(await t.visits(), [{ in: '00:07', out: null }]);
    } finally {
      await board.evaluate(`document.getElementById('student-dialog').close()`);
      await api.teacher('/api/records/edit', { date: (await api.teacher('/api/state')).json.today, id: t.id, visits: [] });
    }
  });

  it('정보 창의 반 아래에 체크하면 바로 저장된다는 안내가 있어요', async () => {
    const t = await infoTools();
    await t.open();
    assert.equal(await board.evaluate(`document.getElementById('student-classes-note').textContent`), '체크하면 바로 저장돼요.');
    assert.equal(await board.evaluate(`document.getElementById('student-classes-note').nextElementSibling.id`), 'student-classes', '반 체크 상자 바로 위에 있어요');
    await board.evaluate(`document.getElementById('student-dialog').close()`);
  });

  it('퇴원 처리하면 현황판에서 빠지고 퇴원생 목록에 나와요', async () => {
    await board.evaluate(`[...document.querySelectorAll('.cell[data-id]')].find((c) => c.textContent.includes('사아자')).querySelector('[data-act="info"]').click()`);
    await board.evaluate(`document.getElementById('student-leave').click()`);
    await wait(600);
    assert.equal(await board.evaluate(`document.querySelectorAll('.cell[data-id]').length`), 1);
    await board.evaluate(`document.getElementById('open-left').click()`);
    assert.equal(await board.evaluate(`document.querySelectorAll('#left-list button').length`), 1);
    await board.evaluate(`document.getElementById('left-dialog').close()`);
  });

  it('반 관리에서 Enter로 반을 추가하면 창 안 목록에 바로 나와요', async () => {
    await board.evaluate(`document.getElementById('open-classes').click()`);
    await board.evaluate(`{ const input = document.getElementById('class-new'); input.value = '9시 타임'; input.focus(); }`);
    // 버튼이 아니라 입력칸의 실제 Enter여야, 포커스가 입력칸에 남은 채로 목록이 갱신되는지 볼 수 있습니다.
    await board.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await board.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await wait(600);
    assert.ok(await board.evaluate(`[...document.querySelectorAll('#class-list input')].some((i) => i.value === '9시 타임')`), '창 안 목록에 새 반이 없어요');
    assert.equal(await board.evaluate(`document.getElementById('class-new').value`), '');
    await board.evaluate(`document.getElementById('classes-dialog').close()`);
  });

  it('기록 화면이 하루 두 번 방문을 보여 주고, 잘못된 수정은 사유를 보여 줘요', async () => {
    const sa = (await api.teacher('/api/state')).json.students.find((s) => s.name === '사아자');
    const month = (await api.teacher('/api/state')).json.today.slice(0, 7);
    const date = `${month}-02`;
    await api.teacher('/api/records/edit', { date, id: sa.id, visits: [{ in: '15:00', out: '17:00' }, { in: '19:00', out: '21:00' }] });
    const rec = await openTab(browser.port, `http://localhost:${server.port}/records`, { width: 1600, height: 900, mobile: false }, errors);
    try {
      assert.equal(await rec.evaluate(`document.querySelector('td.day[data-date="${date}"][data-id="${sa.id}"]').textContent`), '15:00–17:0019:00–21:00');
      assert.match(await rec.evaluate(`document.getElementById('print-title').textContent`), /^한빛학원 \d{4}년 \d{1,2}월 출석 기록 · 반 전체$/, '인쇄 제목 앞에 학원 이름이 붙어요');
      assert.equal(await rec.evaluate(`document.getElementById('class-filter').options[0].text`), '반 전체');
      await rec.evaluate(`document.querySelector('td.day[data-date="${date}"][data-id="${sa.id}"]').click()`);
      assert.equal(await rec.evaluate(`document.getElementById('edit-dialog').open`), true);
      await rec.evaluate(`document.querySelector('#visit-rows [data-role="in"]').value = '18:00'; document.querySelector('#visit-rows [data-role="out"]').value = '17:00'; document.getElementById('edit-save').click()`);
      await wait(500);
      assert.match(await rec.evaluate(`document.getElementById('edit-error').textContent`), /하원 시각이 등원 시각보다 빠릅니다/);
    } finally {
      rec.close();
    }
  });

  it('기록 화면의 고치기 창을 연 사이 출석 기기로 출석하면 저장하지 않고 다시 열라고 알리며, 다시 열면 새 출석이 보이고 저장돼요', async () => {
    const { today, students } = (await api.teacher('/api/state')).json;
    const id = students.find((s) => s.name === '차카타').id;
    const visits = async () => (await api.teacher(`/api/records?month=${today.slice(0, 7)}`)).json.days[today]?.[id] ?? [];
    // 00:01 등원이면 지금 누른 출석 기기가 반복 구간(3분)에 걸리지 않고 하원으로 기록합니다.
    await api.teacher('/api/records/edit', { date: today, id, visits: [{ in: '00:01', out: null }] });
    const rec = await openTab(browser.port, `http://localhost:${server.port}/records`, { width: 1600, height: 900, mobile: false }, errors);
    // 목적: 기록 화면의 요소를 실제 마우스 입력으로 누릅니다.
    // 이유: 스크립트의 click()이 아니라 교사가 누르는 것과 같은 경로로 시험합니다(CLAUDE.md > Testing).
    // 방법: 요소를 화면 가운데로 옮긴 뒤 그 중심에 DevTools 마우스 이벤트를 보내고, 요청과 다시 그리기를 기다립니다.
    const clickAt = async (selector) => {
      const box = await rec.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await rec.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await wait(800);
    };
    const cell = `td.day[data-date="${today}"][data-id="${id}"]`;
    const rows = () => rec.evaluate(`[...document.querySelectorAll('#visit-rows .visit-row')].map((r) => [r.querySelector('[data-role="in"]').value, r.querySelector('[data-role="out"]').value])`);
    const setIn = (value) => rec.evaluate(`document.querySelector('#visit-rows [data-role="in"]').value = '${value}'`);
    const error = () => rec.evaluate(`document.getElementById('edit-error').textContent`);
    const dialogOpen = () => rec.evaluate(`document.getElementById('edit-dialog').open`);
    try {
      await clickAt(cell);
      assert.equal(await dialogOpen(), true);
      assert.deepEqual(await rows(), [['00:01', '']]);

      await kiosk.evaluate(`'8888'.split('').forEach((d) => document.querySelector('.key[data-key="' + d + '"]').click())`);
      await wait(600);
      assert.equal(await kiosk.evaluate(`document.getElementById('result-big').textContent`), '차카타 하원했어요');
      await kiosk.evaluate(`document.getElementById('result').click()`);
      const [{ out }] = await visits();
      assert.match(out, /^\d\d:\d\d$/);

      await setIn('00:05');
      await clickAt('#edit-save');
      assert.equal(await error(), '수정 도중 학생이 출결을 한 관계로, 수정하는 창을 닫고 다시 열어 수정해 주세요.');
      assert.deepEqual(await visits(), [{ in: '00:01', out }], '출석 기기로 찍은 하원이 지워지지 않아요');
      assert.equal(await dialogOpen(), true, '창은 열린 채 남아요');
      assert.deepEqual(await rows(), [['00:05', '']], '고치던 값은 그대로 남아요');
      assert.equal(await rec.evaluate(`document.querySelector('${cell}').textContent`), `00:01–${out}`, '뒤의 표는 새 기록으로 다시 그려요');

      await clickAt('#edit-cancel');
      await clickAt(cell);
      assert.equal(await error(), '', '다시 열면 앞의 오류 문구는 지워져요');
      assert.deepEqual(await rows(), [['00:01', out]], '다시 열면 새 출석이 보여요');
      await setIn('00:05');
      await clickAt('#edit-save');
      assert.equal(await dialogOpen(), false, '바뀐 것이 없으면 지금처럼 저장하고 창을 닫아요');
      assert.equal(await rec.evaluate(`document.getElementById('toast').textContent`), '저장했어요.');
      assert.deepEqual(await visits(), [{ in: '00:05', out }]);
      assert.equal(await rec.evaluate(`document.querySelector('${cell}').textContent`), `00:05–${out}`);
    } finally {
      rec.close();
      await api.teacher('/api/records/edit', { date: today, id, visits: [] });
    }
  });

  it('기록 화면을 연 뒤 추가한 학생은 새로고침 버튼을 누르면 나와요', async () => {
    const rec = await openTab(browser.port, `http://localhost:${server.port}/records`, { width: 1600, height: 900, mobile: false }, errors);
    try {
      const before = await rec.evaluate(`document.querySelectorAll('tbody tr').length`);
      const added = (await api.teacher('/api/add', {})).json;
      const name = added.students.find((s) => s.id === added.id).name;
      await wait(500);
      assert.equal(await rec.evaluate(`document.querySelectorAll('tbody tr').length`), before, '새로고침 전에는 그대로예요');
      await rec.evaluate(`document.getElementById('refresh').click()`);
      await wait(500);
      assert.equal(await rec.evaluate(`document.querySelectorAll('tbody tr').length`), before + 1);
      assert.ok(await rec.evaluate(`[...document.querySelectorAll('td.name')].some((td) => td.textContent.includes(${JSON.stringify(name)}))`), '추가한 학생 이름');
      assert.equal(await rec.evaluate(`document.getElementById('toast').textContent`), '최신 기록을 불러왔어요.');
    } finally {
      rec.close();
    }
  });

  it('기록 화면의 "파일로 저장"은 화면을 떠나지 않고 보고 있는 달의 엑셀 파일을 내려받아요', async () => {
    const month = (await api.teacher('/api/state')).json.today.slice(0, 7);
    const downloadDir = makeTempDir();
    const rec = await openTab(browser.port, `http://localhost:${server.port}/records`, { width: 1600, height: 900, mobile: false }, errors);
    try {
      const set = await rec.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });
      if (set.error) await rec.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });
      // 페이지가 닫힘 알림(pagehide)을 보내면 DEC-16에 따라 출석부가 꺼질 수 있어, 그런 일이 없는지 함께 봅니다.
      await rec.evaluate(`addEventListener('pagehide', () => { window.__pageHidden = true; })`);
      const box = await rec.evaluate(`(() => { const r = document.getElementById('save-file').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await rec.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
      const file = path.join(downloadDir, `출석기록-${month}.xlsx`);
      for (let i = 0; i < 25 && !fs.existsSync(file); i++) await wait(200);
      assert.ok(fs.existsSync(file), `내려받은 파일: ${fs.readdirSync(downloadDir).join(', ')}`);
      const rows = sheetRows(readXlsx(fs.readFileSync(file)).get('xl/worksheets/sheet1.xml'));
      assert.deepEqual(rows[0], ['날짜', '이름', '반', '등원', '하원']);
      assert.equal(await rec.evaluate(`location.pathname`), '/records');
      assert.equal(await rec.evaluate(`window.__pageHidden === true`), false, '화면을 떠나지 않아요');
    } finally {
      rec.close();
      removeDir(downloadDir);
    }
  });

  it('출석 기기를 가로로 눕혀도 번호 입력과 이름 고르기가 잘리지 않아요', async () => {
    // 목적: 지금 보이는 화면의 맨 위와 맨 아래가 화면 안에 있는지 잽니다.
    // 이유: 가로에서는 높이가 모자라 가운데 정렬된 화면의 위쪽이 잘렸습니다.
    // 방법: 보이는 화면 안 요소들의 위끝 최솟값과 아래끝 최댓값을 창 높이와 비교합니다.
    const fits = (tab) => tab.evaluate(`(() => { const els = [...document.querySelector('.screen:not([hidden])').querySelectorAll('*')].filter((el) => el.getClientRects().length); const top = Math.min(...els.map((el) => el.getBoundingClientRect().top)); const bottom = Math.max(...els.map((el) => el.getBoundingClientRect().bottom)); return top >= 0 && bottom <= innerHeight; })()`);
    const tab = await openTab(browser.port, `http://127.0.0.1:${server.port}/k`, { width: 740, height: 360, mobile: true }, errors);
    try {
      assert.equal(await tab.evaluate(`document.getElementById('entry-title').textContent`), '출석');
      assert.ok(await fits(tab), '번호 입력 화면이 잘려요');
      await api.teacher('/api/import/apply', { rows: [['형가', '01012349999', ''], ['형나', '01012349999', ''], ['형다', '01012349999', '']] });
      await tab.evaluate(`'9999'.split('').forEach((d) => document.querySelector('.key[data-key="' + d + '"]').click())`);
      await wait(600);
      assert.equal(await tab.evaluate(`document.querySelectorAll('#choices .choice').length`), 3);
      assert.ok(await fits(tab), '이름 고르기 화면이 잘려요');
      await tab.evaluate(`document.getElementById('choose-cancel').click()`);
    } finally {
      tab.close();
    }
  });

  it('12자 이름도 좁은 폰의 출석 결과 화면에서 잘리지 않아요', async () => {
    await api.teacher('/api/import/apply', { rows: [['가나다라마바사아자차카타', '01012347777', '']] });
    const tab = await openTab(browser.port, `http://127.0.0.1:${server.port}/k`, { width: 360, height: 780, mobile: true }, errors);
    try {
      await tab.evaluate(`'7777'.split('').forEach((d) => document.querySelector('.key[data-key="' + d + '"]').click())`);
      await wait(600);
      assert.equal(await tab.evaluate(`document.getElementById('result-big').textContent`), '가나다라마바사아자차카타 등원했어요');
      assert.ok(await tab.evaluate(`(() => { const r = document.getElementById('result-big').getBoundingClientRect(); return r.left >= 0 && r.right <= document.documentElement.clientWidth && document.documentElement.scrollWidth <= document.documentElement.clientWidth; })()`), '이름이 좌우로 잘려요');
    } finally {
      tab.close();
    }
  });

  it('출석 기기 안내 문구는 낱말 중간에서 줄을 바꾸지 않아요', async () => {
    const tab = await openTab(browser.port, `http://127.0.0.1:${server.port}/k`, { width: 360, height: 780, mobile: true }, errors);
    try {
      await tab.evaluate(`'0000'.split('').forEach((d) => document.querySelector('.key[data-key="' + d + '"]').click())`);
      await wait(600);
      assert.equal(await tab.evaluate(`document.getElementById('result-big').textContent`), '등록되지 않은 번호예요');
      assert.equal(await tab.evaluate(`getComputedStyle(document.getElementById('result-sub')).wordBreak`), 'keep-all');
      assert.ok(await tab.evaluate(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), '안내가 화면 밖으로 나가요');
    } finally {
      tab.close();
    }
  });

  it('저장에 실패하면 현황판 아래에 사라지지 않는 안내가 뜨고, 다시 저장되면 사라져요', async () => {
    const tmp = `${server.dataFile}.tmp`;
    const toast = () => board.evaluate(`(() => { const t = document.getElementById('toast'); return t.hidden ? '' : t.textContent; })()`);
    fs.mkdirSync(tmp);
    try {
      await api.teacher('/api/import/apply', { rows: [['저장실패', '', '']] });
      await wait(2600);
      assert.match(await toast(), /^출석이 파일에 저장되지 않고 있어요\(\d{2}:\d{2}부터\)\./);
      await wait(4500);
      assert.match(await toast(), /저장되지 않고 있어요/, '시간이 지나도 사라지지 않아요');
    } finally {
      fs.rmdirSync(tmp);
    }
    const id = (await api.teacher('/api/state')).json.students.find((s) => s.name === '저장실패').id;
    await api.teacher('/api/delete', { id });
    await wait(2600);
    assert.doesNotMatch(await toast(), /저장되지 않고 있어요/);
  });

  it('화면에 스크립트 오류가 없어요', () => {
    assert.deepEqual(errors, []);
  });

  it('CSP가 HTML 안에 끼워 넣은 스크립트를 실행하지 않아요', async () => {
    await board.evaluate(`const s = document.createElement('script'); s.textContent = 'window.__inlineRan = true'; document.body.append(s)`);
    await wait(200);
    assert.equal(await board.evaluate(`window.__inlineRan === true`), false);
  });
});

describe('화면 — 60명', { skip: BROWSER ? false : 'Chrome이나 Edge가 없어요' }, () => {
  const COUNT = 60;
  const PER_PAGE = 12; // 4열 3행(2026-12-16 개발자 답, docs/BOARD-REQUESTS §4)
  const rows = fakeRoster(COUNT);
  let server;
  let api;
  let browser;
  let profileDir;
  let board;
  let kiosk;
  const errors = [];

  before(async () => {
    server = await startServer();
    api = clients(server.port);
    profileDir = makeTempDir();
    browser = await startBrowser(profileDir);
    board = await openTab(browser.port, `http://localhost:${server.port}/`, { width: 1920, height: 1080, mobile: false }, errors);
  });

  after(async () => {
    board?.close();
    kiosk?.close();
    if (browser) {
      browser.child.kill();
      await wait(500);
    }
    await server.stop();
    removeDir(server.dir);
    try {
      removeDir(profileDir);
    } catch {
      // 브라우저가 프로필 파일을 늦게 놓을 때가 있습니다. 임시 폴더라 남아도 해가 없습니다.
    }
  });

  // 목적: 현황판 머리글의 페이지 표시, 학생 칸 수, 학생 추가 칸 수, 세로 스크롤 여부를 읽습니다.
  // 이유: 페이지를 넘길 때마다 같은 항목을 확인합니다.
  // 방법: 화면 요소를 한 번에 읽어 객체로 돌려줍니다.
  const boardPage = () => board.evaluate(`({
    label: document.getElementById('page-label').textContent,
    students: document.querySelectorAll('.cell[data-id]').length,
    add: document.querySelectorAll('.cell.add').length,
    fits: document.documentElement.scrollHeight <= innerHeight,
    next: !document.getElementById('next').disabled,
  })`);

  it(`${COUNT}명 명단 파일을 첨부해요`, async () => {
    const tsv = `이름\t휴대폰\t반\n${rows.map((r) => r.join('\t')).join('\n')}\n`;
    const text = await attachRoster(board, '명단.txt', tsv);
    assert.match(text, new RegExp(`추가할 학생 ${COUNT}명`));
    assert.doesNotMatch(text, /읽지 못한/);
    await board.evaluate(`document.getElementById('roster-apply').click()`);
    await wait(800);
    assert.equal((await api.teacher('/api/state')).json.students.length, COUNT);
  });

  it(`TV에서 ${PER_PAGE}명씩 ${Math.floor(COUNT / PER_PAGE) + 1}쪽으로 나눠 보여 주고, 마지막 쪽에 학생 추가 칸이 있어요`, async () => {
    await board.go(`http://localhost:${server.port}/`);
    const pages = Math.floor(COUNT / PER_PAGE) + 1;
    assert.deepEqual(await boardPage(), { label: `1 / ${pages}`, students: PER_PAGE, add: 0, fits: true, next: true });
    for (let i = 1; i < pages; i++) await board.evaluate(`document.getElementById('next').click()`);
    await wait(300);
    assert.deepEqual(await boardPage(), { label: `${pages} / ${pages}`, students: COUNT % PER_PAGE, add: 1, fits: true, next: false });
  });

  it('반을 고르면 그 반 학생만 쪽을 나눠 보여 줘요', async () => {
    const inClass = rows.filter(([, , cls]) => cls.includes('3시 타임')).length;
    await board.evaluate(`{ const f = document.getElementById('class-filter'); f.value = [...f.options].find((o) => o.text === '3시 타임').value; f.dispatchEvent(new Event('change')); }`);
    const page = await boardPage();
    assert.equal(page.label, `1 / ${Math.floor(inClass / PER_PAGE) + 1}`);
    assert.equal(page.students, Math.min(PER_PAGE, inClass));
    await board.evaluate(`{ const f = document.getElementById('class-filter'); f.value = 'all'; f.dispatchEvent(new Event('change')); }`);
  });

  it('반 이름이 이름 위에 두 줄까지 보이고, 반 이름을 바꾸면 칸도 바뀌며, 12자 이름과 번호 없음 표시가 1920과 1366 폭에서 칸 안에 겹치지 않아요', async () => {
    const before = (await api.teacher('/api/state')).json;
    assert.equal(before.classes.length, 3);
    const enrolled = before.students.filter((s) => !s.left);
    const lastPage = Math.floor((enrolled.length - 1) / PER_PAGE);
    // fakeRoster의 마지막 학생은 번호가 없고 두 반에 듭니다. 그 앞 둘은 세 반 학생과 12자 이름으로 바꿉니다. 셋 다 마지막 쪽에 있습니다.
    const [longName, threeClasses, twoClasses] = enrolled.slice(-3);
    const classText = (s, classes) => classes.filter((c) => s.classIds.includes(c.id)).map((c) => c.name).join(' · ');
    const cellText = (id) => board.evaluate(`document.querySelector('.cell[data-id="${id}"] .classes')?.textContent`);
    for (let i = 0; i < lastPage; i++) await board.evaluate(`document.getElementById('next').click()`);
    await wait(300);
    assert.equal(twoClasses.classIds.length, 2);
    assert.equal(await cellText(twoClasses.id), classText(twoClasses, before.classes), '두 반은 반 목록 순서로 이어 보여요');

    const longClasses = ['5시-6:30(월/수/금)', '5시-7:30(화/목)', '3시-4:30(월~금)'];
    // 반 이름만 바꾼 폴링에서도 칸이 다시 그려지는지 보려고, 다른 변경과 섞지 않고 먼저 기다립니다.
    for (const [i, c] of before.classes.entries()) await api.teacher('/api/classes/rename', { id: c.id, name: longClasses[i] });
    await wait(2500);
    const after = (await api.teacher('/api/state')).json;
    assert.equal(await cellText(twoClasses.id), classText(twoClasses, after.classes), '반 이름을 바꾸면 칸의 글자도 바뀌어요');

    await api.teacher('/api/assign', { id: threeClasses.id, classIds: before.classes.map((c) => c.id) });
    const twelve = '가나다라마바사아자차카타';
    await api.teacher('/api/rename', { id: longName.id, name: twelve });
    // 상태 글자가 가장 긴 "등원 14:02"일 때도 번호 없음 표시와 겹치지 않아야 합니다.
    await api.teacher('/api/toggle', { id: twoClasses.id });
    await wait(2500);
    assert.equal(await cellText(threeClasses.id), longClasses.join(' · '));

    // 목적: 지금 쪽의 학생 칸마다 칸, 이름, 반 이름, 상태, 번호 없음 표시의 위치와 줄 높이를 읽습니다.
    // 이유: 칸이 12개로 작아져도 글자가 칸 밖으로 나가거나 서로 겹치지 않아야 합니다.
    // 방법: getBoundingClientRect와 계산된 글자 크기·줄 높이를 한 번에 모읍니다.
    const layout = () => board.evaluate(`[...document.querySelectorAll('.cell[data-id]')].map((cell) => {
      const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
      const name = cell.querySelector('.name');
      const classes = cell.querySelector('.classes');
      return {
        id: Number(cell.dataset.id),
        text: name.textContent,
        cell: rect(cell),
        name: rect(name),
        nameSize: parseFloat(getComputedStyle(name).fontSize),
        nameLine: parseFloat(getComputedStyle(name).lineHeight),
        classes: rect(classes),
        classesLine: classes ? parseFloat(getComputedStyle(classes).lineHeight) : 0,
        status: rect(cell.querySelector('.status')),
        badge: rect(cell.querySelector('.badge')),
      };
    })`);
    const inside = (r, c) => r.top >= c.top - 1 && r.bottom <= c.bottom + 1 && r.left >= c.left - 1 && r.right <= c.right + 1;
    const overlap = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    for (const [width, height, fullSize] of [[1920, 1080, 96], [1366, 768, 68]]) {
      await board.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await wait(400);
      const at = `${width}×${height}`;
      assert.equal(await board.evaluate(`document.documentElement.scrollHeight <= innerHeight`), true, `${at}: 세로 스크롤이 생겨요`);
      const cells = await layout();
      assert.equal(cells.length, enrolled.length - lastPage * PER_PAGE);
      for (const c of cells) {
        for (const part of ['name', 'classes', 'status', 'badge']) {
          if (c[part]) assert.ok(inside(c[part], c.cell), `${at}: ${c.text} 칸의 ${part}가 칸 밖으로 나가요`);
        }
        assert.ok(c.name.height < c.nameLine * 1.5, `${at}: ${c.text}이 한 줄이 아니에요`);
        if ([...c.text].length <= 4) assert.equal(Math.floor(c.nameSize), fullSize, `${at}: 4자 이하 이름은 줄이지 않아요`);
        if (c.classes) {
          assert.ok(c.classes.height <= c.classesLine * 2 + 1, `${at}: ${c.text} 칸의 반 이름이 두 줄을 넘어요`);
          assert.ok(c.classes.bottom <= c.name.top + 1, `${at}: 반 이름이 이름 위에 있지 않아요`);
        }
        if (c.badge) {
          assert.ok(c.badge.left > c.cell.left + c.cell.width / 2 && c.badge.top > c.cell.top + c.cell.height / 2, `${at}: 번호 없음 표시가 오른쪽 아래에 있지 않아요`);
          assert.ok(!overlap(c.badge, c.status), `${at}: 번호 없음 표시가 상태 표시와 겹쳐요`);
        }
      }
      const twelveCell = cells.find((c) => c.id === longName.id);
      assert.equal(twelveCell.text, twelve);
      assert.ok(twelveCell.nameSize < fullSize, `${at}: 12자 이름은 칸에 맞게 줄어요`);
      assert.ok(cells.find((c) => c.id === twoClasses.id).badge, '번호 없는 학생에게 표시가 붙어요');
    }

    await board.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
    for (const c of before.classes) await api.teacher('/api/classes/rename', { id: c.id, name: c.name });
    await api.teacher('/api/assign', { id: threeClasses.id, classIds: threeClasses.classIds });
    await api.teacher('/api/rename', { id: longName.id, name: longName.name });
    await api.teacher('/api/records/edit', { date: after.today, id: twoClasses.id, visits: [] });
    for (let i = 0; i < lastPage; i++) await board.evaluate(`document.getElementById('prev').click()`);
    await wait(2500);
  });

  it('칸을 마우스로 누른 뒤 치우면 ✎·정보·✕가 숨고, 키보드로 옮겨 오면 보여요', async () => {
    const box = await board.evaluate(`(() => { const r = document.querySelectorAll('.cell[data-id] .toggle')[7].getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    // 화면 스크립트의 click()이 아니라 실제 마우스 입력이어야 포커스가 마우스로 생긴 것인지 브라우저가 구분합니다.
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await board.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await board.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
    await wait(600);
    assert.equal(await board.evaluate(`getComputedStyle(document.querySelectorAll('.cell[data-id] .actions')[7]).opacity`), '0', '마우스를 치웠는데 버튼이 남아요');
    await board.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await board.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await wait(600);
    assert.equal(await board.evaluate(`getComputedStyle(document.activeElement.closest('.cell').querySelector('.actions')).opacity`), '1', '키보드로 옮겨 온 칸에는 버튼이 보여야 해요');
  });

  it('이름을 고치고 Enter로 저장해도 출석은 바뀌지 않아요', async () => {
    await board.evaluate(`document.querySelector('.cell[data-id] [data-act="edit"]').click()`);
    const id = Number(await board.evaluate(`document.querySelector('.name-input').closest('.cell').dataset.id`));
    await board.evaluate(`{ const input = document.querySelector('.name-input'); input.value = '이름바꿈'; input.focus(); }`);
    // 화면 스크립트가 만든 이벤트가 아니라 실제 키 입력이어야 Enter가 옮겨 간 칸의 버튼까지 누르는지 볼 수 있습니다.
    await board.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await board.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await wait(600);
    const student = (await api.teacher('/api/state')).json.students.find((s) => s.id === id);
    assert.equal(student.name, '이름바꿈');
    assert.equal(student.status, 'absent');
  });

  it('번호를 함께 쓰는 형제 셋은 출석 기기에서 이름을 골라 등원해요', async () => {
    const [digits, names] = [...groupByLast4(rows)].find(([, n]) => n.length === 3);
    await board.evaluate(`document.getElementById('open-devices').click(); document.getElementById('pair-start').click()`);
    await wait(500);
    const code = await board.evaluate(`document.getElementById('pair-code').textContent`);
    kiosk = await openTab(browser.port, `http://127.0.0.1:${server.port}/k`, { width: 412, height: 915, mobile: true }, errors);
    // 목적: 출석 기기 화면에서 숫자 키를 차례로 누릅니다.
    // 이유: 학생이 키패드를 누르는 것과 같은 경로로 시험합니다.
    // 방법: 숫자마다 data-key가 같은 버튼을 클릭합니다.
    const press = (keys) => kiosk.evaluate(`'${keys}'.split('').forEach((d) => document.querySelector('.key[data-key="' + d + '"]').click())`);
    await press(code);
    await wait(600);
    await kiosk.go(`http://127.0.0.1:${server.port}/k`);
    await board.evaluate(`document.getElementById('devices-dialog').close()`);

    await press(digits);
    await wait(600);
    assert.deepEqual(await kiosk.evaluate(`[...document.querySelectorAll('#choices .choice')].map((b) => b.textContent)`), names);
    assert.ok(await kiosk.evaluate(`document.documentElement.scrollHeight <= innerHeight`), '이름 셋이 폰 화면에 스크롤 없이 들어가요');
    await kiosk.evaluate(`document.querySelector('#choices .choice').click()`);
    await wait(600);
    assert.equal(await kiosk.evaluate(`document.getElementById('result-big').textContent`), `${names[0]} 등원했어요`);
  });

  it('한 달 기록이 찬 기록 화면이 전원을 보여 주고, 인쇄하면 A4 가로 폭에 들어가요', async (t) => {
    const state = (await api.teacher('/api/state')).json;
    const month = state.today.slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    const lastDay = new Date(y, m, 0).getDate();
    let edits = 0;
    const started = Date.now();
    for (let d = 1; d <= lastDay; d++) {
      const weekday = new Date(y, m - 1, d).getDay();
      if (weekday === 0 || weekday === 6) continue;
      const date = `${month}-${String(d).padStart(2, '0')}`;
      for (const [i, s] of state.students.entries()) {
        const visits = weekday === 3 && i % 5 === 0
          ? [{ in: '14:00', out: '15:30' }, { in: '18:00', out: '20:00' }]
          : [{ in: '15:00', out: '17:00' }];
        assert.equal((await api.teacher('/api/records/edit', { date, id: s.id, visits })).status, 200);
        edits += 1;
      }
    }
    t.diagnostic(`기록 ${edits}건 수정: ${Date.now() - started}ms`);

    const rec = await openTab(browser.port, `http://localhost:${server.port}/records`, { width: 1600, height: 900, mobile: false }, errors);
    try {
      assert.equal(await rec.evaluate(`document.querySelectorAll('tbody tr').length`), COUNT);
      // A4 가로(297mm)에서 여백 8mm씩을 뺀 281mm는 96dpi에서 약 1062px입니다.
      await rec.send('Emulation.setDeviceMetricsOverride', { width: 1062, height: 750, deviceScaleFactor: 1, mobile: false });
      await rec.send('Emulation.setEmulatedMedia', { media: 'print' });
      await wait(300);
      const widths = await rec.evaluate(`({ table: Math.ceil(document.querySelector('table').getBoundingClientRect().width), page: document.documentElement.clientWidth })`);
      assert.ok(widths.table <= widths.page, `표 ${widths.table}px가 인쇄 폭 ${widths.page}px를 넘어요`);
      await rec.evaluate(`{ const t = document.getElementById('toast'); t.textContent = '저장했어요.'; t.hidden = false; }`);
      assert.equal(await rec.evaluate(`getComputedStyle(document.getElementById('toast')).display`), 'none', '저장 안내가 인쇄물에 찍혀요');
      const pdf = await rec.send('Page.printToPDF', { preferCSSPageSize: true, printBackground: false });
      const pages = (Buffer.from(pdf.result.data, 'base64').toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
      t.diagnostic(`${COUNT}명 한 달 인쇄: ${pages}쪽`);
      assert.ok(pages >= 1);
    } finally {
      rec.close();
    }
  });

  it('명단 파일을 다시 첨부하면 바꿀 학생과 파일에 없는 학생을 보여 주고, 적용하면 오른쪽 아래 팝업이 쌓였다가 15초 뒤 사라져요', async () => {
    const enrolled = (await api.teacher('/api/state')).json.students.filter((s) => !s.left);
    const [a, b] = enrolled;
    const missing = enrolled.length - 2;
    const sheet = (cls) => `이름\t반\n${a.name}\t${cls}\n${b.name}\t\n`;
    const pasteSheet = (text) => attachRoster(board, '명단.txt', text);
    const notices = () => board.evaluate(`[...document.querySelectorAll('#notices .notice')].map((n) => { const r = n.getBoundingClientRect(); return { text: n.querySelector('p').textContent, top: r.top, bottom: r.bottom, right: r.right, width: r.width }; })`);

    const text = await pasteSheet(sheet('9시 타임'));
    assert.ok(text.includes('번호나 반을 바꿀 학생 1명'), text);
    assert.ok(text.includes('바뀌는 것이 없는 학생 1명'));
    assert.ok(text.includes(`명단 파일에 없는 학생 ${missing}명`));
    assert.equal(await board.evaluate(`document.getElementById('roster-apply').textContent`), '적용하기');
    assert.equal(await board.evaluate(`document.getElementById('roster-apply').disabled`), false);
    await board.evaluate(`document.getElementById('roster-apply').click()`);
    const firstShown = Date.now();
    await wait(800);
    assert.equal(await board.evaluate(`document.getElementById('toast').textContent`), '1명을 바꿨어요.');
    const state = (await api.teacher('/api/state')).json;
    const classOf = Object.fromEntries(state.classes.map((c) => [c.id, c.name]));
    assert.deepEqual(state.students.find((s) => s.id === a.id).classIds.map((id) => classOf[id]), ['9시 타임']);
    assert.deepEqual(state.students.find((s) => s.id === b.id).classIds, b.classIds, '반 칸이 비면 그대로예요');
    let shown = await notices();
    assert.equal(shown.length, 1);
    assert.equal(shown[0].text, `명단 파일에 없는 학생이 ${missing}명 있어요. 퇴원생일 경우, 학생 정보를 누르면 '퇴원 처리'를 눌러 퇴원시킬 수 있어요.`);
    const view = await board.evaluate(`({ w: innerWidth, h: innerHeight })`);
    assert.ok(view.w - shown[0].right < 40 && view.h - shown[0].bottom < 40, '오른쪽 맨 아래에 떠요');

    await pasteSheet(sheet('8시 타임'));
    await board.evaluate(`document.getElementById('roster-apply').click()`);
    await wait(800);
    shown = await notices();
    assert.equal(shown.length, 2);
    assert.ok(shown[0].bottom <= shown[1].top, '먼저 뜬 팝업이 위로 밀려 올라가요');
    assert.equal(shown[0].width, shown[1].width, '팝업은 모두 같은 너비예요');

    const fade = await board.evaluate(`(() => { const s = getComputedStyle(document.querySelectorAll('#notices .notice')[1]); return { name: s.animationName, duration: s.animationDuration, transition: s.transitionDuration }; })()`);
    assert.deepEqual(fade, { name: 'notice-in', duration: '0.7s', transition: '0.7s' }, '0.7초 동안 서서히 뜨고 사라져요');
    await board.evaluate(`document.querySelectorAll('#notices .notice')[1].querySelector('button').click()`);
    assert.equal((await notices()).length, 2, '닫기를 눌러도 0.7초 동안 서서히 사라져요');
    assert.equal(await board.evaluate(`document.querySelectorAll('#notices .notice')[1].classList.contains('leaving')`), true);
    await wait(900);
    assert.equal((await notices()).length, 1, '닫기를 누른 팝업만 사라져요');
    await wait(Math.max(0, firstShown + 16_300 - Date.now()));
    assert.equal((await notices()).length, 0, '15초 뒤 저절로 사라져요');
  });

  it('화면에 스크립트 오류가 없어요', () => {
    assert.deepEqual(errors, []);
  });
});

// 학원 명부 연동의 현황판(ACADEMY-REGISTER §9, 5단계 후반). 파일 선택 창이 뜨는 동작(파일 고르기, 못 찾는 파일 놓기)은 실제 창을 띄우므로 하지 않습니다.
describe('화면 — 학원 명부', { skip: BROWSER ? false : 'Chrome이나 Edge가 없어요' }, () => {
  let sandbox;
  let register;
  let server;
  let api;
  let browser;
  let profileDir;
  let board;
  const errors = [];

  before(async () => {
    sandbox = makeTempDir();
    ({ register } = registerFixture(sandbox));
    server = await startServer({ dataFile: path.join(sandbox, 'data.json') });
    api = clients(server.port);
    for (let i = 0; i < 50 && !(await api.teacher('/api/state')).json.register.newStudents.length; i++) await wait(100);
    profileDir = makeTempDir();
    browser = await startBrowser(profileDir);
    board = await openTab(browser.port, `http://localhost:${server.port}/`, { width: 1920, height: 1080, mobile: false }, errors);
    await wait(1000);
  });

  after(async () => {
    board?.close();
    if (browser) {
      browser.child.kill();
      await wait(500);
    }
    await server?.stop();
    removeDir(sandbox);
    try {
      removeDir(profileDir);
    } catch {
      // 브라우저가 프로필 파일을 늦게 놓을 때가 있습니다. 임시 폴더라 남아도 해가 없습니다.
    }
  });

  const notices = () => board.evaluate(`[...document.querySelectorAll('#notices .notice')].map((n) => ({ text: n.querySelector('p').textContent, buttons: [...n.querySelectorAll('button')].map((b) => b.textContent), ok: n.classList.contains('ok') && !!n.querySelector('.check') }))`);
  const status = () => board.evaluate(`document.getElementById('register-status').textContent`);
  const clickIn = (selector, text) => board.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].find((b) => b.textContent === ${JSON.stringify(text)}).click()`);
  const toast = () => board.evaluate(`document.getElementById('toast').textContent`);
  const closeNotices = () => board.evaluate(`document.querySelectorAll('#notices .notice').forEach((n) => n.remove())`);

  it('현황판을 열면 시각이 다른 칸, 줄을 정할 수 없는 학생, 새 학생, 줄 없는 학생을 알려요', async () => {
    const shown = await notices();
    assert.deepEqual(shown.map((n) => n.text), [
      "기록 화면과 학원 명부의 시각이 다른 칸이 1개 있어요(가온 12월 14일). '명단 넣기'의 학원 명부에서 맞는 시각을 골라 주세요.",
      '학원 명부에서 학생 줄을 정할 수 없는 학생이 1명 있어요(나래). 같은 부에 같은 이름이 있으면 이름 뒤에 (초3)처럼 학년을 붙이고, 이미 붙였다면 학년 칸과 맞게 고쳐 주세요. 그동안 이 학생의 시각은 명부에 쓰지 않아요.',
      '명부에 새 학생 1명이 확인되었습니다. 추가할까요?',
      '명부에 줄이 없는 학생이 2명 있어요. 부와 학년을 골라 주세요.',
    ]);
    assert.deepEqual(shown.map((n) => n.buttons), [['시각 고르기', '닫기'], ['닫기'], ['확인하기', '닫기'], ['고르기', '닫기']]);
    await wait(2500);
    assert.equal((await notices()).length, 4, '폴링마다 같은 알림을 다시 띄우지 않아요');
  });

  it('"시각 고르기"는 명단 넣기 창의 학원 명부 자리를 열고, "명부 시각으로"는 기록을 명부 칸으로 고쳐요', async () => {
    await board.evaluate(`[...document.querySelectorAll('#notices .notice button')].find((b) => b.textContent === '시각 고르기').click()`);
    assert.equal(await board.evaluate(`document.getElementById('paste-dialog').open`), true);
    const text = await status();
    assert.ok(text.includes('첨부한 파일: 학원 명부.xlsx'), text);
    assert.ok(text.includes('가온 12월 14일: 출석부 15:02, 17:00 / 명부 15:10, 17:00'), text);
    assert.ok(!text.includes(path.dirname(register)), '경로는 보이지 않아요');
    await clickIn('#register-status button', '명부 시각으로');
    await wait(1500);
    const records = (await api.teacher('/api/records?month=2026-12')).json;
    assert.deepEqual(records.days['2026-12-14'][1], [{ in: '15:10', out: '17:00' }]);
    assert.ok(!(await status()).includes('시각이 다른 칸'));
    await closeNotices();
  });

  it('새 학생 확인 창에서 이름이 바뀐 학생으로 이어요', async () => {
    await clickIn('#register-status button', '확인하기');
    assert.equal(await board.evaluate(`document.getElementById('newcomers-dialog').open`), true);
    assert.equal(await board.evaluate(`document.getElementById('newcomers-lead').textContent`), '명부에 새 학생 1명이 확인되었습니다. 추가할까요?');
    const options = await board.evaluate(`[...document.querySelectorAll('#newcomers-list option')].map((o) => o.textContent)`);
    assert.deepEqual(options, ['새 학생으로 추가', '아름의 새 이름', '지금은 추가하지 않음']);
    assert.equal(await board.evaluate(`document.querySelector('#newcomers-list select').value`), 'link:5', '잇기 후보가 있으면 먼저 골라 둬요');
    await board.evaluate(`document.getElementById('newcomers-apply').click()`);
    await wait(800);
    assert.equal(await board.evaluate(`document.getElementById('newcomers-dialog').open`), false);
    assert.equal(await toast(), '1명의 이름을 바꿨어요.');
    const state = (await api.teacher('/api/state')).json;
    assert.equal(state.students.find((s) => s.id === 5).name, '아라');
    assert.deepEqual(state.register.newStudents, []);
    assert.deepEqual(state.register.unplaced, [6]);
  });

  it('줄 없는 학생의 부와 학년을 고르고, 현황판에서 추가한 학생도 이름을 마치면 물어요', async () => {
    await board.evaluate(`document.getElementById('open-paste').click()`);
    await clickIn('#register-status button', '부·학년 고르기');
    assert.equal(await board.evaluate(`document.getElementById('place-dialog').open`), true);
    assert.deepEqual(await board.evaluate(`[...document.querySelectorAll('#place-list li span')].map((s) => s.textContent)`), ['여름']);
    assert.deepEqual(await board.evaluate(`[...document.querySelectorAll('#place-list optgroup')].map((g) => g.label + ':' + [...g.children].map((o) => o.textContent).join(','))`),
      ['초등부:초1,초2,초3,초4,초5,초6', '중고등부:중1,중2,중3,고1,고2,고3']);
    await board.evaluate(`document.querySelector('#place-list select').value = '초:초3'; document.getElementById('place-apply').click()`);
    await wait(800);
    assert.equal(await board.evaluate(`document.getElementById('place-dialog').open`), false);
    assert.deepEqual((await api.teacher('/api/state')).json.register.unplaced, []);

    await board.evaluate(`document.querySelector('.cell.add .toggle').click()`);
    await wait(800);
    await board.evaluate(`document.querySelector('.name-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await wait(300);
    assert.equal(await board.evaluate(`document.getElementById('place-dialog').open`), true, '추가한 학생의 부와 학년을 물어요');
    assert.deepEqual(await board.evaluate(`[...document.querySelectorAll('#place-list li span')].map((s) => s.textContent)`), ['학생 7']);
    await board.evaluate(`document.querySelector('#place-dialog [data-close]').click()`);
  });

  it('명부를 쓰지 못하면 이유를 알리고, 다시 쓰면 초록 체크와 함께 성공을 알려요', async () => {
    await closeNotices();
    fs.renameSync(register, `${register}.moved`);
    await api.teacher('/api/toggle', { id: 1 });
    await api.teacher('/api/toggle', { id: 1 });
    await wait(2500);
    let shown = await notices();
    assert.ok(shown.some((n) => /^학원 명부 파일을 찾을 수 없거나 바꿀 수 없어요\(\d{2}:\d{2}부터\)\. /.test(n.text)), JSON.stringify(shown.map((n) => n.text)));
    await board.evaluate(`document.getElementById('open-paste').click()`);
    assert.match(await status(), /학원 명부 파일을 찾을 수 없거나/, '명단 넣기 창에도 보여요');
    await board.evaluate(`document.querySelector('#paste-dialog [data-close]').click()`);
    await closeNotices();
    fs.renameSync(`${register}.moved`, register);
    await api.teacher('/api/toggle', { id: 1 });
    await api.teacher('/api/toggle', { id: 1 });
    await wait(2500);
    shown = await notices();
    const success = shown.find((n) => n.text.startsWith('학원 명부에 기록을 썼어요('));
    assert.ok(success, JSON.stringify(shown.map((n) => n.text)));
    assert.equal(success.ok, true);
    assert.equal(shown.filter((n) => /찾을 수 없거나/.test(n.text)).length, 0, '실패가 풀린 뒤에는 다시 뜨지 않아요');
    await closeNotices();
  });

  it('첨부 자리에 놓은 파일을 찾아 승인을 받은 뒤 첨부하고, 자리 밖에 놓은 파일은 열지 않아요', async () => {
    const copy = path.join(path.dirname(register), '끌기 시험.xlsx');
    fs.copyFileSync(register, copy);
    const time = new Date('2026-12-15T10:00:00');
    fs.utimesSync(copy, time, time);
    const stats = fs.statSync(copy);
    const dropOn = (selector) => `{
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(${stats.size})], '끌기 시험.xlsx', { lastModified: ${stats.mtimeMs} }));
      const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true });
      document.querySelector(${JSON.stringify(selector)}).dispatchEvent(ev);
      ev.defaultPrevented;
    }`;
    const over = `{
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'a.xlsx'));
      const ev = new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true });
      document.getElementById('grid').dispatchEvent(ev);
      [ev.defaultPrevented, dt.dropEffect];
    }`;
    assert.equal(await board.evaluate(dropOn('#grid')), true, '자리 밖에 놓은 파일은 브라우저가 열지 않아요');
    assert.deepEqual(await board.evaluate(over), [true, 'none']);
    assert.equal(await board.evaluate(`location.pathname`), '/');
    await board.evaluate(`document.getElementById('open-paste').click()`);
    assert.equal(await board.evaluate(dropOn('#register-drop')), true);
    await wait(1500);
    const text = await status();
    assert.ok(text.includes('이 파일을 첨부할까요?'), text);
    assert.ok(text.includes('끌기 시험.xlsx (명부, 2026-12-15 10:00 수정)'), text);
    assert.ok(text.includes('날짜 일지'), text);
    assert.equal((await api.teacher('/api/state')).json.register.file, '학원 명부.xlsx', '승인하기 전에는 그대로예요');
    await clickIn('#register-status button', '첨부하기');
    await wait(800);
    assert.equal(await toast(), '학원 명부를 첨부했어요.');
    assert.equal((await api.teacher('/api/state')).json.register.file, '끌기 시험.xlsx');
    assert.ok((await status()).includes('첨부한 파일: 끌기 시험.xlsx'));
  });

  it('파일 선택 창이 열려 있으면, 창이 보이지 않을 때 Alt+Tab으로 찾으라고 알려요', async () => {
    // 실제 창을 띄우지 않으려고 화면의 상태에서 picking만 켜서 다시 그리고, 읽은 뒤 서버 상태로 되돌립니다
    const text = await board.evaluate(`{
      const saved = state;
      state = { ...state, register: { ...state.register, picking: true } };
      drawRegister();
      const shown = document.getElementById('register-status').textContent;
      state = saved;
      drawRegister();
      shown;
    }`);
    assert.ok(text.includes('파일 선택 창이 열려 있어요. 창에서 파일을 골라 주세요. 창이 보이지 않으면 Alt 키를 누른 채 Tab 키를 눌러 주세요.'), text);
    assert.ok(!text.includes('작업 표시줄'), '파일 선택 창에는 작업 표시줄 단추가 없어요(2026-12-20 시험)');
  });

  it('화면에 스크립트 오류가 없어요', () => {
    assert.deepEqual(errors, []);
  });
});

// 2026-12-25 R9 나: 학원 명부 상자의 "제거". 첨부 상태가 바뀌므로 위 시험과 서버와 브라우저를 따로 씁니다
describe('화면 — 학원 명부 제거', { skip: BROWSER ? false : 'Chrome이나 Edge가 없어요' }, () => {
  let sandbox;
  let register;
  let server;
  let api;
  let browser;
  let profileDir;
  let board;
  const errors = [];
  const FIRST = '학원 명부를 떼어요. 먼저 쓰지 못한 시각을 명부에 쓰고 떼어요. 엑셀 파일은 그대로이고, 다시 첨부하면 그날부터 시작해요.';
  const SECOND = '명부에 쓰지 못한 시각이 2칸 남았어요(확인이 필요한 칸이 있어요). 그래도 떼면 이 시각은 명부에 들어가지 않아요. 그래도 떼시겠어요?';

  before(async () => {
    sandbox = makeTempDir();
    ({ register } = registerFixture(sandbox));
    server = await startServer({ dataFile: path.join(sandbox, 'data.json') });
    api = clients(server.port);
    for (let i = 0; i < 50 && !(await api.teacher('/api/state')).json.register.newStudents.length; i++) await wait(100);
    profileDir = makeTempDir();
    browser = await startBrowser(profileDir);
    board = await openTab(browser.port, `http://localhost:${server.port}/`, { width: 1920, height: 1080, mobile: false }, errors);
    await wait(1000);
  });

  after(async () => {
    board?.close();
    if (browser) {
      browser.child.kill();
      await wait(500);
    }
    await server?.stop();
    removeDir(sandbox);
    try {
      removeDir(profileDir);
    } catch {
      // 브라우저가 프로필 파일을 늦게 놓을 때가 있습니다. 임시 폴더라 남아도 해가 없습니다.
    }
  });

  const status = () => board.evaluate(`document.getElementById('register-status').textContent`);
  const fileLine = () => board.evaluate(`{ const p = document.querySelector('#register-status p'); ({ text: p.textContent, buttons: [...p.querySelectorAll('button')].map((b) => b.textContent) }); }`);
  const answers = (list) => board.evaluate(`{ window.askedConfirm = []; window.answers = ${JSON.stringify(list)}; window.confirm = (text) => { window.askedConfirm.push(text); return window.answers.shift(); }; }`);
  const asked = () => board.evaluate(`window.askedConfirm`);
  const clickRemove = () => board.evaluate(`[...document.querySelectorAll('#register-status button')].find((b) => b.textContent === '제거').click()`);
  const toast = () => board.evaluate(`document.getElementById('toast').textContent`);

  it('첨부한 파일 이름 줄 끝에 "제거"가 있어요', async () => {
    await board.evaluate(`document.getElementById('open-paste').click()`);
    assert.deepEqual(await fileLine(), { text: '첨부한 파일: 학원 명부.xlsx제거', buttons: ['제거'] });
  });

  it('첫 질문에서 취소하면 아무것도 바뀌지 않아요', async () => {
    const before = fs.readFileSync(register);
    await answers([false]);
    await clickRemove();
    await wait(800);
    assert.deepEqual(await asked(), [FIRST]);
    assert.equal((await api.teacher('/api/state')).json.register.file, '학원 명부.xlsx');
    assert.ok((await status()).includes('첨부한 파일: 학원 명부.xlsx'));
    assert.ok(before.equals(fs.readFileSync(register)));
  });

  it('확인할 칸이 남아 막히면 칸 수와 까닭을 묻고, 취소하면 그대로예요', async () => {
    await answers([true, false]);
    await clickRemove();
    await wait(1000);
    assert.deepEqual(await asked(), [FIRST, SECOND]);
    assert.notEqual(await toast(), '학원 명부를 뗐어요.', '떼지 않았으면 뗐다고 알리지 않아요');
    assert.equal((await api.teacher('/api/state')).json.register.file, '학원 명부.xlsx');
    assert.ok((await status()).includes('첨부한 파일: 학원 명부.xlsx'));
  });

  // 2026-12-26 떼기 검토의 결함 2, 3. 5초를 넘기는 쓰기는 시험이 느려지므로, 떼기 요청의 응답만 바꿔 화면의 질문을 봅니다. 서버가 이 까닭을 돌려주는지는 tests/sync.test.js가 봅니다
  for (const [reason, unwritten, question] of [
    ['writing', 3, '아직 명부에 쓰는 중이에요(남은 시각 3칸). 취소하고 잠시 뒤에 "제거"를 다시 눌러 주세요. 지금 떼면 이 시각은 명부에 들어갈 수도 있고 빠질 수도 있어요. 그래도 떼시겠어요?'],
    ['added', 1, '명부에 쓰는 사이에 기록이 바뀌어 시각이 1칸 남았어요. 취소하고 "제거"를 다시 누르면 이 시각도 써요. 그래도 떼면 이 시각은 명부에 들어가지 않아요. 그래도 떼시겠어요?'],
  ]) {
    it(`막힌 까닭이 ${reason}이면 취소하고 다시 누르라고 물어요`, async () => {
      await board.evaluate(`{
        const original = window.fetch;
        window.detachCalls = 0;
        window.restoreFetch = () => { window.fetch = original; };
        window.fetch = async (path, options) => {
          if (path !== '/api/register/detach') return original(path, options);
          window.detachCalls += 1;
          const state = await (await original('/api/state', { cache: 'no-store' })).json();
          return new Response(JSON.stringify({ ...state, detach: { blocked: true, unwritten: ${unwritten}, reason: '${reason}' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        };
      }`);
      await answers([true, false]);
      await clickRemove();
      await wait(800);
      await board.evaluate(`window.restoreFetch()`);
      assert.deepEqual(await asked(), [FIRST, question]);
      assert.equal(await board.evaluate(`window.detachCalls`), 1, '취소하면 다시 보내지 않아요');
      assert.notEqual(await toast(), '학원 명부를 뗐어요.');
      assert.equal((await api.teacher('/api/state')).json.register.file, '학원 명부.xlsx');
    });
  }

  it('둘 다 확인하면 떼고, 상자는 처음으로 돌아가며 엑셀 파일은 그대로예요', async () => {
    const before = fs.readFileSync(register);
    await answers([true, true]);
    await clickRemove();
    await wait(1200);
    assert.deepEqual(await asked(), [FIRST, SECOND]);
    assert.equal(await toast(), '학원 명부를 뗐어요.');
    const text = await status();
    assert.ok(text.includes('아직 첨부한 파일이 없어요.'), text);
    for (const gone of ['첨부한 파일:', '시각이 다른 칸', '새 학생', '줄 없는 학생', '제거']) assert.ok(!text.includes(gone), `${gone}이 남아 있어요: ${text}`);
    const state = (await api.teacher('/api/state')).json;
    assert.equal(state.register.file, null);
    assert.deepEqual([state.register.cells, state.register.newStudents, state.register.unplaced, state.register.pending], [[], [], [], null]);
    assert.ok(before.equals(fs.readFileSync(register)));
    assert.equal(state.students.length, 6, '학생은 그대로예요');
  });

  it('화면에 스크립트 오류가 없어요', () => {
    assert.deepEqual(errors, []);
  });
});

// 2026-12-23 요청 1: 명부를 엑셀로 연 채 꺼져 쓰지 못한 기록을 다시 켜자마자 몰아서 쓰면, 현황판 가운데에 큰 안내를 띄웁니다(개발자 답 (다))
describe('화면 — 다시 켠 뒤 학원 명부 안내', { skip: BROWSER ? false : 'Chrome이나 Edge가 없어요' }, () => {
  let sandbox;
  let server;
  let browser;
  let profileDir;
  let board;
  let url;
  const errors = [];

  before(async () => {
    sandbox = makeTempDir();
    const { dataFile } = registerFixture(sandbox);
    // 지난 실행에서 쓰지 못하고 남은 칸 하나(명부에 줄이 하나뿐인 학생)만 둡니다
    const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    data.records = { [FIXTURE_DATE]: { 3: [{ in: '15:00', out: '17:00' }] } };
    data.register.pending = { [FIXTURE_DATE]: { 3: [] } };
    fs.writeFileSync(dataFile, JSON.stringify(data));
    server = await startServer({ dataFile });
    const api = clients(server.port);
    for (let i = 0; i < 50 && !(await api.teacher('/api/state')).json.register.carried; i++) await wait(100);
    profileDir = makeTempDir();
    browser = await startBrowser(profileDir);
    url = `http://localhost:${server.port}/`;
    board = await openTab(browser.port, url, { width: 1920, height: 1080, mobile: false }, errors);
    await wait(1000);
  });

  after(async () => {
    board?.close();
    if (browser) {
      browser.child.kill();
      await wait(500);
    }
    await server?.stop();
    removeDir(sandbox);
    try {
      removeDir(profileDir);
    } catch {
      // 브라우저가 프로필 파일을 늦게 놓을 때가 있습니다. 임시 폴더라 남아도 해가 없습니다.
    }
  });

  const openIds = () => board.evaluate(`[...document.querySelectorAll('dialog[open]')].map((d) => d.id)`);
  const clickIn = (selector, text) => board.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].find((b) => b.textContent === ${JSON.stringify(text)}).click()`);

  it('켜자마자 지난번 기록을 명부에 쓰면 가운데에 큰 안내를 띄우고, 원인 보기와 확인으로 닫으며, 화면을 새로 열면 다시 띄워요', async () => {
    assert.deepEqual(await openIds(), ['carried-dialog']);
    const look = await board.evaluate(`(() => {
      const d = document.getElementById('carried-dialog');
      const r = d.getBoundingClientRect();
      return {
        text: document.getElementById('carried-text').textContent,
        buttons: [...d.querySelectorAll('button')].map((b) => b.textContent),
        centre: [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)],
        backdrop: getComputedStyle(d, '::backdrop').backgroundColor,
        focused: document.activeElement.textContent,
      };
    })()`);
    assert.equal(look.text, '첨부해 주신 명부를 지금까지 켜 두고 계셔서, 출결 기록이 다음번에 앱을 다시 켜실 때 한 번에 몰아서 명부에 자동으로 기록돼요.');
    assert.deepEqual(look.buttons, ['원인 보기', '확인'], '원인 보기는 본문 바로 아래, 확인은 맨 아래예요');
    assert.ok(Math.abs(look.centre[0] - 960) <= 2 && Math.abs(look.centre[1] - 540) <= 2, `정중앙이에요: ${look.centre}`);
    assert.equal(look.backdrop, 'rgba(20, 20, 20, 0.4)', '주변은 다른 창보다 옅게 어두워요');
    assert.equal(look.focused, '확인');

    await clickIn('#carried-dialog button', '원인 보기');
    assert.deepEqual(await openIds(), ['carried-dialog', 'why-dialog']);
    const why = await board.evaluate(`[...document.querySelectorAll('#why-dialog p')].map((p) => p.textContent)`);
    assert.equal(why.length, 4);
    assert.ok(why[0].startsWith('출석부 앱은 출석을 찍는 순간 자기 공책에 바로 적어요.'), why[0]);
    assert.ok(why[3].endsWith('앱을 이미 끄셨다면 다음에 켜실 때 옮겨 적어요.'), why[3]);
    await clickIn('#why-dialog button', '닫기');
    assert.deepEqual(await openIds(), ['carried-dialog'], '원인 창만 닫혀요');
    await clickIn('#carried-dialog button', '확인');
    assert.deepEqual(await openIds(), []);
    await wait(2500);
    assert.deepEqual(await openIds(), [], '폴링해도 다시 띄우지 않아요');

    await board.go(url);
    assert.deepEqual(await openIds(), ['carried-dialog'], '화면을 새로 열면 다시 떠요');
    await clickIn('#carried-dialog button', '확인');
  });

  it('화면에 스크립트 오류가 없어요', () => {
    assert.deepEqual(errors, []);
  });
});

describe('화면 — 명단 제목 줄', { skip: BROWSER ? false : 'Chrome이나 Edge가 없어요' }, () => {
  const NO_TITLE = "제목 줄을 찾지 못했어요. 엑셀 파일 맨 위 줄에 '이름', '전화번호', '반'처럼 칸 제목을 적어 저장한 뒤 다시 첨부해 주세요. 지금은 칸 제목 없이 읽어서 반은 넣지 못해요.";
  const NO_PHONE = '번호 칸을 찾지 못했어요. 학생 명부와 번호 명부를 다르게 관리하고 계시면, 따로 첨부해 주세요. 지금 적용하면 번호 없이 이름만 들어가요.';
  let server;
  let api;
  let browser;
  let profileDir;
  let board;
  const errors = [];

  before(async () => {
    server = await startServer();
    api = clients(server.port);
    profileDir = makeTempDir();
    browser = await startBrowser(profileDir);
    board = await openTab(browser.port, `http://localhost:${server.port}/`, { width: 1920, height: 1080, mobile: false }, errors);
  });

  after(async () => {
    board?.close();
    if (browser) {
      browser.child.kill();
      await wait(500);
    }
    await server.stop();
    removeDir(server.dir);
    try {
      removeDir(profileDir);
    } catch {
      // 브라우저가 프로필 파일을 늦게 놓을 때가 있습니다. 임시 폴더라 남아도 해가 없습니다.
    }
  });

  // 목적: 표 글자를 텍스트 파일로 첨부하고 미리보기 글과 서버로 보낼 행을 함께 돌려줍니다. 끝나면 창을 닫습니다.
  // 이유: 제목 줄 시험마다 같은 순서를 씁니다.
  // 방법: attachRoster로 첨부한 뒤 pastedRows를 읽고 창을 닫습니다.
  const attach = async (text) => {
    const preview = await attachRoster(board, '명단.txt', text);
    const rows = await board.evaluate('pastedRows');
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
    return { preview, rows };
  };

  it('위쪽 5줄 안에 있는 제목 줄을 찾고, 그 위의 표 제목은 학생으로 넣지 않으며 건너뛴 줄을 알려요', async () => {
    const { preview, rows } = await attach('2026 원생 명단\n\n이름\t휴대폰\t반\n가나\t010-1111-2222\t3시 타임\n');
    assert.deepEqual(rows, [['가나', '010-1111-2222', '3시 타임']]);
    assert.match(preview, /가져올 칸: 이름, 번호, 반/);
    assert.match(preview, /제목 줄: 3번째 줄\(위쪽 1줄은 건너뛰었어요\)/);
    assert.doesNotMatch(preview, /제목 줄을 찾지 못했어요/);
  });

  it('제목 줄이 6번째 줄 아래에 있으면 찾지 않고 경고해요', async () => {
    const { preview, rows } = await attach('가\n나\n다\n라\n마\n이름\t휴대폰\n바사\t010-1111-2222\n');
    assert.equal(rows.some((r) => r[0] === '이름'), true, '제목 글자가 학생으로 들어가요');
    assert.ok(preview.includes(NO_TITLE), preview);
  });

  it('첫 줄이 아닌 줄은 칸 글자가 제목 낱말과 똑같을 때만 제목 줄로 봐서, 이름에 "이름"이 든 학생 줄을 제목으로 오인하지 않아요', async () => {
    const { preview, rows } = await attach('가나\t010-1111-2222\n김이름\t010-3333-4444\n다라\t010-5555-6666\n');
    assert.deepEqual(rows.map((r) => r[0]), ['가나', '김이름', '다라']);
    assert.ok(preview.includes(NO_TITLE), preview);
    assert.doesNotMatch(preview, /제목 줄: /);
  });

  for (const [nameTitle, phoneTitle] of [['학생명', '연락처'], ['원생명', 'HP'], ['성함', 'H.P'], ['학생', '폰'], ['이름', '휴대전화'], ['이름', '핸드폰 번호'], ['이름', 'Mobile'], ['이름', '전화번호'], ['이름', '전화 번호'], ['이름', '핸드폰번호'], ['이름', 'Tel']]) {
    it(`제목 '${nameTitle}'와 '${phoneTitle}'를 이름과 번호 칸으로 읽어요`, async () => {
      const { preview, rows } = await attach(`${nameTitle}\t${phoneTitle}\n가나\t010-1111-2222\n다라\t01033334444\n`);
      assert.deepEqual(rows, [['가나', '010-1111-2222', ''], ['다라', '01033334444', '']]);
      assert.match(preview, /가져올 칸: 이름, 번호/);
      assert.doesNotMatch(preview, /제목 줄을 찾지 못했어요|번호 칸을 찾지 못했어요|짐작/);
    });
  }

  it('제목 줄이 없으면 경고하고 엑셀 제목을 고치라고 알리며, 값이 휴대폰번호인 칸을 번호로 짐작해 알려요(반은 짐작하지 않아요)', async () => {
    const { preview, rows } = await attach('가나\t010-1111-2222\t3시 타임\n다라\t01033334444\t4시 타임\n');
    assert.deepEqual(rows, [['가나', '010-1111-2222', ''], ['다라', '01033334444', '']]);
    assert.ok(preview.includes(NO_TITLE), preview);
    assert.match(preview, /번호 칸: 2번째 칸\(제목을 알아보지 못해 값을 보고 짐작했어요\)/);
  });

  it('경고는 눈에 띄는 상자에 담기고, 경고가 있어도 "적용하기"를 누를 수 있어요', async () => {
    await attachRoster(board, '명단.txt', '가나\t010-1111-2222\n');
    const warn = await board.evaluate(`(() => { const w = document.querySelector('#roster-result .warn'); return w ? { text: w.textContent, weight: getComputedStyle(w).fontWeight, border: getComputedStyle(w).borderLeftWidth } : null; })()`);
    assert.ok(warn && warn.text.includes('제목 줄을 찾지 못했어요'));
    assert.ok(Number(warn.weight) >= 700 && parseFloat(warn.border) > 2, '굵은 글씨와 왼쪽 띠로 눈에 띄어요');
    assert.equal(await board.evaluate(`document.getElementById('roster-apply').disabled`), false);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('줄 번호 칸이 맨 앞에 있는 제목 없는 파일은 줄 번호를 이름으로 넣지 않아요', async () => {
    const { preview, rows } = await attach('1\t가나\t010-1111-2222\n2\t다라\t01033334444\n');
    assert.deepEqual(rows, [['가나', '010-1111-2222', ''], ['다라', '01033334444', '']]);
    assert.match(preview, /이름 칸: 2번째 칸\(제목이 없어 짐작했어요\)/);
    assert.match(preview, /번호 칸: 3번째 칸/);
  });

  it('제목으로 번호 칸을 못 찾아도 값이 휴대폰번호인 칸을 찾아 짐작했다고 알려요', async () => {
    const { preview, rows } = await attach('이름\t엄마\t반\n가나\t010-1111-2222\t3시 타임\n다라\t1033334444\t4시 타임\n');
    assert.deepEqual(rows, [['가나', '010-1111-2222', '3시 타임'], ['다라', '01033334444', '4시 타임']]);
    assert.match(preview, /번호 칸: 2번째 칸\(제목을 알아보지 못해 값을 보고 짐작했어요\)/);
    assert.doesNotMatch(preview, /제목 줄을 찾지 못했어요/);
  });

  it('번호 칸이 어디에도 없으면 번호 없이 이름만 들어간다고 경고해요', async () => {
    const { preview, rows } = await attach('이름\t학교\n가나\t가학교\n다라\t나학교\n');
    assert.deepEqual(rows, [['가나', '', ''], ['다라', '', '']]);
    assert.ok(preview.includes(NO_PHONE), preview);
    assert.doesNotMatch(preview, /제목 줄을 찾지 못했어요/);
  });

  it("'전번'처럼 제목으로는 못 알아보는 번호 칸은 값을 보고 읽고, 짐작했다고 알려요(2026-12-24 R11)", async () => {
    const { preview, rows } = await attach('이름\t전번\n가나\t010-1111-2222\n다라\t01033334444\n');
    assert.deepEqual(rows, [['가나', '010-1111-2222', ''], ['다라', '01033334444', '']]);
    assert.match(preview, /번호 칸: 2번째 칸\(제목을 알아보지 못해 값을 보고 짐작했어요\)/);
  });

  it('번호 칸이 없다는 경고는 제목을 고치라고 하지 않고, 학생 명부와 번호 명부를 따로 관리하면 따로 첨부하라고 알려요(2026-12-24 R13)', async () => {
    const { preview } = await attach('이름\t학교\n가나\t가학교\n');
    assert.ok(preview.includes(NO_PHONE), preview);
    assert.doesNotMatch(preview, /휴대폰/);
    assert.match(preview, /따로 첨부해 주세요/);
  });

  it('이름이 앞 줄과 같아 건너뛴 줄은 줄마다 되풀이하지 않고 줄 번호를 모아 한 줄로 알려요(2026-12-24 R12)', async () => {
    const { preview } = await attach('이름\t휴대폰\n가나\t010-1111-2222\n가나\t010-3333-4444\n다라\t010-5555-6666\n가나\t010-7777-8888\n다라\t010-9999-0000\n');
    assert.equal(preview.split('위 줄과 이름이 같아 건너뜁니다.').length - 1, 1, preview);
    assert.match(preview, /3, 5, 6번째 줄: 위 줄과 이름이 같아 건너뜁니다\./);
    assert.match(preview, /읽지 못한 줄 3개/);
  });

  it('이름이 같아 건너뛰는 줄이 하나뿐이면 "N번째 줄:" 모양 그대로예요', async () => {
    const { preview } = await attach('이름\t휴대폰\n가나\t010-1111-2222\n가나\t010-3333-4444\n');
    assert.match(preview, /3번째 줄: 위 줄과 이름이 같아 건너뜁니다\./);
  });

  it('학생 줄이 하나도 없을 때의 안내는 위쪽 5줄 안의 제목 줄을 말해요', async () => {
    const { preview } = await attach('이름\t휴대폰\n');
    assert.match(preview, /맨 위 5줄 안에 '이름' 칸 제목이 있고, 그 아래 줄에 학생 이름이 있는지 확인해 주세요/);
  });

  it('한 칸에 번호가 둘이면 번호 칸을 버리지 않고, 그 줄은 읽지 못한 줄로 두며 번호를 고르는 창을 보여요', async () => {
    const text = await attachRoster(board, '명단.txt', '이름\t휴대폰\n가나\t010-1111-2222 / 010-3333-4444\n다라\t010-5555-6666\n');
    assert.match(text, /가져올 칸: 이름, 번호/);
    assert.match(text, /추가할 학생 1명/);
    assert.match(text, /읽지 못한 줄 1개/);
    assert.match(text, /2번째 줄: 한 칸에 번호가 둘이에요\. 위에서 번호를 골라 주세요\./);
    assert.ok(text.indexOf('번호를 고를 줄') < text.indexOf('추가할 학생'), '선택창은 추가할 학생보다 위에 있어 스크롤 없이 보여요');
    assert.match(text, /번호를 고를 줄 1개/);
    const choice = await board.evaluate(`(() => { const f = document.querySelector('#roster-result fieldset'); return f ? { legend: f.querySelector('legend').textContent, labels: [...f.querySelectorAll('label')].map((l) => l.textContent), checked: [...f.querySelectorAll('input')].filter((i) => i.checked).length } : null; })()`);
    assert.deepEqual(choice, { legend: '2번째 줄 가나', labels: ['010-1111-2222', '010-3333-4444', '번호 넣지 않기'], checked: 0 });
  });

  it('번호를 고르면 그 줄이 읽을 수 있는 줄이 되어 미리보기가 다시 그려지고, 다른 번호나 "번호 넣지 않기"로 다시 고를 수 있어요', async () => {
    const pick = async (n) => {
      await board.evaluate(`document.querySelectorAll('#roster-result fieldset input')[${n}].click()`);
      await wait(700);
    };
    await pick(1);
    let text = await board.evaluate(`document.getElementById('roster-result').textContent`);
    assert.match(text, /추가할 학생 2명/);
    assert.doesNotMatch(text, /읽지 못한/);
    assert.deepEqual(await board.evaluate('pastedRows'), [['가나', '010-3333-4444', ''], ['다라', '010-5555-6666', '']]);
    assert.equal(await board.evaluate(`document.querySelectorAll('#roster-result fieldset input')[1].checked`), true, '고른 것이 표시돼요');
    await pick(2);
    assert.deepEqual(await board.evaluate('pastedRows'), [['가나', '', ''], ['다라', '010-5555-6666', '']]);
    await pick(0);
    assert.deepEqual(await board.evaluate('pastedRows'), [['가나', '010-1111-2222', ''], ['다라', '010-5555-6666', '']]);
    text = await board.evaluate(`document.getElementById('roster-result').textContent`);
    assert.match(text, /추가할 학생 2명/);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('번호를 고르지 않고 적용하면 그 줄만 빼고 넣고, 다시 고를 수 있다고 오른쪽 아래에 알리며, 같은 파일을 다시 첨부하면 선택창이 다시 떠요', async () => {
    const file = '이름\t휴대폰\n가나\t010-1111-2222, 010-3333-4444\n다라\t010-5555-6666\n';
    await attachRoster(board, '명단.txt', file);
    await board.evaluate(`document.getElementById('roster-apply').click()`);
    await wait(800);
    const students = (await api.teacher('/api/state')).json.students;
    assert.deepEqual(students.map((s) => s.name), ['다라'], '번호를 고르지 않은 줄은 들어가지 않아요');
    const notices = await board.evaluate(`[...document.querySelectorAll('#notices .notice p')].map((p) => p.textContent)`);
    assert.ok(notices.includes('번호를 고르지 않은 줄이 1개 있어요. 파일을 다시 첨부하면 다시 고를 수 있어요.'), notices.join('|'));
    await attachRoster(board, '명단.txt', file);
    assert.equal(await board.evaluate(`document.querySelectorAll('#roster-result fieldset').length`), 1, '선택창이 다시 떠요');
    await board.evaluate(`document.querySelectorAll('#roster-result fieldset input')[0].click()`);
    await wait(700);
    await board.evaluate(`document.getElementById('roster-apply').click()`);
    await wait(800);
    const after = (await api.teacher('/api/state')).json.students;
    assert.equal(after.find((s) => s.name === '가나')?.phone, '01011112222');
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('번호 칸의 모든 칸에 번호가 둘이어도 번호 칸을 버리지 않아요', async () => {
    const text = await attachRoster(board, '명단.txt', '이름\t휴대폰\n하나\t010-1111-0001 010-3333-0001\n두리\t010-1111-0002/010-3333-0002\n');
    assert.match(text, /가져올 칸: 이름, 번호/);
    assert.match(text, /번호를 고를 줄 2개/);
    assert.equal(await board.evaluate(`document.querySelectorAll('#roster-result fieldset').length`), 2);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('화면에 스크립트 오류가 없어요', () => {
    assert.deepEqual(errors, []);
  });
});

describe('화면 — 명단 파일 결과 팝업', { skip: BROWSER ? false : 'Chrome이나 Edge가 없어요' }, () => {
  let server;
  let api;
  let browser;
  let profileDir;
  let board;
  const errors = [];
  const FILE = '이름\t휴대폰\t반\n가나\t010-1111-2222\t3시 타임\n다라\t01033334444\t4시 타임\n마바\t\t3시 타임\n';
  const popup = (expression) => board.evaluate(`(() => { const d = document.getElementById('roster-result-dialog'); return ${expression}; })()`);

  before(async () => {
    server = await startServer();
    api = clients(server.port);
    profileDir = makeTempDir();
    browser = await startBrowser(profileDir);
    board = await openTab(browser.port, `http://localhost:${server.port}/`, { width: 1366, height: 768, mobile: false }, errors);
  });

  after(async () => {
    board?.close();
    if (browser) {
      browser.child.kill();
      await wait(500);
    }
    await server.stop();
    removeDir(server.dir);
    try {
      removeDir(profileDir);
    } catch {
      // 브라우저가 프로필 파일을 늦게 놓을 때가 있습니다. 임시 폴더라 남아도 해가 없습니다.
    }
  });

  it('파일을 고르면 결과 팝업이 저절로 열리고, 읽은 표 전체를 이름·번호·반 표로 보여요', async () => {
    await attachRoster(board, '명단.txt', FILE);
    const view = await popup(`({ open: d.open, modal: d.matches(':modal'), title: d.querySelector('.dialog-title').textContent, head: [...d.querySelectorAll('thead th')].map((th) => th.textContent), rows: [...d.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent)) })`);
    assert.deepEqual(view, {
      open: true,
      modal: true,
      title: '명단 파일 결과',
      head: ['이름', '번호', '반'],
      rows: [['가나', '010-1111-2222', '3시 타임'], ['다라', '01033334444', '4시 타임'], ['마바', '', '3시 타임']],
    });
    const text = await popup(`document.getElementById('roster-result').textContent`);
    assert.match(text, /학생 3명\(번호가 있는 학생 2명\)/);
    assert.match(text, /가져올 칸: 이름, 번호, 반/);
    assert.match(text, /추가할 학생 3명/);
  });

  it('창 안 미리보기는 한 줄 요약만 남고, 창에는 "적용하기"가 없어요', async () => {
    const inside = await board.evaluate(`({
      text: document.getElementById('paste-preview').textContent,
      table: document.querySelectorAll('#paste-preview table, #paste-preview h3, #paste-preview fieldset').length,
      apply: document.querySelectorAll('#paste-dialog #roster-apply').length,
      foot: [...document.querySelectorAll('#paste-dialog > .dialog-foot button')].map((b) => b.textContent),
      reopen: document.getElementById('roster-reopen')?.textContent,
    })`);
    assert.match(inside.text, /읽은 파일: 명단\.txt/);
    assert.match(inside.text, /학생 3명/);
    assert.doesNotMatch(inside.text, /가나|다라|추가할 학생/, '이름과 자세한 내용은 팝업에만 있어요');
    assert.equal(inside.table, 0);
    assert.equal(inside.apply, 0, '"적용하기"는 팝업 안에 있어요');
    assert.deepEqual(inside.foot, ['학생 명단 전체 확인하기', '닫기']);
    assert.equal(inside.reopen, '결과 다시 보기');
    assert.equal(await popup(`[...d.querySelectorAll('.dialog-foot button')].map((b) => b.textContent).join('|')`), '적용하기|닫기');
  });

  it('같은 파일을 한 번 더 놓아도 팝업이 겹치지 않아요', async () => {
    await dropRoster(board, '명단.txt', FILE);
    assert.equal(await board.evaluate(`document.querySelectorAll('dialog:modal').length`), 2, '명단 넣기 창과 결과 팝업, 둘뿐이에요');
    assert.equal(await board.evaluate(`document.querySelectorAll('#roster-result table').length`), 1);
    assert.equal(await board.evaluate(`document.querySelectorAll('#roster-result tbody tr').length`), 3);
  });

  it('팝업의 "닫기"는 팝업만 닫고 학생을 넣지 않으며, "결과 다시 보기"로 같은 결과를 다시 열어요', async () => {
    await popup(`d.querySelector('[data-close]').click()`);
    assert.equal(await popup('d.open'), false);
    assert.equal(await board.evaluate(`document.getElementById('paste-dialog').open`), true, '명단 넣기 창은 그대로 열려 있어요');
    assert.equal((await api.teacher('/api/state')).json.students.length, 0);
    await board.evaluate(`document.getElementById('roster-reopen').click()`);
    assert.equal(await popup('d.open'), true);
    assert.equal(await board.evaluate(`document.querySelectorAll('#roster-result tbody tr').length`), 3);
  });

  it('Esc는 팝업만 닫아요', async () => {
    // 실제 마우스 입력으로 팝업 제목을 한 번 눌러 사용자 입력이 있었던 상태로 만든다(CDP, CLAUDE > Testing)
    const spot = await popup(`(() => { const r = d.querySelector('.dialog-title').getBoundingClientRect(); return { x: r.left + 5, y: r.top + 5 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await board.send('Input.dispatchMouseEvent', { type, x: spot.x, y: spot.y, button: 'left', clickCount: 1 });
    }
    for (const type of ['keyDown', 'keyUp']) {
      await board.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    }
    await wait(300);
    assert.equal(await popup('d.open'), false);
    assert.equal(await board.evaluate(`document.getElementById('paste-dialog').open`), true);
  });

  it('팝업의 "적용하기"를 누르면 학생을 넣고 팝업과 명단 넣기 창이 함께 닫혀요', async () => {
    await board.evaluate(`document.getElementById('roster-reopen').click()`);
    assert.equal(await board.evaluate(`document.getElementById('roster-apply').disabled`), false);
    await board.evaluate(`document.getElementById('roster-apply').click()`);
    await wait(800);
    assert.deepEqual((await api.teacher('/api/state')).json.students.map((s) => s.name), ['가나', '다라', '마바']);
    assert.equal(await popup('d.open'), false);
    assert.equal(await board.evaluate(`document.getElementById('paste-dialog').open`), false);
  });

  it('제목 줄이 없다는 경고와 번호를 고르는 상자는 팝업 안에 있고, 번호를 고르면 같은 팝업이 다시 그려져요', async () => {
    await attachRoster(board, '명단.txt', '사아\t010-1111-2222 / 010-3333-4444\n자차\t010-5555-6666\n');
    const where = await board.evaluate(`({
      popupWarn: document.querySelectorAll('#roster-result .warn').length,
      popupPick: document.querySelectorAll('#roster-result fieldset').length,
      windowWarn: document.querySelectorAll('#paste-preview .warn, #paste-preview fieldset').length,
    })`);
    assert.deepEqual(where, { popupWarn: 1, popupPick: 1, windowWarn: 0 });
    assert.equal(await popup('d.open'), true);
    await board.evaluate(`document.querySelectorAll('#roster-result fieldset input')[1].click()`);
    await wait(700);
    assert.equal(await popup('d.open'), true, '고르는 동안 팝업이 닫히지 않아요');
    assert.equal(await board.evaluate(`document.querySelectorAll('#roster-result fieldset input')[1].checked`), true);
    assert.deepEqual(await board.evaluate('pastedRows'), [['사아', '010-3333-4444', ''], ['자차', '010-5555-6666', '']]);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
    assert.equal(await popup('d.open'), false, '명단 넣기 창을 닫으면 팝업도 닫혀요');
  });

  it('학생 이름은 글자로만 넣고, 읽지 못한 줄은 표 아래에 줄 번호와 까닭으로 보여요', async () => {
    await attachRoster(board, '명단.txt', '이름\t휴대폰\n<b>카타</b>\t010-7777-8888\n파하\t12\n');
    assert.equal(await board.evaluate(`document.querySelectorAll('#roster-result b').length`), 0);
    assert.equal(await board.evaluate(`document.querySelector('#roster-result tbody td').textContent`), '<b>카타</b>');
    const text = await popup(`document.getElementById('roster-result').textContent`);
    assert.match(text, /읽지 못한 줄 1개/);
    assert.match(text, /3번째 줄:/);
    assert.ok(text.indexOf('읽지 못한 줄') > text.indexOf('파하'), '읽지 못한 줄은 표보다 아래에 있어요');
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('읽을 수 없는 파일은 팝업 없이 창 안에 까닭과 고치는 길을 알려요', async () => {
    const broken = await attachRoster(board, '깨진 명단.xlsx', 'not a zip file');
    assert.match(broken, /엑셀 파일을 읽을 수 없습니다\. 암호가 걸려 있으면 풀고, 엑셀에서 열리는지 확인해 주세요/);
    assert.deepEqual(await board.evaluate(`({ exists: Boolean(document.getElementById('roster-result-dialog')), open: document.getElementById('roster-result-dialog')?.open })`), { exists: true, open: false });
    assert.equal(await board.evaluate(`document.getElementById('roster-apply').disabled`), true);
    assert.equal(await board.evaluate(`document.getElementById('roster-reopen')`), null, '지난 결과를 다시 볼 단추는 남지 않아요');
    const names = Array.from({ length: 501 }, (_, i) => `학생${i}`).join('\n');
    const many = await attachRoster(board, '많은 명단.txt', `이름\n${names}\n`);
    assert.match(many, /한 번에 500명까지/);
    assert.match(many, /파일을 고쳐 다시 첨부해 주세요/);
    assert.equal(await popup('d.open'), false);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('학생이 많아도 팝업이 화면 안에 들어오고, 표만 스크롤되며 "적용하기"가 보여요', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => `차례${String(i).padStart(2, '0')}\t010-4444-${String(1000 + i)}\t3시 타임`).join('\n');
    await attachRoster(board, '명단.txt', `이름\t휴대폰\t반\n${rows}\n`);
    const fit = await popup(`(() => { const r = d.getBoundingClientRect(); const b = document.getElementById('roster-apply').getBoundingClientRect(); const body = document.getElementById('roster-result'); return { rows: d.querySelectorAll('tbody tr').length, inside: r.top >= 0 && r.bottom <= innerHeight, applyShown: b.top >= 0 && b.bottom <= innerHeight, scrolls: body.scrollHeight > body.clientHeight }; })()`);
    assert.deepEqual(fit, { rows: 60, inside: true, applyShown: true, scrolls: true });
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('화면에 스크립트 오류가 없어요', () => {
    assert.deepEqual(errors, []);
  });
});

describe('화면 — 명단 파일 삭제 단추', { skip: BROWSER ? false : 'Chrome이나 Edge가 없어요' }, () => {
  let server;
  let api;
  let browser;
  let profileDir;
  let board;
  const errors = [];
  const FILE = '이름\t휴대폰\t반\n가나\t010-1111-2222\t3시 타임\n다라\t01033334444\t4시 타임\n';
  const CLEAR = '#roster-clear';

  // 목적: 화면 안 단추를 실제 마우스 입력(CDP)으로 한 번 누릅니다.
  // 이유: 사용자가 누르는 길로 시험해야 합니다(CLAUDE > Testing). 모달 창이 가린 단추는 눌러지지 않아 그것도 드러납니다.
  // 방법: 단추 가운데 좌표를 구해 mousePressed와 mouseReleased를 보냅니다.
  const press = async (selector) => {
    const spot = await board.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await board.send('Input.dispatchMouseEvent', { type, x: spot.x, y: spot.y, button: 'left', clickCount: 1 });
    }
    await wait(300);
  };
  // 브라우저의 확인 창은 시험이 대신 답하게 바꿔 끼우고, 물은 글을 window.__asked에 남깁니다.
  const answer = (yes) => board.evaluate(`{ window.__asked = null; window.confirm = (m) => { window.__asked = m; return ${yes}; }; }`);
  const view = () => board.evaluate(`({
    shown: (() => { const b = document.querySelector('${CLEAR}'); return Boolean(b) && !b.hidden && b.getBoundingClientRect().width > 0; })(),
    preview: document.getElementById('paste-preview').textContent,
    result: document.getElementById('roster-result').textContent,
    popup: document.getElementById('roster-result-dialog').open,
    apply: document.getElementById('roster-apply').disabled,
    rows: pastedRows,
    unresolved: pastedUnresolved,
    input: document.getElementById('roster-input').value,
  })`);
  const closePopup = () => board.evaluate(`document.querySelector('#roster-result-dialog [data-close]').click()`);

  before(async () => {
    server = await startServer();
    api = clients(server.port);
    profileDir = makeTempDir();
    browser = await startBrowser(profileDir);
    board = await openTab(browser.port, `http://localhost:${server.port}/`, { width: 1366, height: 768, mobile: false }, errors);
  });

  after(async () => {
    board?.close();
    if (browser) {
      browser.child.kill();
      await wait(500);
    }
    await server.stop();
    removeDir(server.dir);
    try {
      removeDir(profileDir);
    } catch {
      // 브라우저가 프로필 파일을 늦게 놓을 때가 있습니다. 임시 폴더라 남아도 해가 없습니다.
    }
  });

  it('파일을 고르기 전에는 단추가 보이지 않고, 고르면 "파일 고르기" 옆 파일 상자 안에 "삭제"가 나타나요', async () => {
    await board.evaluate(`document.getElementById('open-paste').click()`);
    const before = await view();
    assert.equal(before.shown, false, '빈 상자에는 "파일 고르기"만 있어요');
    assert.equal(await board.evaluate(`document.querySelectorAll('#roster-drop ${CLEAR}').length`), 1, '단추는 명단 파일 상자 안에 있어요');
    await dropRoster(board, '명단.txt', FILE);
    assert.equal((await view()).shown, true);
    const place = await board.evaluate(`(() => { const p = document.getElementById('roster-pick').getBoundingClientRect(); const c = document.querySelector('${CLEAR}').getBoundingClientRect(); return { text: document.querySelector('${CLEAR}').textContent, rightOfPick: c.left >= p.right, sameRow: Math.abs((c.top + c.bottom) / 2 - (p.top + p.bottom) / 2) < 8 }; })()`);
    assert.deepEqual(place, { text: '삭제', rightOfPick: true, sameRow: true });
  });

  it('팝업이 떠 있는 동안에는 삭제 단추가 눌러지지 않고, 팝업을 닫으면 눌러져요', async () => {
    await answer(false);
    await press(CLEAR);
    assert.equal(await board.evaluate('window.__asked'), null, '모달 팝업이 가린 단추는 눌리지 않아요');
    await closePopup();
    assert.equal((await view()).popup, false);
  });

  it('누르면 지우기 전에 묻고, 취소하면 아무것도 바뀌지 않아요', async () => {
    const before = await view();
    await answer(false);
    await press(CLEAR);
    const asked = await board.evaluate('window.__asked');
    assert.match(asked, /명단 파일과 읽은 결과를 화면에서 지울까요/);
    assert.match(asked, /이미 '적용하기'로 넣은 학생은 그대로 있어요/);
    assert.deepEqual(await view(), before);
    assert.equal((await api.teacher('/api/state')).json.students.length, 0);
  });

  it('확인하면 미리보기, 읽은 표, 적용하기, 고른 파일을 모두 비우고 단추도 사라져요', async () => {
    await answer(true);
    await press(CLEAR);
    assert.deepEqual(await view(), { shown: false, preview: '', result: '', popup: false, apply: true, rows: null, unresolved: 0, input: '' });
    assert.equal(await board.evaluate(`document.getElementById('roster-reopen')`), null);
    assert.equal(await board.evaluate(`document.getElementById('paste-dialog').open`), true, '명단 넣기 창은 그대로 열려 있어요');
    assert.equal((await api.teacher('/api/state')).json.students.length, 0, '학생은 들어가지 않았어요');
  });

  it('삭제한 뒤 같은 파일을 다시 골라도 읽혀요', async () => {
    const dir = makeTempDir();
    try {
      const file = path.join(dir, '고른 명단.txt');
      fs.writeFileSync(file, FILE);
      const { result } = await board.send('Runtime.evaluate', { expression: `document.getElementById('roster-input')` });
      await board.send('DOM.enable');
      await board.send('DOM.getDocument');
      for (let round = 0; round < 2; round++) {
        await board.send('DOM.setFileInputFiles', { files: [file], objectId: result.result.objectId });
        await wait(700);
        const read = await view();
        assert.match(read.preview, /읽은 파일: 고른 명단\.txt · 학생 2명/, `${round + 1}번째`);
        assert.equal(read.shown, true);
        await closePopup();
        await answer(true);
        await press(CLEAR);
        assert.equal((await view()).preview, '');
      }
    } finally {
      removeDir(dir);
    }
  });

  it('번호를 고르는 상자와 아직 고르지 않은 줄 수도 함께 비워요', async () => {
    await dropRoster(board, '명단.txt', '이름\t휴대폰\n사아\t010-1111-2222 / 010-3333-4444\n자차\t010-5555-6666\n');
    const before = await view();
    assert.equal(before.unresolved, 1);
    assert.equal(await board.evaluate(`document.querySelectorAll('#roster-result fieldset').length`), 1);
    await closePopup();
    await answer(true);
    await press(CLEAR);
    assert.deepEqual(await view(), { shown: false, preview: '', result: '', popup: false, apply: true, rows: null, unresolved: 0, input: '' });
    assert.equal(await board.evaluate(`document.querySelectorAll('#roster-result fieldset').length`), 0);
  });

  it('삭제한 뒤에는 서버로 명단 요청이 가지 않아요', async () => {
    await board.evaluate(`{ window.__imports = 0; const original = window.fetch; window.fetch = (url, options) => { if (String(url).includes('/api/import/')) window.__imports += 1; return original(url, options); }; }`);
    await dropRoster(board, '명단.txt', FILE);
    assert.equal(await board.evaluate('window.__imports'), 1, '읽을 때는 미리보기를 한 번 불러요');
    await closePopup();
    await answer(true);
    await press(CLEAR);
    await wait(1000);
    assert.equal(await board.evaluate('window.__imports'), 1, '삭제한 뒤에는 더 부르지 않아요');
  });

  it('서버 답을 기다리는 중에 삭제하면, 늦게 온 결과가 팝업을 다시 열지 않아요', async () => {
    await board.evaluate(`{ const original = window.fetch; window.fetch = (url, options) => (String(url).includes('/api/import/preview') ? new Promise((resolve) => setTimeout(resolve, 1500)).then(() => original(url, options)) : original(url, options)); }`);
    await dropRoster(board, '명단.txt', FILE);
    assert.equal((await view()).shown, true, '읽는 중에도 단추가 보여요');
    assert.equal((await view()).popup, false, '아직 결과가 오지 않았어요');
    await answer(true);
    await press(CLEAR);
    await wait(2000);
    assert.deepEqual(await view(), { shown: false, preview: '', result: '', popup: false, apply: true, rows: null, unresolved: 0, input: '' });
  });

  it('읽을 수 없는 파일을 골랐을 때도 단추가 보이고, 삭제하면 안내 글이 사라져요', async () => {
    await board.go(`http://localhost:${server.port}/`);
    await board.evaluate(`document.getElementById('open-paste').click()`);
    await dropRoster(board, '깨진 명단.xlsx', 'not a zip file');
    const broken = await view();
    assert.equal(broken.shown, true);
    assert.match(broken.preview, /엑셀 파일을 읽을 수 없습니다/);
    await answer(true);
    await press(CLEAR);
    assert.deepEqual(await view(), { shown: false, preview: '', result: '', popup: false, apply: true, rows: null, unresolved: 0, input: '' });
  });

  it('이미 "적용하기"로 넣은 학생은 삭제해도 그대로예요', async () => {
    await dropRoster(board, '명단.txt', FILE);
    await board.evaluate(`document.getElementById('roster-apply').click()`);
    await wait(800);
    const names = () => api.teacher('/api/state').then((r) => r.json.students.map((s) => s.name));
    assert.deepEqual(await names(), ['가나', '다라']);
    assert.equal((await view()).shown, false, '적용하면 창이 닫히고 단추도 사라져요');
    await board.evaluate(`document.getElementById('open-paste').click()`);
    await dropRoster(board, '명단.txt', '이름\t휴대폰\n마바\t010-7777-8888\n');
    await closePopup();
    await answer(true);
    await press(CLEAR);
    assert.deepEqual(await names(), ['가나', '다라']);
  });

  it('화면에 스크립트 오류가 없어요', () => {
    assert.deepEqual(errors, []);
  });
});

describe('화면 — 학생 명단 전체 팝업', { skip: BROWSER ? false : 'Chrome이나 Edge가 없어요' }, () => {
  let server;
  let api;
  let browser;
  let profileDir;
  let board;
  const errors = [];
  const OPEN = '#roster-all-open';
  const ALL = 'roster-all-dialog';
  // 번호는 가린 채 보이고, 퇴원생은 빠지며, 이름 가나다순입니다. 이름과 반 이름의 꺾쇠는 마크업으로 읽히면 안 됩니다(반 칸은 쉼표로만 나뉩니다).
  const FIRST = [
    ['가나', '01011112222', '3시 타임, 4시 타임'],
    ['다라', '01033334444', '4시 타임'],
    ['마바', '', ''],
    ['나<b>다</b>', '01077778888', '<i>엑스'],
    ['사아', '01055556666', '3시 타임'],
  ];
  const view = () => board.evaluate(`(() => { const d = document.getElementById('${ALL}'); return d && ({
    open: d.open,
    modal: d.matches(':modal'),
    title: d.querySelector('.dialog-title').textContent,
    head: [...d.querySelectorAll('thead th')].map((th) => th.textContent),
    rows: [...d.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent)),
    text: d.textContent,
    markup: d.querySelectorAll('b, i').length,
    pasteOpen: document.getElementById('paste-dialog').open,
  }); })()`);
  // 목적: 화면 안 요소를 실제 마우스 입력(CDP)으로 한 번 누릅니다.
  // 이유: 사용자가 누르는 길로 시험해야 하고(CLAUDE > Testing), 모달 창이 가린 단추는 눌러지지 않아 그것도 드러납니다.
  // 방법: 요소 가운데(점으로 정하면 왼쪽 위 모서리) 좌표를 구해 mousePressed와 mouseReleased를 보냅니다.
  const press = async (selector, corner = false) => {
    const spot = await board.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return ${corner ? '{ x: r.left + 5, y: r.top + 5 }' : '{ x: r.left + r.width / 2, y: r.top + r.height / 2 }'}; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await board.send('Input.dispatchMouseEvent', { type, x: spot.x, y: spot.y, button: 'left', clickCount: 1 });
    }
    await wait(300);
  };

  before(async () => {
    server = await startServer();
    api = clients(server.port);
    await api.teacher('/api/import/apply', { rows: FIRST });
    const sa = (await api.teacher('/api/state')).json.students.find((s) => s.name === '사아');
    await api.teacher('/api/leave', { id: sa.id });
    profileDir = makeTempDir();
    browser = await startBrowser(profileDir);
    board = await openTab(browser.port, `http://localhost:${server.port}/`, { width: 1366, height: 768, mobile: false }, errors);
  });

  after(async () => {
    board?.close();
    if (browser) {
      browser.child.kill();
      await wait(500);
    }
    await server.stop();
    removeDir(server.dir);
    try {
      removeDir(profileDir);
    } catch {
      // 브라우저가 프로필 파일을 늦게 놓을 때가 있습니다. 임시 폴더라 남아도 해가 없습니다.
    }
  });

  it('"명단 넣기" 창에 "학생 명단 전체 확인하기" 단추가 있고, 누르기 전에는 팝업이 닫혀 있어요', async () => {
    await board.evaluate(`document.getElementById('open-paste').click()`);
    assert.equal(await board.evaluate(`document.querySelector('#paste-dialog ${OPEN}')?.textContent`), '학생 명단 전체 확인하기');
    assert.equal(await board.evaluate(`document.getElementById('${ALL}')?.open`), false);
  });

  it('누르면 팝업이 열리고, 이름 가나다순 이름·반·번호 표로 보여요(퇴원생 빠짐, 번호 가림, 번호 없으면 빈칸)', async () => {
    await press(OPEN);
    const v = await view();
    assert.equal(v.open, true);
    assert.equal(v.modal, true);
    assert.equal(v.title, '학생 명단 전체');
    assert.deepEqual(v.head, ['이름', '반', '번호']);
    assert.deepEqual(v.rows, [
      ['가나', '3시 타임, 4시 타임', '010-****-2222'],
      ['나<b>다</b>', '<i>엑스', '010-****-8888'],
      ['다라', '4시 타임', '010-****-4444'],
      ['마바', '', ''],
    ]);
    assert.match(v.text, /학생 4명/);
    assert.match(v.text, /번호는 가려서 보여요/);
    assert.doesNotMatch(v.text, /사아/, '퇴원생은 빠져요');
    assert.doesNotMatch(v.text, /1111|3333|7777|5555|01011112222/, '번호의 가운데는 보이지 않아요');
  });

  it('이름과 반 이름은 글자로만 들어가요(마크업으로 읽히지 않음)', async () => {
    assert.equal((await view()).markup, 0);
  });

  it('Esc는 팝업만 닫고 명단 넣기 창은 그대로예요', async () => {
    await press(`#${ALL} .dialog-title`, true);
    for (const type of ['keyDown', 'keyUp']) {
      await board.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    }
    await wait(300);
    const v = await view();
    assert.equal(v.open, false);
    assert.equal(v.pasteOpen, true);
  });

  it('"닫기"도 팝업만 닫고, 학생과 번호는 그대로예요', async () => {
    await press(OPEN);
    assert.equal((await view()).open, true);
    await press(`#${ALL} [data-close]`);
    const v = await view();
    assert.equal(v.open, false);
    assert.equal(v.pasteOpen, true);
    const students = (await api.teacher('/api/state')).json.students;
    assert.equal(students.length, 5);
    assert.equal(students.find((s) => s.name === '가나').phone, '01011112222', '서버의 번호는 가리지 않은 그대로예요');
  });

  it('열려 있는 동안 학생이 늘면 표가 따라 바뀌어요', async () => {
    await press(OPEN);
    await api.teacher('/api/import/apply', { rows: [['아자', '01099990000', '']] });
    await wait(2600);
    const v = await view();
    assert.deepEqual(v.rows.map((r) => r[0]), ['가나', '나<b>다</b>', '다라', '마바', '아자']);
    assert.deepEqual(v.rows.at(-1), ['아자', '', '010-****-0000']);
    assert.match(v.text, /학생 5명/);
  });

  it('명단 넣기 창을 닫으면 팝업도 함께 닫혀요', async () => {
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
    const v = await view();
    assert.equal(v.open, false);
    assert.equal(v.pasteOpen, false);
  });

  it('학생이 없으면 안내 한 줄이 나와요', async () => {
    const empty = await startServer();
    const tab = await openTab(browser.port, `http://localhost:${empty.port}/`, { width: 1366, height: 768, mobile: false }, errors);
    try {
      await tab.evaluate(`document.getElementById('open-paste').click()`);
      await tab.evaluate(`document.querySelector('${OPEN}').click()`);
      const text = await tab.evaluate(`document.getElementById('${ALL}').textContent`);
      assert.match(text, /학생이 없어요/);
      assert.equal(await tab.evaluate(`document.querySelectorAll('#${ALL} tbody tr').length`), 0);
    } finally {
      tab.close();
      await empty.stop();
      removeDir(empty.dir);
    }
  });

  it('학생이 60명이어도 팝업이 화면 안에 들어오고 줄이 모두 나오며 표만 스크롤돼요, 읽는 중 폴링은 스크롤을 되돌리지 않아요', async () => {
    const many = Array.from({ length: 60 }, (_, i) => [`차례${String(i).padStart(2, '0')}`, `010-4444-${1000 + i}`, '3시 타임']);
    await api.teacher('/api/import/apply', { rows: many });
    await board.evaluate(`document.getElementById('open-paste').click()`);
    await press(OPEN);
    const fit = await board.evaluate(`(() => { const d = document.getElementById('${ALL}'); const r = d.getBoundingClientRect(); const b = d.querySelector('[data-close]').getBoundingClientRect(); const body = d.querySelector('.result-body'); return { rows: d.querySelectorAll('tbody tr').length, inside: r.top >= 0 && r.bottom <= innerHeight, closeShown: b.top >= 0 && b.bottom <= innerHeight, scrolls: body.scrollHeight > body.clientHeight }; })()`);
    assert.deepEqual(fit, { rows: 65, inside: true, closeShown: true, scrolls: true });
    await board.evaluate(`document.querySelector('#${ALL} .result-body').scrollTop = 150`);
    await wait(2600);
    assert.equal(await board.evaluate(`document.querySelector('#${ALL} .result-body').scrollTop`), 150);
    await board.evaluate(`document.getElementById('paste-dialog').close()`);
  });

  it('화면에 스크립트 오류가 없어요', () => {
    assert.deepEqual(errors, []);
  });
});

describe('화면 — 브라우저를 닫으면', { skip: BROWSER ? false : 'Chrome이나 Edge가 없어요' }, () => {
  let server;
  let browser;
  let profileDir;
  const errors = [];

  before(async () => {
    server = await startServer();
    profileDir = makeTempDir();
    browser = await startBrowser(profileDir);
  });

  after(async () => {
    if (browser) {
      browser.child.kill();
      await wait(500);
    }
    await server.stop();
    removeDir(server.dir);
    try {
      removeDir(profileDir);
    } catch {
      // 브라우저가 프로필 파일을 늦게 놓을 때가 있습니다. 임시 폴더라 남아도 해가 없습니다.
    }
  });

  it('새로고침으로는 꺼지지 않고, 현황판을 닫으면 5초 뒤 출석부가 꺼져요', async () => {
    const api = clients(server.port);
    const tab = await openTab(browser.port, `http://localhost:${server.port}/`, { width: 1600, height: 900, mobile: false }, errors);
    try {
      await tab.go(`http://localhost:${server.port}/`);
      await wait(6500);
      assert.equal((await api.teacher('/api/state')).status, 200, '새로고침 뒤에도 켜져 있어요');
      await tab.go('about:blank');
      await wait(6500);
      await assert.rejects(api.teacher('/api/state'), '화면을 닫으면 꺼져야 해요');
      assert.match(server.log(), /교사 화면이 모두 닫혀 출석부를 끕니다/);
      assert.deepEqual(errors, []);
    } finally {
      tab.close();
    }
  });
});
