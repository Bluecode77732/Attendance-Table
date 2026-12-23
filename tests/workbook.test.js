// 목적: 학원 명부 엑셀 엔진(lib/zip.ts, lib/workbook.ts)을 가짜 명부로 시험합니다.
// 사용처: `node --test "tests/*.test.js"`가 실행합니다. 서버는 띄우지 않습니다.
// 근거: 명부 연동 3단계(ACADEMY-REGISTER §9)에서 엔진만 먼저 만들므로, 서버 경로가 아니라 함수를 직접 불러 시험합니다.

'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { storedZip, fakeRegisterParts, FAKE_REGISTER, readXlsx } = require('./helpers');

let zip;
let wb;

before(async () => {
  zip = await import('../lib/zip.ts');
  wb = await import('../lib/workbook.ts');
});

const isInvalid = (e) => e?.kind === 'invalid';

// 목적: 가짜 명부의 부분 목록에서 한 부분의 XML을 바꾼 새 목록을 만듭니다.
// 이유: 수식, 그림처럼 엔진이 다루지 못하는 것이 든 명부를 시험마다 따로 만들어야 합니다.
// 방법: 이름이 같은 부분만 change(원래 XML)의 결과로 바꿉니다.
function withPart(parts, name, change) {
  return parts.map(([n, xml]) => [n, n === name ? change(xml) : xml]);
}

const fakeBytes = () => storedZip(fakeRegisterParts());

// 목적: 저장한 통합 문서에서 cellXfs의 s번째 xf 태그를 꺼냅니다.
// 이유: 텍스트 서식을 더한 스타일이 원래 스타일의 글꼴, 채우기, 테두리를 지켰는지 봐야 합니다.
// 방법: styles.xml의 cellXfs 안에서 xf 요소를 차례로 찾아 s번째를 돌려줍니다.
function xfAt(styles, s) {
  const inner = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)[1];
  return [...inner.matchAll(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g)][s][0];
}

describe('zip 읽기와 쓰기', () => {
  it('바꾸지 않은 항목은 원래 바이트를 그대로 옮기고, 바꾼 항목만 새로 압축해요', async () => {
    const original = storedZip([
      ['a.xml', '<a>하나</a>'],
      ['b.xml', '<b>둘</b>', { descriptor: true }],
      ['c.bin', Buffer.from([0, 1, 2, 3, 255])],
    ]);
    const entries = zip.readZip(original);
    assert.deepEqual(entries.map((e) => e.name), ['a.xml', 'b.xml', 'c.bin']);
    assert.equal((await zip.unzipEntry(entries[1])).toString('utf8'), '<b>둘</b>');
    entries[0].data = Buffer.from('<a>바뀜</a>', 'utf8');
    const out = await zip.writeZip(entries);
    const again = zip.readZip(out);
    assert.deepEqual(again.map((e) => e.name), ['a.xml', 'b.xml', 'c.bin']);
    assert.ok(again[1].source.record.equals(entries[1].source.record), '데이터 설명자가 붙은 항목도 바이트 그대로');
    assert.ok(again[2].source.record.equals(entries[2].source.record));
    assert.equal(again[0].source.method, 8, '바꾼 항목은 deflate');
    // 서버 코드와 따로 짠 읽기(tests/helpers.js)로도 같은 내용이 나와야 합니다.
    const files = readXlsx(out);
    assert.equal(files.get('a.xml'), '<a>바뀜</a>');
    assert.equal(files.get('b.xml'), '<b>둘</b>');
  });

  it('기록 파일처럼 새 항목만으로도 zip을 만들어요', async () => {
    const out = await zip.writeZip([{ name: 'x.xml', data: Buffer.from('<x/>'), source: null }]);
    assert.equal(readXlsx(out).get('x.xml'), '<x/>');
  });

  it('잘린 파일, 암호가 걸린 항목, 모르는 압축 방식, CRC가 틀린 항목은 읽지 않아요', async () => {
    const good = storedZip([['a.xml', '<a/>']]);
    assert.throws(() => zip.readZip(good.subarray(0, good.length - 5)), isInvalid);
    assert.throws(() => zip.readZip(Buffer.from('zip이 아닙니다')), isInvalid);
    const centralAt = good.readUInt32LE(good.length - 6);
    const encrypted = Buffer.from(good);
    encrypted.writeUInt16LE(1, centralAt + 8);
    assert.throws(() => zip.readZip(encrypted), isInvalid);
    const bzip2 = Buffer.from(good);
    bzip2.writeUInt16LE(12, centralAt + 10);
    assert.throws(() => zip.readZip(bzip2), isInvalid);
    const badCrc = Buffer.from(good);
    badCrc.writeUInt32LE(0x12345678, centralAt + 16);
    await assert.rejects(zip.unzipEntry(zip.readZip(badCrc)[0]), isInvalid);
  });
});

