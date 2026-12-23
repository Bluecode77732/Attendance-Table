// 목적: 시험마다 격리된 출석 서버를 띄우고, 교사·출석 기기 요청을 보내는 공통 도구입니다.
// 사용처: tests/*.test.js가 불러 씁니다. `node --test "tests/*.test.js"`로 실행합니다.
// 근거: 실제 data.json을 건드리지 않도록 임시 폴더와 빈 포트로 서버를 띄워야 하고, 이 준비가 모든 시험에서 같아서 한곳에 모았습니다.

'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

// 목적: 비어 있는 TCP 포트 번호를 하나 얻습니다.
// 이유: 8080은 실제 출석부가 쓰고 있을 수 있고, 시험 파일끼리 포트가 겹치면 안 됩니다.
// 방법: 0번으로 잠깐 열어 운영체제가 준 포트를 읽고 바로 닫습니다.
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

// 목적: 시험용 임시 폴더를 만듭니다.
// 이유: 시험 데이터와 백업이 저장소 폴더에 생기면 안 됩니다.
// 방법: 운영체제 임시 폴더 아래에 attendance-test- 로 시작하는 새 폴더를 만듭니다.
function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'attendance-test-'));
}

// 목적: 임시 폴더를 지웁니다.
// 이유: 시험이 끝나면 가짜 이름이 든 데이터도 남기지 않습니다.
// 방법: 폴더째 지우고, 이미 없으면 넘어갑니다.
function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// 목적: 시험용 시계를 "오늘부터 dayOffset일 뒤 hh:mm"으로 옮깁니다.
// 이유: 반복 구간과 자정 넘김을 기다리지 않고 시험합니다.
// 방법: 목표 시각과 지금의 차이를 clockFile에 쓰고, fake-clock.js가 다시 읽을 때까지 잠깐 기다립니다. 그날 날짜(YYYY-MM-DD)를 돌려줍니다.
async function setClock(clockFile, dayOffset, hh, mm) {
  const target = new Date();
  target.setDate(target.getDate() + dayOffset);
  target.setHours(hh, mm, 0, 0);
  fs.writeFileSync(clockFile, String(target.getTime() - Date.now()));
  await new Promise((resolve) => setTimeout(resolve, 150));
  return `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
}

// 목적: 격리된 출석 서버를 띄우고, 켜질 때까지 기다립니다.
// 이유: 모든 시험이 같은 방식으로 서버를 띄워야 실제 데이터와 포트를 건드리지 않습니다.
// 방법: 빈 포트, 임시 data.json, NO_OPEN=1로 server.ts를 띄웁니다. clockFile을 주면 fake-clock.js를 먼저 부릅니다. "켜졌어요"가 출력되면 준비된 것입니다.
async function startServer({ dataFile, clockFile } = {}) {
  const dir = dataFile ? path.dirname(dataFile) : makeTempDir();
  const file = dataFile ?? path.join(dir, 'data.json');
  const port = await freePort();
  const args = clockFile ? ['--require', path.join(__dirname, 'fake-clock.js')] : [];
  args.push(path.join(ROOT, 'server.ts'));
  const child = spawn(process.execPath, args, {
    env: { ...process.env, PORT: String(port), NO_OPEN: '1', DATA_FILE: file, HOST_IP: '', FAKE_CLOCK_FILE: clockFile ?? '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`서버가 켜지지 않았어요: ${log}`)), 10_000);
    const onData = (chunk) => {
      log += chunk;
      if (log.includes('켜졌어요')) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`서버가 종료됐어요(${code}): ${log}`));
    });
  });
  child.removeAllListeners('exit');
  return { port, dir, dataFile: file, log: () => log, stop: () => stopProcess(child) };
}

// 목적: 띄운 서버를 끄고 완전히 내려갈 때까지 기다립니다.
// 이유: 다음 시험이 같은 데이터 파일로 서버를 다시 띄울 때 앞 서버가 남아 있으면 안 됩니다.
// 방법: 이미 끝났으면 바로 돌려주고, 아니면 kill 후 exit를 기다립니다.
function stopProcess(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
    child.kill();
  });
}

// 목적: 서버에 HTTP 요청 하나를 보내고 상태, JSON, Set-Cookie를 돌려받습니다.
// 이유: Host 헤더나 접속 주소를 바꿔 교사 관문을 시험해야 해서 fetch 대신 http를 씁니다.
// 방법: body가 있으면 POST(기본 JSON), 없으면 GET. host는 접속할 주소, hostHeader는 보낼 Host 값입니다.
function request(port, { method, pathName, body, cookie, host = '127.0.0.1', hostHeader, contentType = 'application/json' }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const headers = { Host: hostHeader ?? `localhost:${port}` };
    if (payload !== null) {
      headers['Content-Type'] = contentType;
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (cookie) headers.Cookie = cookie;
    const req = http.request({ host, port, method: method ?? (payload === null ? 'GET' : 'POST'), path: pathName, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // HTML이나 일반 글자 응답입니다
        }
        const set = res.headers['set-cookie'];
        resolve({ status: res.statusCode, json, text, cookie: set ? set[0].split(';')[0] : null, setCookie: set ? set[0] : null });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// 목적: 교사 PC와 출석 기기 역할의 요청 함수를 묶어 돌려줍니다.
// 이유: 시험 코드가 매번 포트와 Host를 넘기지 않게 합니다.
// 방법: teacher는 localhost Host로, kiosk는 LAN 주소처럼 보이는 Host와 기기 쿠키로 보냅니다.
function clients(port) {
  return {
    teacher: (pathName, body) => request(port, { pathName, body }),
    kiosk: (pathName, body, cookie) => request(port, { pathName, body, cookie, hostHeader: `192.168.0.10:${port}` }),
    raw: (options) => request(port, options),
  };
}

// 목적: 이 PC의 LAN IPv4 주소 하나를 찾습니다.
// 이유: 교사 관문이 LAN에서 온 요청을 막는지 시험하려면 루프백이 아닌 주소로 접속해야 합니다.
// 방법: 내부용이 아닌 첫 IPv4 주소. 없으면 null이라 그 시험은 건너뜁니다.
function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal) return info.address;
    }
  }
  return null;
}

// 목적: 출석 기기 하나를 등록하고 그 쿠키를 돌려줍니다.
// 이유: 출석 시험마다 등록 절차가 먼저 필요합니다.
// 방법: 교사로 등록 코드를 열고, 출석 기기로 그 코드를 보내 받은 kid 쿠키를 돌려줍니다.
async function pairDevice(api) {
  const code = (await api.teacher('/api/devices/pair', {})).json.pairing.code;
  return (await api.kiosk('/api/kiosk/pair', { code })).cookie;
}

// 목적: 붙여넣기 행 형태([이름, 번호, 반])의 가짜 명단을 만듭니다.
// 이유: 학원 규모(60명)에서 명단, 출석, 기록, 화면이 버티는지 실제 이름 없이 시험해야 합니다.
// 방법: 뜻 없는 세 글자 이름을 차례로 짓고(2,744명까지 겹치지 않음), 번호는 뒷 4자리가 겹치지 않게 짓습니다. 형제 둘·셋(같은 번호), 뒷 4자리만 같은 번호, 번호 없는 학생을 일부러 넣습니다. 반은 셋이고 열 명마다 한 명은 두 반에 듭니다.
function fakeRoster(count) {
  const syllables = [...'가나다라마바사아자차카타파하'];
  const classes = ['3시 타임', '5시 타임', '7시 타임'];
  const rows = [];
  for (let i = 0; i < count; i++) {
    // 앞 두 글자는 196명마다 되풀이되므로, 셋째 글자를 196명마다 한 칸씩 밀어 겹치지 않게 합니다.
    const name = syllables[i % 14] + syllables[Math.floor(i / 14) % 14] + syllables[(i * 5 + 3 + Math.floor(i / 196)) % 14];
    const middle = String(2000 + i);
    const last = String(1000 + ((i * 37) % 9000));
    const phone = i % 2 === 0 ? `010-${middle}-${last}` : `010${middle}${last}`;
    const own = classes[i % 3];
    const cls = i % 10 === 9 ? `${own}, ${classes[(i + 1) % 3]}` : own;
    rows.push([name, phone, cls]);
  }
  const copyPhone = (to, from) => {
    if (to < count && from < count) rows[to][1] = rows[from][1];
  };
  copyPhone(1, 0);
  copyPhone(30, 29);
  copyPhone(31, 29);
  if (count > 45) rows[45][1] = `0109999${rows[44][1].replace(/\D/g, '').slice(-4)}`;
  if (count > 1) rows[count - 1][1] = '';
  return rows;
}

// 목적: 명단 행을 번호 뒷 4자리별로 묶습니다.
// 이유: 출석 기기 시험이 "바로 등원"할 학생과 "이름을 고를" 학생을 명단에서 직접 계산하게 합니다.
// 방법: 번호가 있는 행만, 숫자만 남긴 번호의 뒷 4자리를 키로 이름 목록을 모읍니다.
function groupByLast4(rows) {
  const groups = new Map();
  for (const [name, phone] of rows) {
    const digits = phone.replace(/\D/g, '');
    if (!digits) continue;
    const key = digits.slice(-4);
    groups.set(key, [...(groups.get(key) ?? []), name]);
  }
  return groups;
}

// 목적: 내려받은 .xlsx(zip)를 풀어 파일 이름별 내용을 돌려줍니다.
// 이유: 기록 파일이 엑셀이 읽는 zip 형식인지, 안의 칸이 맞는지 서버 코드와 따로 확인해야 합니다.
// 방법: 끝의 중앙 디렉터리 끝 레코드에서 시작해 항목마다 로컬 헤더를 찾아 풀고(방식 8은 inflateRaw), CRC-32가 맞는지 확인합니다.
function readXlsx(bytes) {
  const zlib = require('node:zlib');
  let end = bytes.length - 22;
  while (end >= 0 && bytes.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('zip 끝 레코드가 없습니다.');
  const count = bytes.readUInt16LE(end + 10);
  let p = bytes.readUInt32LE(end + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (bytes.readUInt32LE(p) !== 0x02014b50) throw new Error('중앙 디렉터리 항목이 아닙니다.');
    const method = bytes.readUInt16LE(p + 10);
    const crc = bytes.readUInt32LE(p + 16);
    const size = bytes.readUInt32LE(p + 20);
    const nameLength = bytes.readUInt16LE(p + 28);
    const skip = nameLength + bytes.readUInt16LE(p + 30) + bytes.readUInt16LE(p + 32);
    const local = bytes.readUInt32LE(p + 42);
    const name = bytes.subarray(p + 46, p + 46 + nameLength).toString('utf8');
    if (bytes.readUInt32LE(local) !== 0x04034b50) throw new Error(`${name}: 로컬 헤더가 없습니다.`);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const raw = bytes.subarray(start, start + size);
    const data = method === 8 ? zlib.inflateRawSync(raw) : raw;
    if (zlib.crc32(data) !== crc) throw new Error(`${name}: CRC가 맞지 않습니다.`);
    files.set(name, data.toString('utf8'));
    p += 46 + skip;
  }
  return files;
}

// 목적: 시트 XML의 칸을 행마다 [A, B, C, ...] 값으로 읽습니다.
// 이유: 시험이 기록 파일의 내용을 CSV 때처럼 줄 단위로 비교하게 합니다.
// 방법: 글자 칸(inlineStr)은 XML 이스케이프를 되돌린 글자로, 나머지는 <v>의 숫자로 읽습니다. 없는 칸은 빈 글자입니다.
function sheetRows(xml) {
  const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const rows = [];
  for (const [, cells] of xml.matchAll(/<row\b[^>]*>(.*?)<\/row>/gs)) {
    const row = [];
    for (const [, attrs, inner] of cells.matchAll(/<c ([^>]*)>(.*?)<\/c>/gs)) {
      const col = /r="([A-Z]+)\d+"/.exec(attrs)[1].charCodeAt(0) - 65;
      while (row.length < col) row.push('');
      row.push(/t="inlineStr"/.test(attrs) ? unescape(/<t[^>]*>(.*?)<\/t>/s.exec(inner)[1]) : Number(/<v>(.*?)<\/v>/.exec(inner)[1]));
    }
    rows.push(row);
  }
  return rows;
}

// 목적: 이름과 내용 목록을 압축하지 않은(방식 0) zip으로 묶습니다.
// 이유: 가짜 명부를 서버의 zip 코드(lib/zip.ts)와 다른 코드로 만들어야, 엔진이 다른 프로그램이 만든 zip도 읽고 그대로 옮기는지 시험할 수 있습니다.
// 방법: 항목마다 로컬 헤더, 이름, 내용을 잇고 끝에 중앙 디렉터리와 끝 레코드를 붙입니다. 세 번째 값이 { descriptor: true }인 항목은 CRC와 크기를 로컬 헤더 대신 내용 뒤의 데이터 설명자에 둡니다(일부 프로그램이 이렇게 씁니다). { deflate: true }인 항목은 엑셀처럼 deflate(방식 8)로 압축합니다(현황판의 명단 파일 읽기 시험용).
function storedZip(files) {
  const zlib = require('node:zlib');
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, content, options = {}] of files) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const stored = options.deflate ? zlib.deflateRawSync(data) : data;
    const method = options.deflate ? 8 : 0;
    const version = options.deflate ? 20 : 10;
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    const flags = options.descriptor ? 0x8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(version, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(33, 12); // 1980-01-01
    if (!options.descriptor) {
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(stored.length, 18);
      local.writeUInt32LE(data.length, 22);
    }
    local.writeUInt16LE(nameBytes.length, 26);
    const descriptor = Buffer.alloc(options.descriptor ? 16 : 0);
    if (options.descriptor) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc, 4);
      descriptor.writeUInt32LE(stored.length, 8);
      descriptor.writeUInt32LE(data.length, 12);
    }
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(version, 4);
    entry.writeUInt16LE(version, 6);
    entry.writeUInt16LE(flags, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt16LE(33, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(stored.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, nameBytes, stored, descriptor);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + stored.length + descriptor.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBytes, end]);
}

// 가짜 명부의 모양입니다. 원장 명부의 양식(ACADEMY-REGISTER §4)을 가짜 이름으로 본떴습니다.
const FAKE_REGISTER = {
  sheet: '수업일지',
  blockRows: 33,
  tops: [1, 34, 67],
  dates: ['2026-12-14', '2026-12-11', '2026-12-10'],
  left: [['G1', '가온'], ['G1', '나래'], ['G3', '한별(초)'], ['G5', '다솜'], ['G6', '라온'], ['M2', '마루']],
  right: [['M1', '바다', '새솔중'], ['M2', '한별(중)', '새솔중'], ['H1', '사랑', '푸른고'], ['H2', '아라', '푸른고']],
};

// 목적: 원장 명부와 같은 양식의 가짜 .xlsx를 이루는 부분(경로와 XML)을 만듭니다.
// 이유: 실제 명부를 열지 않고(학생 이름이 들어 있음) 엑셀 엔진을 같은 모양의 파일로 시험해야 합니다. 시험마다 수식이나 그림을 끼워 넣을 수 있게 zip으로 묶기 전의 부분을 돌려줍니다.
// 방법: 첫 시트에 33줄 간격의 날짜 블록 셋(최근 날짜가 맨 위)을 둡니다. 블록마다 제목 줄 B:K 병합과 mm"월" dd"일" 날짜, 둘째 줄 칸 제목, 왼쪽 1~4열과 오른쪽 13~18열 학생 줄, 채우기 색, 줄바꿈이 켜진 h:mm 서식의 글자 시각 칸을 넣습니다. 2·3번 시트는 비웁니다. [경로, XML] 목록을 돌려줍니다.
// options(명부 규칙 시험용, 없으면 위 기본 명부): blockRows는 블록 간격, blocks는 위에서부터 { date, left: [[학년, 이름]], right: [[학년, 이름, 학교]], leftTimes, rightTimes }입니다. 시각은 학생 순서대로 글자(줄바꿈 가능), 숫자(엑셀 값), 없으면 빈칸입니다. 높이만 있는 빈 줄(블록 21번째 줄)은 블록 안에 자리가 있을 때만 넣습니다.
// academy: true면 2026-12-17에 읽은 실제 명부의 모양을 따릅니다(ACADEMY-REGISTER §6 12-17 "실제 명부"). 날짜 제목은 'YYYY/MM/DD 요일' 글자이고, 학년 칸 제목은 왼쪽은 비고 오른쪽은 '중등부'이며, 중고등부 이름 칸에는 제목이 없습니다. 왼쪽 부는 A~L(I열은 제목 없음), 오른쪽 부는 M~V(V열은 제목 없음)이고, 학생 줄의 ORT(F), I, 특이사항(L), 문법(T), V열에 값을 넣습니다. 학년이 ''인 줄은 학년 칸을 비웁니다(분반 표시 줄).
function fakeRegisterParts(options = {}) {
  const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
  const strings = [];
  const s = (text) => {
    const xml = `<si><t>${text}</t></si>`;
    if (!strings.includes(xml)) strings.push(xml);
    return strings.indexOf(xml);
  };
  const serial = (date) => {
    const [y, m, d] = date.split('-').map(Number);
    return Date.UTC(y, m - 1, d) / 86_400_000 + 25_569;
  };
  const col = (n) => (n > 26 ? String.fromCharCode(64 + Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + ((n - 1) % 26));
  const text = (c, r, style, value) => `<c r="${col(c)}${r}" s="${style}" t="s"><v>${s(value)}</v></c>`;
  const empty = (c, r, style) => `<c r="${col(c)}${r}" s="${style}"/>`;
  // 학교 칸 하나는 서식이 섞인 글자(굵게 한 부분)와 읽는 법(rPh)이 든 공유 문자열입니다. 읽으면 '새솔중'이어야 합니다.
  strings.push('<si><r><t>새솔</t></r><r><rPr><b/><sz val="11"/></rPr><t>중</t></r><rPh sb="0" eb="2"><t>セソル</t></rPh><phoneticPr fontId="0" type="noConversion"/></si>');
  const richSchool = strings.length - 1;

  const blockRows = options.blockRows ?? FAKE_REGISTER.blockRows;
  const blocks = options.blocks ?? FAKE_REGISTER.dates.map((date, b) => ({
    date,
    left: FAKE_REGISTER.left,
    right: FAKE_REGISTER.right,
    // 36586은 엑셀이 3-00을 2000년 3월로 바꿔 놓은 칸입니다.
    leftTimes: [['15:00\n17:10', '14:50', 36586], ['15:05\n17:00'], []][b],
    rightTimes: [['16:00\n18:00'], [], []][b],
  }));
  const tops = blocks.map((_, b) => 1 + b * blockRows);
  const timeCell = (c, r, value) => {
    if (value === undefined) return empty(c, r, 3);
    return typeof value === 'number' ? `<c r="${col(c)}${r}" s="3"><v>${value}</v></c>` : text(c, r, 3, value);
  };

  const academy = options.academy === true;
  const dateText = (date) => {
    const [y, m, d] = date.split('-').map(Number);
    return `${date.replaceAll('-', '/')} ${'일월화수목금토'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}요일`;
  };
  const lastCol = academy ? 22 : 18;
  const rows = [];
  let lastRow = 1;
  blocks.forEach((block, b) => {
    const top = tops[b];
    const title = [academy ? text(2, top, 1, dateText(block.date)) : `<c r="B${top}" s="1"><v>${serial(block.date)}</v></c>`];
    for (let c = 3; c <= 11; c++) title.push(empty(c, top, 1));
    rows.push(`<row r="${top}" spans="1:${lastCol}" ht="24" customHeight="1">${title.join('')}</row>`);
    const headers = academy
      ? [[2, '이름'], [3, '등하원\n시간'], [4, '숙제'], [5, '단어/문법숙제'], [6, 'ORT'], [7, 'RG'], [8, '다독'], [10, '발음을 부탁해'], [11, '컴무비'], [12, '특이사항'],
        [13, '중등부'], [15, '학교'], [16, '등원시간'], [17, '단어/문법숙제'], [18, '숙제'], [19, 'ORT'], [20, '문법'], [21, '다독']]
      : [[1, '학년'], [2, '이름'], [3, '등하원\n시간'], [4, '숙제'], [13, '학년'], [14, '이름'], [15, '학교'], [16, '등원시간'], [17, '단어/문법숙제'], [18, '숙제']];
    rows.push(`<row r="${top + 1}" spans="1:${lastCol}" ht="33" customHeight="1">${headers.map(([c, h]) => text(c, top + 1, 2, h)).join('')}</row>`);
    const count = Math.max(block.left.length, block.right.length);
    for (let i = 0; i < count; i++) {
      const r = top + 2 + i;
      const cells = [];
      const left = block.left[i];
      if (left) {
        cells.push(left[0] ? text(1, r, 4, left[0]) : empty(1, r, 4), text(2, r, i % 2 ? 5 : 4, left[1]), timeCell(3, r, block.leftTimes?.[i]));
        cells.push(b === 0 && i === 0 ? `<c r="D${r}" s="4" t="inlineStr"><is><t>O</t></is></c>` : empty(4, r, 4));
        if (academy && left[0]) cells.push(text(6, r, 4, `ORT ${i + 1}`), ...(i === 0 ? [text(9, r, 4, '보충')] : []), ...(i === 1 ? [text(12, r, 4, '조퇴 예정')] : []));
      }
      const right = block.right[i];
      if (right) {
        cells.push(text(13, r, 4, right[0]), text(14, r, i % 2 ? 5 : 4, right[1]));
        cells.push(b === 0 && i === 0 && right[2] === '새솔중' ? `<c r="O${r}" s="4" t="s"><v>${richSchool}</v></c>` : text(15, r, 4, right[2]));
        cells.push(timeCell(16, r, block.rightTimes?.[i]));
        cells.push(empty(17, r, 4), empty(18, r, 4));
        if (academy) cells.push(text(20, r, 4, `문법 ${i + 1}`), ...(i === 0 ? [text(22, r, 4, '상담')] : []));
      }
      rows.push(`<row r="${r}" spans="1:${lastCol}" ht="30" customHeight="1">${cells.join('')}</row>`);
      lastRow = r;
    }
    // 칸은 없고 높이만 있는 줄입니다. 엑셀은 이런 줄을 닫는 태그 없이 쓰기도 합니다.
    if (2 + count <= 20 && 20 < blockRows) {
      rows.push(`<row r="${top + 20}" ht="15" customHeight="1"/>`);
      lastRow = top + 20;
    }
  });
  const merges = tops.map((top) => `<mergeCell ref="B${top}:K${top}"/>`).join('');
  const widths = [[1, 5], [2, 10], [3, 9], [4, 6], [13, 5], [14, 10], [15, 12], [16, 9], [17, 14], [18, 6]];
  const sheet1 = `${HEAD}<worksheet xmlns="${MAIN}" xmlns:r="${REL}">`
    + `<dimension ref="A1:${academy ? 'V' : 'R'}${lastRow}"/>`
    + '<sheetViews><sheetView tabSelected="1" workbookViewId="0"><selection activeCell="A1" sqref="A1"/></sheetView></sheetViews>'
    + '<sheetFormatPr defaultRowHeight="16.5"/>'
    + `<cols>${widths.map(([c, w]) => `<col min="${c}" max="${c}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    + `<sheetData>${rows.join('')}</sheetData>`
    + `<mergeCells count="${tops.length}">${merges}</mergeCells>`
    + '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>'
    + '<ignoredErrors><ignoredError sqref="C3:C8 P3:P6" numberStoredAsText="1"/></ignoredErrors>'
    + '</worksheet>';
  const emptySheet = `${HEAD}<worksheet xmlns="${MAIN}" xmlns:r="${REL}"><dimension ref="A1"/>`
    + '<sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="16.5"/><sheetData/>'
    + '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>';
  const styles = `${HEAD}<styleSheet xmlns="${MAIN}">`
    + '<numFmts count="1"><numFmt numFmtId="164" formatCode="mm&quot;월&quot; dd&quot;일&quot;"/></numFmts>'
    + '<fonts count="2"><font><sz val="11"/><name val="맑은 고딕"/><family val="3"/><charset val="129"/></font>'
    + '<font><b/><sz val="14"/><name val="맑은 고딕"/><family val="3"/><charset val="129"/></font></fonts>'
    + '<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
    + '<fill><patternFill patternType="solid"><fgColor rgb="FFD0E0E3"/><bgColor indexed="64"/></patternFill></fill>'
    + '<fill><patternFill patternType="solid"><fgColor rgb="FFEFEFEF"/><bgColor indexed="64"/></patternFill></fill></fills>'
    + '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>'
    + '<border><left style="thin"><color indexed="64"/></left><right style="thin"><color indexed="64"/></right>'
    + '<top style="thin"><color indexed="64"/></top><bottom style="thin"><color indexed="64"/></bottom><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"><alignment vertical="center"/></xf></cellStyleXfs>'
    + '<cellXfs count="6">'
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"><alignment vertical="center"/></xf>'
    + '<xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>'
    + '<xf numFmtId="0" fontId="0" fillId="2" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
    + '<xf numFmtId="20" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>'
    + '<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>'
    + '</cellXfs>'
    + '<cellStyles count="1"><cellStyle name="표준" xfId="0" builtinId="0"/></cellStyles>'
    + '</styleSheet>';
  const sst = `${HEAD}<sst xmlns="${MAIN}" count="${strings.length}" uniqueCount="${strings.length}">${strings.join('')}</sst>`;
  const workbook = `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><bookViews><workbookView/></bookViews>`
    + `<sheets><sheet name="${FAKE_REGISTER.sheet}" sheetId="1" r:id="rId1"/><sheet name="Sheet2" sheetId="2" r:id="rId2"/><sheet name="Sheet3" sheetId="3" r:id="rId3"/></sheets>`
    + '<calcPr calcId="191029"/></workbook>';
  const workbookRels = `${HEAD}<Relationships xmlns="${PKG}">`
    + [1, 2, 3].map((i) => `<Relationship Id="rId${i}" Type="${REL}/worksheet" Target="worksheets/sheet${i}.xml"/>`).join('')
    + `<Relationship Id="rId4" Type="${REL}/styles" Target="styles.xml"/>`
    + `<Relationship Id="rId5" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>`
    + '</Relationships>';
  const contentTypes = `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + `<Override PartName="/xl/workbook.xml" ContentType="${TYPE}.sheet.main+xml"/>`
    + [1, 2, 3].map((i) => `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="${TYPE}.worksheet+xml"/>`).join('')
    + `<Override PartName="/xl/styles.xml" ContentType="${TYPE}.styles+xml"/>`
    + `<Override PartName="/xl/sharedStrings.xml" ContentType="${TYPE}.sharedStrings+xml"/>`
    + '</Types>';
  return [
    ['[Content_Types].xml', contentTypes],
    ['_rels/.rels', `${HEAD}<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', workbook],
    ['xl/_rels/workbook.xml.rels', workbookRels],
    ['xl/worksheets/sheet1.xml', sheet1],
    ['xl/worksheets/sheet2.xml', emptySheet],
    ['xl/worksheets/sheet3.xml', emptySheet],
    ['xl/styles.xml', styles],
    ['xl/sharedStrings.xml', sst],
  ];
}

// 명부 경로와 현황판 시험이 함께 쓰는 날짜. 이날 블록의 가온 칸을 원장이 고쳐 둔 상태로 시작합니다
const FIXTURE_DATE = '2026-12-14';

// 목적: 가짜 명부를 이미 첨부한 data.json과 그 명부를 폴더에 만듭니다. 켜서 한 번 쓰면 현황판이 알릴 것이 모두 생깁니다.
// 이유: 명부 경로 시험(register-api)과 현황판 시험(pages)이 같은 상황(충돌 칸, 줄을 정할 수 없는 학생, 새 학생, 줄 없는 학생)에서 시작해야 합니다.
// 방법: 명부는 dir/명부/학원 명부.xlsx입니다. 2026-12-14 블록에 나래가 같은 부·학년에 둘(줄을 정할 수 없음), 가온 칸은 15:10/17:00(원장이 고침), 오른쪽 부에 아라(H2)가 있습니다. 12-11 블록에는 아라 자리에 아름(H2)이 있어 아라의 이름 잇기 후보가 됩니다. 명단은 1 가온, 2 나래, 3 다솜, 4 바다, 5 아름, 6 여름(어느 블록에도 없음)이고, 가온의 기록은 15:02/17:00, 기준값은 15:00/17:00이라 둘 다 고친 칸(conflict)입니다. since는 2026-01-01이라 시험하는 날의 기록도 밀린 칸이 됩니다.
function registerFixture(dir) {
  const folder = path.join(dir, '명부');
  fs.mkdirSync(folder, { recursive: true });
  const register = path.join(folder, '학원 명부.xlsx');
  const left = [['G1', '가온'], ['G3', '나래'], ['G3', '나래'], ['G5', '다솜']];
  fs.writeFileSync(register, storedZip(fakeRegisterParts({
    blocks: [
      { date: FIXTURE_DATE, left, right: [['M1', '바다', '새솔중'], ['H2', '아라', '푸른고']], leftTimes: ['15:10\n17:00'] },
      { date: '2026-12-11', left, right: [['M1', '바다', '새솔중'], ['H2', '아름', '푸른고']] },
    ],
  })));
  const names = ['가온', '나래', '다솜', '바다', '아름', '여름'];
  const students = names.map((name, i) => ({ id: i + 1, name, phone: null, classIds: [], leftOn: null }));
  const dataFile = path.join(dir, 'data.json');
  fs.writeFileSync(dataFile, JSON.stringify({
    version: 4, academyName: '', classes: [], nextClassId: 1, students, nextId: students.length + 1, devices: [], nextDeviceId: 1,
    records: { [FIXTURE_DATE]: { 1: [{ in: '15:02', out: '17:00' }], 2: [{ in: '16:00', out: '18:00' }] } },
    register: { path: register, since: '2026-01-01', pending: { [FIXTURE_DATE]: { 1: [{ in: '15:00', out: '17:00' }], 2: [] } } },
  }));
  return { dataFile, register };
}

module.exports = {
  ROOT, makeTempDir, removeDir, setClock, startServer, request, clients, lanAddress, pairDevice, fakeRoster, groupByLast4, readXlsx, sheetRows,
  storedZip, FAKE_REGISTER, fakeRegisterParts, FIXTURE_DATE, registerFixture,
};
