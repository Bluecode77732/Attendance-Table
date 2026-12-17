// 목적: 환경 변수, 경로, 시간·크기 상수, 형식 검사용 정규식을 한곳에 모읍니다.
// 사용처: lib/ 아래 모든 파일과 server.ts가 불러 씁니다.
// 근거: server.js를 기능별 파일로 나누면서(DEC-14) 여러 파일이 같은 값을 써서, 값마다 정의가 하나만 있게 따로 뺐습니다.

import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');

export const PORT = Number(process.env.PORT) || 8080;
export const DATA_FILE = process.env.DATA_FILE || path.join(ROOT, 'data.json');
export const BACKUP_DIR = path.join(path.dirname(DATA_FILE), 'backup');
export const PUBLIC_DIR = path.join(ROOT, 'public');

export const DATA_VERSION = 3;
export const REPEAT_WINDOW_MIN = 3; // 직전 입력 후 이 시간 안의 입력은 반복으로 봅니다(두 번 누름 대비)
export const PAIR_CODE_TTL_MS = 10 * 60_000; // 출석 기기 등록 코드가 유효한 시간
export const PAIR_MAX_TRIES = 5; // 등록 코드를 이만큼 틀리면 그 코드를 버립니다
export const DEVICE_COOKIE_MAX_AGE_S = 34_560_000; // 400일. 브라우저가 받아 주는 최대치라 출석할 때마다 다시 발급합니다
export const BACKUP_KEEP = 30;
export const NAME_MAX = 12;
export const CLASS_NAME_MAX = 20;
export const ACADEMY_NAME_MAX = 15;
export const MAX_STUDENTS = 500;
export const MAX_CLASSES = 50;
export const MAX_DEVICES = 20;
export const MAX_VISITS_PER_DAY = 10;
export const PAGE_CLOSE_GRACE_MS = 5_000; // 교사 화면이 모두 닫힌 뒤 이만큼 기다렸다가 끕니다. 새로고침으로 꺼지지 않게 하는 여유입니다(DEC-16)
export const MAX_OPEN_PAGES = 50;
export const EXCEL_EPOCH_OFFSET_DAYS = 25_569; // 엑셀 날짜 값은 1899-12-30부터 센 날수라, 1970-01-01이 25569입니다
export const ZIP_DOS_DATE = (1 << 5) | 1; // 1980-01-01. 기록 파일(zip) 안 항목의 수정 날짜는 쓰이지 않아 고정합니다
export const EXCEL_MAX_ROW = 1_048_576; // 엑셀 시트의 줄 수 한도
export const EXCEL_MAX_COL = 16_384; // 엑셀 시트의 열 수 한도(XFD)
export const EXCEL_TWO_DIGIT_YEAR_CUTOFF = 30; // 엑셀은 3-00처럼 친 두 자리 해 00~29를 2000년대, 30~99를 1900년대로 읽습니다
export const REGISTER_NAME_TITLES = ['이름', '성명']; // 명부에서 이름 칸으로 보는 제목(공백을 뺀 글자, 결정 13)
export const REGISTER_GRADE_TITLES = ['학년'];
export const REGISTER_SCHOOL_TITLES = ['학교', '학교명'];
export const REGISTER_TIME_WORD = '시간'; // 제목에 이 말이 들면 시각 칸입니다(등하원 시간, 등원시간, 출결 시간. 2026-12-17 결정 2)
export const REGISTER_TIME_TITLE = '등하원\n시간'; // 앱이 쓰는 시각 칸 제목(결정 10)
export const REGISTER_ARRIVAL_TITLES = ['등원시간']; // 새 블록에서 REGISTER_TIME_TITLE로 바꿀 제목(공백을 뺀 글자). 하원 시각도 쓰므로 바꿉니다
export const REGISTER_AFTERNOON_LAST_HOUR = 9; // 원장이 친 1시~이 시는 오후로 읽습니다(결정 5)
export const REGISTER_YEAR_MIN = 2000; // 날짜 제목으로 보는 해의 범위
export const REGISTER_YEAR_MAX = 2099;
export const ZIP_ENTRY_MAX = 32_000_000; // 바깥 zip(학원 명부)의 항목 하나를 풀 수 있는 최대 크기. 지금 명부 전체가 약 49KB이고, 손상된 파일이 메모리를 다 쓰지 않게 막습니다
export const BODY_MAX = 64_000; // 500명 한 번 붙여넣기(반 이름이 길면 약 40KB)가 들어가는 크기. 끝없는 요청에 메모리가 바닥나지 않게 상한은 둡니다

export const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const PHONE_RE = /^\d{9,11}$/;
export const HASH_RE = /^[0-9a-f]{64}$/;
export const PAGE_ID_RE = /^[0-9a-f]{32}$/;
export const BACKUP_NAME_RE = /^data-\d{4}-\d{2}-\d{2}\.json$/;
