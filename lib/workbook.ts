// 목적: 학원 명부(.xlsx)를 읽고 고쳐 쓰는 엑셀 엔진입니다. 시트 칸 읽기와 쓰기, 공유 문자열, 텍스트 서식 더하기, 줄 밀기와 병합 옮기기, 블록 본뜨기, 다룰 줄 모르는 것 찾기를 맡습니다.
// 사용처: 명부 규칙(lib/register.ts, 4단계)과 연동 실행(lib/sync.ts, 5단계)이 부를 자리입니다. 지금은 tests/workbook.test.js만 부릅니다.
// 근거: DEC-23을 채우는 엑셀 라이브러리가 없어(ACADEMY-REGISTER §4) 내장 zlib로 직접 짭니다. 원장 파일의 서식을 지키려고 고친 시트와 공유 문자열, 스타일만 다시 쓰고 나머지 항목은 lib/zip.ts가 바이트 그대로 옮깁니다. 파일 읽기와 쓰기(fs)는 부르는 쪽이 합니다.

import path from 'node:path';
import { EXCEL_MAX_COL, EXCEL_MAX_ROW } from './config.ts';
import { invalid } from './errors.ts';
import { xmlText } from './xlsx.ts';
import { readZip, unzipEntry, writeZip, type ZipEntry } from './zip.ts';

type Attrs = [string, string][]; // 속성 이름과 원래(이스케이프된 그대로의) 값, 원래 순서

interface Cell {
  col: number;
  attrs: Attrs; // r은 빼고 둡니다. 줄과 열에서 다시 만듭니다
  inner: string | null; // null이면 <c .../>
}

interface Row {
  r: number;
  attrs: Attrs; // r은 빼고 둡니다
  cells: Cell[]; // 열 순서
}

export interface Sheet {
  readonly name: string;
  readonly path: string;
  head: string; // <sheetData> 앞의 XML
  dataAttrs: string; // <sheetData>의 속성
  rows: Row[]; // 줄 번호 순서
  tail: string; // </sheetData> 뒤의 XML. 병합은 merges로 따로 들고 쓸 때 바꿔 넣습니다
  merges: string[];
  dimension: string | null; // <dimension ref>
  odd: string[]; // sheetData 안에서 알아보지 못한 것
  dirty: boolean;
}

export interface Workbook {
  readonly entries: ZipEntry[];
  readonly sheets: { name: string; path: string }[];
  readonly texts: Map<string, string>; // 읽은 부분의 원래 XML
  readonly opened: Map<string, Sheet>;
  readonly strings: string[]; // 공유 문자열의 글자
  readonly plain: boolean[]; // 서식 없는 공유 문자열인지. 다시 쓸 때는 이것만 재사용합니다
  readonly addedStrings: string[]; // 새로 더한 <si>
  readonly xfs: string[]; // cellXfs의 <xf> 원문
  readonly addedXfs: string[];
  sstPath: string | null;
  stylesPath: string | null;
}

export type CellValue =
  | { kind: 'empty' }
  | { kind: 'text'; text: string }
  | { kind: 'number'; value: number }
  | { kind: 'other' }; // 수식, 참거짓, 오류 값처럼 명부 규칙이 다루지 않는 값

export interface CellInfo {
  ref: string;
  row: number;
  col: number;
  style: number; // cellXfs 번호. 칸이 없으면 0
  value: CellValue;
}

// 일지 시트에서 이해하는 최상위 요소입니다. 줄을 가리키지 않거나(열 너비, 여백, 인쇄 설정), 이 엔진이 함께 옮기는 것(병합, 범위, 오류 무시)입니다.
const KNOWN_ELEMENTS = new Set([
  'sheetPr', 'dimension', 'sheetViews', 'sheetFormatPr', 'cols', 'sheetData', 'sheetCalcPr', 'sheetProtection',
  'mergeCells', 'phoneticPr', 'printOptions', 'pageMargins', 'pageSetup', 'headerFooter', 'colBreaks', 'ignoredErrors',
]);

const ATTR_RE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ROW_RE = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
const CELL_RE = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;

// 목적: 태그 안의 속성을 [이름, 값] 목록으로 읽습니다.
// 이유: 바꾸지 않는 속성(spans, 줄 높이, 스타일)을 원래 순서와 값 그대로 다시 써야 합니다.
// 방법: 큰따옴표와 작은따옴표 값을 모두 읽고, 값은 이스케이프를 풀지 않고 둡니다.
function parseAttrs(text: string): Attrs {
  return [...text.matchAll(ATTR_RE)].map((m) => [m[1], m[2] ?? m[3]]);
}

// 목적: 속성 목록에서 한 속성의 값을 찾습니다.
// 이유: 칸의 r, s, t와 관계 파일의 Id, Type, Target을 읽습니다.
// 방법: 이름이 같은 첫 항목의 값, 없으면 undefined입니다.
function attrOf(attrs: Attrs, name: string): string | undefined {
  return attrs.find(([k]) => k === name)?.[1];
}

