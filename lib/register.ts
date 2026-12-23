// 목적: 원장의 학원 명부(엑셀) 규칙입니다. 양식 찾기, 새 날짜 블록 만들기, 학생 짝짓기와 이름 잇기 후보, 학년 순서 자리, 시각 칸 읽기와 쓰기, 칸별 비교를 맡습니다.
// 사용처: 연동 실행(lib/sync.ts)이 부릅니다. tests/register.test.js와 tests/sync.test.js가 시험합니다.
// 근거: 명부 연동 4단계(ACADEMY-REGISTER §9). 엑셀을 다루는 일은 lib/workbook.ts에 두고, 여기에는 명부 양식과 결정 4~13의 규칙만 둡니다. 파일 읽기와 쓰기(fs)와 지금 시각은 부르는 쪽이 줍니다.

import {
  EXCEL_EPOCH_OFFSET_DAYS, EXCEL_TWO_DIGIT_YEAR_CUTOFF, MAX_VISITS_PER_DAY, REGISTER_AFTERNOON_LAST_HOUR,
  REGISTER_ARRIVAL_TITLES, REGISTER_GRADE_SHARE, REGISTER_GRADE_TITLES, REGISTER_HEAVY_BORDERS, REGISTER_LABEL_RE,
  REGISTER_NAME_TITLES, REGISTER_SCHOOL_TITLES, REGISTER_THICK_BORDER, REGISTER_THIN_BORDER, REGISTER_TIME_TITLE,
  REGISTER_TIME_WORD, REGISTER_YEAR_MAX, REGISTER_YEAR_MIN,
} from './config.ts';
import { invalid } from './errors.ts';
import { localDate, localTime, minutesOf } from './time.ts';
import type { Visit } from './types.ts';
import {
  borderEdge, cellRef, copyRows, insertRows, listCells, openSheet, readCell, setCell, setCellStyle, shiftValuesDown, textStyle,
  unknownParts, withBorderEdge, type BorderEdge, type CellInfo, type CellValue, type Sheet, type Workbook,
} from './workbook.ts';

export type SideKind = '초' | '중';

// 블록 안의 한 부(초등부 또는 중고등부)가 쓰는 열
export interface Side {
  kind: SideKind;
  nameCol: number;
  gradeCol: number;
  schoolCol: number | null;
  timeCol: number;
  firstCol: number; // 이 부의 제목이 있는 가장 왼쪽 열
  lastCol: number; // 가장 오른쪽 열
}

// 날짜 블록 하나. 줄 번호는 시트의 줄 번호입니다
export interface Block {
  date: string; // YYYY-MM-DD
  titleRow: number;
  dateCol: number;
  headerRow: number;
  lastRow: number; // 다음 블록 제목 줄 바로 위, 마지막 블록이면 시트의 마지막 줄
  sides: Side[];
}

export interface RegisterLayout {
  sheet: Sheet;
  blocks: Block[]; // 위에서 아래 순서
}

export type LayoutResult =
  | { ok: true; layout: RegisterLayout }
  | { ok: false; problem: 'layout' | 'unknown'; message: string; parts: string[] };

// 명부의 학생 줄 하나
export interface RegisterRow {
  side: SideKind;
  row: number;
  name: string;
  grade: string;
}

export interface MatchProblem {
  reason: 'duplicate' | 'grade'; // 같은 부에 같은 이름, 이름의 학년 표시가 학년 칸과 다름
  row: number | null;
  id: number | null;
}

export interface BlockMatch {
  rows: Map<number, RegisterRow>; // 학생 id → 명부 줄
  missing: number[]; // 명부에 줄이 없는 재원생 id
  extra: RegisterRow[]; // 앱 학생과 짝이 없는 명부 줄
  problems: MatchProblem[];
}

export interface NewStudent {
  side: SideKind;
  grade: string;
  name: string;
  row: number;
  links: number[]; // 이 줄의 옛 이름일 수 있는 앱 학생 id(결정 7)
}

export interface RosterCheck {
  newStudents: NewStudent[];
  unplaced: number[]; // 가장 최근 블록에 줄이 없는 재원생 id
  problems: MatchProblem[];
}

export type TimeCell = { ok: true; times: string[]; canonical: boolean } | { ok: false };

export type CellPlan =
  | { action: 'keep' } // 칸과 data.json이 이미 맞음
  | { action: 'write'; visits: Visit[]; adopt: boolean } // 칸에 visits를 씀. adopt면 data.json도 visits로 바꿈
  | { action: 'check'; reason: 'unreadable' | 'conflict' }; // 쓰지 않고 현황판에 알림

interface StudentLike {
  id: number;
  name: string;
  leftOn: string | null;
}

const SIDE_SUFFIX_RE = /\s*\((초|중)\)$/;
const GRADE_SUFFIX_RE = /\((초|중|고)([1-6])\)$/;
const TEXT_DATE_RE = /^(\d{4})(\s*[./-]\s*)(\d{1,2})(\s*[./-]\s*)(\d{1,2})(?!\d)/; // 2026/12/14 월요일
const WEEKDAY_RE = /[일월화수목금토](?=요일|\)|\s|$)/;
const APP_TIME_RE = /^0\d:\d{2}$/; // 앱이 쓰는 1~9시 모양(09:30). 24시간 시각 그대로 읽습니다(2026-12-19 결함 2)
const WEEKDAYS = '일월화수목금토';
const DAY_MS = 86_400_000;

// 목적: 칸 값을 제목으로 비교할 글자로 바꿉니다.
// 이유: 원장이 제목에 줄바꿈이나 공백을 넣어도(등하원\n시간, 등원 시간) 같은 제목으로 알아봐야 합니다(결정 13).
// 방법: 글자 칸이면 모든 공백을 뺀 글자, 아니면 null입니다.
function titleText(value: CellValue): string | null {
  return value.kind === 'text' ? value.text.replace(/\s+/g, '') : null;
}

// 목적: 제목 글자가 어느 고정 제목인지 알려 줍니다.
// 이유: 이름, 학년, 학교, 시각 칸을 위치와 상관없이 제목으로 찾습니다(결정 13, 2026-12-17 결정 2).
// 방법: 정해 둔 이름 목록과 같으면 그 종류, '시간'이 들면 시각, 그 밖은 null입니다.
function titleKind(text: string | null): 'name' | 'grade' | 'school' | 'time' | null {
  if (!text) return null;
  if (REGISTER_NAME_TITLES.includes(text)) return 'name';
  if (REGISTER_GRADE_TITLES.includes(text)) return 'grade';
  if (REGISTER_SCHOOL_TITLES.includes(text)) return 'school';
  return text.includes(REGISTER_TIME_WORD) ? 'time' : null;
}

// 목적: 날짜(YYYY-MM-DD)를 엑셀 날짜 값으로 바꿉니다.
// 이유: 새 블록의 날짜 제목은 원장의 칸처럼 날짜 값(숫자)으로 써야 날짜 서식이 그대로 보입니다.
// 방법: UTC 기준 1970-01-01부터의 날수에 EXCEL_EPOCH_OFFSET_DAYS를 더합니다.
export function excelSerial(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / DAY_MS + EXCEL_EPOCH_OFFSET_DAYS;
}

