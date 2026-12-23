// 목적: 학원 명부 규칙(lib/register.ts)을 가짜 명부로 시험합니다.
// 사용처: `node --test "tests/*.test.js"`가 실행합니다. 서버는 띄우지 않습니다.
// 근거: 명부 연동 4단계(ACADEMY-REGISTER §9)에서 규칙만 먼저 만들므로, 서버 경로가 아니라 함수를 직접 불러 시험합니다. 엔진은 tests/workbook.test.js가 따로 시험합니다.

'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { storedZip, fakeRegisterParts, FAKE_REGISTER, readXlsx } = require('./helpers');

let wb;
let reg;

before(async () => {
  wb = await import('../lib/workbook.ts');
  reg = await import('../lib/register.ts');
});

const SHEET = FAKE_REGISTER.sheet;
const SHEET1 = 'xl/worksheets/sheet1.xml';
const isInvalid = (e) => e?.kind === 'invalid';
const at = (date, hh, mm) => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d, hh, mm).getTime();
};
const visits = (...times) => {
  const list = [];
  for (let i = 0; i < times.length; i += 2) list.push({ in: times[i], out: times[i + 1] ?? null });
  return list;
};

// 목적: 가짜 명부의 부분 목록에서 한 부분의 XML을 바꾼 새 목록을 만듭니다.
// 이유: 제목을 바꾸거나 그림을 넣은 명부를 시험마다 따로 만들어야 합니다.
// 방법: 이름이 같은 부분만 change(원래 XML)의 결과로 바꿉니다.
function withPart(parts, name, change) {
  return parts.map(([n, xml]) => [n, n === name ? change(xml) : xml]);
}

// 목적: 가짜 명부를 열고 양식을 찾습니다.
// 이유: 거의 모든 시험이 같은 준비로 시작합니다.
// 방법: 부분 목록을 zip으로 묶어 열고 findLayout을 부릅니다. 양식을 찾지 못하면 시험이 실패합니다.
async function open(parts = fakeRegisterParts()) {
  const book = await wb.openWorkbook(storedZip(parts));
  const found = await reg.findLayout(book);
  assert.ok(found.ok, found.message);
  return { book, layout: found.layout, sheet: found.layout.sheet };
}

const text = (book, sheet, ref) => {
  const v = wb.readCell(book, sheet, ref).value;
  return v.kind === 'text' ? v.text : v.kind === 'empty' ? '' : v;
};

// 목적: 정한 줄의 학생 칸에 굵은 아래 선을 건 가짜 명부(블록 하나, 2026-12-14)를 만듭니다.
// 이유: 원장 명부처럼 학년이나 학교급 경계에 굵은 선이 있는 명부에 학생을 넣어 선이 어디로 가는지 봐야 합니다(2026-12-23 요청 3).
// 방법: 스타일에 굵은 아래 선(2번)과 굵은 위 선(3번) 테두리를 더하고, 칸 서식 3·4·5번을 본뜬 굵은 아래 선 서식 6·7·8번과 4·5번을 본뜬 굵은 위 선 서식 9·10번을 더합니다. leftEnds 줄의 A~D열, rightEnds 줄의 M~R열 칸을 굵은 아래 선 서식으로 바꿉니다.
function thickBoundaryParts(left, right, leftEnds, rightEnds) {
  const thin = (edge) => `<${edge} style="thin"><color indexed="64"/></${edge}>`;
  const thick = (edge) => `<${edge} style="thick"><color indexed="64"/></${edge}>`;
  const border = (top, bottom) => `<border>${thin('left')}${thin('right')}${top}${bottom}<diagonal/></border>`;
  const parts = fakeRegisterParts({ blocks: [{ date: '2026-12-14', left, right, leftTimes: ['15:00\n17:00'] }] });
  return withPart(withPart(parts, 'xl/styles.xml', (xml) => {
    const xfs = [...xml.matchAll(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g)].map((m) => m[0]).slice(1); // 첫 것은 cellStyleXfs
    const withBorder = (s, id) => xfs[s].replace('borderId="1"', `borderId="${id}"`);
    return xml
      .replace(/<borders count="2">([\s\S]*?)<\/borders>/, (_, inner) => `<borders count="4">${inner}${border(thin('top'), thick('bottom'))}${border(thick('top'), thin('bottom'))}</borders>`)
      .replace(/<cellXfs count="6">([\s\S]*?)<\/cellXfs>/, (_, inner) => `<cellXfs count="11">${inner}${[3, 4, 5].map((s) => withBorder(s, 2)).join('')}${[4, 5].map((s) => withBorder(s, 3)).join('')}</cellXfs>`);
  }), SHEET1, (xml) => xml.replace(/<c r="([A-Z]+)(\d+)" s="([345])"/g, (whole, c, r, s) => {
    const col = c.charCodeAt(0) - 64;
    const hit = (col <= 4 && leftEnds.includes(Number(r))) || (col >= 13 && col <= 18 && rightEnds.includes(Number(r)));
    return hit ? `<c r="${c}${r}" s="${Number(s) + 3}"` : whole;
  }));
}

// 목적: 아래 선이 굵은(medium, thick) 줄 번호를 모읍니다.
// 이유: 굵은 선이 어느 학생 줄 아래에 있는지 한눈에 비교합니다.
// 방법: from~to 줄에서 cols 중 하나라도 굵으면 그 줄을 넣고, 그 줄은 cols 모두가 굵은지 함께 확인합니다.
function heavyRows(book, sheet, cols, from, to) {
  const rows = [];
  for (let r = from; r <= to; r++) {
    const heavy = cols.map((c) => /style="(medium|thick)"/.test(wb.borderEdge(book, wb.readCell(book, sheet, `${c}${r}`).style, 'bottom')));
    if (!heavy.some(Boolean)) continue;
    assert.ok(heavy.every(Boolean), `${r}번 줄의 굵은 선이 열마다 달라요: ${heavy}`);
    rows.push(r);
  }
  return rows;
}

const rightStyles = (book, sheet) => [3, 4, 5, 6, 7, 8, 9, 10].flatMap((r) => ['M', 'N', 'O', 'P', 'Q', 'R'].map((c) => wb.readCell(book, sheet, `${c}${r}`).style));
const fillOf = (book, style) => /fillId="\d+"/.exec(book.xfs[style])[0];