// 목적: 속성 목록의 한 속성을 바꾸거나 더하거나 뺍니다.
// 이유: 칸을 쓸 때 t, s만 바꾸고 나머지 속성은 그대로 둬야 합니다.
// 방법: 있으면 그 자리에서 바꾸고, 없으면 끝에 붙이고, value가 null이면 뺍니다.
function setAttr(attrs: Attrs, name: string, value: string | null): void {
  const i = attrs.findIndex(([k]) => k === name);
  if (value === null) {
    if (i >= 0) attrs.splice(i, 1);
  } else if (i >= 0) attrs[i][1] = value;
  else attrs.push([name, value]);
}

// 목적: 속성 목록을 태그에 넣을 글자로 씁니다.
// 이유: 읽은 순서와 값을 지켜야 바꾸지 않은 줄과 칸이 원래와 같게 나옵니다.
// 방법: 모두 큰따옴표로 쓰고, 작은따옴표로 읽은 값 안의 큰따옴표만 엔티티로 바꿉니다.
function attrsXml(attrs: Attrs): string {
  return attrs.map(([k, v]) => ` ${k}="${v.replace(/"/g, '&quot;')}"`).join('');
}

// 목적: XML 본문의 글자를 원래 글자로 되돌립니다.
// 이유: 공유 문자열과 시트 이름에는 &amp; 같은 엔티티와, 엑셀이 쓰는 _x000D_ 같은 글자 코드가 있습니다.
// 방법: 이름 엔티티 다섯 개와 숫자 엔티티를 풀고, 엑셀의 _xHHHH_를 그 글자로 바꿉니다(_x005F_는 밑줄이라 그 뒤는 글자 그대로 남습니다).
function decodeXml(text: string): string {
  const named: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
  return text
    .replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, e: string) => named[e]
      ?? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))))
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

// 목적: 글자를 공유 문자열이나 인라인 글자의 <t> 요소로 씁니다.
// 이유: 칸 안 줄바꿈(LF)은 그대로 두고, 엑셀이 글자 코드로 읽을 _xHHHH_ 모양과 XML에 넣을 수 없는 글자는 막아야 합니다.
// 방법: CR LF와 CR을 LF로 바꾸고, _xHHHH_ 앞의 밑줄을 _x005F_로 바꾼 뒤 xmlText로 이스케이프합니다. 앞뒤 공백이 있으면 xml:space="preserve"를 붙입니다.
function textXml(text: string): string {
  const escaped = xmlText(text.replace(/_(?=x[0-9A-Fa-f]{4}_)/g, '_x005F_'));
  return `<t${/^\s|\s$/.test(text) ? ' xml:space="preserve"' : ''}>${escaped}</t>`;
}

// 목적: 공유 문자열 하나(<si>)나 인라인 글자(<is>)의 글자를 읽습니다.
// 이유: 서식이 섞인 글자는 여러 <t>로 나뉘고, 한국어 파일에는 읽는 법(<rPh>)이 따로 들어 있습니다.
// 방법: <rPh>를 빼고 남은 <t>의 글자를 차례로 잇습니다.
function runText(xml: string): string {
  const body = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  return [...body.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)].map((m) => decodeXml(m[1] ?? '')).join('');
}

// 목적: 칸 주소(B3, $AB$12)를 열과 줄 번호로 바꿉니다.
// 이유: 병합, 범위, 칸을 모두 숫자로 옮기고 비교합니다.
// 방법: 열 글자를 26진법으로 읽고, 엑셀 한도를 넘거나 모양이 다르면 읽을 수 없는 파일로 봅니다.
export function parseRef(ref: string): { col: number; row: number } {
  const m = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/.exec(ref);
  const col = m ? [...m[1]].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) : 0;
  const row = m ? Number(m[2]) : 0;
  if (col < 1 || col > EXCEL_MAX_COL || row < 1 || row > EXCEL_MAX_ROW) throw invalid(`칸 주소를 읽을 수 없습니다: ${ref}`);
  return { col, row };
}