describe('명부 엑셀 엔진', () => {
  const SHEET = FAKE_REGISTER.sheet;
  const serial = (date) => {
    const [y, m, d] = date.split('-').map(Number);
    return Date.UTC(y, m - 1, d) / 86_400_000 + 25_569;
  };

  it('시트 이름과 칸 값을 읽어요(공유 문자열, 줄바꿈, 서식 섞인 글자, 숫자, 인라인 글자, 빈칸)', async () => {
    const book = await wb.openWorkbook(fakeBytes());
    assert.deepEqual(book.sheets.map((s) => s.name), [SHEET, 'Sheet2', 'Sheet3']);
    const sheet = await wb.openSheet(book, SHEET);
    assert.deepEqual(wb.readCell(book, sheet, 'B1').value, { kind: 'number', value: serial('2026-12-14') });
    assert.deepEqual(wb.readCell(book, sheet, 'C2').value, { kind: 'text', text: '등하원\n시간' });
    assert.deepEqual(wb.readCell(book, sheet, 'C3').value, { kind: 'text', text: '15:00\n17:10' });
    assert.equal(wb.readCell(book, sheet, 'C3').style, 3);
    assert.deepEqual(wb.readCell(book, sheet, 'C5').value, { kind: 'number', value: 36586 });
    assert.deepEqual(wb.readCell(book, sheet, 'C6').value, { kind: 'empty' });
    assert.equal(wb.readCell(book, sheet, 'C6').style, 3);
    assert.deepEqual(wb.readCell(book, sheet, 'D3').value, { kind: 'text', text: 'O' });
    assert.deepEqual(wb.readCell(book, sheet, 'O3').value, { kind: 'text', text: '새솔중' });
    assert.deepEqual(wb.readCell(book, sheet, 'Z99'), { ref: 'Z99', row: 99, col: 26, style: 0, value: { kind: 'empty' } });
    assert.deepEqual(wb.mergedRanges(sheet), ['B1:K1', 'B34:K34', 'B67:K67']);
    const names = wb.listCells(book, sheet).filter((c) => c.col === 2 && c.row >= 3 && c.row <= 8).map((c) => c.value.text);
    assert.deepEqual(names, FAKE_REGISTER.left.map(([, name]) => name));
    assert.deepEqual(wb.parseRef('AB12'), { col: 28, row: 12 });
    assert.equal(wb.cellRef(28, 12), 'AB12');
  });

  it('줄바꿈 든 시각을 텍스트 칸에 쓰고, 원래 스타일에 텍스트 서식(@)과 줄바꿈을 더해요', async () => {
    const book = await wb.openWorkbook(fakeBytes());
    const sheet = await wb.openSheet(book, SHEET);
    const style = wb.textStyle(book, 3);
    assert.notEqual(style, 3);
    wb.setCell(book, sheet, 'C4', '15:02\n16:40', style);
    wb.setCell(book, sheet, 'C3', null);
    wb.setCell(book, sheet, 'E20', '새 줄');
    wb.setCell(book, sheet, 'A50', 46_000);
    const saved = await wb.saveWorkbook(book);

    const again = await wb.openWorkbook(saved);
    const sheet2 = await wb.openSheet(again, SHEET);
    assert.deepEqual(wb.readCell(again, sheet2, 'C4'), { ref: 'C4', row: 4, col: 3, style, value: { kind: 'text', text: '15:02\n16:40' } });
    assert.deepEqual(wb.readCell(again, sheet2, 'C3').value, { kind: 'empty' });
    assert.equal(wb.readCell(again, sheet2, 'C3').style, 3, '지운 칸은 서식을 지켜요');
    assert.deepEqual(wb.readCell(again, sheet2, 'E20').value, { kind: 'text', text: '새 줄' });
    assert.deepEqual(wb.readCell(again, sheet2, 'A50').value, { kind: 'number', value: 46_000 });

    const files = readXlsx(saved);
    const xf = xfAt(files.get('xl/styles.xml'), style);
    assert.match(xf, /numFmtId="49"/);
    assert.match(xf, /fontId="0" fillId="3" borderId="1"/);
    assert.match(xf, /<alignment horizontal="center" vertical="center" wrapText="1"\/>/);
    assert.match(files.get('xl/sharedStrings.xml'), /<si><t>15:02\n16:40<\/t><\/si>/);
    const rowNumbers = [...files.get('xl/worksheets/sheet1.xml').matchAll(/<row r="(\d+)"/g)].map((m) => Number(m[1]));
    assert.deepEqual(rowNumbers, [...rowNumbers].sort((a, b) => a - b), '줄은 번호 순서');
    assert.match(files.get('xl/worksheets/sheet1.xml'), /<dimension ref="A1:R87"\/>/);
  });

  it('칸 서식의 위나 아래 선만 바꾸고, 글꼴·채우기·다른 선은 그대로 둬요', async () => {
    const book = await wb.openWorkbook(fakeBytes());
    const sheet = await wb.openSheet(book, SHEET);
    const thin = '<bottom style="thin"><color indexed="64"/></bottom>';
    const thick = '<bottom style="thick"><color indexed="64"/></bottom>';
    assert.equal(wb.borderEdge(book, 5, 'bottom'), thin);
    assert.equal(wb.borderEdge(book, 5, 'top'), '<top style="thin"><color indexed="64"/></top>');
    assert.equal(wb.borderEdge(book, 0, 'bottom'), '<bottom/>');
    assert.equal(wb.withBorderEdge(book, 5, 'bottom', thin), 5, '이미 그 선이면 서식을 늘리지 않아요');
    const heavy = wb.withBorderEdge(book, 5, 'bottom', thick);
    assert.equal(wb.borderEdge(book, heavy, 'bottom'), thick);
    assert.equal(wb.borderEdge(book, heavy, 'top'), '<top style="thin"><color indexed="64"/></top>');
    assert.equal(wb.withBorderEdge(book, 5, 'bottom', thick), heavy, '같은 선을 다시 바꾸면 같은 서식');
    // 위 선 자리에 아래 선 원문을 줘도 태그 이름을 바꿔 넣어요.
    const top = wb.withBorderEdge(book, heavy, 'top', thick);
    assert.equal(wb.borderEdge(book, top, 'top'), '<top style="thick"><color indexed="64"/></top>');
    const none = wb.withBorderEdge(book, 0, 'bottom', thick);
    wb.setCellStyle(book, sheet, 'B3', heavy);
    wb.setCellStyle(book, sheet, 'B4', top);
    assert.throws(() => wb.setCellStyle(book, sheet, 'Z99', heavy), /서식을 바꿀 칸이 없습니다/);
    const saved = await wb.saveWorkbook(book);

    const styles = readXlsx(saved).get('xl/styles.xml');
    const borders = [...styles.matchAll(/<border\b[^>]*?(?:\/>|>[\s\S]*?<\/border>)/g)].map((m) => m[0]);
    assert.match(styles, new RegExp(`<borders count="${borders.length}">`));
    assert.equal(borders.length, 5, '굵은 아래 선, 굵은 위아래 선, 빈 테두리의 굵은 아래 선');
    assert.equal(borders[2], '<border><left style="thin"><color indexed="64"/></left><right style="thin"><color indexed="64"/></right>'
      + '<top style="thin"><color indexed="64"/></top><bottom style="thick"><color indexed="64"/></bottom><diagonal/></border>');
    assert.match(xfAt(styles, heavy), /^<xf numFmtId="0" fontId="0" fillId="3" borderId="2" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1">/);
    assert.match(xfAt(styles, none), /borderId="4"[^>]*applyBorder="1"/);
    const again = await wb.openWorkbook(saved);
    const sheet2 = await wb.openSheet(again, SHEET);
    assert.equal(wb.borderEdge(again, wb.readCell(again, sheet2, 'B3').style, 'bottom'), thick);
    assert.deepEqual(wb.readCell(again, sheet2, 'B3').value, { kind: 'text', text: FAKE_REGISTER.left[0][1] }, '값은 그대로');
    assert.equal(wb.borderEdge(again, wb.readCell(again, sheet2, 'B4').style, 'top'), '<top style="thick"><color indexed="64"/></top>');
  });

  it('맨 위에 새 블록을 넣으면 아래 줄과 병합이 밀리고, 본뜬 블록은 서식·병합·줄 높이가 같아요', async () => {
    const book = await wb.openWorkbook(fakeBytes());
    const sheet = await wb.openSheet(book, SHEET);
    const before = wb.listCells(book, sheet);
    const rows = FAKE_REGISTER.blockRows;
    wb.insertRows(book, sheet, 1, rows);
    wb.copyRows(sheet, 1 + rows, rows, 1);
    assert.deepEqual(wb.mergedRanges(sheet), ['B1:K1', 'B34:K34', 'B67:K67', 'B100:K100']);
    const after = new Map(wb.listCells(book, sheet).map((c) => [c.ref, c]));
    for (const cell of before) {
      const moved = after.get(wb.cellRef(cell.col, cell.row + rows));
      assert.deepEqual([moved.style, moved.value], [cell.style, cell.value], `${cell.ref} 밀림`);
      if (cell.row <= rows) {
        const copy = after.get(cell.ref);
        assert.deepEqual([copy.style, copy.value], [cell.style, cell.value], `${cell.ref} 본뜸`);
      }
    }
    assert.equal(after.size, before.length + before.filter((c) => c.row <= rows).length);

    const saved = await wb.saveWorkbook(book);
    const xml = readXlsx(saved).get('xl/worksheets/sheet1.xml');
    const rowTag = (r) => new RegExp(`<row r="${r}"([^>]*?)/?>`).exec(xml)[1];
    for (const r of [1, 2, 3, 21]) assert.equal(rowTag(r), rowTag(r + rows), `${r}행 높이`);
    assert.match(rowTag(1), /ht="24" customHeight="1"/);
    assert.match(xml, /<mergeCells count="4"><mergeCell ref="B1:K1"\/><mergeCell ref="B34:K34"\/><mergeCell ref="B67:K67"\/><mergeCell ref="B100:K100"\/><\/mergeCells>/);
    // 원래 범위는 밀리고, 본뜬 블록에도 같은 범위가 붙어요(2026-12-17 결정 3).
    assert.match(xml, /<ignoredError sqref="C36:C41 P36:P39 C3:C8 P3:P6" numberStoredAsText="1"\/>/);
    assert.match(xml, /<dimension ref="B1:R120"\/>|<dimension ref="A1:R120"\/>/);
    assert.match(xml, /<cols>.*<col min="3" max="3" width="9" customWidth="1"\/>/, '열 너비는 그대로');
  });

  it('본뜰 곳이 비어 있지 않거나, 병합이 본뜰 줄 범위를 넘으면 본뜨지 않아요', async () => {
    const book = await wb.openWorkbook(fakeBytes());
    const sheet = await wb.openSheet(book, SHEET);
    assert.throws(() => wb.copyRows(sheet, 34, 33, 1));
    // 1행의 B:K 병합은 1행 안에 있으므로 1행만 본떠도 됩니다.
    wb.copyRows(sheet, 1, 1, 200);
    assert.ok(wb.mergedRanges(sheet).includes('B200:K200'));
    const spanning = await wb.openWorkbook(storedZip(withPart(fakeRegisterParts(), 'xl/worksheets/sheet1.xml',
      (xml) => xml.replace('<mergeCell ref="B1:K1"/>', '<mergeCell ref="B1:B2"/>'))));
    const s2 = await wb.openSheet(spanning, SHEET);
    assert.throws(() => wb.copyRows(s2, 1, 1, 200), isInvalid);
  });

  it('바꾸지 않은 zip 항목과 다른 시트는 바이트까지 같아요', async () => {
    const bytes = fakeBytes();
    const book = await wb.openWorkbook(bytes);
    const sheet = await wb.openSheet(book, SHEET);
    wb.insertRows(book, sheet, 1, 33);
    wb.copyRows(sheet, 34, 33, 1);
    wb.setCell(book, sheet, 'C3', '15:00', wb.textStyle(book, 3));
    const saved = await wb.saveWorkbook(book);
    const before = zip.readZip(bytes);
    const after = zip.readZip(saved);
    assert.deepEqual(after.map((e) => e.name), before.map((e) => e.name), '항목 순서도 같아요');
    const changed = ['xl/worksheets/sheet1.xml', 'xl/sharedStrings.xml', 'xl/styles.xml'];
    for (let i = 0; i < before.length; i++) {
      const same = after[i].source.record.equals(before[i].source.record);
      assert.equal(same, !changed.includes(before[i].name), before[i].name);
    }
  });

  it('다룰 줄 모르는 것이 든 시트를 찾아내고, 그런 시트는 고쳐도 쓰지 않아요', async () => {
    const SHEET1 = 'xl/worksheets/sheet1.xml';
    const unknowns = async (parts) => {
      const book = await wb.openWorkbook(storedZip(parts));
      return wb.unknownParts(book, await wb.openSheet(book, SHEET));
    };
    const parts = fakeRegisterParts();
    assert.deepEqual(await unknowns(parts), []);
    const cases = [
      ['formula', withPart(parts, SHEET1, (x) => x.replace('<c r="D4" s="4"/>', '<c r="D4" s="4"><f>1+1</f><v>2</v></c>'))],
      ['drawing', withPart(parts, SHEET1, (x) => x.replace('</worksheet>', '<drawing r:id="rId9"/></worksheet>'))],
      ['conditionalFormatting', withPart(parts, SHEET1, (x) => x.replace('<pageMargins', '<conditionalFormatting sqref="C3:C8"><cfRule type="containsBlanks" dxfId="0" priority="1"><formula>LEN(TRIM(C3))=0</formula></cfRule></conditionalFormatting><pageMargins'))],
      ['tableParts', withPart(parts, SHEET1, (x) => x.replace('</worksheet>', '<tableParts count="1"><tablePart r:id="rId8"/></tableParts></worksheet>'))],
      ['extLst', withPart(parts, SHEET1, (x) => x.replace('</worksheet>', '<extLst><ext uri="{X}"/></extLst></worksheet>'))],
      // 시트!범위 모양이 아닌 정의된 이름(수식)은 옮기는 법을 모릅니다. 인쇄 영역은 아래 시험처럼 옮깁니다.
      ['reference:xl/workbook.xml', withPart(parts, 'xl/workbook.xml', (x) => x.replace('<calcPr', `<definedNames><definedName name="최근">OFFSET(${SHEET}!$C$3,0,0,6,1)</definedName></definedNames><calcPr`))],
      ['reference:xl/worksheets/sheet2.xml', withPart(parts, 'xl/worksheets/sheet2.xml', (x) => x.replace('<sheetData/>', `<sheetData><row r="1"><c r="A1"><f>'${SHEET}'!B1</f><v>1</v></c></row></sheetData>`))],
    ];
    for (const [kind, variant] of cases) assert.ok((await unknowns(variant)).includes(kind), kind);

    // 다른 시트에만 그림이 있으면 일지 시트는 쓸 수 있어요.
    const elsewhere = withPart(parts, 'xl/worksheets/sheet2.xml', (x) => x.replace('</worksheet>', '<drawing r:id="rId1"/></worksheet>'));
    assert.deepEqual(await unknowns(elsewhere), []);

    const book = await wb.openWorkbook(storedZip(cases[0][1]));
    const sheet = await wb.openSheet(book, SHEET);
    assert.deepEqual(wb.readCell(book, sheet, 'D4').value, { kind: 'other' });
    wb.setCell(book, sheet, 'C4', '15:00');
    await assert.rejects(wb.saveWorkbook(book), isInvalid);
  });

  it('인쇄 영역처럼 시트!범위만으로 된 정의된 이름은 줄을 넣을 때 엑셀처럼 함께 옮겨요', async () => {
    const names = '<definedNames>'
      + `<definedName name="_xlnm.Print_Area" localSheetId="0">'${SHEET}'!$A$1:$R$33,${SHEET}!$A$67:$R$99</definedName>`
      + `<definedName name="_xlnm.Print_Titles" localSheetId="0">${SHEET}!$1:$2,${SHEET}!$A:$B</definedName>`
      + '<definedName name="다른시트">Sheet2!$A$1:$B$5</definedName>'
      + '</definedNames>';
    const parts = withPart(fakeRegisterParts(), 'xl/workbook.xml', (x) => x.replace('<calcPr', `${names}<calcPr`));
    const bytes = storedZip(parts);
    const book = await wb.openWorkbook(bytes);
    const sheet = await wb.openSheet(book, SHEET);
    assert.deepEqual(await wb.unknownParts(book, sheet), [], '옮길 수 있는 이름은 모르는 것이 아니에요');
    wb.insertRows(book, sheet, 1, 33);
    wb.copyRows(sheet, 34, 33, 1);
    const saved = await wb.saveWorkbook(book);
    const xml = readXlsx(saved).get('xl/workbook.xml');
    assert.match(xml, new RegExp(`<definedName name="_xlnm.Print_Area" localSheetId="0">'${SHEET}'!\\$A\\$34:\\$R\\$66,${SHEET}!\\$A\\$100:\\$R\\$132</definedName>`));
    assert.match(xml, new RegExp(`<definedName name="_xlnm.Print_Titles" localSheetId="0">${SHEET}!\\$34:\\$35,${SHEET}!\\$A:\\$B</definedName>`));
    assert.match(xml, /<definedName name="다른시트">Sheet2!\$A\$1:\$B\$5<\/definedName>/, '다른 시트를 가리키는 이름은 그대로');
    // 블록 안에 줄을 넣으면 범위가 늘어나요(엑셀과 같음).
    const again = await wb.openWorkbook(saved);
    const sheet2 = await wb.openSheet(again, SHEET);
    wb.insertRows(again, sheet2, 40, 2);
    assert.match(again.texts.get('xl/workbook.xml'), /\$A\$34:\$R\$68,/);
    // 원래 파일에서 바뀌지 않은 이름은 다시 쓰지 않아요.
    const untouched = await wb.openWorkbook(bytes);
    const sheet3 = await wb.openSheet(untouched, SHEET);
    wb.insertRows(untouched, sheet3, 200, 1);
    assert.equal(untouched.changed.size, 0);
  });

  it('한 부의 칸 값만 한 줄 아래로 밀고, 다른 열과 칸 서식은 자리에 둬요', async () => {
    const book = await wb.openWorkbook(fakeBytes());
    const sheet = await wb.openSheet(book, SHEET);
    const before = new Map(wb.listCells(book, sheet).map((c) => [c.ref, c]));
    // 왼쪽 부(1~4열)의 5~8행(셋째~여섯째 학생)을 한 줄 밀어 5행을 비웁니다. 9행은 칸이 없는 빈 줄입니다.
    wb.shiftValuesDown(sheet, 1, 4, 5, 8);
    for (let r = 5; r <= 8; r++) {
      for (let c = 1; c <= 4; c++) {
        const ref = wb.cellRef(c, r);
        assert.deepEqual(wb.readCell(book, sheet, wb.cellRef(c, r + 1)).value, before.get(ref).value, `${ref} 값이 아래로`);
        assert.equal(wb.readCell(book, sheet, ref).style, before.get(ref).style, `${ref} 서식은 자리에`);
      }
    }
    assert.deepEqual(wb.readCell(book, sheet, 'B5').value, { kind: 'empty' });
    assert.equal(wb.readCell(book, sheet, 'B9').style, before.get('B8').style, '없던 칸은 원래 칸의 서식으로 만들어요');
    assert.deepEqual(wb.readCell(book, sheet, 'N5').value, before.get('N5').value, '오른쪽 부는 그대로');
    assert.throws(() => wb.shiftValuesDown(sheet, 1, 4, 3, 7), '밀려 들어갈 칸에 값이 있으면 멈춰요');
    assert.throws(() => wb.shiftValuesDown(sheet, 5, 11, 1, 1), isInvalid, '병합(B1:K1)이 걸치면 쓰지 않아요');
    const saved = await wb.saveWorkbook(book);
    const again = await wb.openWorkbook(saved);
    const sheet2 = await wb.openSheet(again, SHEET);
    assert.deepEqual(wb.readCell(again, sheet2, 'B9').value, before.get('B8').value);
    const xml = readXlsx(saved).get('xl/worksheets/sheet1.xml');
    const rowTag = (r) => new RegExp(`<row r="${r}"([^>]*?)/?>`).exec(xml)[1];
    assert.equal(rowTag(9), rowTag(8), '없던 줄은 밀려 온 줄의 높이로 만들어요');
  });

  it('같은 내용을 두 번 써도 칸, 공유 문자열, 스타일이 늘지 않아요', async () => {
    // 목적: 명부 쓰기 한 번(시각 칸 둘)을 흉내 냅니다.
    // 이유: 같은 기록을 다시 써도 파일이 똑같아야 합니다(결정 9, §9 "쓰는 모양").
    // 방법: 텍스트 서식을 만들어 두 칸에 쓰고 저장합니다.
    const write = async (bytes) => {
      const book = await wb.openWorkbook(bytes);
      const sheet = await wb.openSheet(book, SHEET);
      const style = wb.textStyle(book, 3);
      assert.equal(wb.textStyle(book, 3), style);
      assert.equal(wb.textStyle(book, style), style, '이미 텍스트 서식이면 그대로');
      wb.setCell(book, sheet, 'C4', '14:50\n16:00', style);
      wb.setCell(book, sheet, 'C4', '14:50\n16:00', style);
      wb.setCell(book, sheet, 'P4', '15:00', style);
      return wb.saveWorkbook(book);
    };
    const once = await write(fakeBytes());
    const twice = await write(once);
    const [a, b] = [readXlsx(once), readXlsx(twice)];
    for (const part of ['xl/worksheets/sheet1.xml', 'xl/sharedStrings.xml', 'xl/styles.xml']) assert.equal(b.get(part), a.get(part), part);
    assert.equal(a.get('xl/worksheets/sheet1.xml').match(/<c r="C4"/g).length, 1);
    const sst = a.get('xl/sharedStrings.xml');
    assert.equal(sst.match(/<t>14:50\n16:00<\/t>/g).length, 1);
    assert.equal(Number(/uniqueCount="(\d+)"/.exec(sst)[1]), sst.match(/<si>/g).length);
    const styles = a.get('xl/styles.xml');
    assert.equal(Number(/<cellXfs count="(\d+)"/.exec(styles)[1]), 7);
  });
});