// 짝짓기 시험용 명부: 최근 블록에서 '라온'이 '새봄'으로 바뀌었고 '해솔'이 새로 들어왔습니다.
// 같은 부(초등부)에 '나래(초3)', '나래(초5)'가 있고, '한별'은 양쪽 부에 있습니다.
const OLD_LEFT = [['G1', '가온'], ['G3', '나래(초3)'], ['G3', '한별'], ['G5', '나래(초5)'], ['G5', '다솜'], ['G6', '라온']];
const NEW_LEFT = [['G1', '가온'], ['G3', '나래(초3)'], ['G3', '한별'], ['G4', '해솔'], ['G5', '나래(초5)'], ['G5', '다솜'], ['G6', '새봄']];
const RIGHT = [['M1', '바다', '새솔중'], ['M2', '한별', '새솔중'], ['H1', '사랑', '푸른고']];
const matchParts = (left = NEW_LEFT) => fakeRegisterParts({
  blocks: [
    { date: '2026-12-16', left, right: RIGHT },
    { date: '2026-12-15', left: OLD_LEFT, right: RIGHT },
    { date: '2026-12-14', left: OLD_LEFT, right: RIGHT },
  ],
});
const APP = [
  { id: 1, name: '가온', leftOn: null },
  { id: 2, name: '나래(초3)', leftOn: null },
  { id: 3, name: '나래(초5)', leftOn: null },
  { id: 4, name: '다솜', leftOn: null },
  { id: 5, name: '라온', leftOn: null },
  { id: 6, name: '한별(초)', leftOn: null },
  { id: 7, name: '한별(중)', leftOn: null },
  { id: 8, name: '바다', leftOn: null },
  { id: 9, name: '사랑', leftOn: null },
  { id: 10, name: '미리', leftOn: null }, // 명부에 한 번도 없던 재원생
  { id: 11, name: '단비', leftOn: '2026-12-01' }, // 퇴원생
];

describe('명부 양식 찾기', () => {
  it('날짜 제목 줄, 칸 제목 줄, 두 부와 고정 제목을 찾아요', async () => {
    const { layout } = await open();
    assert.deepEqual(layout.blocks.map((b) => [b.date, b.titleRow, b.headerRow, b.lastRow, b.dateCol]), [
      ['2026-12-14', 1, 2, 33, 2], ['2026-12-11', 34, 35, 66, 2], ['2026-12-10', 67, 68, 87, 2],
    ]);
    assert.deepEqual(layout.blocks[0].sides, [
      { kind: '초', nameCol: 2, gradeCol: 1, schoolCol: null, timeCol: 3, firstCol: 1, lastCol: 4 },
      { kind: '중', nameCol: 14, gradeCol: 13, schoolCol: 15, timeCol: 16, firstCol: 13, lastCol: 18 },
    ]);
  });

  it('다른 이름의 제목(성명, 출결 시간)도 알아보고, 시간이 든 제목 아래를 시각 칸으로 봐요', async () => {
    const parts = withPart(fakeRegisterParts(), 'xl/sharedStrings.xml', (x) => x
      .replace('<si><t>이름</t></si>', '<si><t>성명</t></si>')
      .replace('<si><t>등원시간</t></si>', '<si><t>출결 시간</t></si>'));
    const { layout } = await open(parts);
    assert.equal(layout.blocks.length, 3);
    assert.equal(layout.blocks[0].sides[1].timeCol, 16);
  });

  it('양식을 알아보지 못하거나 모르는 것이 든 시트는 이유를 돌려주고 쓰지 않아요', async () => {
    const find = async (parts) => reg.findLayout(await wb.openWorkbook(storedZip(parts)));
    const noTitle = await find(withPart(fakeRegisterParts(), 'xl/sharedStrings.xml', (x) => x.replace('<si><t>이름</t></si>', '<si><t>학생</t></si>')));
    assert.equal(noTitle.ok, false);
    assert.equal(noTitle.problem, 'layout');
    const noDate = await find(withPart(fakeRegisterParts(), SHEET1, (x) => x.replace(/<c r="B34" s="1"><v>\d+<\/v><\/c>/, '<c r="B34" s="1"/>')));
    assert.deepEqual([noDate.ok, noDate.problem], [false, 'layout']);
    assert.match(noDate.message, /35행/);
    const timesTwice = await find(withPart(fakeRegisterParts(), 'xl/sharedStrings.xml', (x) => x.replace('<si><t>숙제</t></si>', '<si><t>하원시간</t></si>')));
    assert.deepEqual([timesTwice.ok, timesTwice.problem], [false, 'layout'], '한 부에 시각 칸이 둘이면 정할 수 없어요');
    const drawing = await find(withPart(fakeRegisterParts(), SHEET1, (x) => x.replace('</worksheet>', '<drawing r:id="rId9"/></worksheet>')));
    assert.deepEqual([drawing.ok, drawing.problem, drawing.parts], [false, 'unknown', ['drawing']]);
    const formulaName = await find(withPart(fakeRegisterParts(), 'xl/workbook.xml', (x) => x.replace('<calcPr', `<definedNames><definedName name="최근">OFFSET(${SHEET}!$C$3,0,0,6,1)</definedName></definedNames><calcPr`)));
    assert.deepEqual([formulaName.ok, formulaName.problem], [false, 'unknown']);
  });
});