// 목적: 열과 줄 번호를 칸 주소로 씁니다.
// 이유: 칸과 병합을 옮긴 뒤 주소를 다시 써야 합니다.
// 방법: 열 번호를 26진법 글자(A~XFD)로 바꾸고 줄 번호를 붙입니다.
export function cellRef(col: number, row: number): string {
  let letters = '';
  for (let n = col; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return `${letters}${row}`;
}

// 목적: 범위(B1:K1)나 칸 하나(C3)의 위아래 줄을 읽습니다.
// 이유: 병합이 본뜰 줄 안에 있는지, 본뜰 곳과 겹치는지 봐야 합니다.
// 방법: 콜론으로 나눠 양 끝 칸의 줄 번호를 돌려줍니다.
function rangeRows(range: string): { top: number; bottom: number } {
  const [a, b = a] = range.split(':');
  return { top: parseRef(a).row, bottom: parseRef(b).row };
}

// 목적: 범위의 줄 번호를 바꿉니다.
// 이유: 줄을 밀거나 본뜰 때 병합과 범위가 함께 옮겨져야 합니다.
// 방법: 양 끝 칸마다 move(줄)로 새 줄을 구해 다시 씁니다. 엑셀 한도에서 멈춥니다.
function mapRange(range: string, move: (row: number) => number): string {
  return range.split(':').map((part) => {
    const { col, row } = parseRef(part);
    return cellRef(col, Math.min(move(row), EXCEL_MAX_ROW));
  }).join(':');
}

// 목적: 통합 문서의 한 부분(XML)을 글자로 읽습니다.
// 이유: 통합 문서, 관계 파일, 시트, 공유 문자열, 스타일을 필요할 때만 풀고 한 번만 풉니다.
// 방법: 이름이 같은 zip 항목을 풀어 UTF-8로 읽고 texts에 둡니다. 없으면 읽을 수 없는 파일로 봅니다.
async function partText(book: Pick<Workbook, 'entries' | 'texts'>, name: string): Promise<string> {
  const cached = book.texts.get(name);
  if (cached !== undefined) return cached;
  const entry = book.entries.find((e) => e.name === name);
  if (!entry) throw invalid('엑셀 파일에 필요한 부분이 없습니다.');
  const text = (await unzipEntry(entry)).toString('utf8');
  book.texts.set(name, text);
  return text;
}

// 목적: 관계 파일(.rels)의 관계를 종류와 대상 경로로 읽습니다.
// 이유: 통합 문서, 시트, 공유 문자열, 스타일의 위치는 정해져 있지 않고 관계 파일이 가리킵니다.
// 방법: Relationship마다 Id, Type, Target을 읽고, 바깥 링크는 빼고, Target을 from 부분의 폴더 기준 zip 경로로 바꿉니다.
function relations(xml: string, from: string): { id: string; type: string; target: string }[] {
  return [...xml.matchAll(/<Relationship\b([^>]*?)\/?>/g)]
    .map((m) => parseAttrs(m[1]))
    .filter((a) => attrOf(a, 'TargetMode') !== 'External')
    .map((a) => {
      const target = decodeXml(attrOf(a, 'Target') ?? '');
      return {
        id: attrOf(a, 'Id') ?? '',
        type: attrOf(a, 'Type') ?? '',
        target: target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join(path.posix.dirname(from), target)),
      };
    });
}

// 목적: 한 부분의 관계 파일 경로를 구합니다.
// 이유: xl/workbook.xml의 관계는 xl/_rels/workbook.xml.rels에 있습니다.
// 방법: 같은 폴더의 _rels 아래에 이름.rels입니다.
function relsPath(part: string): string {
  return path.posix.join(path.posix.dirname(part), '_rels', `${path.posix.basename(part)}.rels`);
}

// 목적: 엑셀 파일(zip 바이트)을 열어 시트 목록, 공유 문자열, 칸 서식 목록을 읽습니다.
// 이유: 명부를 읽거나 고치기 전에 어느 부분이 어느 시트인지 알아야 합니다.
// 방법: zip 목록을 읽고, _rels/.rels에서 통합 문서를, 그 관계 파일에서 시트(통합 문서의 순서대로)와 공유 문자열, 스타일을 찾습니다. 공유 문자열은 <si>마다 글자와 서식 없는 글자인지를, 스타일은 cellXfs의 <xf>를 원문으로 둡니다. 시트 내용은 openSheet에서 읽습니다.
export async function openWorkbook(bytes: Buffer): Promise<Workbook> {
  const entries = readZip(bytes);
  const base = { entries, texts: new Map<string, string>() };
  const main = relations(await partText(base, '_rels/.rels'), '').find((r) => r.type.endsWith('/officeDocument'));
  if (!main) throw invalid('엑셀 통합 문서를 찾을 수 없습니다.');
  const workbookXml = await partText(base, main.target);
  const rels = relations(await partText(base, relsPath(main.target)), main.target);
  const sheets = [...workbookXml.matchAll(/<sheet\b([^>]*?)\/?>/g)].flatMap((m) => {
    const attrs = parseAttrs(m[1]);
    const id = attrs.find(([k]) => k.endsWith(':id'))?.[1];
    const rel = rels.find((r) => r.id === id && r.type.endsWith('/worksheet'));
    return rel ? [{ name: decodeXml(attrOf(attrs, 'name') ?? ''), path: rel.target }] : [];
  });
  const book: Workbook = {
    ...base,
    sheets,
    opened: new Map(),
    strings: [],
    plain: [],
    addedStrings: [],
    xfs: [],
    addedXfs: [],
    sstPath: rels.find((r) => r.type.endsWith('/sharedStrings'))?.target ?? null,
    stylesPath: rels.find((r) => r.type.endsWith('/styles'))?.target ?? null,
  };
  if (book.sstPath) {
    for (const m of (await partText(book, book.sstPath)).matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)) {
      const inner = m[1] ?? '';
      book.strings.push(runText(inner));
      book.plain.push(/^<t(?: xml:space="preserve")?>[^<]*<\/t>$/.test(inner));
    }
  }
  if (book.stylesPath) {
    const cellXfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(await partText(book, book.stylesPath));
    for (const m of (cellXfs?.[1] ?? '').matchAll(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g)) book.xfs.push(m[0]);
  }
  return book;
}

