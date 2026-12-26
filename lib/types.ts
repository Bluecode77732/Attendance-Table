// 목적: 저장 형식(data.json)과 화면에 보내는 응답의 모양을 타입으로 적어 둡니다.
// 사용처: lib/ 아래 모든 파일과 server.ts가 타입으로만 불러 씁니다. 실행할 때는 지워져서 아무 일도 하지 않습니다.
// 근거: 서버를 TS로 옮기면서(DEC-15) 실수하면 피해가 큰 저장 형식과 응답 모양을 한곳에서 검사받게 했습니다.

export interface Visit {
  in: string;
  out: string | null;
}

export interface Student {
  id: number;
  name: string;
  phone: string | null;
  classIds: number[];
  leftOn: string | null;
}

export interface ClassInfo {
  id: number;
  name: string;
}

export interface Device {
  id: number;
  label: string;
  tokenHash: string;
  pairedOn: string;
}

// records[날짜][학생 id] = 그날의 방문 목록
export type Records = Record<string, Record<string, Visit[]>>;

// pending[날짜][학생 id] = 명부와 마지막으로 맞았던 방문(기준값). []은 빈칸, null은 모름(첨부한 날)
export type RegisterPending = Record<string, Record<string, Visit[] | null>>;

// 첨부한 학원 명부(ACADEMY-REGISTER §9, 결정 가)
export interface RegisterLink {
  path: string; // 명부의 전체 경로. 교사 PC 화면에도 보내지 않습니다
  since: string; // 이 파일에 쓰기 시작한 날(YYYY-MM-DD). 그 앞 날짜는 쓰지 않습니다
  pending: RegisterPending; // 아직 명부에 쓰지 못한 칸
}

export interface Db {
  version: 4;
  academyName: string; // 비어 있으면 화면에 '출석부'만 보입니다
  classes: ClassInfo[];
  nextClassId: number;
  students: Student[];
  nextId: number;
  devices: Device[];
  nextDeviceId: number;
  records: Records;
  register: RegisterLink | null; // 명부를 첨부하기 전에는 null
}

// 명부 칸이 없던 버전 3의 data.json
export type V3Db = Omit<Db, 'version' | 'register'> & { version: 3 };

// 학원 이름이 없던 버전 2의 data.json
export type V2Db = Omit<V3Db, 'version' | 'academyName'> & { version: 2 };

// QR 출석 시절(버전 1)의 data.json
export interface V1Db {
  students: { id: number; name: string; present: boolean; deviceHash: string | null }[];
  nextId: number;
}

// 명부 파일 전체를 쓰지 못한 이유(2026-12-17 질문 2)
export type RegisterReason = 'locked' | 'missing' | 'damaged' | 'layout' | 'unsupported';

// 명부 쓰기의 지금 상태. 메모리에만 두고, 교사 PC에만 보냅니다(경로와 학생 이름 없음)
export interface RegisterStatus {
  failure: { since: string; reason: RegisterReason } | null; // 밀린 쓰기가 처음 실패한 시각과 이유
  written: string | null; // 실패했던 쓰기가 마지막으로 성공한 시각(HH:MM). 성공 팝업에 씁니다
  carried: boolean; // 켜진 뒤 첫 쓰기가 지난 실행에서 밀린 칸을 명부에 썼는지. 현황판 가운데의 큰 안내에 씁니다(2026-12-23 요청 1)
  cells: { date: string; id: number; reason: 'unreadable' | 'conflict' | 'name' | 'row'; cell?: Visit[] }[]; // 쓰지 않고 확인을 부탁할 칸. conflict면 cell에 그때 읽은 명부 칸을 둡니다(현황판의 "명부 시각으로"). row는 가장 최근 블록에는 줄이 있지만 그 날짜 블록에는 줄이 없는 학생입니다(2026-12-19 결함 3)
  newStudents: { key: string; side: '초' | '중'; grade: string; name: string; links: number[] }[]; // 명부에만 있는 학생. key는 '부:이름'(질문 3)
  unplaced: number[]; // 가장 최근 블록에 줄이 없고 부와 학년도 고르지 않은 재원생 id
}

// 첨부를 기다리는 명부 파일의 요약. 파일을 읽어 양식을 확인한 결과입니다
export interface RegisterSummary {
  blocks: number; // 날짜 블록 수
  latest: string; // 가장 최근 블록의 날짜(YYYY-MM-DD)
  students: number; // 가장 최근 블록의 학생 줄 수
}