describe('새 날짜 블록', () => {
  it('그날 블록을 맨 위에 가장 최근 블록을 본떠 만들고, 아래 줄과 병합을 밀어요', async () => {
    const { book, layout, sheet } = await open();
    const before = wb.listCells(book, sheet);
    const next = reg.ensureBlock(book, layout, '2026-12-17');
    assert.deepEqual(next.blocks.map((b) => [b.date, b.titleRow]), [['2026-12-17', 1], ['2026-12-14', 34], ['2026-12-11', 67], ['2026-12-10', 100]]);
    assert.deepEqual(wb.mergedRanges(sheet), ['B1:K1', 'B34:K34', 'B67:K67', 'B100:K100']);
    // 원래 칸은 모두 33줄 아래에 그대로 있어요.
    for (const cell of before) {
      const moved = wb.readCell(book, sheet, wb.cellRef(cell.col, cell.row + 33));
      assert.deepEqual([moved.style, moved.value], [cell.style, cell.value], cell.ref);
    }
    assert.deepEqual(wb.readCell(book, sheet, 'B1').value, { kind: 'number', value: reg.excelSerial('2026-12-17') });
    assert.equal(wb.readCell(book, sheet, 'B1').style, 1, '날짜 서식은 그대로');
    // 시각 칸만 비고 나머지 칸은 값까지 그대로 옮겨요(2026-12-17 "실제 명부" 1). 시각 칸은 텍스트 서식이에요.
    const timeStyle = wb.textStyle(book, 3);
    for (let r = 3; r <= 8; r++) {
      assert.equal(text(book, sheet, `B${r}`), FAKE_REGISTER.left[r - 3][1]);
      assert.equal(text(book, sheet, `A${r}`), FAKE_REGISTER.left[r - 3][0]);
      assert.deepEqual(wb.readCell(book, sheet, `C${r}`), { ref: `C${r}`, row: r, col: 3, style: timeStyle, value: { kind: 'empty' } });
      assert.deepEqual(wb.readCell(book, sheet, `D${r}`).value, wb.readCell(book, sheet, `D${r + 33}`).value, '숙제 칸도 옮겨요');
    }
    assert.equal(text(book, sheet, 'D3'), 'O');
    for (let r = 3; r <= 6; r++) {
      assert.equal(text(book, sheet, `N${r}`), FAKE_REGISTER.right[r - 3][1]);
      assert.equal(text(book, sheet, `O${r}`), FAKE_REGISTER.right[r - 3][2], '학교는 남아요(서식 섞인 글자 포함)');
      assert.equal(wb.readCell(book, sheet, `P${r}`).style, timeStyle);
      assert.deepEqual(wb.readCell(book, sheet, `P${r}`).value, { kind: 'empty' });
    }
    assert.equal(text(book, sheet, 'P2'), '등하원\n시간', '중고등부 제목을 바꿔요(결정 10)');
    assert.equal(text(book, sheet, 'C2'), '등하원\n시간');
    assert.equal(text(book, sheet, 'P35'), '등원시간', '옛 블록 제목은 그대로');
    assert.equal(text(book, sheet, 'C36'), '15:00\n17:10', '옛 블록 시각은 그대로');
    // 이미 있으면 다시 만들지 않아요.
    const rowsBefore = sheet.rows.length;
    assert.equal(reg.ensureBlock(book, next, '2026-12-17'), next);
    assert.equal(sheet.rows.length, rowsBefore);

    const saved = await wb.saveWorkbook(book);
    const xml = readXlsx(saved).get(SHEET1);
    const rowTag = (r) => new RegExp(`<row r="${r}"([^>]*?)/?>`).exec(xml)[1];
    for (const r of [1, 2, 3, 21]) assert.equal(rowTag(r), rowTag(r + 33), `${r}행 높이`);
    assert.match(xml, /<ignoredError sqref="C36:C41 P36:P39 C3:C8 P3:P6"/, '새 블록에도 오류 무시 범위(2026-12-17 결정 3)');
  });

  it('지난 날짜 블록은 날짜 순서 자리에, 가장 이른 날짜는 맨 아래에 넣어요', async () => {
    const { book, layout } = await open();
    const mid = reg.ensureBlock(book, layout, '2026-12-12');
    assert.deepEqual(mid.blocks.map((b) => [b.date, b.titleRow]), [['2026-12-14', 1], ['2026-12-12', 34], ['2026-12-11', 67], ['2026-12-10', 100]]);
    assert.equal(text(book, mid.sheet, 'B36'), FAKE_REGISTER.left[0][1], '가장 최근 블록(12-14)을 본떠요');
    assert.deepEqual(wb.readCell(book, mid.sheet, 'C36').value, { kind: 'empty' });
    assert.equal(text(book, mid.sheet, 'C69'), '15:05\n17:00', '밀린 12-11 블록의 시각은 그대로');
    const low = reg.ensureBlock(book, mid, '2026-12-01');
    assert.deepEqual(low.blocks.at(-1), { ...low.blocks.at(-1), date: '2026-12-01', titleRow: 121, headerRow: 122 });
    assert.equal(low.blocks.at(-2).lastRow, 120);
  });

  it('인쇄 영역이 있으면 엑셀처럼 함께 밀어요', async () => {
    const parts = withPart(fakeRegisterParts(), 'xl/workbook.xml', (x) => x.replace('<calcPr', `<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">${SHEET}!$A$1:$R$33</definedName></definedNames><calcPr`));
    const { book, layout } = await open(parts);
    reg.ensureBlock(book, layout, '2026-12-17');
    const saved = await wb.saveWorkbook(book);
    assert.match(readXlsx(saved).get('xl/workbook.xml'), new RegExp(`${SHEET}!\\$A\\$34:\\$R\\$66<`));
  });
});

describe('짝짓기와 새 학생', () => {
  it('이름으로 짝짓고, (초)/(중)으로 부를 고르고, 같은 부의 같은 이름은 학년 표시로 가려요', async () => {
    const { book, layout } = await open(matchParts());
    const block = layout.blocks[0];
    const match = reg.matchBlock(book, layout.sheet, block, APP);
    const rowOf = (id) => [match.rows.get(id).side, match.rows.get(id).row];
    assert.deepEqual(rowOf(1), ['초', 3]);
    assert.deepEqual(rowOf(2), ['초', 4]);
    assert.deepEqual(rowOf(3), ['초', 7]);
    assert.deepEqual(rowOf(6), ['초', 5]);
    assert.deepEqual(rowOf(7), ['중', 4]);
    assert.deepEqual(rowOf(9), ['중', 5]);
    assert.deepEqual(match.missing, [5, 10], '퇴원생은 빼요');
    assert.deepEqual(match.extra.map((r) => r.name), ['해솔', '새봄']);
    assert.deepEqual(match.problems, []);
    assert.equal(reg.timeRef(block, match.rows.get(7)), 'P4');
  });

  it('명부에만 있는 학생과, 같은 부·학년에서 사라진 학생을 이름 잇기 후보로 알려요', async () => {
    const { book, layout } = await open(matchParts());
    const check = reg.rosterCheck(book, layout, APP);
    assert.deepEqual(check.newStudents, [
      { side: '초', grade: 'G4', name: '해솔', row: 6, links: [] },
      { side: '초', grade: 'G6', name: '새봄', row: 9, links: [5] },
    ]);
    assert.deepEqual(check.unplaced, [5, 10]);
  });

  it('같은 부에 같은 이름이 있거나, 학년 표시가 학년 칸과 다르거나, 부를 고를 수 없으면 알려요', async () => {
    const left = [['G1', '가온'], ['G2', '가온'], ['G3', '한별'], ['G4', '나래(초3)'], ['G5', '나래(초5)']];
    const { book, layout } = await open(matchParts(left));
    const app = [{ id: 1, name: '가온', leftOn: null }, { id: 2, name: '나래(초3)', leftOn: null }, { id: 3, name: '한별', leftOn: null }];
    const match = reg.matchBlock(book, layout.sheet, layout.blocks[0], app);
    assert.equal(match.rows.size, 0);
    assert.deepEqual(match.problems, [
      { reason: 'duplicate', row: 3, id: null },
      { reason: 'duplicate', row: 4, id: null },
      { reason: 'grade', row: 6, id: null },
      { reason: 'duplicate', row: null, id: 3 }, // 한별이 양쪽 부에 있는데 앱 이름에 (초)/(중)이 없음
    ]);
    assert.deepEqual(match.missing, []);
    assert.deepEqual(match.extra.map((r) => r.name), ['나래(초5)', '바다', '사랑'], '다른 부의 같은 줄 번호는 상관없어요');
    // 앱 학생 둘이 명부 한 줄에 맞으면 어느 쪽도 짝짓지 않고 알려요.
    const twice = reg.matchBlock(book, layout.sheet, layout.blocks[0], [{ id: 4, name: '바다', leftOn: null }, { id: 5, name: '바다(중)', leftOn: null }]);
    assert.equal(twice.rows.size, 0);
    assert.deepEqual(twice.problems.filter((p) => p.id !== null), [{ reason: 'duplicate', row: 3, id: 4 }, { reason: 'duplicate', row: 3, id: 5 }]);
    assert.ok(!twice.extra.some((r) => r.name === '바다'));
  });
});