// 목적: 이름으로 시트 하나를 열어 줄과 칸을 읽습니다.
// 이유: 칸 읽기와 쓰기, 줄 밀기, 본뜨기가 모두 시트의 줄 목록 위에서 일합니다.
// 방법: <sheetData> 앞뒤 XML은 글자 그대로 두고, 안의 <row>와 <c>를 줄 번호와 열 번호, 원래 속성, 원래 내용으로 읽습니다. r이 없는 줄과 칸은 앞 것의 다음 번호입니다. 번호가 거꾸로 가면 읽을 수 없는 시트로 봅니다. 병합과 범위(dimension)도 읽습니다. 한 번 연 시트는 다시 읽지 않습니다.
export async function openSheet(book: Workbook, name: string): Promise<Sheet> {
  const ref = book.sheets.find((s) => s.name === name);
  if (!ref) throw invalid(`엑셀 파일에 '${name}' 시트가 없습니다.`);
  const cached = book.opened.get(ref.path);
  if (cached) return cached;
  const xml = await partText(book, ref.path);
  const data = /<sheetData\b([^>]*?)(?:\/>|>([\s\S]*?)<\/sheetData>)/.exec(xml);
  if (!data || !/<worksheet\b/.test(xml)) throw invalid(`'${name}' 시트를 읽을 수 없습니다.`);
  const body = data[2] ?? '';
  const odd: string[] = [];
  if (body.replace(ROW_RE, '').trim()) odd.push('sheetData');
  const rows: Row[] = [];
  for (const m of body.matchAll(ROW_RE)) {
    const attrs = parseAttrs(m[1]);
    const r = attrOf(attrs, 'r') === undefined ? (rows.at(-1)?.r ?? 0) + 1 : Number(attrOf(attrs, 'r'));
    if (!Number.isInteger(r) || r <= (rows.at(-1)?.r ?? 0) || r > EXCEL_MAX_ROW) throw invalid(`'${name}' 시트의 줄 순서를 읽을 수 없습니다.`);
    setAttr(attrs, 'r', null);
    const inner = m[2] ?? '';
    if (inner.replace(CELL_RE, '').trim()) odd.push('row');
    const cells: Cell[] = [];
    for (const c of inner.matchAll(CELL_RE)) {
      const cellAttrs = parseAttrs(c[1]);
      const at = attrOf(cellAttrs, 'r');
      const place = at === undefined ? { col: (cells.at(-1)?.col ?? 0) + 1, row: r } : parseRef(at);
      if (place.row !== r || place.col <= (cells.at(-1)?.col ?? 0)) throw invalid(`'${name}' 시트의 칸 순서를 읽을 수 없습니다.`);
      setAttr(cellAttrs, 'r', null);
      cells.push({ col: place.col, attrs: cellAttrs, inner: c[2] ?? null });
    }
    rows.push({ r, attrs, cells });
  }
  const tail = xml.slice(data.index + data[0].length);
  const mergeXml = /<mergeCells\b[^>]*?(?:\/>|>([\s\S]*?)<\/mergeCells>)/.exec(tail)?.[1] ?? '';
  const merges = [...mergeXml.matchAll(/<mergeCell\b([^>]*?)\/?>/g)].map((m) => attrOf(parseAttrs(m[1]), 'ref') ?? '');
  merges.forEach(rangeRows); // 모양이 틀린 병합이 있으면 여기서 읽을 수 없는 시트가 됩니다
  const head = xml.slice(0, data.index);
  const sheet: Sheet = {
    name,
    path: ref.path,
    head,
    dataAttrs: data[1],
    rows,
    tail,
    merges,
    dimension: /<dimension\b[^>]*?\bref="([^"]*)"/.exec(head)?.[1] ?? null,
    odd,
    dirty: false,
  };
  book.opened.set(ref.path, sheet);
  return sheet;
}

// 목적: 칸 하나의 값을 읽습니다.
// 이유: 명부 규칙이 제목, 이름, 시각 칸을 글자나 숫자로 읽어야 합니다.
// 방법: 수식이 든 칸은 other입니다. t="s"는 공유 문자열, inlineStr는 <is>의 글자, t="str"은 <v>의 글자, 숫자(t 없음, n)는 <v>의 수입니다. 값이 없으면 empty, 그 밖(참거짓, 오류, 날짜 글자)은 other입니다.
function cellValue(book: Workbook, cell: Cell | undefined): CellValue {
  const inner = cell?.inner;
  if (!cell || inner === null || inner === undefined) return { kind: 'empty' };
  if (/<f\b/.test(inner)) return { kind: 'other' };
  const t = attrOf(cell.attrs, 't') ?? 'n';
  if (t === 'inlineStr') return { kind: 'text', text: runText(/<is>([\s\S]*?)<\/is>/.exec(inner)?.[1] ?? '') };
  const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
  if (v === undefined) return { kind: 'empty' };
  if (t === 's') {
    const text = book.strings[Number(v)];
    return text === undefined ? { kind: 'other' } : { kind: 'text', text };
  }
  if (t === 'str') return { kind: 'text', text: decodeXml(v) };
  const value = Number(v);
  return t === 'n' && v.trim() !== '' && Number.isFinite(value) ? { kind: 'number', value } : { kind: 'other' };
}