// 목적: 엑셀 날짜 값을 해, 달, 날로 바꿉니다.
// 이유: 날짜 제목을 읽고, 엑셀이 날짜로 바꿔 놓은 시각 칸을 되짚어야 합니다.
// 방법: excelSerial의 반대로 계산하고 UTC getter로 읽습니다.
function serialParts(serial: number): { y: number; m: number; d: number } {
  const day = new Date((serial - EXCEL_EPOCH_OFFSET_DAYS) * DAY_MS);
  return { y: day.getUTCFullYear(), m: day.getUTCMonth() + 1, d: day.getUTCDate() };
}

// 목적: 칸 값이 날짜 제목이면 그 날짜(YYYY-MM-DD)를 돌려줍니다.
// 이유: 블록은 33줄 간격이 아니라 날짜 제목 줄로 찾습니다(결정 12). 실제 명부의 날짜 제목은 날짜 값이 아니라 '2026/12/14 월요일' 같은 글자였습니다(2026-12-17).
// 방법: 정수 날짜 값이면 엑셀 날짜로, 글자면 맨 앞의 YYYY/MM/DD(구분은 / . -)로 읽습니다. 없는 날짜(2월 30일)이거나 해가 REGISTER_YEAR_MIN~MAX 밖이면 null입니다.
function titleDate(value: CellValue): string | null {
  let y: number;
  let m: number;
  let d: number;
  if (value.kind === 'number' && Number.isInteger(value.value)) {
    ({ y, m, d } = serialParts(value.value));
  } else if (value.kind === 'text') {
    const found = TEXT_DATE_RE.exec(value.text.trim());
    if (!found) return null;
    [y, m, d] = [Number(found[1]), Number(found[3]), Number(found[5])];
    const real = new Date(Date.UTC(y, m - 1, d));
    if (real.getUTCMonth() !== m - 1 || real.getUTCDate() !== d) return null;
  } else {
    return null;
  }
  if (y < REGISTER_YEAR_MIN || y > REGISTER_YEAR_MAX) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// 목적: 새 블록의 날짜 제목에 쓸 값을 본뜬 블록의 날짜 제목과 같은 모양으로 만듭니다.
// 이유: 날짜 값 명부에는 날짜 값을, 글자 날짜 명부('2026/12/14 월요일')에는 같은 모양의 글자를 써야 원장의 블록과 똑같이 보입니다.
// 방법: 본뜬 값이 글자가 아니면 excelSerial입니다. 글자면 맨 앞의 날짜를 같은 구분 문자와 자릿수로 바꾸고, 뒤에서 처음 나오는 요일 글자(월, 월요일, (월))를 그날 요일로 바꿉니다.
function dateTitleValue(template: CellValue, date: string): string | number {
  if (template.kind !== 'text') return excelSerial(date);
  const text = template.text.trim();
  const found = TEXT_DATE_RE.exec(text);
  if (!found) return excelSerial(date);
  const [y, m, d] = date.split('-');
  const like = (value: string, shape: string) => (shape.length === 2 ? value : String(Number(value)));
  const day = WEEKDAYS[new Date(Date.UTC(Number(y), Number(m) - 1, Number(d))).getUTCDay()];
  return `${y}${found[2]}${like(m, found[3])}${found[4]}${like(d, found[5])}${text.slice(found[0].length).replace(WEEKDAY_RE, day)}`;
}

// 목적: 학년 표시(G3, M1, H2, 초3, 중1, 고2)를 학년 순서 번호로 바꿉니다.
// 이유: 부를 가리고(결정 6), 학생을 학년 순서 자리에 넣고(결정 8), 이름의 학년 표시를 확인합니다.
// 방법: 초등은 1~6, 중등은 7~9, 고등은 10~12입니다. 읽을 수 없으면 null입니다.
export function gradeRank(grade: string): number | null {
  const m = /^(G|초|M|중|H|고)\s*([1-6])$/i.exec(grade.trim());
  if (!m) return null;
  const level = m[1].toUpperCase();
  const n = Number(m[2]);
  if (level === 'G' || level === '초') return n;
  if (n > 3) return null;
  return (level === 'M' || level === '중' ? 6 : 9) + n;
}

// 목적: 현황판에서 고른 학년(초3, 중1, 고2)을 명부가 쓰는 표기(G3, M1, H2 또는 초3, 중1, 고2)로 바꿉니다.
// 이유: 학생 줄을 넣을 때 그 부의 다른 줄과 같은 표기로 적어야 원장이 보기에 어색하지 않습니다. 학원 명부는 G1, M2 꼴을 씁니다(§4).
// 방법: 그 부의 학년 칸 값 중 G·M·H로 시작하는 것이 초·중·고로 시작하는 것보다 적지 않으면 영문 표기, 아니면 한글 표기입니다. 읽을 수 없는 학년은 그대로 돌려줍니다.
export function gradeInStyle(grade: string, sample: string[]): string {
  const rank = gradeRank(grade);
  if (rank === null) return grade;
  const letters = sample.filter((g) => /^[GMH]\s*\d/i.test(g.trim())).length;
  const korean = sample.filter((g) => /^[초중고]\s*\d/.test(g.trim())).length;
  const [elementary, middle, high] = letters >= korean ? ['G', 'M', 'H'] : ['초', '중', '고'];
  if (rank <= 6) return `${elementary}${rank}`;
  return rank <= 9 ? `${middle}${rank - 6}` : `${high}${rank - 9}`;
}

// 목적: 이름에서 부 표시((초), (중))를 떼어 짝짓기에 쓸 글자와 부를 구합니다.
// 이유: 이름으로 짝짓되 끝의 (초)/(중)은 떼고 비교하고, 그 표시로 부를 고릅니다(결정 6). 현황판에서 학생을 더하거나 이름을 이을 때도 같은 이름이 있는지 이것으로 봅니다(lib/teacher.ts).
// 방법: 앞뒤 공백을 지우고 끝의 (초)나 (중)을 뗍니다. 학년 표시((초3))는 이름의 일부로 둡니다.
export function nameKey(name: string): { key: string; kind: SideKind | null } {
  const trimmed = name.trim();
  const m = SIDE_SUFFIX_RE.exec(trimmed);
  return m ? { key: trimmed.slice(0, m.index), kind: m[1] as SideKind } : { key: trimmed, kind: null };
}

// 목적: 블록 하나의 칸 제목 줄과 학생 줄에서 부별 열(학년, 이름, 학교, 시각, 부의 범위)을 찾습니다.
// 이유: 실제 명부에는 학년 칸 제목이 없거나('중등부'), 중고등부 이름 칸에 제목이 없고, 제목 없는 열에도 값이 있었습니다(2026-12-17). 제목만으로 찾던 4단계 규칙은 이 명부를 알아보지 못했습니다(결정 13을 "제목이나 값으로 찾는다"로 넓힘).
// 방법: 학년 칸은 제목이 REGISTER_GRADE_TITLES이거나, 제목이 없고 학생 줄 값의 REGISTER_GRADE_SHARE 이상이 학년 꼴(G1, M2)인 열입니다. 부는 학년 칸마다 하나이고(둘까지), 첫 부는 1열부터, 그다음 부는 자기 학년 칸부터 다음 부의 학년 칸 앞까지입니다. 그 범위 안의 이름, 시각, 학교 제목으로 칸을 정하고, 이름 제목이 없으면 학년 칸 바로 오른쪽의 제목 없는 열을 이름 칸으로 봅니다. 부의 첫 열과 끝 열은 범위 안에서 제목이나 값이 있는 열입니다. 정할 수 없으면 이유 글자를 돌려줍니다.
function findSides(block: Block, byRow: Map<number, CellInfo[]>): Side[] | string {
  const header = new Map<number, string>();
  for (const cell of byRow.get(block.headerRow) ?? []) {
    const text = titleText(cell.value);
    if (text) header.set(cell.col, text);
  }
  const used = new Set<number>(header.keys());
  const values = new Map<number, CellValue[]>();
  for (let row = block.headerRow + 1; row <= block.lastRow; row++) {
    for (const cell of byRow.get(row) ?? []) {
      if (cell.value.kind === 'empty') continue;
      used.add(cell.col);
      values.set(cell.col, [...(values.get(cell.col) ?? []), cell.value]);
    }
  }
  const kindOf = (col: number) => titleKind(header.get(col) ?? null);
  const gradeLike = (col: number) => {
    const list = values.get(col) ?? [];
    const hits = list.filter((v) => v.kind === 'text' && gradeRank(v.text) !== null).length;
    return hits > 0 && hits >= REGISTER_GRADE_SHARE * list.length;
  };
  const gradeCols = [...used].filter((col) => kindOf(col) === 'grade' || (!header.has(col) && gradeLike(col))).sort((a, b) => a - b);
  if (gradeCols.length === 0) return `${block.headerRow}행 블록에서 학년 칸을 찾을 수 없습니다.`;
  if (gradeCols.length > 2) return `${block.headerRow}행 블록에 학년 칸이 셋 이상 있습니다.`;
  const sides: Side[] = [];
  for (const [i, gradeCol] of gradeCols.entries()) {
    const from = i === 0 ? 1 : gradeCol;
    const to = i + 1 < gradeCols.length ? gradeCols[i + 1] - 1 : Infinity;
    const cols = [...used].filter((col) => col >= from && col <= to);
    const of = (kind: string) => cols.filter((col) => kindOf(col) === kind);
    const [names, schools, times] = [of('name'), of('school'), of('time')];
    const here = `${block.headerRow}행 ${cellRef(gradeCol, block.headerRow)} 학년 칸의 부`;
    if (names.length > 1 || times.length !== 1 || schools.length > 1) return `${here}에서 이름, 시각, 학교 칸을 하나로 정할 수 없습니다.`;
    const nameCol = names[0] ?? gradeCol + 1;
    if (names.length === 0 && header.has(nameCol)) return `${here}에서 이름 칸을 찾을 수 없습니다.`;
    const span = [...cols, gradeCol, nameCol];
    sides.push({
      kind: '초',
      nameCol,
      gradeCol,
      schoolCol: schools[0] ?? null,
      timeCol: times[0],
      firstCol: Math.min(...span),
      lastCol: Math.max(...span),
    });
  }
  return sides;
}

// 목적: 시트 하나에서 날짜 블록과 부별 열을 찾습니다.
// 이유: 양식이 바뀌어도 날짜 제목 줄, 칸 제목 줄, 부, 고정 제목을 위치와 상관없이 찾아야 합니다(결정 12, 13, 2026-12-17 "실제 명부").
// 방법: 시각 제목과 함께 이름, 학년, 학교 제목 중 하나가 든 줄을 칸 제목 줄로 보고, 바로 윗줄의 첫 날짜(날짜 값이나 날짜 글자)를 날짜 제목으로 봅니다. 블록은 다음 블록 제목 줄 위까지이고, 부별 열은 findSides가 찾습니다. 초등 학년(G, 초)과 중고등 학년(M, H, 중, 고)의 수를 견줘 초등 학년이 더 많은 쪽을 초등부로 봅니다(같으면 왼쪽, 부가 하나면 중고등 학년이 더 많을 때만 중고등부). 칸 제목 줄이 없으면 빈 목록, 양식이 틀리면 이유 글자를 돌려줍니다.
function scanSheet(book: Workbook, sheet: Sheet): Block[] | string {
  const byRow = new Map<number, CellInfo[]>();
  for (const cell of listCells(book, sheet)) {
    const list = byRow.get(cell.row) ?? [];
    list.push(cell);
    byRow.set(cell.row, list);
  }
  const headerRows = [...byRow.keys()].filter((row) => {
    const kinds = new Set(byRow.get(row)?.map((c) => titleKind(titleText(c.value))));
    return kinds.has('time') && (kinds.has('name') || kinds.has('grade') || kinds.has('school'));
  }).sort((a, b) => a - b);
  const lastSheetRow = sheet.rows.at(-1)?.r ?? 0;
  const blocks: Block[] = [];
  for (const headerRow of headerRows) {
    const titleRow = headerRow - 1;
    const dateCell = (byRow.get(titleRow) ?? []).find((c) => titleDate(c.value) !== null);
    if (!dateCell) return `${headerRow}행 칸 제목 위에 날짜 제목이 없습니다.`;
    blocks.push({ date: titleDate(dateCell.value) as string, titleRow, dateCol: dateCell.col, headerRow, lastRow: 0, sides: [] });
  }
  blocks.forEach((block, i) => {
    block.lastRow = i + 1 < blocks.length ? blocks[i + 1].titleRow - 1 : Math.max(lastSheetRow, block.headerRow);
  });
  for (const block of blocks) {
    if (block.lastRow < block.headerRow) return `${block.titleRow}행 블록이 다음 블록과 겹칩니다.`;
    const sides = findSides(block, byRow);
    if (typeof sides === 'string') return sides;
    block.sides = sides;
    const scores = block.sides.map((side) => {
      let score = 0;
      for (let row = block.headerRow + 1; row <= block.lastRow; row++) {
        const value = readCell(book, sheet, cellRef(side.gradeCol, row)).value;
        const rank = value.kind === 'text' ? gradeRank(value.text) : null;
        if (rank !== null) score += rank <= 6 ? 1 : -1;
      }
      return score;
    });
    if (block.sides.length === 1) block.sides[0].kind = scores[0] >= 0 ? '초' : '중';
    else block.sides[scores[1] > scores[0] ? 0 : 1].kind = '중';
  }
  const dates = blocks.map((b) => b.date);
  const twice = dates.find((d, i) => dates.indexOf(d) !== i);
  if (twice) return `${twice} 날짜 블록이 둘 있습니다.`;
  return blocks;
}

// 목적: 통합 문서에서 날짜 일지 시트와 그 양식을 찾고, 앱이 쓸 수 있는 명부인지 판단합니다.
// 이유: 알아보지 못한 양식이나 엔진이 다루지 못하는 것이 든 시트에는 쓰지 않고 이유를 알려야 합니다(결정 13).
// 방법: 시트를 차례로 열어 칸 제목 줄이 있는 첫 시트를 일지로 봅니다. 그 시트의 양식이 틀리면 'layout', unknownParts가 무엇이든 찾으면 'unknown'과 그 목록을 돌려줍니다.
export async function findLayout(book: Workbook): Promise<LayoutResult> {
  for (const { name } of book.sheets) {
    const sheet = await openSheet(book, name);
    const scanned = scanSheet(book, sheet);
    if (typeof scanned === 'string') return { ok: false, problem: 'layout', message: `'${name}' 시트: ${scanned}`, parts: [] };
    if (!scanned.length) continue;
    const parts = await unknownParts(book, sheet);
    if (parts.length) {
      return { ok: false, problem: 'unknown', message: `'${name}' 시트에 앱이 다루지 못하는 내용이 있습니다(${parts.join(', ')}).`, parts };
    }
    return { ok: true, layout: { sheet, blocks: scanned } };
  }
  return { ok: false, problem: 'layout', message: '명부에서 날짜 일지(이름, 학년, 시간 제목 줄)를 찾을 수 없습니다.', parts: [] };
}

// 목적: 고친 시트의 양식을 다시 읽습니다.
// 이유: 블록을 넣거나 늘리면 그 아래 블록의 줄 번호가 바뀝니다.
// 방법: scanSheet를 다시 부르고, 틀리면(앱이 고친 뒤라 생기면 안 됨) invalid를 던집니다.
function rescan(book: Workbook, layout: RegisterLayout): RegisterLayout {
  const scanned = scanSheet(book, layout.sheet);
  if (typeof scanned === 'string') throw invalid(`명부 양식을 다시 읽을 수 없습니다: ${scanned}`);
  return { sheet: layout.sheet, blocks: scanned };
}

// 목적: 날짜의 블록을 찾습니다.
// 이유: 밀린 칸은 그 날짜 블록에 씁니다.
// 방법: 날짜가 같은 블록, 없으면 undefined입니다.
export function blockOf(layout: RegisterLayout, date: string): Block | undefined {
  return layout.blocks.find((b) => b.date === date);
}

// 목적: 블록 한 부의 학생 줄을 읽습니다.
// 이유: 짝짓기, 새 학생 찾기, 학년 순서 자리가 모두 이 목록을 씁니다.
// 방법: 칸 제목 줄 아래부터 블록 끝까지 이름 칸이 글자인 줄을 위에서부터 모읍니다. 이름과 학년은 앞뒤 공백을 지웁니다. 학년이 비어 있고 이름 칸이 REGISTER_LABEL_RE 꼴(화/목반)인 줄은 분반 표시라 뺍니다(실제 명부, 2026-12-17).
export function sideRows(book: Workbook, sheet: Sheet, block: Block, side: Side): RegisterRow[] {
  const rows: RegisterRow[] = [];
  for (let row = block.headerRow + 1; row <= block.lastRow; row++) {
    const name = readCell(book, sheet, cellRef(side.nameCol, row)).value;
    if (name.kind !== 'text' || !name.text.trim()) continue;
    const value = readCell(book, sheet, cellRef(side.gradeCol, row)).value;
    const grade = value.kind === 'text' ? value.text.trim() : '';
    if (!grade && REGISTER_LABEL_RE.test(name.text.trim())) continue;
    rows.push({ side: side.kind, row, name: name.text.trim(), grade });
  }
  return rows;
}

// 목적: 블록 한 부에서 이름 칸에 글자가 있는 마지막 줄을 찾습니다(분반 표시 줄 포함).
// 이유: 학생을 넣을 때 아래로 밀 범위와 블록을 늘릴지는 학생 줄만이 아니라 분반 표시 줄까지 보고 정해야 합니다.
// 방법: 블록 끝에서 위로 올라가며 이름 칸이 비지 않은 첫 줄입니다. 없으면 칸 제목 줄입니다.
function lastNameRow(book: Workbook, sheet: Sheet, block: Block, side: Side): number {
  for (let row = block.lastRow; row > block.headerRow; row--) {
    const name = readCell(book, sheet, cellRef(side.nameCol, row)).value;
    if (name.kind === 'text' && name.text.trim()) return row;
  }
  return block.headerRow;
}

// 목적: 블록 하나에서 명부 줄과 앱 학생을 이름으로 짝짓습니다.
// 이유: 시각을 쓸 줄과, 명부에만 있는 줄, 명부에 없는 학생을 알아야 합니다(결정 6, 7).
// 방법: 이름 끝의 (초)/(중)을 떼고 비교하고, 앱 이름에 그 표시가 있으면 그 부의 줄만 봅니다. 같은 부에 같은 이름이 둘이면 'duplicate', 이름의 학년 표시((초3))가 학년 칸과 다르면 'grade'로 두고 그 줄은 짝짓지 않습니다. 앱 학생 둘이 한 줄에 맞거나, 한 학생이 두 부의 줄에 맞으면 'duplicate'이고, 그 줄은 새 학생(extra)으로 세지 않습니다. 퇴원생도 짝짓지만 missing에는 재원생만 넣습니다.
export function matchBlock(book: Workbook, sheet: Sheet, block: Block, students: StudentLike[]): BlockMatch {
  const entries = block.sides.flatMap((side) => sideRows(book, sheet, block, side));
  const problems: MatchProblem[] = [];
  const blocked = new Set<RegisterRow>();
  for (const entry of entries) {
    const { key } = nameKey(entry.name);
    if (entries.some((e) => e !== entry && e.side === entry.side && nameKey(e.name).key === key)) {
      blocked.add(entry);
      problems.push({ reason: 'duplicate', row: entry.row, id: null });
      continue;
    }
    const suffix = GRADE_SUFFIX_RE.exec(entry.name);
    if (suffix && gradeRank(`${suffix[1]}${suffix[2]}`) !== gradeRank(entry.grade)) {
      blocked.add(entry);
      problems.push({ reason: 'grade', row: entry.row, id: null });
    }
  }
  const rows = new Map<number, RegisterRow>();
  const claimed = new Map<RegisterRow, number>();
  const ambiguous = new Set<RegisterRow>(); // 어느 줄인지 정할 수 없는 학생의 후보 줄. 새 학생으로 알리지 않습니다
  const missing: number[] = [];
  for (const student of students) {
    const { key, kind } = nameKey(student.name);
    const candidates = entries.filter((e) => nameKey(e.name).key === key && (kind === null || e.side === kind));
    if (candidates.some((e) => blocked.has(e))) continue;
    if (candidates.length === 0) {
      if (student.leftOn === null) missing.push(student.id);
      continue;
    }
    if (candidates.length > 1) {
      candidates.forEach((e) => ambiguous.add(e));
      problems.push({ reason: 'duplicate', row: null, id: student.id });
      continue;
    }
    const entry = candidates[0];
    const other = claimed.get(entry);
    if (other !== undefined) {
      rows.delete(other);
      ambiguous.add(entry);
      problems.push({ reason: 'duplicate', row: entry.row, id: other }, { reason: 'duplicate', row: entry.row, id: student.id });
      continue;
    }
    claimed.set(entry, student.id);
    rows.set(student.id, entry);
  }
  const extra = entries.filter((e) => !blocked.has(e) && !claimed.has(e) && !ambiguous.has(e));
  return { rows, missing, extra, problems };
}

// 목적: 가장 최근 블록을 기준으로 명부에만 있는 학생, 이름 잇기 후보, 명부에 줄이 없는 재원생을 찾습니다.
// 이유: 명단은 명부가 이기므로 원장이 더하거나 이름을 고친 학생을 현황판에서 확인받아 들여야 합니다(결정 3, 7). 명부에 줄이 없는 재원생은 부와 학년을 골라 넣습니다(결정 8, 설계 라).
// 방법: 날짜가 가장 늦은 블록을 짝짓습니다. 짝이 없는 명부 줄마다, 그 블록에 줄이 없는 재원생 중 더 앞선 블록(늦은 날짜부터)에서 마지막으로 본 부와 학년이 같은 학생을 이름 잇기 후보로 붙입니다.
export function rosterCheck(book: Workbook, layout: RegisterLayout, students: StudentLike[]): RosterCheck {
  const ordered = [...layout.blocks].sort((a, b) => (a.date < b.date ? 1 : -1));
  const latest = ordered[0];
  if (!latest) return { newStudents: [], unplaced: [], problems: [] };
  const match = matchBlock(book, layout.sheet, latest, students);
  const lastSeen = new Map<number, RegisterRow>();
  const lookFor = students.filter((s) => match.missing.includes(s.id));
  for (const block of ordered.slice(1)) {
    if (lastSeen.size === lookFor.length) break;
    const older = matchBlock(book, layout.sheet, block, lookFor.filter((s) => !lastSeen.has(s.id)));
    for (const [id, row] of older.rows) lastSeen.set(id, row);
  }
  const sameGrade = (a: string, b: string) => (gradeRank(a) ?? a) === (gradeRank(b) ?? b);
  const newStudents = match.extra.map((entry) => ({
    side: entry.side,
    grade: entry.grade,
    name: entry.name,
    row: entry.row,
    links: match.missing.filter((id) => {
      const seen = lastSeen.get(id);
      return seen !== undefined && seen.side === entry.side && sameGrade(seen.grade, entry.grade);
    }),
  }));
  return { newStudents, unplaced: match.missing, problems: match.problems };
}

// 목적: 날짜 블록이 없으면 가장 최근 블록을 본떠 날짜 순서 자리에 만듭니다.
// 이유: 그날 처음 쓸 때 블록을 만들고, 그날 블록은 맨 위에, 지난 날짜 블록은 날짜 순서 자리에 둡니다(결정 11, 설계 "다음 단계에서 정할 세부").
// 방법: 위에서부터 날짜가 더 이른 첫 블록의 제목 줄에(없으면 마지막 블록 아래에) 가장 최근 블록의 줄 수만큼 줄을 넣고 그 블록을 값까지 본뜹니다. 날짜 제목은 본뜬 제목과 같은 모양으로 바꾸고(dateTitleValue), 시각 제목이 '등원시간'이면 '등하원\n시간'으로 바꿉니다(결정 10). 학생 줄은 시각 칸만 비우고 텍스트 서식을 붙이며, 다른 칸은 빈칸까지 본뜬 값 그대로 둡니다(2026-12-17 "실제 명부" 1, 개발자). 이미 있으면 그대로 둡니다. 바뀐 양식을 돌려줍니다.
export function ensureBlock(book: Workbook, layout: RegisterLayout, date: string): RegisterLayout {
  if (blockOf(layout, date)) return layout;
  const template = [...layout.blocks].sort((a, b) => (a.date < b.date ? 1 : -1))[0];
  if (!template) throw invalid('명부에 본뜰 날짜 블록이 없습니다.');
  const sheet = layout.sheet;
  const length = template.lastRow - template.titleRow + 1;
  const older = layout.blocks.find((b) => b.date < date);
  const at = older ? older.titleRow : (layout.blocks.at(-1) as Block).lastRow + 1;
  insertRows(book, sheet, at, length);
  copyRows(sheet, template.titleRow >= at ? template.titleRow + length : template.titleRow, length, at);
  const shift = at - template.titleRow;
  const headerRow = template.headerRow + shift;
  const dateRef = cellRef(template.dateCol, at);
  setCell(book, sheet, dateRef, dateTitleValue(readCell(book, sheet, dateRef).value, date));
  for (const side of template.sides) {
    const title = readCell(book, sheet, cellRef(side.timeCol, headerRow));
    if (REGISTER_ARRIVAL_TITLES.includes(titleText(title.value) ?? '')) {
      setCell(book, sheet, title.ref, REGISTER_TIME_TITLE, textStyle(book, title.style));
    }
  }
  const timeCols = new Set(template.sides.map((s) => s.timeCol));
  const last = at + length - 1;
  for (const cell of listCells(book, sheet)) {
    if (cell.row <= headerRow || cell.row > last || !timeCols.has(cell.col)) continue;
    setCell(book, sheet, cell.ref, null, textStyle(book, cell.style));
  }
  return rescan(book, layout);
}

// 목적: 학년 순서 번호를 학교급(초 0, 중 1, 고 2)으로 바꿉니다.
// 이유: 굵은 선은 학년이 아니라 초·중·고가 바뀌는 곳에만 둡니다(2026-12-23 요청 3, 개발자).
// 방법: gradeRank의 1~6은 초, 7~9는 중, 10~12는 고입니다.
function schoolLevel(rank: number): number {
  return rank <= 6 ? 0 : rank <= 9 ? 1 : 2;
}

// 목적: 선 원문이 원장이 그은 굵은 선인지 봅니다.
// 이유: 학교급 경계에 쓸 굵은 선과 학교급 안에 쓸 선을 원장 명부의 선에서 가려 가져옵니다.
// 방법: style 속성이 REGISTER_HEAVY_BORDERS(medium, thick) 중 하나면 굵은 선입니다.
function isHeavy(edgeXml: string): boolean {
  const style = /^<[\w:]+\b[^>]*?\bstyle="([^"]*)"/.exec(edgeXml)?.[1];
  return style !== undefined && REGISTER_HEAVY_BORDERS.includes(style);
}