describe('학년 순서 자리', () => {
  it('고른 부의 학년 순서 자리에 넣고, 그 부의 칸만 한 줄씩 밀어요', async () => {
    const { book, layout, sheet } = await open();
    const student = { id: 50, name: '도담(초)', leftOn: null };
    const next = reg.placeStudent(book, layout, '2026-12-14', student, '초', 'G4');
    // 왼쪽 부: G1 G1 G3 [G4 도담] G5 G6 M2
    assert.deepEqual([3, 4, 5, 6, 7, 8, 9].map((r) => text(book, sheet, `B${r}`)), ['가온', '나래', '한별(초)', '도담', '다솜', '라온', '마루']);
    assert.equal(text(book, sheet, 'A6'), 'G4');
    assert.deepEqual(wb.readCell(book, sheet, 'C6').value, { kind: 'empty' });
    assert.equal(wb.readCell(book, sheet, 'C6').style, wb.textStyle(book, 3));
    assert.equal(wb.readCell(book, sheet, 'C5').value.value, 36586, '앞 줄의 엑셀 날짜 칸은 그대로');
    assert.equal(wb.readCell(book, sheet, 'B6').style, 5, '줄 서식은 자리에 남아요');
    assert.deepEqual([3, 4, 5, 6].map((r) => text(book, sheet, `N${r}`)), FAKE_REGISTER.right.map((r) => r[1]), '오른쪽 부는 그대로');
    assert.equal(next.blocks[1].titleRow, 34, '빈 줄이 있으면 블록은 그대로');
    // 다시 넣어도 바뀌지 않아요.
    assert.equal(reg.placeStudent(book, next, '2026-12-14', student, '초', 'G4'), next);
    assert.throws(() => reg.placeStudent(book, next, '2026-12-14', { id: 51, name: '이슬', leftOn: null }, '초', '4학년'), isInvalid);
  });

  it('학생이 블록 줄보다 많은 부는 마지막 학생 줄을 본떠 블록을 길게 만들어요', async () => {
    const right = [['M1', '바다', '새솔중'], ['M1', '보라', '새솔중'], ['M2', '사랑', '새솔중'], ['M3', '아라', '푸른중'], ['H1', '여름', '푸른고'], ['H2', '우리', '푸른고']];
    const left = [['G1', '가온'], ['G3', '나래'], ['G5', '다솜']];
    const parts = fakeRegisterParts({ blockRows: 8, blocks: [{ date: '2026-12-16', left, right, rightTimes: ['15:00'] }, { date: '2026-12-15', left, right }] });
    const { book, layout, sheet } = await open(parts);
    assert.deepEqual(layout.blocks.map((b) => [b.titleRow, b.lastRow]), [[1, 8], [9, 16]], '오른쪽 부가 블록 끝까지 차 있어요');
    const next = reg.placeStudent(book, layout, '2026-12-16', { id: 60, name: '새싹', leftOn: null }, '중', 'M2');
    assert.deepEqual(next.blocks.map((b) => [b.titleRow, b.lastRow]), [[1, 9], [10, 17]]);
    assert.deepEqual([3, 4, 5, 6, 7, 8, 9].map((r) => text(book, sheet, `N${r}`)), ['바다', '보라', '사랑', '새싹', '아라', '여름', '우리']);
    assert.deepEqual([3, 4, 5, 6, 7, 8, 9].map((r) => text(book, sheet, `O${r}`)), ['새솔중', '새솔중', '새솔중', '', '푸른중', '푸른고', '푸른고']);
    assert.equal(text(book, sheet, 'P3'), '15:00');
    assert.deepEqual([3, 4, 5, 9].map((r) => text(book, sheet, `B${r}`)), ['가온', '나래', '다솜', ''], '왼쪽 부는 그대로');
    assert.deepEqual(wb.mergedRanges(sheet), ['B1:K1', 'B10:K10']);
    const saved = await wb.saveWorkbook(book);
    const xml = readXlsx(saved).get(SHEET1);
    const rowTag = (r) => new RegExp(`<row r="${r}"([^>]*?)/?>`).exec(xml)[1];
    assert.equal(rowTag(9), rowTag(8), '늘린 줄은 마지막 학생 줄과 같은 높이');
    assert.equal(wb.readCell(book, sheet, 'N9').style, wb.readCell(book, sheet, 'N8').style);
  });

  it('학생을 넣으면 그 부의 굵은 선을 초·중·고가 바뀌는 곳에만 둬요(2026-12-23 요청 3)', async () => {
    // 원장 명부처럼 학년이 바뀌는 줄마다 굵은 아래 선이 있는 명부입니다.
    const left = [['G1', '가온'], ['G1', '나래'], ['G3', '다솜'], ['G6', '라온'], ['M2', '마루']];
    const right = [['M1', '바다', '새솔중'], ['M3', '사랑', '새솔중'], ['H1', '아라', '푸른고'], ['H2', '여름', '푸른고']];
    const { book, layout, sheet } = await open(thickBoundaryParts(left, right, [4, 5, 6, 7], [3, 4, 5, 6]));
    const rightBefore = rightStyles(book, sheet);
    const placed = reg.placeStudent(book, layout, '2026-12-14', { id: 80, name: '새봄', leftOn: null }, '초', 'G2');
    // 왼쪽 부: G1 G1 [G2 새봄] G3 G6 | M2. 굵은 선은 초·중 경계(G6 아래)와 부의 끝(M2 아래)
    assert.deepEqual([3, 4, 5, 6, 7, 8].map((r) => text(book, sheet, `A${r}`)), ['G1', 'G1', 'G2', 'G3', 'G6', 'M2']);
    assert.deepEqual(heavyRows(book, sheet, ['A', 'B', 'C', 'D'], 3, 9), [7, 8]);
    assert.deepEqual(rightStyles(book, sheet), rightBefore, '다른 부의 칸 서식은 그대로');
    assert.equal(wb.readCell(book, sheet, 'B4').style === wb.readCell(book, sheet, 'B5').style, false, '줄마다 다른 채우기는 그대로');
    assert.equal(fillOf(book, wb.readCell(book, sheet, 'B4').style), 'fillId="3"');
    reg.placeStudent(book, placed, '2026-12-14', { id: 81, name: '새솔', leftOn: null }, '중', 'M2');
    // 오른쪽 부: M1 [M2 새솔] M3 | H1 H2. 굵은 선은 중·고 경계(M3 아래)와 부의 끝
    assert.deepEqual([3, 4, 5, 6, 7].map((r) => text(book, sheet, `M${r}`)), ['M1', 'M2', 'M3', 'H1', 'H2']);
    assert.deepEqual(heavyRows(book, sheet, ['M', 'N', 'O', 'P', 'Q', 'R'], 3, 8), [5, 7]);
    assert.deepEqual(heavyRows(book, sheet, ['A', 'B', 'C', 'D'], 3, 9), [7, 8], '왼쪽 부는 그대로');
    // 저장하고 다시 열어도 같아요.
    const again = await wb.openWorkbook(await wb.saveWorkbook(book));
    const sheet2 = await wb.openSheet(again, SHEET);
    assert.deepEqual(heavyRows(again, sheet2, ['A', 'B', 'C', 'D'], 3, 9), [7, 8]);
    assert.deepEqual(heavyRows(again, sheet2, ['M', 'N', 'O', 'P', 'Q', 'R'], 3, 8), [5, 7]);
  });

  it('굵은 선이 없는 명부는 학교급 경계에만 굵은 선을 긋고, 부의 끝에 넣으면 끝 선을 새 줄로 옮겨요', async () => {
    // 기본 가짜 명부는 모든 줄이 가는 선입니다. 왼쪽 부: G1 G1 G3 G5 G6 M2
    const { book, layout, sheet } = await open();
    reg.placeStudent(book, layout, '2026-12-14', { id: 82, name: '새봄', leftOn: null }, '초', 'G6');
    assert.deepEqual([7, 8, 9].map((r) => text(book, sheet, `A${r}`)), ['G6', 'G6', 'M2']);
    assert.deepEqual(heavyRows(book, sheet, ['A', 'B', 'C', 'D'], 3, 10), [8], 'G6와 M2 사이만 굵은 선');
    assert.equal(wb.borderEdge(book, wb.readCell(book, sheet, 'B8').style, 'bottom'), '<bottom style="thick"><color indexed="64"/></bottom>');
    // 굵은 끝 선이 있는 부의 맨 끝에 넣으면 그 선이 새 줄로 내려가요.
    const right = [['M1', '바다', '새솔중'], ['H1', '아라', '푸른고']];
    const parts = await open(thickBoundaryParts([['G1', '가온']], right, [3], [3, 4]));
    reg.placeStudent(parts.book, parts.layout, '2026-12-14', { id: 83, name: '여름', leftOn: null }, '중', 'H2');
    assert.deepEqual([3, 4, 5].map((r) => text(parts.book, parts.sheet, `M${r}`)), ['M1', 'H1', 'H2']);
    assert.deepEqual(heavyRows(parts.book, parts.sheet, ['M', 'N', 'O', 'P'], 3, 6), [3, 5]);
    assert.equal(wb.borderEdge(parts.book, wb.readCell(parts.book, parts.sheet, 'N4').style, 'bottom'), '<bottom style="thin"><color indexed="64"/></bottom>',
      '모든 줄이 굵은 부는 학교급 안에 가는 선');
  });

  it('아래 줄의 위 선으로 그은 굵은 선도 학교급 안이면 걷어요', async () => {
    const left = [['G1', '가온'], ['G3', '다솜'], ['G5', '라온']];
    const parts = withPart(thickBoundaryParts(left, [['M1', '바다', '새솔중']], [5], [3]), SHEET1,
      (xml) => xml.replace(/<c r="([A-D])4" s="(4|5)"/g, (_, c, s) => `<c r="${c}4" s="${s === '4' ? 9 : 10}"`));
    const { book, layout, sheet } = await open(parts);
    assert.ok(/thick/.test(wb.borderEdge(book, wb.readCell(book, sheet, 'B4').style, 'top')), '다솜 줄 위에 굵은 선');
    reg.placeStudent(book, layout, '2026-12-14', { id: 84, name: '새봄', leftOn: null }, '초', 'G2');
    // 왼쪽 부: G1 [G2 새봄] G3 G5. 4번 줄(새봄)의 굵은 위 선은 G1·G2 사이라 걷혀요
    assert.equal(text(book, sheet, 'B4'), '새봄');
    for (const col of ['A', 'B', 'C', 'D']) {
      assert.equal(/thick/.test(wb.borderEdge(book, wb.readCell(book, sheet, `${col}4`).style, 'top')), false, `${col}4`);
    }
    assert.deepEqual(heavyRows(book, sheet, ['A', 'B', 'C', 'D'], 3, 7), [6]);
  });

  it('분반 표시 줄(화/목반) 위아래의 선은 그 줄과 함께 내려가요(2026-12-23 검토 결함 1)', async () => {
    // 왼쪽 부: G1 G3 G6 | 화/목반 M2. 초·중 경계의 굵은 선을 표시 줄 위(G6 아래)나 아래에 그은 두 명부입니다.
    const left = [['G1', '가온'], ['G3', '나래'], ['G6', '다솜'], ['', '화/목반'], ['M2', '마루']];
    const cases = [
      { ends: [5, 7], grade: 'G2', names: ['가온', '새봄', '나래', '다솜', '화/목반', '마루'], heavy: [6, 8], why: '표시 줄 위의 굵은 선이 남아요' },
      { ends: [6, 7], grade: 'G2', names: ['가온', '새봄', '나래', '다솜', '화/목반', '마루'], heavy: [7, 8], why: '표시 줄 아래의 굵은 선은 아래에 남아요' },
      { ends: [5, 7], grade: 'G6', names: ['가온', '나래', '다솜', '새봄', '화/목반', '마루'], heavy: [6, 8], why: '표시 줄 자리에 넣어도 굵은 선이 표시 줄 위에 남아요' },
    ];
    for (const { ends, grade, names, heavy, why } of cases) {
      const { book, layout, sheet } = await open(thickBoundaryParts(left, [['M1', '바다', '새솔중']], ends, [3]));
      reg.placeStudent(book, layout, '2026-12-14', { id: 85, name: '새봄', leftOn: null }, '초', grade);
      assert.deepEqual([3, 4, 5, 6, 7, 8].map((r) => text(book, sheet, `B${r}`)), names);
      assert.deepEqual(heavyRows(book, sheet, ['A', 'B', 'C', 'D'], 3, 9), heavy, why);
      for (let r = 3; r <= 8; r++) {
        assert.equal(/thick/.test(wb.borderEdge(book, wb.readCell(book, sheet, `B${r}`).style, 'top')), false, `B${r}의 위 선`);
      }
    }
  });

  it('현황판에서 고른 학년을 그 부의 표기로 바꿔요', () => {
    assert.equal(reg.gradeInStyle('초3', ['G1', 'G3', '']), 'G3');
    assert.equal(reg.gradeInStyle('중1', ['M1', 'H2']), 'M1');
    assert.equal(reg.gradeInStyle('고2', ['M1', 'H2']), 'H2');
    assert.equal(reg.gradeInStyle('초3', ['초1', '초2', 'G4']), '초3', '한글 표기가 더 많으면 한글');
    assert.equal(reg.gradeInStyle('G3', ['초1']), '초3');
    assert.equal(reg.gradeInStyle('초3', []), 'G3', '빈 부는 학원 명부처럼 영문 표기');
    assert.equal(reg.gradeInStyle('4학년', ['G1']), '4학년', '읽을 수 없는 학년은 그대로');
  });
});