// 목적: 줄과 칸 하나로 칸 정보를 만듭니다.
// 이유: readCell과 listCells가 같은 모양을 돌려줘야 합니다.
// 방법: 주소, 줄, 열, 스타일 번호(s, 없으면 0), 값을 담습니다.
function cellInfo(book: Workbook, row: number, col: number, cell: Cell | undefined): CellInfo {
  return { ref: cellRef(col, row), row, col, style: Number(cell ? attrOf(cell.attrs, 's') ?? 0 : 0), value: cellValue(book, cell) };
}

// 목적: 주소로 칸 하나를 읽습니다.
// 이유: 명부 규칙이 정해진 칸(제목, 시각)을 읽습니다.
// 방법: 그 줄과 열의 칸을 찾아 cellInfo로 돌려줍니다. 칸이 없으면 빈 값, 스타일 0입니다.
export function readCell(book: Workbook, sheet: Sheet, ref: string): CellInfo {
  const { col, row } = parseRef(ref);
  return cellInfo(book, row, col, sheet.rows.find((r) => r.r === row)?.cells.find((c) => c.col === col));
}

// 목적: 시트에 있는 칸을 모두 읽습니다.
// 이유: 명부 규칙이 날짜 제목 줄과 칸 제목을 위치와 상관없이 찾아야 합니다(결정 12, 13).
// 방법: 줄 순서, 그 안에서 열 순서로 모든 칸의 cellInfo를 돌려줍니다. 서식만 있는 빈칸도 들어 있습니다.
export function listCells(book: Workbook, sheet: Sheet): CellInfo[] {
  return sheet.rows.flatMap((row) => row.cells.map((cell) => cellInfo(book, row.r, cell.col, cell)));
}

// 목적: 시트의 병합 범위를 돌려줍니다.
// 이유: 명부 규칙과 시험이 블록의 병합을 확인합니다.
// 방법: 위쪽 줄, 왼쪽 열 순서로 정렬한 사본입니다.
export function mergedRanges(sheet: Sheet): string[] {
  const key = (range: string) => {
    const { col, row } = parseRef(range.split(':')[0]);
    return row * (EXCEL_MAX_COL + 1) + col;
  };
  return [...sheet.merges].sort((a, b) => key(a) - key(b));
}

// 목적: 글자의 공유 문자열 번호를 구하고, 없으면 더합니다.
// 이유: 엑셀이 쓰는 방식대로 공유 문자열에 넣고, 같은 글자를 다시 써도 공유 문자열이 늘지 않게 합니다.
// 방법: 서식 없는 공유 문자열 중 글자가 같은 것이 있으면 그 번호, 없으면 <si>를 만들어 끝에 붙이고 그 번호입니다.
function sharedString(book: Workbook, text: string): number {
  const found = book.strings.findIndex((s, i) => book.plain[i] && s === text);
  if (found >= 0) return found;
  book.strings.push(text);
  book.plain.push(true);
  book.addedStrings.push(`<si>${textXml(text)}</si>`);
  return book.strings.length - 1;
}

// 목적: 칸 하나에 글자나 숫자를 쓰거나, 값을 지웁니다.
// 이유: 명부 규칙이 시각 칸(줄바꿈 든 글자), 날짜 제목(숫자), 본뜬 블록의 비울 칸을 씁니다.
// 방법: 줄과 칸이 없으면 번호 순서 자리에 만듭니다. t와 값 메타데이터(cm, vm)를 빼고, style을 주면 s를 바꿉니다(0이면 뺌). null이면 값만 지우고 서식은 둡니다. 숫자는 <v>, 글자는 공유 문자열(없는 파일이면 인라인 글자)로 씁니다. 줄바꿈은 LF로 맞춥니다. 같은 값을 다시 써도 칸은 하나입니다.
export function setCell(book: Workbook, sheet: Sheet, ref: string, value: string | number | null, style?: number): void {
  const { col, row } = parseRef(ref);
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`${ref}: 칸에 쓸 수 없는 숫자입니다.`);
  if (style !== undefined && !(Number.isInteger(style) && style >= 0 && style < book.xfs.length)) throw new Error(`${ref}: 없는 칸 서식입니다.`);
  let line = sheet.rows.find((r) => r.r === row);
  if (!line) {
    line = { r: row, attrs: [], cells: [] };
    const at = sheet.rows.findIndex((r) => r.r > row);
    sheet.rows.splice(at < 0 ? sheet.rows.length : at, 0, line);
  }
  let cell = line.cells.find((c) => c.col === col);
  if (!cell) {
    cell = { col, attrs: [], inner: null };
    const at = line.cells.findIndex((c) => c.col > col);
    line.cells.splice(at < 0 ? line.cells.length : at, 0, cell);
  }
  for (const name of ['t', 'cm', 'vm']) setAttr(cell.attrs, name, null);
  if (style !== undefined) setAttr(cell.attrs, 's', style === 0 ? null : String(style));
  if (value === null) cell.inner = null;
  else if (typeof value === 'number') cell.inner = `<v>${value}</v>`;
  else {
    const text = value.replace(/\r\n?/g, '\n');
    if (book.sstPath) {
      setAttr(cell.attrs, 't', 's');
      cell.inner = `<v>${sharedString(book, text)}</v>`;
    } else {
      setAttr(cell.attrs, 't', 'inlineStr');
      cell.inner = `<is>${textXml(text)}</is>`;
    }
  }
  sheet.dirty = true;
}

