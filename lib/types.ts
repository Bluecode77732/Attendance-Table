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
  cells: { date: string; id: number; reason: 'unreadable' | 'conflict' | 'name' }[]; // 쓰지 않고 확인을 부탁할 칸
  newStudents: { key: string; side: '초' | '중'; grade: string; name: string; links: number[] }[]; // 명부에만 있는 학생. key는 '부:이름'(질문 3)
  unplaced: number[]; // 가장 최근 블록에 줄이 없는 재원생 id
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
}

export interface MonthRecords {
  month: string;
  academyName: string;
  students: { id: number; name: string; classIds: number[]; leftOn: string | null }[];
  classes: ClassInfo[];
  days: Records;
}