// 목적: 학생을 넣은 부에서 학생 줄 사이의 굵은 선을 초·중·고 경계에만 둡니다.
// 이유: placeStudent는 값만 밀고 서식은 제자리에 두므로, 굵은 선이 학교급 안이나 넣은 줄 옆에 남았습니다(2026-12-23 요청 3, 가짜 명부로 재현). 원장은 넣은 줄 위아래에 굵은 선이 생기지 않고 학교급 경계에만 굵은 선이 있기를 바랐고, 개발자는 앱이 그 부의 선을 다시 맞추는 안을 골랐습니다.
// 방법: 그 부의 열(firstCol~lastCol)에서 칸이 있는 것만 고칩니다. 쓸 선은 열마다 그 부 학생 줄(넣은 줄 placed 빼고)의 아래 선에서 가져옵니다. 굵은 선(medium, thick)은 처음 본 굵은 선, 학교급 안의 선은 처음 본 굵지 않은 선이고, 그 열에 없으면 다른 열의 것, 그래도 없으면 REGISTER_THICK_BORDER, REGISTER_THIN_BORDER입니다. 순서는 넷입니다. (1) 예전 끝 줄(oldEnd)의 아래 선은 학교급 안의 선으로 두고, (2) 새 끝 줄에는 예전 끝 줄의 아래 선(endBottoms)을 옮깁니다. (3) 바로 붙은 두 학생 줄의 학년을 모두 읽을 수 있으면 위 줄의 아래 선을, 학교급이 다르면 굵은 선, 같으면 학교급 안의 선으로 둡니다. 같을 때 아래 줄의 위 선이 굵으면 그것도 학교급 안의 선으로 바꿉니다. (4) 분반 표시 줄이나 읽을 수 없는 학년의 줄이 내려갔으면 그 줄 위아래의 선을 carried대로 그 줄과 함께 옮깁니다(2026-12-23 검토 결함 1). 내려가지 않은 그런 줄 옆의 선은 (1)이 아니면 그대로입니다. 칸 제목 줄과 첫 학생 줄 사이, 다른 부의 칸은 건드리지 않습니다.
function alignLevelLines(book: Workbook, sheet: Sheet, block: Block, side: Side, placed: number, oldEnd: number, endBottoms: Map<number, string>, carried: { row: number; col: number; edge: BorderEdge; xml: string }[]): void {
  const newEnd = lastNameRow(book, sheet, block, side);
  const byRow = new Map<number, CellInfo[]>();
  for (const cell of listCells(book, sheet)) {
    if (cell.row <= block.headerRow || cell.row > newEnd || cell.col < side.firstCol || cell.col > side.lastCol) continue;
    byRow.set(cell.row, [...(byRow.get(cell.row) ?? []), cell]);
  }
  const rows = sideRows(book, sheet, block, side);
  const thick = new Map<number, string>();
  const inner = new Map<number, string>();
  for (const row of rows) {
    if (row.row === placed) continue; // 부 끝에 넣은 줄은 서식 없는 칸이라 견본이 되지 못합니다
    for (const cell of byRow.get(row.row) ?? []) {
      const bottom = borderEdge(book, cell.style, 'bottom');
      const into = isHeavy(bottom) ? thick : inner;
      if (!into.has(cell.col)) into.set(cell.col, bottom);
    }
  }
  const pick = (found: Map<number, string>, col: number, fallback: string) => found.get(col) ?? found.values().next().value ?? fallback;
  const styleOf = new Map<string, number>(); // 칸마다 고친 서식 번호. 같은 칸을 두 번 고칠 수 있습니다
  const setEdge = (cell: CellInfo, edge: BorderEdge, edgeXml: string) => {
    const style = withBorderEdge(book, styleOf.get(cell.ref) ?? cell.style, edge, edgeXml);
    styleOf.set(cell.ref, style);
  };
  if (oldEnd !== newEnd) {
    for (const cell of byRow.get(oldEnd) ?? []) setEdge(cell, 'bottom', pick(inner, cell.col, REGISTER_THIN_BORDER));
  }
  for (const cell of byRow.get(newEnd) ?? []) {
    const bottom = endBottoms.get(cell.col);
    if (bottom !== undefined) setEdge(cell, 'bottom', bottom);
  }
  for (let i = 0; i + 1 < rows.length; i++) {
    const [upper, lower] = [rows[i], rows[i + 1]];
    const [a, b] = [gradeRank(upper.grade), gradeRank(lower.grade)];
    if (lower.row !== upper.row + 1 || a === null || b === null) continue;
    const boundary = schoolLevel(a) !== schoolLevel(b);
    for (const cell of byRow.get(upper.row) ?? []) {
      setEdge(cell, 'bottom', boundary ? pick(thick, cell.col, REGISTER_THICK_BORDER) : pick(inner, cell.col, REGISTER_THIN_BORDER));
    }
    if (boundary) continue;
    for (const cell of byRow.get(lower.row) ?? []) {
      if (isHeavy(borderEdge(book, styleOf.get(cell.ref) ?? cell.style, 'top'))) setEdge(cell, 'top', pick(inner, cell.col, REGISTER_THIN_BORDER));
    }
  }
  for (const { row, col, edge, xml } of carried) {
    const cell = byRow.get(row)?.find((c) => c.col === col);
    if (cell) setEdge(cell, edge, xml);
  }
  for (const [ref, style] of styleOf) setCellStyle(book, sheet, ref, style);
}

