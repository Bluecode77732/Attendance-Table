// 목적: 환경 변수, 경로, 시간·크기 상수, 형식 검사용 정규식을 한곳에 모읍니다.
// 사용처: lib/ 아래 모든 파일과 server.ts가 불러 씁니다.
// 근거: server.js를 기능별 파일로 나누면서(DEC-14) 여러 파일이 같은 값을 써서, 값마다 정의가 하나만 있게 따로 뺐습니다.

import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');

export const PORT = Number(process.env.PORT) || 8080;
export const DATA_FILE = process.env.DATA_FILE || path.join(ROOT, 'data.json');
export const BACKUP_DIR = path.join(path.dirname(DATA_FILE), 'backup');
export const BROWSER_PROFILE_DIR = path.join(path.dirname(DATA_FILE), 'browser-profile'); // 현황판 전용 브라우저 프로필. 출석부 폴더와 함께 지워지게 data.json 옆에 둡니다(DEC-25)
export const PUBLIC_DIR = path.join(ROOT, 'public');

export const DATA_VERSION = 4;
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
export const REGISTER_GRADE_TITLES = ['학년', '초등부', '중등부', '고등부', '중고등부']; // 학년 칸 위에 부 이름을 적은 명부도 있습니다(실제 명부 M2, 2026-12-17)
export const REGISTER_GRADE_SHARE = 0.8; // 제목 없는 열은 값의 이만큼이 G1·M2 꼴이면 학년 칸으로 봅니다
export const REGISTER_LABEL_RE = /\/|반$/; // 학년이 빈 줄의 이름 칸이 이 꼴이면(화/목반) 학생이 아니라 분반 표시입니다
export const REGISTER_SCHOOL_TITLES = ['학교', '학교명'];
export const REGISTER_HEAVY_BORDERS = ['medium', 'thick']; // 이 굵기의 선을 원장이 그은 굵은 선으로 봅니다(2026-12-23 요청 3)
export const REGISTER_THICK_BORDER = '<bottom style="thick"><color indexed="64"/></bottom>'; // 그 부에 굵은 선이 하나도 없을 때 학교급 경계에 긋는 선(검정)
export const REGISTER_THIN_BORDER = '<bottom style="thin"><color indexed="64"/></bottom>'; // 그 부의 줄이 모두 굵은 선일 때 학교급 안에 쓰는 선
export const REGISTER_TIME_WORD = '시간'; // 제목에 이 말이 들면 시각 칸입니다(등하원 시간, 등원시간, 출결 시간. 2026-12-17 결정 2)
export const REGISTER_TIME_TITLE = '등하원\n시간'; // 앱이 쓰는 시각 칸 제목(결정 10)
export const REGISTER_ARRIVAL_TITLES = ['등원시간']; // 새 블록에서 REGISTER_TIME_TITLE로 바꿀 제목(공백을 뺀 글자). 하원 시각도 쓰므로 바꿉니다
export const REGISTER_AFTERNOON_LAST_HOUR = 9; // 원장이 친 1시~이 시는 오후로 읽습니다(결정 5)
export const REGISTER_YEAR_MIN = 2000; // 날짜 제목으로 보는 해의 범위
export const REGISTER_YEAR_MAX = 2099;
export const REGISTER_IDLE_MS = 300_000; // 등하원이 이만큼 새로 찍히지 않으면 밀린 칸을 명부에 씁니다(결정 15)
export const REGISTER_RETRY_MS = 60_000; // 쓰지 못했으면 이만큼 뒤 다시 씁니다(결정 16). 횟수 한도는 두지 않습니다(2026-12-19 결정)
export const REGISTER_SHUTDOWN_MS = 5_000; // 꺼질 때 명부 쓰기를 기다리는 시간. 추정값입니다. 콘솔 창을 닫으면 Windows가 약 10초 뒤 프로세스를 끝냅니다(결정 18)
export const REGISTER_DETACH_WAIT_MS = 5_000; // 명부를 뗄 때 도는 쓰기와 마지막 쓰기를 기다리는 시간. 추정값입니다. 이 시간이 지나면 기다리지 않습니다(R9 나, 2026-12-25)
export const REGISTER_FILE_MAX = 20_000_000; // 이보다 큰 명부는 읽지 않습니다. 추정값이고, 지금 명부는 약 49KB입니다
export const REGISTER_BACKUP_KEEP = 8; // 주 1회 명부 백업을 이만큼 둡니다(결정 19)
export const REGISTER_BACKUP_LAST = '명부-직전.xlsx'; // 쓰기 직전마다 덮어쓰는 백업(결정 19)
export const REGISTER_BACKUP_NAME_RE = /^명부-\d{4}-\d{2}-\d{2}\.xlsx$/; // 주 1회 백업 이름. data-*.json 정리(BACKUP_NAME_RE)와 겹치지 않습니다
export const REGISTER_TMP_SUFFIX = '.출석부-임시'; // 명부와 같은 폴더에 쓴 뒤 rename하는 임시 파일(2026-12-17 질문 1)
export const REGISTER_FOLDERS_TIMEOUT_MS = 10_000; // 바탕 화면 등의 위치를 묻는 PowerShell이 이보다 늦으면 사용자 폴더 아래 기본 이름을 씁니다
export const REGISTER_MTIME_SLACK_MS = 2; // 브라우저가 알려 주는 수정 시각은 ms 단위로 잘려 있어 이만큼 차이는 같은 시각으로 봅니다(결정 22)
export const FILE_NAME_BAD_RE = /[\\/:*?"<>|\u0000-\u001f\u007f]/; // 끌어다 놓은 파일 이름에 있으면 안 되는 글자(폴더 구분자, Windows가 막는 글자, 제어 문자)
export const ZIP_ENTRY_MAX = 32_000_000; // 바깥 zip(학원 명부)의 항목 하나를 풀 수 있는 최대 크기. 지금 명부 전체가 약 49KB이고, 손상된 파일이 메모리를 다 쓰지 않게 막습니다
export const BODY_MAX = 64_000; // 500명 한 번 붙여넣기(반 이름이 길면 약 40KB)가 들어가는 크기. 끝없는 요청에 메모리가 바닥나지 않게 상한은 둡니다

export const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const PHONE_RE = /^\d{9,11}$/;
export const HASH_RE = /^[0-9a-f]{64}$/;
export const PAGE_ID_RE = /^[0-9a-f]{32}$/;
export const BACKUP_NAME_RE = /^data-\d{4}-\d{2}-\d{2}\.json$/;