// 교사 PC에 보내는 첨부 후보. 경로는 담지 않습니다
export interface RegisterCandidateView {
  file: string; // 파일 이름
  folder: string; // 폴더 이름(바탕 화면, 문서, 다운로드는 그 이름으로)
  size: number; // 바이트
  modified: string; // 수정 시각 'YYYY-MM-DD HH:MM'
  summary: RegisterSummary | null; // 쓸 수 없는 파일이면 null
  problem: RegisterReason | null; // 쓸 수 없는 까닭. null이면 첨부할 수 있습니다
}

// 현황판의 학원 명부 상태(teacherState.register). 교사 PC에만 갑니다
export interface RegisterView {
  file: string | null; // 첨부한 명부의 파일 이름. 경로는 보내지 않습니다
  picking: boolean; // 파일 선택 창이 열려 있는지
  candidates: RegisterCandidateView[]; // 승인을 기다리는 파일. 끌어다 놓은 파일이 여러 폴더에 있으면 여럿입니다
  pending: RegisterStatus['failure']; // 밀린 쓰기가 처음 실패한 시각과 이유
  written: string | null; // 실패했던 쓰기가 성공한 시각(성공 팝업)
  carried: boolean; // 켜자마자 지난 실행에서 밀린 칸을 몰아서 썼는지(가운데 큰 안내)
  cells: { date: string; id: number; reason: 'conflict' | 'name' | 'row'; app: string[]; register: string[] }[]; // 알릴 칸. 시각은 출석부와 명부의 시각 목록입니다(2026-12-18 질문 2: unreadable은 알리지 않음)
  newStudents: RegisterStatus['newStudents'];
  unplaced: number[];
}

// 명부 떼기(/api/register/detach)의 결과. 응답에 teacherState와 함께 detach로 실립니다(R9 나, 2026-12-25)
export interface RegisterDetachResult {
  blocked: boolean; // true면 쓰지 못한 칸이 남아 떼지 않았습니다. 교사가 "그래도 떼기"(force)를 보내야 뗍니다
  unwritten: number; // 결정할 때 명부에 쓰지 못하고 밀려 있던 칸 수
  reason: RegisterReason | 'writing' | 'added' | null; // 칸이 남은 까닭. 실패면 그 까닭, writing은 아직 쓰는 중, added는 쓰는 사이에 기록이 바뀐 칸이 있음, null은 확인을 기다리는 칸만 남음(2026-12-26). 뗐으면 마지막 실패의 까닭이나 null
}

export type VisitStatus = 'absent' | 'in' | 'out';

export interface TodayStatus {
  status: VisitStatus;
  inTime: string | null;
  outTime: string | null;
}

export type AdvanceResult =
  | { state: 'in' | 'out'; time: string }
  | { state: 'already'; kind: 'in' | 'out'; time: string | null };

export type CheckinResult =
  | { state: 'unknown' }
  | { state: 'choose'; choices: { id: number; name: string }[] }
  | (AdvanceResult & { name: string });

export type PairResult =
  | { state: 'expired' | 'wrong' | 'full' }
  | { state: 'paired'; label: string; deviceId: string };

export interface ImportPlan {
  add: { name: string; phone: string | null; classNames: string[] }[];
  update: { id: number; name: string; phone: string | null; classNames: string[] | null }[]; // null은 그대로 둠
  exists: string[]; // 이미 있고 바뀌는 것이 없는 재원생
  left: string[]; // 퇴원생이라 바꾸지 않음
  missing: string[]; // 시트에 없는 재원생. 바꾸지 않고 알리기만 함
  bad: { line: number; reason: string }[];
}

export interface TeacherState {
  rev: number;
  today: string;
  academyName: string;
  students: ({ id: number; name: string; phone: string | null; classIds: number[]; left: boolean } & TodayStatus)[];
  classes: ClassInfo[];
  devices: { id: number; label: string; pairedOn: string }[];
  pairing: { code: string; expiresInMs: number } | null;
  kioskUrl: string | null;
  address: string | null;
  addressCount: number;
  saveError: { time: string } | null; // 저장이 실패한 채이면 처음 실패한 시각. 교사 PC에만 갑니다
  register: RegisterView; // 학원 명부 연동(ACADEMY-REGISTER §9). 교사 PC에만 갑니다
}

export interface MonthRecords {
  month: string;
  academyName: string;
  students: { id: number; name: string; classIds: number[]; leftOn: string | null }[];
  classes: ClassInfo[];
  days: Records;
}