// 목적: 앱 학생을 명부 블록 한 부의 학년 순서 자리에 적습니다.
// 이유: 현황판에서 추가한 학생과 명부에 줄이 없는 재원생은 고른 부와 학년으로 명부에 들어가야 합니다(결정 8, 설계 라). 학생이 블록 줄보다 많아지면 블록을 길게 만듭니다(결정 12). 값만 밀면 굵은 선이 학교급 안에 남아, 넣은 뒤 그 부의 선을 초·중·고 경계에 다시 맞춥니다(2026-12-23 요청 3).
// 방법: 그 부에서 학년이 같거나 낮은 마지막 학생 바로 아래에(그런 학생이 없으면 첫 학생 자리에) 넣으므로, 분반 표시 줄(화/목반)이 있으면 그 앞에 들어갑니다. 그 부의 칸 값만(제목 없는 열 포함) 한 줄씩 밀어 같은 줄의 다른 부는 그대로 둡니다. 이름 칸이 찬 마지막 줄(분반 표시 포함) 아래에 빈 줄이 없으면 블록 끝에 줄을 하나 넣고 그 줄을 본떠 값을 비웁니다. 이름은 부 표시((초)/(중))를 떼고 쓰고, 학교 칸은 비우고, 시각 칸은 텍스트 서식입니다. 밀기 전에 끝 줄의 아래 선과, 내려갈 분반 표시 줄 같은 학년 순서 없는 줄의 위아래 선(edgesAroundUnranked)을 읽어 두고, 다 넣은 뒤 alignLevelLines로 선을 맞춥니다. 이미 짝이 있으면 아무것도 하지 않습니다. 바뀐 양식을 돌려줍니다.
export function placeStudent(book: Workbook, layout: RegisterLayout, date: string, student: StudentLike, kind: SideKind, grade: string): RegisterLayout {
  const rank = gradeRank(grade);
  if (rank === null) throw invalid('학년을 G1~G6, M1~M3, H1~H3처럼 골라 주세요.');
  let block = blockOf(layout, date);
  if (!block) throw invalid(`명부에 ${date} 블록이 없습니다.`);
  if (matchBlock(book, layout.sheet, block, [student]).rows.has(student.id)) return layout;
  const sheet = layout.sheet;
  let side = block.sides.find((s) => s.kind === kind);
  if (!side) throw invalid(`명부의 ${date} 블록에 ${kind === '초' ? '초등부' : '중고등부'} 칸이 없습니다.`);
  const lastFilled = lastNameRow(book, sheet, block, side);
  const endBottoms = new Map<number, string>(); // 끝 줄의 아래 선. 학생을 넣으면 새 끝 줄로 옮깁니다
  for (const cell of listCells(book, sheet)) {
    if (cell.row === lastFilled && cell.col >= side.firstCol && cell.col <= side.lastCol) endBottoms.set(cell.col, borderEdge(book, cell.style, 'bottom'));
  }
  if (lastFilled >= block.lastRow) {
    if (lastFilled === block.headerRow) throw invalid(`명부의 ${date} 블록에 학생 줄이 없어 본뜰 줄이 없습니다.`);
    const added = block.lastRow + 1;
    insertRows(book, sheet, added, 1);
    copyRows(sheet, lastFilled, 1, added);
    for (const cell of listCells(book, sheet)) {
      if (cell.row === added && cell.value.kind !== 'empty') setCell(book, sheet, cell.ref, null);
    }
    layout = rescan(book, layout);
    block = blockOf(layout, date) as Block;
    side = block.sides.find((s) => s.kind === kind) as Side;
  }
  for (let col = side.firstCol; col <= side.lastCol; col++) {
    if (readCell(book, sheet, cellRef(col, lastFilled + 1)).value.kind !== 'empty') {
      throw invalid(`명부 ${cellRef(col, lastFilled + 1)} 칸이 비어 있지 않아 학생을 넣을 수 없습니다.`);
    }
  }
  const rows = sideRows(book, sheet, block, side);
  const below = rows.filter((r) => (gradeRank(r.grade) ?? Infinity) <= rank).at(-1);
  const target = below ? below.row + 1 : rows[0]?.row ?? lastFilled + 1;
  const ranked = new Set(rows.filter((r) => gradeRank(r.grade) !== null).map((r) => r.row));
  const carried = edgesAroundUnranked(book, sheet, side, ranked, target, lastFilled);
  if (target <= lastFilled) shiftValuesDown(sheet, side.firstCol, side.lastCol, target, lastFilled);
  const ref = (col: number) => cellRef(col, target);
  setCell(book, sheet, ref(side.gradeCol), grade.trim());
  setCell(book, sheet, ref(side.nameCol), nameKey(student.name).key);
  if (side.schoolCol !== null) setCell(book, sheet, ref(side.schoolCol), null);
  setCell(book, sheet, ref(side.timeCol), null, textStyle(book, readCell(book, sheet, ref(side.timeCol)).style));
  if (lastFilled > block.headerRow) alignLevelLines(book, sheet, block, side, target, lastFilled, endBottoms, carried);
  return rescan(book, layout);
}