describe('시각 칸 읽기', () => {
  const DAY = '2026-12-16';
  const read = (value, date, now) => reg.readTimes(value, date, now);
  const t = (s) => ({ kind: 'text', text: s });
  const n = (v) => ({ kind: 'number', value: v });

  it('1~9시는 오후로 읽고, 그 오후가 아직 오지 않았으면 오전으로 읽어요', () => {
    assert.deepEqual(read(t('3:00'), DAY, at(DAY, 14, 0)), { ok: true, times: ['03:00'], canonical: false });
    assert.deepEqual(read(t('3:00'), DAY, at(DAY, 16, 0)), { ok: true, times: ['15:00'], canonical: false });
    assert.deepEqual(read(t('3:00'), '2026-12-15', at(DAY, 9, 0)), { ok: true, times: ['15:00'], canonical: false }, '지난 날은 오후');
    assert.deepEqual(read(t('3-30\n5:10'), DAY, at(DAY, 18, 0)), { ok: true, times: ['15:30', '17:10'], canonical: false });
    assert.deepEqual(read(t('10:10\n11:11'), DAY, at(DAY, 18, 0)), { ok: true, times: ['10:10', '11:11'], canonical: true }, '10시부터는 그대로');
    assert.deepEqual(read(t('15:00\n17:10'), DAY, at(DAY, 18, 0)), { ok: true, times: ['15:00', '17:10'], canonical: true });
    assert.deepEqual(read({ kind: 'empty' }, DAY, at(DAY, 18, 0)), { ok: true, times: [], canonical: true });
  });

  it('엑셀이 날짜나 시각 숫자로 바꿔 놓은 칸을 원래 친 시각으로 읽어요(2026-12-17 결정 2)', () => {
    const now = at(DAY, 20, 0);
    const one = (v) => read(n(v), DAY, now);
    assert.deepEqual(one(36586), { ok: true, times: ['15:00'], canonical: false }, '3-00 → 2000-03-01');
    assert.deepEqual(one(46082).times, ['15:01'], '3-01 → 올해 3월 1일');
    assert.deepEqual(one(46096).times, ['15:15'], '3-15 → 올해 3월 15일');
    assert.deepEqual(one(11749).times, ['15:32'], '3-32 → 1932-03-01');
    assert.deepEqual(one(16497).times, ['15:45'], '3-45 → 1945-03-01');
    assert.deepEqual(one(36861).times, ['12:00'], '12-00 → 2000-12-01');
    assert.deepEqual(one(0.625).times, ['15:00'], '15:00');
    assert.deepEqual(one(0.125).times, ['15:00'], '3:00');
  });

  it('시각으로 읽을 수 없는 값을 가려내요', () => {
    const now = at(DAY, 20, 0);
    for (const value of [t('결석'), t('25:00'), t('17:00\n15:00'), n(1.5), n(3), n(36587), { kind: 'other' }, t(Array(21).fill('15:00').join('\n'))]) {
      assert.deepEqual(read(value, DAY, now), { ok: false }, JSON.stringify(value));
    }
  });

  it('앱이 쓰는 모양(0을 채운 두 자리 시)의 줄은 24시간으로 읽어요(2026-12-19 결함 2)', () => {
    assert.deepEqual(read(t('09:30'), DAY, at(DAY, 22, 0)), { ok: true, times: ['09:30'], canonical: true }, '그날 밤에 다시 읽어도 오전');
    assert.deepEqual(read(t('09:30\n12:00'), DAY, at('2026-12-17', 9, 0)), { ok: true, times: ['09:30', '12:00'], canonical: true }, '다음 날 읽어도 오전');
    assert.deepEqual(read(t('9:30'), DAY, at(DAY, 22, 0)), { ok: true, times: ['21:30'], canonical: false }, '원장이 흔히 치는 9:30은 결정 5 그대로');
    assert.deepEqual(read(t('09-30'), DAY, at(DAY, 22, 0)), { ok: true, times: ['21:30'], canonical: false }, '09-30도 결정 5 그대로');
  });
});