// 목적: 칸 서식 하나에 텍스트 서식(@)과 칸 안 줄바꿈을 더한 서식 번호를 돌려줍니다.
// 이유: 앱이 쓰는 시각 칸은 원장이 3-00을 쳐도 날짜로 바뀌지 않는 텍스트 칸이고, 방문마다 한 줄이라 줄바꿈이 켜져 있어야 합니다(결정 9, 11). 글꼴, 채우기, 테두리는 원래 칸 그대로여야 합니다.
// 방법: style번 <xf>의 numFmtId를 49(@)로, applyNumberFormat과 applyAlignment를 1로 바꾸고, <alignment>에 wrapText="1"을 더합니다(없으면 만듭니다). 똑같은 <xf>가 이미 있으면 그 번호를 쓰고, 없으면 cellXfs 끝에 더합니다.
export function textStyle(book: Workbook, style: number): number {
  const base = book.xfs[style];
  if (base === undefined) throw invalid('엑셀 파일의 칸 서식을 찾을 수 없습니다.');
  const m = /^<xf\b([^>]*?)\/?>([\s\S]*?)(?:<\/xf>)?$/.exec(base);
  if (!m) throw invalid('엑셀 파일의 칸 서식을 읽을 수 없습니다.');
  const attrs = parseAttrs(m[1]);
  setAttr(attrs, 'numFmtId', '49');
  setAttr(attrs, 'applyNumberFormat', '1');
  setAttr(attrs, 'applyAlignment', '1');
  let inner = m[2];
  const align = /<alignment\b([^>]*?)\/?>/.exec(inner);
  if (align) {
    const alignAttrs = parseAttrs(align[1]);
    setAttr(alignAttrs, 'wrapText', '1');
    inner = inner.replace(align[0], () => `<alignment${attrsXml(alignAttrs)}/>`);
  } else {
    inner = `<alignment wrapText="1"/>${inner}`;
  }
  const xf = `<xf${attrsXml(attrs)}>${inner}</xf>`;
  const found = book.xfs.indexOf(xf);
  if (found >= 0) return found;
  book.xfs.push(xf);
  book.addedXfs.push(xf);
  return book.xfs.length - 1;
}

// 목적: at번 줄 위에 빈 줄 count개를 넣고 그 아래 줄을 모두 밉니다.
// 이유: 새 날짜 블록은 일지 맨 위에 넣고, 그 아래 줄은 블록 길이만큼 밀어야 합니다(결정 11).
// 방법: at 이상인 줄의 번호에 count를 더합니다(칸 주소는 쓸 때 줄 번호로 다시 만듭니다). 병합, 범위(dimension), 오류 무시(ignoredError)의 sqref도 같은 규칙으로 옮깁니다. 그 밖에 줄을 가리키는 것이 든 시트는 unknownParts가 찾아 쓰지 않습니다. 엑셀 줄 한도를 넘으면 쓰지 않습니다.
export function insertRows(sheet: Sheet, at: number, count: number): void {
  if (!Number.isInteger(at) || at < 1 || !Number.isInteger(count) || count < 1) throw new Error('넣을 줄 위치나 개수가 올바르지 않습니다.');
  if (Math.max(sheet.rows.at(-1)?.r ?? 0, at) + count > EXCEL_MAX_ROW) throw invalid('줄을 넣으면 엑셀의 줄 한도를 넘습니다.');
  const move = (row: number) => (row >= at ? row + count : row);
  for (const row of sheet.rows) row.r = move(row.r);
  sheet.merges = sheet.merges.map((range) => mapRange(range, move));
  if (sheet.dimension) sheet.dimension = mapRange(sheet.dimension, move);
  sheet.tail = sheet.tail.replace(/(<ignoredError\b[^>]*?\bsqref=")([^"]*)(")/g,
    (_, open: string, refs: string, close: string) => open + refs.trim().split(/\s+/).map((r) => mapRange(r, move)).join(' ') + close);
  sheet.dirty = true;
}