// 목적: 학생을 넣어 한 줄 내려갈 줄 중 학년 순서가 없는 줄(분반 표시 줄, 학년을 읽을 수 없는 줄)의 위아래 선을, 내려간 자리의 선으로 돌려줍니다.
// 이유: 값만 내려가고 서식은 제자리라, 분반 표시 줄 위에 그은 초·중 경계의 굵은 선이 학생 줄 사이에 남아 가는 선으로 바뀌었습니다(2026-12-23 검토 결함 1). 이런 줄의 위아래 선은 앱이 학년으로 정할 수 없으므로 그 줄과 함께 옮깁니다.
// 방법: target~lastFilled에서 이름 칸에 글자가 있고 ranked(학년 순서를 읽은 학생 줄)에 없는 줄 m마다, 그 부 열에서 칸이 있는 것만 m-1의 아래 선, m의 위 선, m의 아래 선, m+1의 위 선을 읽어 한 줄 아래(m, m+1, m+1, m+2)에 둘 선으로 돌려줍니다. 밀기 전에 불러야 합니다.
function edgesAroundUnranked(book: Workbook, sheet: Sheet, side: Side, ranked: Set<number>, target: number, lastFilled: number): { row: number; col: number; edge: BorderEdge; xml: string }[] {
  const cells = new Map<string, CellInfo>();
  for (const cell of listCells(book, sheet)) {
    if (cell.col >= side.firstCol && cell.col <= side.lastCol && cell.row >= target - 1 && cell.row <= lastFilled + 1) cells.set(cell.ref, cell);
  }
  const edges: { row: number; col: number; edge: BorderEdge; xml: string }[] = [];
  for (let row = target; row <= lastFilled; row++) {
    const name = readCell(book, sheet, cellRef(side.nameCol, row)).value;
    if (name.kind !== 'text' || !name.text.trim() || ranked.has(row)) continue;
    for (let col = side.firstCol; col <= side.lastCol; col++) {
      for (const [from, edge] of [[row - 1, 'bottom'], [row, 'top'], [row, 'bottom'], [row + 1, 'top']] as const) {
        const cell = cells.get(cellRef(col, from));
        if (cell) edges.push({ row: from + 1, col, edge, xml: borderEdge(book, cell.style, edge) });
      }
    }
  }
  return edges;
}