describe('칸별 비교', () => {
  const C = (...times) => ({ ok: true, times, canonical: true });
  const plan = (b, c, d) => reg.planCell(b, c, d);

  it('명부 칸(C), 기준값(B), data.json 방문(D)으로 할 일을 정해요', () => {
    assert.deepEqual(plan(visits('15:00'), C('15:00', '17:10'), visits('15:00', '17:10')), { action: 'keep' });
    assert.deepEqual(plan(null, { ...C('15:00'), canonical: false }, visits('15:00')), { action: 'write', visits: visits('15:00'), adopt: false }, '모양만 다르면 앱 모양으로 다시 써요');
    assert.deepEqual(plan(visits('15:00'), C('15:00'), visits('15:00', '17:10')), { action: 'write', visits: visits('15:00', '17:10'), adopt: false }, 'C = B');
    assert.deepEqual(plan([], C(), visits('15:00')), { action: 'write', visits: visits('15:00'), adopt: false }, '빈칸');
    assert.deepEqual(plan(null, C('15:00'), visits('15:00', '17:10')), { action: 'write', visits: visits('15:00', '17:10'), adopt: false }, '기준값을 모르고 C가 D의 앞부분');
    // 기록 화면에서 교사가 고친 시각: 원장이 칸을 그대로 두었으면 교사 값을 써요.
    assert.deepEqual(plan(visits('15:00', '17:00'), C('15:00', '17:00'), visits('15:00', '16:30')), { action: 'write', visits: visits('15:00', '16:30'), adopt: false });
  });

  it('원장이 고친 칸은 가져오고, 그 뒤에 생긴 앱 기록만 붙여요', () => {
    assert.deepEqual(plan(null, C('14:50'), visits('15:00')), { action: 'write', visits: visits('14:50'), adopt: true }, '첨부한 날');
    assert.deepEqual(plan(visits('15:00'), C('14:50'), visits('15:00', '17:10')), { action: 'write', visits: visits('14:50', '17:10'), adopt: true });
    assert.deepEqual(plan(visits('15:00', '17:00'), C('15:00', '17:20'), visits('15:00', '17:00', '18:00')), { action: 'write', visits: visits('15:00', '17:20', '18:00'), adopt: true });
    assert.deepEqual(plan(visits('15:00'), C('14:50'), visits('15:00')), { action: 'write', visits: visits('14:50'), adopt: true }, '붙일 것이 없으면 C 그대로');
  });

  it('둘이 모두 고쳤거나 붙이면 차례가 어긋나는 칸은 쓰지 않고 알려요', () => {
    assert.deepEqual(plan(visits('15:00'), { ok: false }, visits('15:00')), { action: 'check', reason: 'unreadable' });
    assert.deepEqual(plan(visits('15:00'), C('14:50'), visits('15:05', '17:10')), { action: 'check', reason: 'conflict' }, '교사와 원장이 둘 다 고침');
    assert.deepEqual(plan(visits('15:00'), C('14:50', '16:00'), visits('15:00', '17:10')), { action: 'check', reason: 'conflict' }, '등원·하원 차례가 어긋남');
    assert.deepEqual(plan(visits('15:00'), C('18:00'), visits('15:00', '17:10')), { action: 'check', reason: 'conflict' }, '시간 순서가 어긋남');
  });

  it('첨부한 날 명부 칸이 앱 기록보다 짧으면 앱의 뒤 시각을 붙이고, 순서가 어긋나면 알려요(2026-12-19 결함 1)', () => {
    assert.deepEqual(plan(null, C('15:00'), visits('15:02', '17:00')), { action: 'write', visits: visits('15:00', '17:00'), adopt: true });
    assert.deepEqual(plan(null, C('15:00', '17:10'), visits('15:02', '17:00', '18:00')), { action: 'write', visits: visits('15:00', '17:10', '18:00'), adopt: true });
    assert.deepEqual(plan(null, C('18:00'), visits('15:02', '17:00')), { action: 'check', reason: 'conflict' }, '붙이면 시간 순서가 어긋남');
    assert.deepEqual(plan(null, C('14:50', '17:20'), visits('15:00', '17:00')), { action: 'write', visits: visits('14:50', '17:20'), adopt: true }, '길이가 같거나 길면 명부 칸 그대로');
  });
});