// 목적: from번 줄부터 count줄을 to번 줄부터의 빈 자리에 본뜹니다.
// 이유: 새 날짜 블록은 가장 최근 블록의 서식, 병합, 줄 높이, 학생 순서를 그대로 따라야 합니다(결정 11). 블록이 길어지면 학생 줄 하나를 여러 번 본뜹니다(결정 12).
// 방법: 본뜰 자리에 줄이나 병합이 있으면 부르는 쪽의 잘못이라 멈춥니다. 본뜰 줄 안에 다 든 병합은 같은 거리만큼 옮겨 더하고, 줄 범위를 걸친 병합이 있으면 쓰지 않습니다. 줄 속성(높이, 서식)과 칸(서식, 값)을 그대로 복사합니다. 값을 비우거나 바꾸는 것은 부르는 쪽이 setCell로 합니다.
export function copyRows(sheet: Sheet, from: number, count: number, to: number): void {
  if (![from, count, to].every((n) => Number.isInteger(n) && n >= 1)) throw new Error('본뜰 줄 위치나 개수가 올바르지 않습니다.');
  const last = from + count - 1;
  const destLast = to + count - 1;
  if (destLast > EXCEL_MAX_ROW) throw invalid('본뜨면 엑셀의 줄 한도를 넘습니다.');
  const busy = sheet.rows.some((row) => row.r >= to && row.r <= destLast)
    || sheet.merges.some((range) => {
      const { top, bottom } = rangeRows(range);
      return bottom >= to && top <= destLast;
    });
  if (busy) throw new Error('본뜰 자리가 비어 있지 않습니다.');
  const added: string[] = [];
  for (const range of sheet.merges) {
    const { top, bottom } = rangeRows(range);
    if (top >= from && bottom <= last) added.push(mapRange(range, (row) => row - from + to));
    else if (bottom >= from && top <= last) throw invalid('본뜰 줄의 병합이 블록 밖으로 이어집니다.');
  }
  const copies = sheet.rows
    .filter((row) => row.r >= from && row.r <= last)
    .map((row) => ({
      r: row.r - from + to,
      attrs: row.attrs.map(([k, v]): [string, string] => [k, v]),
      cells: row.cells.map((cell) => ({ col: cell.col, attrs: cell.attrs.map(([k, v]): [string, string] => [k, v]), inner: cell.inner })),
    }));
  sheet.rows.push(...copies);
  sheet.rows.sort((a, b) => a.r - b.r);
  sheet.merges.push(...added);
  sheet.dirty = true;
}

// 목적: XML에서 뿌리 요소 바로 아래 요소의 이름을 모읍니다.
// 이유: 일지 시트에 이 엔진이 모르는 것(그림, 표, 조건부 서식 등)이 있는지 이름으로 봅니다.
// 방법: 여는 태그와 닫는 태그를 차례로 세어 깊이 1의 요소 이름만 모읍니다. 선언(<?xml)과 주석은 건너뜁니다.
function topLevelNames(xml: string): string[] {
  const names: string[] = [];
  let depth = 0;
  for (const m of xml.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<(\/?)([\w:.-]+)[^>]*?(\/?)>/g)) {
    if (m[1]) {
      depth -= 1;
      continue;
    }
    if (depth === 1) names.push(m[2]);
    if (!m[3]) depth += 1;
  }
  return names;
}

// 목적: 시트에 이 엔진이 다룰 줄 모르는 것이 있는지 찾습니다.
// 이유: 줄을 밀면 수식, 그림, 표, 조건부 서식처럼 칸이나 줄을 가리키는 것이 어긋나는데, 이 엔진은 그것들을 옮기지 못합니다. 그런 시트에는 쓰지 않고 현황판에 알려야 합니다(결정 13).
// 방법: 시트의 최상위 요소 중 KNOWN_ELEMENTS 밖의 것(이름 그대로), 칸의 수식('formula'), sheetData 안의 모르는 것을 모읍니다. 그리고 xl/ 아래의 다른 XML(공유 문자열 빼고)이 '시트 이름'!처럼 이 시트를 가리키면 'reference:<경로>'를 더합니다(정의된 이름, 다른 시트의 수식, 차트, 피벗). 없으면 빈 목록입니다.
export async function unknownParts(book: Workbook, sheet: Sheet): Promise<string[]> {
  const found = new Set<string>(sheet.odd);
  for (const name of topLevelNames(`${sheet.head}<sheetData/>${sheet.tail}`)) {
    if (!KNOWN_ELEMENTS.has(name)) found.add(name);
  }
  if (sheet.rows.some((row) => row.cells.some((cell) => cell.inner !== null && /<f\b/.test(cell.inner)))) found.add('formula');
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pointer = new RegExp(`(?:'${escape(sheet.name.replace(/'/g, "''"))}'|(?<![\\p{L}\\p{N}_.])${escape(sheet.name)})!`, 'iu');
  for (const entry of book.entries) {
    if (!/^xl\/.+\.(xml|vml)$/i.test(entry.name) || entry.name === sheet.path || entry.name === book.sstPath) continue;
    if (pointer.test(decodeXml(await partText(book, entry.name)))) found.add(`reference:${entry.name}`);
  }
  return [...found];
}