// 목적: 원장이 친 시와 분을 24시간 시각(HH:MM)으로 바꿉니다.
// 이유: 1~9시는 오후로 읽되, 그 오후가 아직 오지 않았으면 오전으로 읽습니다(결정 5). 기준은 PC 시계입니다. 앱이 쓴 24시간 시각은 이미 오전과 오후가 정해져 있어 이 규칙을 거치면 오전이 밤에 오후로 바뀝니다(2026-12-19 결함 2).
// 방법: asWritten이면 시를 그대로 둡니다. 아니면 1~REGISTER_AFTERNOON_LAST_HOUR시는 12시간을 더한 시각이 블록 날짜의 지금보다 늦으면(블록이 오늘이고 아직 안 왔거나, 앞날의 블록) 그대로, 아니면 오후로 둡니다. 그 밖의 시는 그대로입니다. 시나 분이 범위 밖이면 null입니다.
function clockTime(hour: number, minute: number, date: string, now: number, asWritten = false): string | null {
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  let h = hour;
  if (!asWritten && hour >= 1 && hour <= REGISTER_AFTERNOON_LAST_HOUR) {
    const today = localDate(now);
    const notYet = date > today || (date === today && (hour + 12) * 60 + minute > minutesOf(localTime(now)));
    if (!notYet) h = hour + 12;
  }
  return `${String(h).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

// 목적: 엑셀이 날짜로 바꿔 놓은 칸에서 원장이 친 시와 분을 되짚습니다.
// 이유: 일반 서식 칸에 친 3-00은 2000년 3월 1일, 3-15는 올해 3월 15일, 3-45는 1945년 3월 1일이 됩니다(2026-12-17 결정 2, 엑셀 16 COM).
// 방법: 달이 시입니다. 날이 1일이고 해가 엑셀의 두 자리 해 규칙(00~29는 2000년대, 30~99는 1900년대)에서 00 또는 32~59로 읽히면 그 두 자리가 분이고, 해가 2001년 이후면 날이 분입니다. 그 밖은 null입니다.
function typedFromDate(serial: number): { hour: number; minute: number } | null {
  const { y, m, d } = serialParts(serial);
  const yy = y % 100;
  const century = yy < EXCEL_TWO_DIGIT_YEAR_CUTOFF ? 2000 : 1900;
  if (d === 1 && y === century + yy && (yy === 0 || (yy >= 32 && yy <= 59))) return { hour: m, minute: yy };
  if (y > 2000) return { hour: m, minute: d };
  return null;
}

// 목적: 명부의 시각 칸을 시각 목록으로 읽습니다.
// 이유: 원장이 고친 칸이 이기므로 쓰기 전에 칸을 읽어 앱 기록과 비교해야 합니다(결정 4).
// 방법: 빈칸은 빈 목록입니다. 글자는 줄마다 H:MM이나 H-MM 하나를 읽고, 숫자는 0 이상 1 미만이면 엑셀 시각, 정수면 typedFromDate로 읽은 뒤 clockTime을 거칩니다. 다만 0을 채운 두 자리 시의 줄(09:30)은 앱이 쓰는 모양이라 24시간 시각 그대로 읽습니다(2026-12-19 결함 2, 개발자). 원장이 같은 모양으로 친 저녁 시각과는 구별할 수 없습니다. 시각이 시간 순서가 아니거나 MAX_VISITS_PER_DAY번 방문보다 많으면 읽을 수 없는 값입니다. canonical은 칸이 앱이 쓰는 모양(글자, 한 줄에 HH:MM 하나)과 같은지입니다.
export function readTimes(value: CellValue, date: string, now: number): TimeCell {
  let times: (string | null)[];
  if (value.kind === 'empty') return { ok: true, times: [], canonical: true };
  if (value.kind === 'text') {
    times = value.text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
      const m = /^(\d{1,2})\s*[:-]\s*(\d{2})$/.exec(line);
      return m ? clockTime(Number(m[1]), Number(m[2]), date, now, APP_TIME_RE.test(line)) : null;
    });
  } else if (value.kind === 'number' && value.value >= 0 && value.value < 1) {
    const minutes = Math.round(value.value * 1440);
    times = [minutes < 1440 ? clockTime(Math.floor(minutes / 60), minutes % 60, date, now) : null];
  } else if (value.kind === 'number' && Number.isInteger(value.value)) {
    const typed = typedFromDate(value.value);
    times = [typed ? clockTime(typed.hour, typed.minute, date, now) : null];
  } else {
    return { ok: false };
  }
  if (times.some((t) => t === null) || times.length > MAX_VISITS_PER_DAY * 2) return { ok: false };
  const list = times as string[];
  if (list.some((t, i) => i > 0 && minutesOf(t) < minutesOf(list[i - 1]))) return { ok: false };
  return { ok: true, times: list, canonical: value.kind === 'text' && value.text === list.join('\n') };
}

// 목적: 방문 목록을 시각 목록(등원, 하원, 등원, …)으로 폅니다.
// 이유: 명부 칸은 한 줄에 시각 하나씩 차례로 적습니다(결정 9).
// 방법: 방문마다 등원, 하원(있으면)을 차례로 붙입니다.
export function visitTimes(visits: Visit[]): string[] {
  return visits.flatMap((v) => (v.out === null ? [v.in] : [v.in, v.out]));
}

// 목적: 시각 목록을 방문 목록으로 묶습니다.
// 이유: 명부에서 가져온 시각을 data.json의 방문 모양으로 바꿔야 합니다.
// 방법: 두 개씩 등원과 하원으로 묶고, 개수가 홀수면 마지막 방문은 하원이 비어 있습니다.
export function timesToVisits(times: string[]): Visit[] {
  const visits: Visit[] = [];
  for (let i = 0; i < times.length; i += 2) visits.push({ in: times[i], out: times[i + 1] ?? null });
  return visits;
}

// 목적: 방문 목록을 시각 칸에 씁니다.
// 이유: 그날의 방문은 모두 칸 하나에 한 줄에 시각 하나씩, 24시간 HH:MM으로 씁니다(결정 9, 설계 다). 칸 전체를 바꿔 쓰므로 다시 써도 중복되지 않습니다.
// 방법: 시각을 줄바꿈으로 이어 쓰고, 방문이 없으면 값을 지웁니다. 칸 서식에는 텍스트 서식과 줄바꿈을 붙입니다(원장이 친 3-00이 날짜로 바뀌지 않게).
export function writeVisits(book: Workbook, sheet: Sheet, ref: string, visits: Visit[]): void {
  const times = visitTimes(visits);
  if (times.length > MAX_VISITS_PER_DAY * 2) throw invalid('하루 방문이 너무 많아 명부에 쓸 수 없습니다.');
  setCell(book, sheet, ref, times.length ? times.join('\n') : null, textStyle(book, readCell(book, sheet, ref).style));
}

// 목적: 학생의 시각 칸 주소를 구합니다.
// 이유: 짝지은 명부 줄의 그 부 시각 칸에 씁니다.
// 방법: 블록에서 줄의 부를 찾아 그 시각 열과 줄 번호로 주소를 만듭니다.
export function timeRef(block: Block, row: RegisterRow): string {
  const side = block.sides.find((s) => s.kind === row.side);
  if (!side) throw new Error('명부 줄의 부가 블록에 없습니다.');
  return cellRef(side.timeCol, row.row);
}

// 목적: 밀린 칸 하나를 기준값(B), 명부 칸(C), data.json 방문(D)으로 비교해 할 일을 정합니다.
// 이유: 시각 칸은 원장이 고친 값이 이기고, 교사가 기록 화면에서 고친 시각도 지켜야 합니다(결정 4, 설계 나, §9 "흐름" 5).
// 방법: C를 읽을 수 없으면 check(unreadable)입니다. C가 D와 같으면 keep(칸이 앱 모양이 아니면 D를 다시 씀)입니다. B가 있고 C가 B와 같거나, B를 모르고 C가 D의 앞부분이면 D를 씁니다. 그 밖은 원장이 고친 것입니다. B를 모르면(첨부한 날) C가 D보다 짧을 때 C를 D의 앞 시각을 고친 것으로 보고 C 뒤에 D의 나머지 시각을 붙이고(2026-12-19 결함 1), 붙이면 시간 순서가 어긋나면 check(conflict)이며, C가 D보다 짧지 않으면 C를 가져옵니다. D가 B로 시작하면 C 뒤에 B 다음에 생긴 시각을 붙입니다. 붙일 때 등원·하원 차례(개수의 홀짝)와 시간 순서가 맞고 MAX_VISITS_PER_DAY를 넘지 않아야 하며, 아니면 check(conflict)입니다. D가 B로 시작하지 않으면(교사와 원장이 둘 다 고침) check(conflict)입니다.
export function planCell(baseline: Visit[] | null, cell: TimeCell, current: Visit[]): CellPlan {
  if (!cell.ok) return { action: 'check', reason: 'unreadable' };
  const c = cell.times;
  const d = visitTimes(current);
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((t, i) => t === b[i]);
  const startsWith = (a: string[], prefix: string[]) => prefix.length <= a.length && prefix.every((t, i) => t === a[i]);
  if (same(c, d)) return cell.canonical ? { action: 'keep' } : { action: 'write', visits: current, adopt: false };
  const b = baseline === null ? null : visitTimes(baseline);
  if ((b !== null && same(c, b)) || (b === null && startsWith(d, c))) return { action: 'write', visits: current, adopt: false };
  if (b === null) {
    // C가 비었으면 D의 앞부분이라 위에서 이미 돌아갔으므로, 여기서 C는 시각이 하나 이상입니다
    const rest = d.slice(c.length);
    if (rest.length && minutesOf(rest[0]) < minutesOf(c[c.length - 1])) return { action: 'check', reason: 'conflict' };
    return { action: 'write', visits: timesToVisits([...c, ...rest]), adopt: true };
  }
  if (!startsWith(d, b)) return { action: 'check', reason: 'conflict' };
  const later = d.slice(b.length);
  if (later.length) {
    const orderOk = c.length === 0 || minutesOf(later[0]) >= minutesOf(c[c.length - 1]);
    if (c.length % 2 !== b.length % 2 || !orderOk) return { action: 'check', reason: 'conflict' };
  }
  const merged = [...c, ...later];
  if (merged.length > MAX_VISITS_PER_DAY * 2) return { action: 'check', reason: 'conflict' };
  return { action: 'write', visits: timesToVisits(merged), adopt: true };
}