// 2026-12-17에 읽은 실제 명부의 모양(글자 날짜, 학년 제목 없음, 이름 제목 없는 중고등부, 제목 없는 열, 분반 표시 줄)을 가짜 이름으로 본뜬 명부입니다.
const ACADEMY_LEFT = [['G1', '가온'], ['G3', '나래'], ['G6', '다솜'], ['', '화/목반'], ['M2', '마루']];
const ACADEMY_RIGHT = [['M1', '바다', '새솔중'], ['M2', '사랑', '새솔중'], ['H1', '아라', '푸른고']];
const academyParts = () => fakeRegisterParts({
  academy: true,
  blocks: [
    { date: '2026-12-14', left: ACADEMY_LEFT, right: ACADEMY_RIGHT, leftTimes: ['15:00\n17:10'] },
    { date: '2026-12-11', left: ACADEMY_LEFT, right: ACADEMY_RIGHT, leftTimes: ['15:05'] },
  ],
});

describe('학원 양식(2026-12-17 실제 명부)', () => {
  it('글자 날짜, 제목 없는 학년·이름 칸, 제목 없는 열을 알아보고 부를 넓게 잡아요', async () => {
    const { layout } = await open(academyParts());
    assert.deepEqual(layout.blocks.map((b) => [b.date, b.titleRow, b.headerRow, b.dateCol]), [['2026-12-14', 1, 2, 2], ['2026-12-11', 34, 35, 2]]);
    assert.deepEqual(layout.blocks[0].sides, [
      { kind: '초', nameCol: 2, gradeCol: 1, schoolCol: null, timeCol: 3, firstCol: 1, lastCol: 12 },
      { kind: '중', nameCol: 14, gradeCol: 13, schoolCol: 15, timeCol: 16, firstCol: 13, lastCol: 22 },
    ]);
  });

  it('학년이 빈 분반 표시 줄은 학생으로 세지 않아요', async () => {
    const { book, layout } = await open(academyParts());
    const block = layout.blocks[0];
    assert.deepEqual(reg.sideRows(book, layout.sheet, block, block.sides[0]).map((r) => [r.row, r.name]), [[3, '가온'], [4, '나래'], [5, '다솜'], [7, '마루']]);
    const app = [...ACADEMY_LEFT, ...ACADEMY_RIGHT].filter(([g]) => g).map(([, name], i) => ({ id: i + 1, name, leftOn: null }));
    const match = reg.matchBlock(book, layout.sheet, block, app);
    assert.deepEqual([match.rows.size, match.extra, match.problems], [7, [], []]);
  });

  it('새 블록은 날짜를 같은 모양으로 쓰고, 시각 칸 말고는 값을 빈칸까지 그대로 옮겨요', async () => {
    const { book, layout, sheet } = await open(academyParts());
    const next = reg.ensureBlock(book, layout, '2026-12-17');
    assert.deepEqual(next.blocks.map((b) => [b.date, b.titleRow]), [['2026-12-17', 1], ['2026-12-14', 34], ['2026-12-11', 67]]);
    assert.equal(text(book, sheet, 'B1'), '2026/12/17 목요일');
    assert.equal(text(book, sheet, 'B34'), '2026/12/14 월요일', '옛 블록 날짜는 그대로');
    for (let r = 3; r <= 7; r++) {
      for (let c = 1; c <= 22; c++) {
        const ref = wb.cellRef(c, r);
        const old = wb.readCell(book, sheet, wb.cellRef(c, r + 33));
        if (c === 3 || c === 16) assert.deepEqual(wb.readCell(book, sheet, ref).value, { kind: 'empty' }, ref);
        else assert.deepEqual(wb.readCell(book, sheet, ref).value, old.value, ref);
      }
    }
    assert.deepEqual(['F3', 'I3', 'L4', 'T3', 'V3', 'B6'].map((ref) => text(book, sheet, ref)), ['ORT 1', '보충', '조퇴 예정', '문법 1', '상담', '화/목반']);
    assert.equal(text(book, sheet, 'P2'), '등하원\n시간');
    assert.equal(text(book, sheet, 'C36'), '15:00\n17:10');
  });

  it('학년 자리에 넣을 때 분반 표시 줄 앞에 넣고, 제목 없는 열까지 함께 밀어요', async () => {
    const { book, layout, sheet } = await open(academyParts());
    const next = reg.placeStudent(book, layout, '2026-12-14', { id: 70, name: '새봄', leftOn: null }, '초', 'G6');
    assert.deepEqual([3, 4, 5, 6, 7, 8].map((r) => text(book, sheet, `B${r}`)), ['가온', '나래', '다솜', '새봄', '화/목반', '마루']);
    assert.equal(text(book, sheet, 'A6'), 'G6');
    assert.equal(text(book, sheet, 'F8'), 'ORT 5', '마루의 ORT 칸도 함께 내려가요');
    assert.equal(text(book, sheet, 'F6'), '', '새 학생 줄은 비어요');
    assert.equal(text(book, sheet, 'L4'), '조퇴 예정', '위쪽 줄은 그대로');
    reg.placeStudent(book, next, '2026-12-14', { id: 71, name: '여름', leftOn: null }, '중', 'M2');
    assert.deepEqual([3, 4, 5, 6].map((r) => text(book, sheet, `N${r}`)), ['바다', '사랑', '여름', '아라']);
    assert.deepEqual([3, 4, 5, 6].map((r) => text(book, sheet, `V${r}`)), ['상담', '', '', ''], '제목 없는 V열도 그 부와 함께 움직여요');
    assert.deepEqual([3, 4, 5, 6].map((r) => text(book, sheet, `T${r}`)), ['문법 1', '문법 2', '', '문법 3']);
  });
});