// 목적: 고친 시트를 XML로 씁니다.
// 이유: 줄과 칸을 고친 뒤에도 <sheetData> 밖의 XML(열 너비, 보기, 여백, 인쇄 설정)은 원래대로 둬야 합니다.
// 방법: 원래 앞부분의 dimension을 (옮긴 범위 ∪ 실제 칸 범위)로 바꾸고, 줄과 칸을 번호 순서로 쓰고, 뒷부분의 mergeCells를 지금 병합 목록으로 바꿉니다. 병합이 없어지면 mergeCells를 뺍니다.
function sheetXml(sheet: Sheet): string {
  let head = sheet.head;
  if (sheet.dimension) {
    const [a, b = a] = sheet.dimension.split(':').map(parseRef);
    let [left, top, right, bottom] = [a.col, a.row, b.col, b.row];
    for (const row of sheet.rows) {
      for (const cell of row.cells) {
        left = Math.min(left, cell.col);
        right = Math.max(right, cell.col);
        top = Math.min(top, row.r);
        bottom = Math.max(bottom, row.r);
      }
    }
    const ref = left === right && top === bottom ? cellRef(left, top) : `${cellRef(left, top)}:${cellRef(right, bottom)}`;
    head = head.replace(/(<dimension\b[^>]*?\bref=")[^"]*(")/, (_, open: string, close: string) => open + ref + close);
  }
  const rows = sheet.rows.map((row) => {
    const cellsXml = row.cells.map((cell) => {
      const open = `<c r="${cellRef(cell.col, row.r)}"${attrsXml(cell.attrs)}`;
      return cell.inner === null ? `${open}/>` : `${open}>${cell.inner}</c>`;
    }).join('');
    const open = `<row r="${row.r}"${attrsXml(row.attrs)}`;
    return cellsXml ? `${open}>${cellsXml}</row>` : `${open}/>`;
  }).join('');
  const data = rows ? `<sheetData${sheet.dataAttrs}>${rows}</sheetData>` : `<sheetData${sheet.dataAttrs}/>`;
  const merges = mergedRanges(sheet);
  const mergeRe = /<mergeCells\b[^>]*?(?:\/>|>[\s\S]*?<\/mergeCells>)/;
  if (merges.length && !mergeRe.test(sheet.tail)) throw new Error('병합을 넣을 자리가 없습니다.');
  const mergeXml = merges.length ? `<mergeCells count="${merges.length}">${merges.map((r) => `<mergeCell ref="${r}"/>`).join('')}</mergeCells>` : '';
  return head + data + sheet.tail.replace(mergeRe, () => mergeXml);
}

// 목적: 고친 통합 문서를 엑셀 파일(zip 바이트)로 씁니다.
// 이유: 원장 파일에서 고친 부분만 바꾸고 나머지는 바이트 그대로 둬야 합니다.
// 방법: 고친 시트마다 unknownParts를 다시 봐서 모르는 것이 있으면 쓰지 않습니다(invalid). 고친 시트는 sheetXml로, 공유 문자열은 원래 XML 끝에 새 <si>를 붙이고 uniqueCount를 고쳐, 스타일은 cellXfs 끝에 새 <xf>를 붙이고 count를 고쳐 바꿉니다. 나머지 항목은 writeZip이 원래 바이트로 옮깁니다. 같은 book을 두 번 저장해도 결과가 같습니다.
export async function saveWorkbook(book: Workbook): Promise<Buffer> {
  const setPart = (name: string, xml: string) => {
    const entry = book.entries.find((e) => e.name === name);
    if (!entry) throw new Error(`${name}: zip 항목이 없습니다.`);
    entry.data = Buffer.from(xml, 'utf8');
  };
  for (const sheet of book.opened.values()) {
    if (!sheet.dirty) continue;
    const unknown = await unknownParts(book, sheet);
    if (unknown.length) throw invalid(`'${sheet.name}' 시트에 앱이 다루지 못하는 내용이 있어 쓰지 않습니다(${unknown.join(', ')}).`);
    setPart(sheet.path, sheetXml(sheet));
  }
  if (book.addedStrings.length && book.sstPath) {
    let xml = (await partText(book, book.sstPath)).replace(/<sst\b([^>]*?)\s*\/>/, (_, a: string) => `<sst${a}></sst>`);
    xml = xml.replace('</sst>', () => `${book.addedStrings.join('')}</sst>`);
    xml = xml.replace(/(<sst\b[^>]*?\buniqueCount=")\d+(")/, (_, open: string, close: string) => open + book.strings.length + close);
    setPart(book.sstPath, xml);
  }
  if (book.addedXfs.length && book.stylesPath) {
    const xml = (await partText(book, book.stylesPath)).replace(/(<cellXfs\b[^>]*>)([\s\S]*?)(<\/cellXfs>)/, (_, open: string, inner: string, close: string) =>
      open.replace(/\bcount="\d+"/, `count="${book.xfs.length}"`) + inner + book.addedXfs.join('') + close);
    setPart(book.stylesPath, xml);
  }
  return writeZip(book.entries);
}
