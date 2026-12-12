// 목적: 열과 행을 받아 엑셀 파일(.xlsx) 하나를 만듭니다.
// 사용처: lib/records.ts의 monthXlsx가 한 달 기록 파일을 만들 때 부릅니다.
// 근거: CSV는 열 너비와 서식을 담지 못해 엑셀 기본 너비에서 날짜가 #######로 보였습니다. npm 없이 내장 zlib로 zip을 직접 묶어야 해서(DEC-02) 기록 규칙과 섞이지 않게 따로 뒀습니다(DEC-21).

import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { EXCEL_EPOCH_OFFSET_DAYS, ZIP_DOS_DATE } from './config.ts';
import { minutesOf } from './time.ts';

export interface XlsxColumn {
  header: string;
  width: number; // 엑셀 열 너비. 기본 글꼴의 숫자 한 자가 1입니다
  kind: 'text' | 'date' | 'time';
}

const deflateRaw = promisify(zlib.deflateRaw);

const MAIN_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const DOC_REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';

// 목적: 글자를 XML 본문이나 속성에 넣을 수 있게 바꿉니다.
// 이유: 이름에 & < > "가 있으면 XML이 깨지고, XML 1.0에 없는 글자가 있으면 엑셀이 파일을 고치겠다고 묻습니다.
// 방법: 코드 포인트마다 XML 1.0이 허용하는지(탭, LF, CR, U+0020~D7FF, U+E000~FFFD, U+10000 이상) 보고 나머지는 빼고, & < > "를 엔티티로 바꿉니다. 짝 없는 서로게이트도 여기서 빠집니다.
function xmlText(value: string): string {
  const allowed = (cp: number) => cp === 0x9 || cp === 0xa || cp === 0xd
    || (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || cp >= 0x10000;
  return [...value]
    .filter((ch) => allowed(ch.codePointAt(0) ?? 0))
    .join('')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 목적: 칸 하나의 XML을 만듭니다.
// 이유: 날짜와 시각은 엑셀 값으로 넣어야 서식(yyyy-mm-dd, hh:mm)이 붙고 정렬과 계산이 됩니다.
// 방법: 빈 값은 칸을 만들지 않습니다. 날짜는 1899-12-30부터의 날수, 시각은 하루 중 비율로 쓰고 스타일 1, 2를 붙입니다. 글자는 inlineStr로 써서 = + - @로 시작해도 수식이 되지 않습니다.
function cellXml(ref: string, kind: XlsxColumn['kind'], value: string): string {
  if (value === '') return '';
  if (kind === 'date') {
    const [y, m, d] = value.split('-').map(Number);
    return `<c r="${ref}" s="1"><v>${Date.UTC(y, m - 1, d) / 86_400_000 + EXCEL_EPOCH_OFFSET_DAYS}</v></c>`;
  }
  if (kind === 'time') return `<c r="${ref}" s="2"><v>${minutesOf(value) / 1440}</v></c>`;
  return `<c r="${ref}" t="inlineStr"><is><t>${xmlText(value)}</t></is></c>`;
}

// 목적: 열 정의와 행으로 시트 하나의 XML을 만듭니다.
// 이유: 열 너비를 파일에 적어야 엑셀을 열자마자 날짜가 보입니다.
// 방법: <cols>에 열마다 너비를 적고, 1행은 머리글, 2행부터 행을 씁니다. 열은 A부터 차례로 26개까지입니다.
function sheetXml(columns: XlsxColumn[], rows: string[][]): string {
  const letter = (i: number) => String.fromCharCode(65 + i);
  const cols = columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1"/>`).join('');
  const header = `<row r="1">${columns.map((c, i) => cellXml(`${letter(i)}1`, 'text', c.header)).join('')}</row>`;
  const body = rows.map((row, r) => `<row r="${r + 2}">${row.map((v, i) => cellXml(`${letter(i)}${r + 2}`, columns[i].kind, v)).join('')}</row>`).join('');
  return `${XML_HEAD}<worksheet xmlns="${MAIN_NS}"><cols>${cols}</cols><sheetData>${header}${body}</sheetData></worksheet>`;
}

const STYLES_XML = `${XML_HEAD}<styleSheet xmlns="${MAIN_NS}">`
  + '<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="hh:mm"/></numFmts>'
  + '<fonts count="1"><font><sz val="11"/><name val="맑은 고딕"/></font></fonts>'
  + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="3">'
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
  + '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
  + '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
  + '</cellXfs>'
  + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
  + '</styleSheet>';

const CONTENT_TYPES_XML = `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
  + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
  + '<Default Extension="xml" ContentType="application/xml"/>'
  + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
  + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
  + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
  + '</Types>';

const ROOT_RELS_XML = `${XML_HEAD}<Relationships xmlns="${PKG_REL_NS}">`
  + `<Relationship Id="rId1" Type="${DOC_REL_NS}/officeDocument" Target="xl/workbook.xml"/>`
  + '</Relationships>';

const WORKBOOK_RELS_XML = `${XML_HEAD}<Relationships xmlns="${PKG_REL_NS}">`
  + `<Relationship Id="rId1" Type="${DOC_REL_NS}/worksheet" Target="worksheets/sheet1.xml"/>`
  + `<Relationship Id="rId2" Type="${DOC_REL_NS}/styles" Target="styles.xml"/>`
  + '</Relationships>';

// 목적: 파일 이름과 내용 목록을 zip 하나로 묶습니다.
// 이유: .xlsx는 XML 파일 여러 개를 묶은 zip인데, 런타임에 npm 패키지를 쓰지 않습니다(DEC-02).
// 방법: 항목마다 내장 zlib로 deflate하고 CRC-32를 구해 로컬 헤더와 내용을 잇고, 끝에 중앙 디렉터리와 끝 레코드를 붙입니다. 두 헤더에 똑같이 들어가는 26바이트는 한 번만 만듭니다. 파일이 작아 zip64는 쓰지 않습니다.
async function zip(files: [string, string][]): Promise<Buffer> {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text, 'utf8');
    const packed = await deflateRaw(data);
    const nameBytes = Buffer.from(name, 'utf8');
    const common = Buffer.alloc(26); // 풀 때 필요한 버전부터 추가 필드 길이까지
    common.writeUInt16LE(20, 0); // zip 2.0
    common.writeUInt16LE(8, 4); // deflate
    common.writeUInt16LE(ZIP_DOS_DATE, 8);
    common.writeUInt32LE(zlib.crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(nameBytes.length, 22);
    const localSig = Buffer.alloc(4);
    localSig.writeUInt32LE(0x04034b50, 0);
    const entryHead = Buffer.alloc(6);
    entryHead.writeUInt32LE(0x02014b50, 0);
    entryHead.writeUInt16LE(20, 4); // 만든 버전 zip 2.0
    const entryTail = Buffer.alloc(14); // 설명 길이, 디스크 번호, 속성은 0이고 끝 4바이트가 로컬 헤더 위치입니다
    entryTail.writeUInt32LE(offset, 10);
    parts.push(localSig, common, nameBytes, packed);
    central.push(entryHead, common, entryTail, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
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

// 목적: 시트 하나짜리 엑셀 파일을 만듭니다.
// 이유: 기록 파일을 엑셀에서 열자마자 날짜와 시각이 제 모양으로 보여야 합니다(DEC-21).
// 방법: 내용 형식표, 관계 파일, 통합 문서, 스타일, 시트 XML을 만들어 zip으로 묶습니다. 시트 이름은 sheetName입니다.
export async function writeXlsx(sheetName: string, columns: XlsxColumn[], rows: string[][]): Promise<Buffer> {
  const workbook = `${XML_HEAD}<workbook xmlns="${MAIN_NS}" xmlns:r="${DOC_REL_NS}">`
    + `<sheets><sheet name="${xmlText(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  return zip([
    ['[Content_Types].xml', CONTENT_TYPES_XML],
    ['_rels/.rels', ROOT_RELS_XML],
    ['xl/workbook.xml', workbook],
    ['xl/_rels/workbook.xml.rels', WORKBOOK_RELS_XML],
    ['xl/styles.xml', STYLES_XML],
    ['xl/worksheets/sheet1.xml', sheetXml(columns, rows)],
  ]);
}