describe('명부 쓰기 한 번', () => {
  it('원장이 고친 칸, 읽을 수 없는 칸, 엑셀 날짜 칸을 비교해 쓰고, 다시 써도 중복되지 않아요', async () => {
    const DATE = FAKE_REGISTER.dates[0];
    const now = at('2026-12-16', 10, 0);
    const parts = fakeRegisterParts({
      blocks: FAKE_REGISTER.dates.map((date, b) => ({
        date,
        left: FAKE_REGISTER.left,
        right: FAKE_REGISTER.right,
        leftTimes: b === 0 ? ['15:00\n17:10', '14:50', 36586, '결석'] : [],
      })),
    });
    const app = FAKE_REGISTER.left.map(([, name], i) => ({ id: i + 1, name, leftOn: null }));
    const current = { 1: visits('15:00', '17:10'), 2: visits('14:50', '16:00'), 3: [], 4: visits('15:10') };

    // 목적: 첨부한 날(기준값 모름)의 쓰기 한 번을 흉내 냅니다.
    // 이유: 5단계가 할 순서(양식 찾기 → 블록 → 짝짓기 → 칸 읽기 → 비교 → 쓰기)대로 규칙이 맞물리는지 봐야 합니다.
    // 방법: 학생마다 칸을 읽어 planCell의 결과대로 쓰고, data.json에 가져올 방문과 알릴 칸을 모읍니다.
    const writeOnce = async (bytes) => {
      const book = await wb.openWorkbook(bytes);
      const found = await reg.findLayout(book);
      const layout = reg.ensureBlock(book, found.layout, DATE);
      const block = reg.blockOf(layout, DATE);
      const match = reg.matchBlock(book, layout.sheet, block, app);
      const result = { adopt: {}, check: {}, writes: 0 };
      for (const id of [1, 2, 3, 4]) {
        const ref = reg.timeRef(block, match.rows.get(id));
        const cell = reg.readTimes(wb.readCell(book, layout.sheet, ref).value, DATE, now);
        const p = reg.planCell(null, cell, current[id]);
        if (p.action === 'check') result.check[id] = p.reason;
        if (p.action === 'write') {
          reg.writeVisits(book, layout.sheet, ref, p.visits);
          result.writes += 1;
          if (p.adopt) {
            result.adopt[id] = p.visits;
            current[id] = p.visits;
          }
        }
      }
      return { result, saved: await wb.saveWorkbook(book) };
    };

    const first = await writeOnce(storedZip(parts));
    assert.deepEqual(first.result, { adopt: { 3: visits('15:00') }, check: { 4: 'unreadable' }, writes: 2 });
    const book = await wb.openWorkbook(first.saved);
    const sheet = await wb.openSheet(book, SHEET);
    assert.equal(text(book, sheet, 'C3'), '15:00\n17:10');
    assert.equal(text(book, sheet, 'C4'), '14:50\n16:00');
    assert.equal(text(book, sheet, 'C5'), '15:00', '엑셀 날짜 칸이 텍스트 시각이 돼요');
    assert.equal(text(book, sheet, 'C6'), '결석', '읽을 수 없는 칸은 그대로');
    assert.equal(wb.readCell(book, sheet, 'C5').style, wb.readCell(book, sheet, 'C4').style, '텍스트 서식');

    // 같은 기록으로 다시 쓰면 바꿀 칸이 없고, 파일 내용도 같아요.
    const second = await writeOnce(first.saved);
    assert.deepEqual(second.result, { adopt: {}, check: { 4: 'unreadable' }, writes: 0 });
    const [a, b] = [readXlsx(first.saved), readXlsx(second.saved)];
    for (const part of [SHEET1, 'xl/sharedStrings.xml', 'xl/styles.xml']) assert.equal(b.get(part), a.get(part), part);
    assert.equal(a.get(SHEET1).match(/<c r="C4"/g).length, 1);
    assert.equal(a.get('xl/sharedStrings.xml').match(/<t>14:50\n16:00<\/t>/g).length, 1);
  });
});
