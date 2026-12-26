// 목적: 교사용 TV 현황판의 동작입니다. 칸, 반 선택, 정보·반 관리·퇴원생·명단 넣기·출석 기기 창을 그립니다.
// 사용처: public/index.html이 common.js 다음에 부릅니다.
// 근거: HTML 안 스크립트를 막는 보안 정책(CSP)을 켜려고 index.html에서 옮겼습니다(DEC-14).

const PER_PAGE = 12; // 4열 3행. 한 시간에 10명 넘게 올 때도 한 쪽에 보이게 8에서 늘렸습니다(2026-12-16 개발자 답)
const NAME_MAX = 12;
const ACADEMY_NAME_MAX = 15;
const POLL_MS = 2000;
const PASTE_BYTES_MAX = 63_000; // 서버의 요청 크기 한도(64KB) 안에 들어가게 미리 막습니다
const ROSTER_FILE_MAX = 5_000_000; // 명단 파일 크기 한도. 500명 명단 파일은 이보다 훨씬 작습니다
const HEADER_SCAN_LINES = 5; // 명단 파일에서 제목 줄을 찾아볼 위쪽 줄 수(값이 있는 줄 기준). 1행에 표 제목이 있는 명단을 위해 첫 줄만 보지 않습니다(2026-12-24)
const NO_TITLE_WARNING = "제목 줄을 찾지 못했어요. 엑셀 파일 맨 위 줄에 '이름', '전화번호', '반'처럼 칸 제목을 적어 저장한 뒤 다시 첨부해 주세요. 지금은 칸 제목 없이 읽어서 반은 넣지 못해요.";
const NO_PHONE_WARNING = '번호 칸을 찾지 못했어요. 학생 명부와 번호 명부를 다르게 관리하고 계시면, 따로 첨부해 주세요. 지금 적용하면 번호 없이 이름만 들어가요.';
const DUPLICATE_NAME_REASON = '위 줄과 이름이 같아 건너뜁니다.'; // lib/roster.ts planImport의 같은 글자. 서버가 이 까닭으로 돌려준 줄은 줄 번호를 모아 한 줄로 보입니다(R12, 2026-12-24)
const XLSX_UNREADABLE = '엑셀 파일을 읽을 수 없습니다. 암호가 걸려 있으면 풀고, 엑셀에서 열리는지 확인해 주세요.';
const NOTICE_MS = 15_000; // 오른쪽 아래 알림 팝업은 쌓였든 혼자든 15초 뒤 사라집니다(2026-12-16 개발자 답)
const NOTICE_FADE_MS = 700; // 알림 팝업이 서서히 뜨고 사라지는 시간. board.css의 .notice 0.7s와 같아야 합니다(2026-12-18 개발자 요청)
const MAX_VISITS = 10; // 서버의 하루 방문 한도(MAX_VISITS_PER_DAY)와 같습니다
const TODAY_CHANGED = '수정 도중 학생이 출결을 한 관계로, 수정하는 창을 닫고 다시 열어 수정해 주세요.'; // 2026-12-17 개발자가 정한 문구
const NOTICE_NAMES_MAX = 3; // 알림 팝업에 이름을 이만큼까지 적고 나머지는 "외 n명"으로 줄입니다

// 학원 명부 전체를 쓰지 못한 이유별 안내(2026-12-18 질문 1). since는 처음 실패한 시각입니다
const REGISTER_FAILURE = {
  locked: (since) => `학원 명부가 엑셀에 열려 있어 기록을 쓰지 못했어요(${since}부터). 명부를 저장하고 닫아 주세요. 닫으면 앱이 1분 안에 명부를 다시 쓸 수 있어요.`,
  missing: (since) => `학원 명부 파일을 찾을 수 없거나 바꿀 수 없어요(${since}부터). 파일을 옮겼거나 이름을 바꿨다면 '명단 넣기'에서 다시 첨부해 주세요.`,
  damaged: (since) => `학원 명부 파일을 열 수 없어요(${since}부터). 엑셀에서 열리는지 확인하고, 암호를 걸었다면 풀어 주세요.`,
  layout: (since) => `학원 명부에서 날짜 일지 양식을 찾지 못했어요(${since}부터). 날짜 줄과 그 아래 '등하원 시간' 제목 줄이 그대로 있는지 확인해 주세요.`,
  unsupported: (since) => `학원 명부 일지에 출석부가 다루지 못하는 내용(수식, 그림, 조건부 서식 등)이 있어요(${since}부터). 그 내용을 지우거나 다른 시트로 옮겨 주세요.`,
};

// 명부를 떼려는데 쓰지 못한 칸이 남았을 때 둘째 질문에 넣는 까닭(R9 나). none은 서버의 null로, 실패도 도는 쓰기도 새로 바뀐 칸도 없이 확인을 기다리는 칸만 남은 경우입니다. writing과 added는 할 일이 달라 detachQuestion이 따로 씁니다
const DETACH_REASON = {
  locked: '엑셀에 열려 있어요',
  missing: '명부 파일을 찾을 수 없거나 바꿀 수 없어요',
  damaged: '명부 파일을 열 수 없어요',
  layout: '날짜 일지 양식을 찾지 못했어요',
  unsupported: '명부에 출석부가 다루지 못하는 내용이 있어요',
  none: '확인이 필요한 칸이 있어요',
};

// 첨부 후보 파일을 쓸 수 없는 까닭
const CANDIDATE_PROBLEM = {
  missing: '이 파일을 읽을 수 없어요.',
  damaged: '엑셀 파일로 열 수 없어요. 암호가 걸려 있으면 풀어 주세요.',
  layout: '날짜 일지 양식을 찾지 못했어요. 학원 명부 파일이 맞는지 확인해 주세요.',
  unsupported: '일지에 출석부가 다루지 못하는 내용(수식, 그림, 조건부 서식 등)이 있어요.',
};

// 부·학년 고르기의 선택지. 값은 '부:학년'입니다(결정 8)
const PLACE_GROUPS = [
  { label: '초등부', side: '초', grades: ['초1', '초2', '초3', '초4', '초5', '초6'] },
  { label: '중고등부', side: '중', grades: ['중1', '중2', '중3', '고1', '고2', '고3'] },
];

const grid = document.getElementById('grid');
const summaryEl = document.getElementById('summary');
const classFilterEl = document.getElementById('class-filter');
const pageLabel = document.getElementById('page-label');
const prevBtn = document.getElementById('prev');
const nextBtn = document.getElementById('next');
const toastEl = document.getElementById('toast');
const noticesEl = document.getElementById('notices');
const academyBtn = document.getElementById('academy');

const studentDialog = document.getElementById('student-dialog');
const studentTitle = document.getElementById('student-title');
const phoneInput = document.getElementById('phone-input');
const studentClassesEl = document.getElementById('student-classes');
const studentNoClass = document.getElementById('student-no-class');
const todayRowsEl = document.getElementById('today-rows');
const todayError = document.getElementById('today-error');
const phoneError = document.getElementById('phone-error');
const classesDialog = document.getElementById('classes-dialog');
const classListEl = document.getElementById('class-list');
const classNewInput = document.getElementById('class-new');
const leftDialog = document.getElementById('left-dialog');
const leftListEl = document.getElementById('left-list');
const pasteDialog = document.getElementById('paste-dialog');
const rosterDrop = document.getElementById('roster-drop');
const rosterInput = document.getElementById('roster-input');
const rosterClearBtn = document.getElementById('roster-clear');
const pastePreview = document.getElementById('paste-preview');
const rosterResultDialog = document.getElementById('roster-result-dialog');
const rosterResult = document.getElementById('roster-result');
const rosterApplyBtn = document.getElementById('roster-apply');
const rosterAllDialog = document.getElementById('roster-all-dialog');
const rosterAllNote = document.getElementById('roster-all-note');
const rosterAll = document.getElementById('roster-all');
const devicesDialog = document.getElementById('devices-dialog');
const deviceQr = document.getElementById('device-qr');
const deviceUrl = document.getElementById('device-url');
const addrNextBtn = document.getElementById('addr-next');
const pairCodeEl = document.getElementById('pair-code');
const pairLeftEl = document.getElementById('pair-left');
const deviceListEl = document.getElementById('device-list');
const registerDrop = document.getElementById('register-drop');
const registerStatusEl = document.getElementById('register-status');
const newcomersDialog = document.getElementById('newcomers-dialog');
const newcomersLead = document.getElementById('newcomers-lead');
const newcomersList = document.getElementById('newcomers-list');
const placeDialog = document.getElementById('place-dialog');
const placeList = document.getElementById('place-list');
const carriedDialog = document.getElementById('carried-dialog');
const whyDialog = document.getElementById('why-dialog');

let state = null;
let students = [];
let shownClasses = [];
let rev = 0;
let page = 0;
let classFilter = 'all';
let editingId = null;
let academyEditing = false;
let swallowGridClick = false;
let dialogStudentId = null;
let todayOpened = null; // 정보 창을 열 때 읽은 오늘 방문 { id, date, visits }. 저장 직전 비교의 기준입니다
let todayLoad = 0;
let todaySaving = false;
let studentClosing = false; // 정보 창을 닫는 중(저장 요청이 오가는 동안). 닫기를 두 번 눌러도 한 번만 처리합니다
let slide = '';
let drawnQrUrl;
let drawnDeviceIds = null;
let pastedRows = null;
let pastedUnresolved = 0; // 번호가 둘인데 아직 고르지 않은 줄 수. 적용 뒤 다시 고를 수 있다고 알리는 데 씁니다
let rosterReads = 0; // 명단 파일을 읽기 시작한 횟수. 앞서 고른 파일의 결과가 늦게 와서 새 파일의 미리보기를 덮지 않게 합니다
let polling = false;
let toastTimer = null;
let toastKind = '';
let addedId = null; // 방금 추가해 이름을 입력 중인 학생. 이름을 마치면 부·학년을 묻습니다(결정 8)
let drawnRegisterKey = null;
let drawnRosterAllKey = null; // 학생 명단 전체 팝업에 마지막으로 그린 줄들. 같으면 다시 그리지 않아 스크롤이 되돌아가지 않습니다
let drawnNewcomersKey = null;
let placeIds = []; // 부·학년 고르기 창에 보인 학생
// 명부 알림을 마지막으로 띄운 때의 값. 같은 값이면 다시 띄우지 않고, 바뀌면 띄웁니다. 현황판을 새로 열면 남아 있는 알림을 다시 띄웁니다
const registerSeen = { failure: '', written: undefined, conflict: '', name: '', row: '', newStudents: '', unplaced: '' };
let carriedShown = false; // 켜자마자 몰아서 쓴 안내(가운데 큰 창)를 이 화면에서 띄웠는지. 화면을 새로 열면 다시 띄웁니다

// 목적: 교사 동작을 서버에 보내고 돌아온 최신 상태를 그립니다.
// 이유: 모든 쓰기 동작이 같은 "요청 → 상태 반영 → 실패 안내" 흐름을 씁니다.
// 방법: api 호출 후 applyState. 응답을 돌려줘서 부른 쪽이 추가 정보(중복 번호 등)를 볼 수 있게 합니다. 실패하면 토스트로 사유를 알리고 null을 돌려줍니다.
async function act(path, body) {
  try {
    const data = await api(path, body);
    applyState(data);
    return data;
  } catch (e) {
    showToast(e.message, 4000, 'error');
    return null;
  }
}

// 목적: 화면 아래에 짧은 안내 문구를 띄웁니다.
// 이유: 서버 연결 끊김이나 동작 실패를 교사가 바로 알아야 합니다.
// 방법: ms가 0이면 직접 지울 때까지 유지(연결 끊김용). 그 외에는 ms 뒤 자동으로 숨깁니다.
function showToast(text, ms, kind) {
  clearTimeout(toastTimer);
  toastEl.textContent = text;
  toastEl.hidden = false;
  toastKind = kind;
  if (ms > 0) toastTimer = setTimeout(hideToast, ms);
}

// 목적: 안내 문구를 숨깁니다.
// 이유: 연결이 돌아오면 끊김 안내가 남아 있으면 안 됩니다.
// 방법: hidden 처리하고 종류를 비웁니다.
function hideToast() {
  clearTimeout(toastTimer);
  toastEl.hidden = true;
  toastKind = '';
}

// 목적: 현황판 오른쪽 맨 아래에 닫기 버튼이 있는 알림 팝업을 띄웁니다.
// 이유: 아래 가운데 토스트는 하나만 보이고 저장 실패나 연결 끊김이 덮어씁니다. 다시 붙여넣기의 "시트에 없는 학생" 안내처럼 교사가 읽고 손써야 하는 알림은 따로 쌓여야 합니다. 명부 연동의 밀린 쓰기 안내도 같은 크기의 이 팝업을 씁니다(2026-12-16 개발자 답).
// 방법: 상자를 목록 끝에 붙여 먼저 뜬 팝업이 위로 밀려 올라가게 합니다. 뜰 때와 사라질 때 NOTICE_FADE_MS(0.7초) 동안 서서히 나타나고 흐려집니다(뜰 때는 CSS 애니메이션, 사라질 때는 leaving 클래스의 전환). 닫기를 누르거나 NOTICE_MS(15초)가 지나면 그 상자만 흐려지기 시작하고, NOTICE_FADE_MS 뒤 지웁니다. 지우기는 transitionend가 아니라 타이머로 해서, 움직임 줄이기 설정으로 전환이 꺼져도 지워집니다. 글은 textContent로 넣습니다. kind가 'ok'면 초록 원형 체크를 앞에 붙이고(결정 16의 성공 팝업), action이 있으면 닫기 앞에 그 버튼을 둡니다. 그 버튼을 누르면 팝업을 닫고 onClick을 부릅니다.
function showNotice(text, { kind = '', action = null } = {}) {
  const box = document.createElement('div');
  box.className = kind ? `notice ${kind}` : 'notice';
  const body = document.createElement('div');
  body.className = 'notice-body';
  if (kind === 'ok') {
    const check = document.createElement('span');
    check.className = 'check';
    check.setAttribute('aria-hidden', 'true');
    check.textContent = '✓';
    body.append(check);
  }
  const message = document.createElement('p');
  message.textContent = text;
  body.append(message);
  const buttons = document.createElement('div');
  buttons.className = 'notice-buttons';
  const dismiss = () => {
    if (box.classList.contains('leaving')) return;
    clearTimeout(timer);
    box.classList.add('leaving');
    setTimeout(() => box.remove(), NOTICE_FADE_MS);
  };
  const timer = setTimeout(dismiss, NOTICE_MS);
  if (action) {
    const go = document.createElement('button');
    go.className = 'btn';
    go.type = 'button';
    go.textContent = action.label;
    go.addEventListener('click', () => {
      dismiss();
      action.onClick();
    });
    buttons.append(go);
  }
  const close = document.createElement('button');
  close.className = 'btn';
  close.type = 'button';
  close.textContent = '닫기';
  close.addEventListener('click', dismiss);
  buttons.append(close);
  box.append(body, buttons);
  noticesEl.append(box);
}

// 목적: 지금 반 선택에 맞는, 현황판에 보일 학생 목록을 만듭니다.
// 이유: 퇴원생은 현황판에서 빠지고, 반을 고르면 그 반 학생만 보여야 합니다.
// 방법: 퇴원하지 않은 학생 중 반 선택이 "반 전체"이거나 그 반에 속한 학생만 고릅니다.
function visibleStudents() {
  return students.filter((s) => !s.left && (classFilter === 'all' || s.classIds.includes(classFilter)));
}

// 목적: 학생 목록에서 "화면 구조가 바뀌었는지"를 판단할 키를 만듭니다.
// 이유: 이름, 반, 퇴원, 번호 유무가 바뀐 때만 칸을 다시 만들고, 출석 색과 시각만 바뀐 때는 제자리에서 칠해야 마우스를 올린 칸이 깜빡이지 않습니다. 칸에 반 이름이 보이므로 반 이름만 바꿔도 칸을 다시 만들어야 합니다.
// 방법: id, 이름, 퇴원 여부, 번호 유무, 칸에 보일 반 이름을 이어 붙인 문자열(출석 상태는 제외). 반 이름은 그 학생 목록과 함께 받은 반 목록에서 찾습니다.
function structureKey(list, classes) {
  return list.map((s) => `${s.id}|${s.name}|${s.left ? 1 : 0}|${s.phone ? 1 : 0}|${classNamesOf(s, classes).join(',')}`).join('\n');
}

// 목적: 학생이 속한 반의 이름을 반 목록 순서로 돌려줍니다.
// 이유: 칸의 반 이름과 반 선택 목록의 순서가 같아야 찾기 쉽습니다.
// 방법: 반 목록을 차례로 보며 학생의 classIds에 든 반만 고릅니다.
function classNamesOf(student, classes) {
  return classes.filter((c) => student.classIds.includes(c.id)).map((c) => c.name);
}

// 목적: 서버가 준 최신 상태를 화면에 반영합니다.
// 이유: 폴링 응답과 교사 동작 응답이 모두 이 한 경로로 화면을 갱신해야 서로 어긋나지 않습니다.
// 방법: 옛 응답(rev가 작음)은 버립니다. 이름 입력 중이면 입력창이 날아가지 않게 학생 목록과 칸 갱신은 건너뜁니다. 구조(학생과 칸에 보일 반 이름)가 같으면 색만, 다르면 전체를 다시 그립니다. 다음 비교를 위해 학생 목록과 함께 받은 반 목록도 기억합니다. 반 선택과 열린 창은 학생 목록을 바꾼 뒤에 맞춥니다. 학원 이름, 저장 실패 안내, 학원 명부 알림은 이름을 고치는 중에도 맞춥니다.
function applyState(next) {
  if (next.rev < rev) return;
  state = next;
  drawAcademy();
  drawSaveError();
  noticeRegister();
  if (editingId === null) {
    rev = next.rev;
    const structural = structureKey(next.students, next.classes) !== structureKey(students, shownClasses);
    students = next.students;
    shownClasses = next.classes;
    const filterReset = updateClassFilter();
    if (structural || filterReset) {
      render();
    } else {
      paintAll();
      updateHeader();
    }
  }
  refreshDialogs();
}

// 목적: 출석이 파일에 저장되지 않고 있으면 화면 아래에 사라지지 않는 안내를 띄우고, 다시 저장되면 지웁니다.
// 이유: 서버는 저장 전에 응답하므로 출석 기기에는 "등원했어요"가 그대로 뜹니다. 교사가 알아야 출석부를 끄기 전에 손쓸 수 있습니다(ROADMAP §3).
// 방법: state.saveError가 있으면 종류 'save'로 띄웁니다. 시간이 정해진 다른 안내가 떠 있으면 덮지 않고, 그 안내가 사라진 뒤 다음 폴링(2초)에 띄웁니다. 없으면 'save' 안내만 지웁니다.
function drawSaveError() {
  if (!state.saveError) {
    if (toastKind === 'save') hideToast();
    return;
  }
  if (!toastEl.hidden && toastKind !== 'save' && toastKind !== 'offline') return;
  showToast(`출석이 파일에 저장되지 않고 있어요(${state.saveError.time}부터). 이대로 출석부를 끄면 그 뒤 기록이 사라질 수 있어요.`, 0, 'save');
}

// 목적: 서버 상태를 한 번 가져와 반영합니다.
// 이유: 출석 기기의 입력이 몇 초 안에 이 화면에 나타나야 합니다.
// 방법: 겹쳐 호출되지 않게 막고, 실패하면 끊김 안내를, 성공하면 그 안내를 지웁니다.
async function poll() {
  if (polling) return;
  polling = true;
  try {
    applyState(await api('/api/state'));
    if (toastKind === 'offline') hideToast();
  } catch {
    showToast('서버와 연결이 끊겼어요. 시작 창(검은 창)이 켜져 있는지 확인해 주세요.', 0, 'offline');
  } finally {
    polling = false;
  }
}

// 목적: 반 선택 목록을 서버의 반 목록에 맞춥니다.
// 이유: 반을 만들거나 지우면 선택 목록도 바로 바뀌어야 하고, 지운 반을 고른 채로 남으면 안 됩니다.
// 방법: 반 목록이 바뀐 때만 option을 다시 만듭니다. 고른 반이 사라졌으면 "반 전체"로 돌아가고 true를 돌려줘서 부른 쪽이 다시 그리게 합니다.
function updateClassFilter() {
  const key = state.classes.map((c) => `${c.id}:${c.name}`).join('|');
  if (classFilterEl.dataset.key === key) return false;
  classFilterEl.dataset.key = key;
  let reset = false;
  if (classFilter !== 'all' && !state.classes.some((c) => c.id === classFilter)) {
    classFilter = 'all';
    page = 0;
    reset = true;
  }
  classFilterEl.replaceChildren(new Option('반 전체', 'all'));
  for (const c of state.classes) classFilterEl.append(new Option(c.name, String(c.id)));
  classFilterEl.value = String(classFilter);
  return reset;
}

// 목적: 현재 페이지의 PER_PAGE(12)칸과 머리글을 화면에 그립니다.
// 이유: 페이지 이동, 반 선택, 추가, 삭제, 이름 수정, 구조 변경이 모두 같은 그리기 경로를 씁니다.
// 방법: 보일 학생 중 해당 구간 칸 → 마지막 페이지면 추가 칸 → 나머지는 빈 칸, 이동이면 슬라이드 애니메이션.
function render() {
  const list = visibleStudents();
  page = Math.min(Math.max(page, 0), pageCount() - 1);
  const visible = list.slice(page * PER_PAGE, (page + 1) * PER_PAGE);

  grid.replaceChildren();
  for (let i = 0; i < PER_PAGE; i++) {
    if (i < visible.length) grid.append(buildCell(visible[i]));
    else if (i === visible.length) grid.append(buildAddCell());
    else grid.append(buildEmptyCell());
  }

  grid.classList.remove('slide-next', 'slide-prev');
  if (slide) {
    void grid.offsetWidth;
    grid.classList.add(slide);
    slide = '';
  }

  updateHeader();

  const editor = grid.querySelector('.name-input');
  if (editor) {
    editor.focus();
    editor.select();
  }
}

// 목적: 전체 페이지 수를 계산합니다.
// 이유: 마지막 페이지에는 늘 "학생 추가" 칸이 들어갈 자리가 있어야 합니다.
// 방법: 지금 보이는 학생이 PER_PAGE(12)의 배수로 딱 차면 추가 칸만 있는 페이지가 하나 더 생기도록 floor(n/PER_PAGE)+1.
function pageCount() {
  return Math.floor(visibleStudents().length / PER_PAGE) + 1;
}

// 목적: 등원·하원 인원과 페이지 표시, 이전/다음 버튼 상태를 갱신합니다.
// 이유: 출석이 바뀔 때는 칸을 다시 만들지 않고 머리글만 고치면 됩니다.
// 방법: 보이는 학생의 상태별 수를 세고, 첫/마지막 페이지에서는 해당 방향 버튼을 끕니다.
function updateHeader() {
  const list = visibleStudents();
  const count = (status) => list.filter((s) => s.status === status).length;
  summaryEl.textContent = `등원 ${count('in')} · 하원 ${count('out')} · 미등원 ${count('absent')}`;
  pageLabel.textContent = `${page + 1} / ${pageCount()}`;
  prevBtn.disabled = page === 0;
  nextBtn.disabled = page === pageCount() - 1;
}

// 목적: 학생 한 명의 칸(반 이름, 이름, 출석 토글, 번호 없음 표시, 수정·정보·삭제 버튼)을 만듭니다.
// 이유: 이름 크게 + 등원 초록, 미등원 회색, 하원 빨강이라는 화면의 핵심 단위입니다. 시간대가 다른 학생을 구별하도록 이름 위에 반 이름을 둡니다(2026-12-17 개발자 답).
// 방법: 전체를 덮는 토글 버튼과 별도의 액션 버튼을 형제로 둡니다(버튼 안에 버튼을 넣지 않음). 반 이름과 이름은 textContent로 넣습니다. 반 이름은 반마다 한 덩어리로 두어 줄이 반과 반 사이에서만 바뀌고, 두 줄을 넘으면 CSS가 자릅니다. 이름 글자 수를 --chars로 넘겨 CSS가 칸 폭에 맞게 줄이게 합니다. 번호가 없는 학생에게만 "번호 없음" 표시를 붙입니다.
function buildCell(student) {
  const cell = document.createElement('div');
  cell.className = 'cell';
  cell.dataset.id = String(student.id);

  if (student.id === editingId) {
    cell.append(buildEditor(student));
    paintCell(cell, student);
    return cell;
  }

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'toggle';
  const classNames = classNamesOf(student, state.classes);
  if (classNames.length > 0) {
    const classes = document.createElement('span');
    classes.className = 'classes';
    classNames.forEach((text, i) => {
      const one = document.createElement('span');
      one.className = 'class';
      one.textContent = i < classNames.length - 1 ? `${text} ·` : text;
      if (i > 0) classes.append(' ');
      classes.append(one);
    });
    toggle.append(classes);
  }
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = student.name;
  name.style.setProperty('--chars', String([...student.name].length));
  const status = document.createElement('span');
  status.className = 'status';
  toggle.append(name, status);

  const actions = document.createElement('div');
  actions.className = 'actions';
  actions.append(
    buildIconButton('edit', '✎', `${student.name} 이름 수정`),
    buildPillButton('info', '정보', `${student.name} 번호·반·퇴원`),
    buildIconButton('delete', '✕', `${student.name} 삭제`),
  );

  cell.append(toggle, actions);
  if (!student.phone) {
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = '번호 없음';
    cell.append(badge);
  }
  paintCell(cell, student);
  return cell;
}

// 목적: 칸 모서리에 뜨는 동그란 액션 버튼 하나를 만듭니다.
// 이유: 수정/삭제 버튼의 모양과 접근성 이름을 한 곳에서 맞춥니다.
// 방법: data-act로 동작을 구분하고 aria-label에 학생 이름을 넣습니다.
function buildIconButton(act, glyph, label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon';
  button.dataset.act = act;
  button.setAttribute('aria-label', label);
  button.textContent = glyph;
  return button;
}

// 목적: 글자가 있는 알약 모양 액션 버튼을 만듭니다.
// 이유: "정보"는 아이콘만으로는 뜻이 안 통해서 글자로 보여 줍니다.
// 방법: buildIconButton과 같은 구조에 pill 클래스를 더합니다.
function buildPillButton(act, text, label) {
  const button = buildIconButton(act, text, label);
  button.classList.add('pill');
  return button;
}

// 목적: 마지막 페이지의 빈 자리에 "학생 추가" 칸을 만듭니다.
// 이유: 한 페이지(PER_PAGE칸)를 넘는 학생은 새 페이지로 이어져야 해서 추가 경로가 필요합니다.
// 방법: 점선 칸 하나. 평소엔 흐리게 있다가 마우스를 올리면 서서히 또렷해집니다.
function buildAddCell() {
  const cell = document.createElement('div');
  cell.className = 'cell add';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'toggle';
  const plus = document.createElement('span');
  plus.className = 'plus';
  plus.textContent = '+';
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = '학생 추가';
  button.append(plus, label);
  cell.append(button);
  return cell;
}

// 목적: 학생이 없는 남는 칸을 만듭니다.
// 이유: 마지막 페이지도 PER_PAGE칸 격자가 무너지지 않아야 접힌 종이 느낌이 유지됩니다.
// 방법: 눈에 띄지 않는 빈 div를 스크린리더에서 숨깁니다.
function buildEmptyCell() {
  const cell = document.createElement('div');
  cell.className = 'cell empty';
  cell.setAttribute('aria-hidden', 'true');
  return cell;
}

// 목적: 칸 안에서 바로 이름을 고치는 입력창을 만듭니다.
// 이유: prompt() 창은 큰 글씨 화면 흐름을 끊습니다.
// 방법: Enter 저장, Esc 취소, 포커스를 잃으면 저장. 한글 조합 중 Enter는 무시합니다. Enter와 Esc는 기본 동작을 막습니다. 막지 않으면 같은 키가 포커스를 옮겨 받은 출석 버튼까지 눌러 등원으로 기록합니다.
function buildEditor(student) {
  const input = document.createElement('input');
  input.className = 'name-input';
  input.value = student.name;
  input.maxLength = NAME_MAX;
  input.setAttribute('aria-label', '학생 이름');
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      commitEdit(student.id, input.value);
      focusToggle(student.id);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelEdit(student.id);
      focusToggle(student.id);
    }
  });
  input.addEventListener('blur', () => commitEdit(student.id, input.value));
  return input;
}

// 목적: 칸의 색, 상태 글자(시각 포함), aria 설명을 학생 데이터에 맞춥니다.
// 이유: 그릴 때와 서버 상태가 바뀔 때 같은 모양이 나와야 하고, 제자리 갱신이어야 포커스가 안 날아갑니다. 화면을 읽어 주는 프로그램도 반 이름을 들어야 칸에 보이는 것과 같습니다.
// 방법: absent/in/out 클래스를 갈아 끼우고, 상태 글자를 "미등원", "등원 14:02", "하원 17:40"으로 바꿉니다. aria 설명은 "이름(반 이름) 상태" 순서이고, 반 이름은 칸에 그린 글자를 그대로 씁니다.
function paintCell(cell, student) {
  for (const status of ['absent', 'in', 'out']) cell.classList.toggle(status, student.status === status);
  const toggle = cell.querySelector('.toggle');
  if (!toggle) return;
  const text = student.status === 'in' ? `등원 ${student.inTime}`
    : student.status === 'out' ? `하원 ${student.outTime}`
    : '미등원';
  toggle.querySelector('.status').textContent = text;
  const classes = toggle.querySelector('.classes');
  const who = classes ? `${student.name}(${classes.textContent})` : student.name;
  toggle.setAttribute('aria-label', `${who} ${text}. 누르면 다음 상태로 바뀌어요.`);
}

// 목적: 지금 화면의 모든 학생 칸 색을 최신 출석 상태로 맞춥니다.
// 이유: 출석 기기에서 입력이 들어오면 칸을 다시 만들지 않고 색만 바꿔야 합니다.
// 방법: data-id로 학생을 찾아 paintCell을 부릅니다.
function paintAll() {
  for (const cell of grid.querySelectorAll('.cell[data-id]')) {
    const student = students.find((s) => s.id === Number(cell.dataset.id));
    if (student) paintCell(cell, student);
  }
}

// 목적: 격자 안의 클릭을 칸별 동작(상태 넘기기, 수정, 정보, 삭제, 추가)으로 나눠 줍니다.
// 이유: 페이지를 넘길 때마다 칸을 새로 만드니 칸마다 리스너를 달지 않습니다.
// 방법: 이벤트 위임. 눌린 버튼과 가장 가까운 .cell의 data-id로 학생을 찾습니다.
function onGridClick(event) {
  const button = event.target.closest('button');
  const cell = event.target.closest('.cell');
  if (!button || !cell) return;

  if (cell.classList.contains('add')) {
    addStudent();
    return;
  }

  const student = students.find((s) => s.id === Number(cell.dataset.id));
  if (!student) return;

  if (button.classList.contains('toggle')) act('/api/toggle', { id: student.id });
  else if (button.dataset.act === 'edit') startEdit(student);
  else if (button.dataset.act === 'info') openStudentDialog(student.id);
  else if (button.dataset.act === 'delete') removeStudent(student);
}

// 목적: 학생 이름 수정을 시작합니다.
// 이유: 칸 안에서 바로 고치게 하려는 것입니다.
// 방법: editingId를 잡고 다시 그리면 해당 칸이 입력창으로 나옵니다.
function startEdit(student) {
  editingId = student.id;
  render();
}

// 목적: 입력한 이름을 저장하고 수정 상태를 끝냅니다.
// 이유: Enter와 blur가 연달아 불려도 한 번만 처리해야 합니다(다시 그리면서 입력창이 사라질 때 blur가 또 옵니다).
// 방법: editingId가 이미 다르면 바로 반환. 바뀐 이름이면 화면에 먼저 반영하고 서버에 보냅니다(공백뿐이면 버림). 서버 응답이 실패하면 다음 폴링이 원래 이름으로 되돌립니다. 방금 추가한 학생이면 이름을 보낸 뒤 부·학년 고르기 창을 엽니다(afterAdd).
async function commitEdit(id, value) {
  if (editingId !== id) return;
  editingId = null;
  const student = students.find((s) => s.id === id);
  const name = value.trim();
  let renamed = null;
  if (student && name && name !== student.name) {
    student.name = name;
    renamed = act('/api/rename', { id, name });
  }
  render();
  await renamed;
  afterAdd(id);
}

// 목적: 이름 수정을 저장 없이 끝냅니다.
// 이유: Esc로 실수를 되돌릴 수 있어야 합니다.
// 방법: commitEdit과 같은 중복 호출 방어 후 editingId만 풀고 다시 그립니다. 방금 추가한 학생이면 부·학년 고르기 창을 엽니다(afterAdd).
function cancelEdit(id) {
  if (editingId !== id) return;
  editingId = null;
  render();
  afterAdd(id);
}

// 목적: 방금 추가한 학생의 이름을 마치면 학원 명부의 부와 학년을 묻습니다.
// 이유: 현황판에서 추가한 학생은 그 자리에서 부와 학년을 골라 명부의 학년 순서 자리에 적습니다(결정 8).
// 방법: 추가한 학생이 아니면 아무것도 하지 않습니다. 명부를 첨부했고 다른 창이 열려 있지 않을 때만 그 학생 하나로 부·학년 고르기 창을 엽니다.
function afterAdd(id) {
  if (addedId !== id) return;
  addedId = null;
  if (state && state.register.file && !document.querySelector('dialog[open]')) openPlace([id]);
}

// 목적: 수정을 마친 학생 칸의 토글 버튼으로 포커스를 돌려줍니다.
// 이유: 칸을 다시 만들면 포커스가 body로 빠져 키보드 사용자가 자리를 잃습니다.
// 방법: Enter/Esc로 끝낼 때만 호출합니다(blur로 끝났으면 사용자가 다른 곳을 누른 것이라 건드리지 않습니다).
function focusToggle(id) {
  const toggle = grid.querySelector(`[data-id="${id}"] .toggle`);
  if (toggle) toggle.focus();
}

// 목적: 새 학생을 명단 끝에 넣고 바로 이름을 입력하게 합니다.
// 이유: 붙여넣기 뒤에 한 명씩 추가하는 경로입니다(DEC-12). 반을 고른 상태면 그 반에 넣어야 바로 보입니다.
// 방법: 서버에 추가 요청(고른 반 포함) → 응답 상태를 반영 → 새 학생이 있는 페이지로 이동 → 수정 상태로 렌더. 이름을 마치면 부·학년을 묻도록 그 학생 id를 기억합니다(afterAdd).
async function addStudent() {
  try {
    const next = await api('/api/add', classFilter === 'all' ? {} : { classId: classFilter });
    editingId = null;
    applyState(next);
    editingId = next.id;
    addedId = next.id;
    page = Math.floor((visibleStudents().length - 1) / PER_PAGE);
    render();
  } catch (e) {
    showToast(e.message, 4000, 'error');
  }
}

// 목적: 잘못 등록한 학생을 명단과 기록에서 지웁니다.
// 이유: 지우면 되돌릴 수 없고 그 학생의 출석 기록도 함께 사라집니다(DEC-11). 학원을 그만둔 학생은 퇴원으로 처리합니다.
// 방법: confirm으로 한 번 확인한 뒤 서버에 삭제를 요청합니다(페이지는 render가 범위로 보정).
function removeStudent(student) {
  if (!confirm(`'${student.name}' 학생을 삭제할까요?\n출석 기록도 함께 지워지고 되돌릴 수 없습니다.\n학원을 그만둔 학생이면 '정보'에서 퇴원 처리를 해 주세요.`)) return;
  act('/api/delete', { id: student.id });
}

// 목적: 학생의 번호·반·오늘 시각·퇴원 창을 엽니다.
// 이유: 칸에는 버튼을 많이 둘 수 없어서, 자주 쓰지 않는 설정은 창 하나에 모읍니다. 오늘 시각도 칸에 버튼을 더하지 않고 이 창에 두었습니다(2026-12-17 개발자 답).
// 방법: 열 학생 id를 기억하고, 창 내용을 그린 뒤 번호 칸에 지금 번호를 넣고 앞의 번호 오류 문구를 지운 뒤 창을 엽니다. 오늘 방문은 연 뒤에 서버에서 읽어 그립니다.
function openStudentDialog(id) {
  dialogStudentId = id;
  const student = students.find((s) => s.id === id);
  phoneInput.value = student && student.phone ? student.phone : '';
  phoneError.textContent = '';
  drawStudentDialog();
  studentDialog.showModal();
  loadToday(id);
}

// 목적: 한 학생의 하루 방문 목록을 서버에서 읽습니다.
// 이유: 현황판 상태에는 학생마다 마지막 방문만 있습니다. 창을 열 때와 저장 직전에 같은 방법으로 읽어야 둘을 비교할 수 있습니다.
// 방법: 그 날짜가 든 달의 기록(/api/records?month=)을 받아 그 날짜와 학생의 방문만 꺼냅니다. 없으면 빈 목록입니다.
async function fetchVisits(date, id) {
  const data = await api(`/api/records?month=${date.slice(0, 7)}`);
  return data.days[date]?.[id] ?? [];
}

// 목적: 정보 창에 학생의 오늘 방문을 시각 입력 줄로 그립니다.
// 이유: 학원이 기록 화면을 열지 않고 현황판에서 시각을 고치길 원했습니다(BOARD-REQUESTS R1). 오늘만 고치고, 다른 날짜는 기록 화면에서 고칩니다(2026-12-17 개발자 답).
// 방법: 서버의 오늘(state.today) 방문을 읽어 todayOpened에 기억하고 줄을 만듭니다. 기록이 없으면 빈 줄 하나로 시작합니다. 읽는 사이 창을 닫거나 다시 열었으면 그리지 않습니다. 읽지 못하면 사유를 창 안에 보입니다.
async function loadToday(id) {
  const ticket = ++todayLoad;
  const date = state.today;
  todayOpened = null;
  todayRowsEl.replaceChildren();
  todayError.textContent = '';
  let visits;
  try {
    visits = await fetchVisits(date, id);
  } catch (e) {
    if (ticket === todayLoad) todayError.textContent = e.message;
    return;
  }
  if (ticket !== todayLoad || !studentDialog.open) return;
  todayOpened = { id, date, visits };
  for (const v of visits) addTodayRow(v.in, v.out ?? '');
  if (visits.length === 0) addTodayRow('', '');
}

// 목적: 오늘 시각 칸에 방문 한 줄(등원, 하원, 삭제)을 더합니다.
// 이유: 하루에 두 번 온 학생도 있습니다. 기록 화면의 고치기 창과 같은 모양이라 교사가 따로 배울 것이 없습니다.
// 방법: time 입력 두 개와 삭제 버튼을 만듭니다. MAX_VISITS(10)줄을 넘기지 않습니다.
function addTodayRow(inTime, outTime) {
  if (todayRowsEl.children.length >= MAX_VISITS) return;
  const row = document.createElement('div');
  row.className = 'visit-row';
  const field = (role, label, value) => {
    const wrap = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'time';
    input.className = 'field';
    input.value = value;
    input.dataset.role = role;
    wrap.append(`${label} `, input);
    return wrap;
  };
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'btn danger';
  remove.textContent = '삭제';
  remove.addEventListener('click', () => row.remove());
  row.append(field('in', '등원', inTime), field('out', '하원', outTime), remove);
  todayRowsEl.append(row);
}

// 목적: 정보 창에서 고친 오늘 방문을 저장합니다.
// 이유: 저장은 그날 목록을 통째로 바꿉니다. 창을 연 사이 출석 기기로 들어온 출석을 덮어쓰면 그 출석이 말없이 사라지므로 막습니다(2026-12-17 개발자 답).
// 방법: 등원이 빈 줄은 빼고, 모두 비었으면 confirm으로 묻습니다. 저장 직전에 오늘 방문을 다시 읽어 창을 열 때와 다르면 저장하지 않고 다시 열라고 알립니다. 같으면 /api/records/edit로 보내 새 상태를 그리고, 서버가 순서나 형식을 거절하면 그 사유를 창 안에 보입니다. 저장한 목록이 다음 비교의 기준입니다. 저장하는 동안 다시 누르면 무시합니다. 두 번째 누름이 첫 저장을 새 출석으로 잘못 볼 수 있어서입니다. 저장했으면 true, 아니면 false를 돌려줘 창을 닫을 때 닫아도 되는지 알 수 있게 합니다.
async function saveToday() {
  const opened = todayOpened;
  if (!opened || todaySaving) return false;
  const visits = readTodayRows();
  if (visits.length === 0 && !confirm('오늘 기록을 모두 지울까요?')) return false;
  todayError.textContent = '';
  todaySaving = true;
  try {
    const current = await fetchVisits(opened.date, opened.id);
    if (JSON.stringify(current) !== JSON.stringify(opened.visits)) {
      todayError.textContent = TODAY_CHANGED;
      return false;
    }
    applyState(await api('/api/records/edit', { date: opened.date, id: opened.id, visits }));
    if (todayOpened === opened) todayOpened = { ...opened, visits };
    showToast('시각을 저장했어요.', 2500, 'info');
    return true;
  } catch (e) {
    todayError.textContent = e.message;
    return false;
  } finally {
    todaySaving = false;
  }
}

// 목적: 정보 창의 오늘 시각 줄을 방문 목록({ in, out })으로 읽습니다.
// 이유: 저장(saveToday)과 "고친 시각이 있는지" 확인(todayDirty)이 같은 목록을 만들어야 비교가 어긋나지 않습니다.
// 방법: 줄마다 등원과 하원 입력값을 읽고, 하원이 비면 null로 둡니다. 등원이 빈 줄은 뺍니다.
function readTodayRows() {
  return [...todayRowsEl.children]
    .map((row) => ({ in: row.querySelector('[data-role="in"]').value, out: row.querySelector('[data-role="out"]').value || null }))
    .filter((v) => v.in !== '');
}

// 목적: 정보 창의 오늘 시각 줄이 창을 열 때 읽은 방문과 달라졌는지 알려 줍니다.
// 이유: 시각을 고치고 "시각 저장" 없이 닫으면 고친 것이 사라지므로, 닫을 때 물어야 하는지 가립니다.
// 방법: 열 때 기억한 방문(todayOpened.visits)과 지금 줄의 목록을 JSON 문자열로 비교합니다. 아직 읽지 못했으면 달라진 것이 없다고 봅니다.
function todayDirty() {
  return todayOpened !== null && JSON.stringify(readTodayRows()) !== JSON.stringify(todayOpened.visits);
}

// 목적: 학생 창의 제목과 반 체크 상자를 그립니다.
// 이유: 반 목록이나 학생 이름이 바뀌면 창도 맞춰야 합니다.
// 방법: 반마다 체크 상자를 만들고, 학생이 속한 반은 체크합니다. 학생이 사라졌으면 창을 닫습니다.
function drawStudentDialog() {
  const student = students.find((s) => s.id === dialogStudentId);
  if (!student) {
    studentDialog.close();
    return;
  }
  studentTitle.textContent = student.name;
  studentClassesEl.replaceChildren();
  for (const c of state.classes) {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = String(c.id);
    box.checked = student.classIds.includes(c.id);
    label.append(box, ` ${c.name}`);
    studentClassesEl.append(label);
  }
  studentNoClass.hidden = state.classes.length > 0;
}

// 목적: 학생 창의 번호를 저장합니다. "번호 저장", Enter, 창을 닫을 때가 모두 이 함수를 씁니다.
// 이유: 번호가 있어야 출석 기기로 출석할 수 있습니다. 같은 번호를 쓰는 형제자매도 있어서 막지 않고 알리기만 합니다. 서버가 거절한 사유는 토스트가 아니라 창 안(번호 칸 아래)에 보여야, 창을 닫으려던 교사가 창이 왜 안 닫히는지 봅니다(2026-12-23 R4).
// 방법: /api/phone에 보내 새 상태를 그립니다. 서버가 같은 번호가 있다고 하면 안내를 띄웁니다. 저장되면 번호 칸을 서버가 다듬은 번호(숫자만)로 바꿔, 같은 번호를 다시 보내지 않게 합니다. 저장했으면 응답을, 거절당했으면 null을 돌려줍니다.
async function savePhone() {
  phoneError.textContent = '';
  let data;
  try {
    data = await api('/api/phone', { id: dialogStudentId, phone: phoneInput.value });
  } catch (e) {
    phoneError.textContent = e.message;
    return null;
  }
  applyState(data);
  const student = students.find((s) => s.id === dialogStudentId);
  phoneInput.value = student && student.phone ? student.phone : '';
  if (data.duplicatePhone) showToast('같은 번호의 학생이 있어요. 형제자매라면 그대로 두셔도 돼요.', 6000, 'info');
  else showToast('번호를 저장했어요.', 2500, 'info');
  return data;
}

// 목적: 정보 창을 닫습니다. "닫기"와 Esc가 모두 이 함수로 옵니다.
// 이유: 원장은 저장 버튼이 없다고 여겨 번호를 쓰고 그냥 "닫기"를 눌렀고, 번호가 말없이 사라졌습니다(2026-12-23 R4). 반은 체크 즉시 저장되니, 번호도 닫을 때 저장합니다. 오늘 시각은 저장이 그날 기록을 통째로 바꾸고 덮어쓰기 방어가 있어서, 말없이 저장하지 않고 묻습니다(개발자 답 2026-12-23).
// 방법: 번호 칸이 비어 있지 않고 저장된 번호와 다르면 savePhone을 부르고, 거절당하면 창을 닫지 않습니다(사유는 창 안에 보임). 번호 칸을 비운 채 닫는 것은 지우려는 뜻으로 보지 않습니다. 지우려면 "번호 저장"입니다. 오늘 시각이 달라졌으면 confirm으로 묻고, 확인이면 saveToday로 저장하며 저장하지 못하면 닫지 않고, 취소면 저장하지 않고 닫습니다. 처리 중에 다시 불리면 무시합니다.
async function closeStudentDialog() {
  if (studentClosing) return;
  studentClosing = true;
  try {
    const student = students.find((s) => s.id === dialogStudentId);
    const typed = phoneInput.value.trim();
    if (student && typed !== '' && typed !== (student.phone ?? '') && !(await savePhone())) return;
    if (todayDirty() && confirm("저장하지 않은 시각이 있어요.\n저장할까요? '취소'를 누르면 저장하지 않고 닫아요.") && !(await saveToday())) return;
    studentDialog.close();
  } finally {
    studentClosing = false;
  }
}

// 목적: 학생 창의 반 체크 상자가 바뀌면 바로 저장합니다.
// 이유: 저장 버튼을 따로 누르지 않아도 되게 합니다.
// 방법: 체크된 반 id를 모두 모아 /api/assign으로 보냅니다.
function saveClasses() {
  const classIds = [...studentClassesEl.querySelectorAll('input:checked')].map((box) => Number(box.value));
  act('/api/assign', { id: dialogStudentId, classIds });
}

// 목적: 학원을 그만둔 학생을 퇴원 처리합니다.
// 이유: 현황판과 출석 기기에서는 빼되, 상담용 기록은 남겨야 합니다(DEC-11).
// 방법: 번호가 지워진다는 것을 confirm으로 알린 뒤 /api/leave를 보내고 창을 닫습니다.
async function leaveStudent() {
  const student = students.find((s) => s.id === dialogStudentId);
  if (!student) return;
  if (!confirm(`'${student.name}' 학생을 퇴원 처리할까요?\n현황판과 출석 기기에서 빠지고 번호는 지워져요. 기록은 남아요.`)) return;
  const data = await act('/api/leave', { id: student.id });
  if (data) studentDialog.close();
}

// 목적: 반 관리 창의 반 목록을 그립니다.
// 이유: 반 이름을 바꾸거나 지우는 곳입니다.
// 방법: 반마다 이름 입력칸, 이름 저장, 삭제 버튼을 만듭니다. 버튼에는 data-act와 data-id를 둡니다.
function drawClassList() {
  classListEl.replaceChildren();
  if (state.classes.length === 0) {
    const empty = document.createElement('li');
    empty.textContent = '아직 반이 없어요.';
    classListEl.append(empty);
    return;
  }
  for (const c of state.classes) {
    const item = document.createElement('li');
    const input = document.createElement('input');
    input.className = 'field grow';
    input.value = c.name;
    input.maxLength = 20;
    input.setAttribute('aria-label', `${c.name} 반 이름`);
    const count = students.filter((s) => !s.left && s.classIds.includes(c.id)).length;
    const meta = document.createElement('span');
    meta.textContent = `${count}명`;
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'btn';
    rename.textContent = '이름 저장';
    rename.dataset.act = 'rename';
    rename.dataset.id = String(c.id);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn danger';
    remove.textContent = '삭제';
    remove.dataset.act = 'delete';
    remove.dataset.id = String(c.id);
    item.append(input, meta, rename, remove);
    classListEl.append(item);
  }
}

// 목적: 반 관리 창의 버튼(이름 저장, 삭제)을 처리합니다.
// 이유: 반을 지우면 학생들의 반 표시도 함께 빠지니 확인이 필요합니다.
// 방법: 이벤트 위임. 이름 저장은 같은 줄의 입력값을 보내고, 삭제는 confirm 후 보냅니다.
function onClassListClick(event) {
  const button = event.target.closest('button[data-act]');
  if (!button) return;
  const id = Number(button.dataset.id);
  const found = state.classes.find((c) => c.id === id);
  if (!found) return;
  if (button.dataset.act === 'rename') {
    const name = button.closest('li').querySelector('input').value;
    act('/api/classes/rename', { id, name });
  } else if (confirm(`'${found.name}' 반을 삭제할까요?\n학생은 그대로 있고, 이 반 표시만 빠져요.`)) {
    act('/api/classes/delete', { id });
  }
}

// 목적: 새 반을 만듭니다.
// 이유: 타임(반)별로 현황판과 기록을 나눠 봐야 합니다.
// 방법: 입력한 이름을 보내고, 성공하면 입력칸을 비우고 목록을 바로 다시 그립니다. Enter로 추가하면 포커스가 입력칸에 남아 refreshDialogs가 목록을 건너뛰기 때문입니다.
async function addClass() {
  const data = await act('/api/classes/add', { name: classNewInput.value });
  if (!data) return;
  classNewInput.value = '';
  drawClassList();
}

// 목적: 퇴원생 창의 목록을 그립니다.
// 이유: 퇴원생은 현황판에 없어서, 다시 다니게 된 학생을 복귀시킬 곳이 필요합니다.
// 방법: 퇴원한 학생마다 이름과 복귀 버튼을 만듭니다.
function drawLeftList() {
  leftListEl.replaceChildren();
  const left = students.filter((s) => s.left);
  if (left.length === 0) {
    const empty = document.createElement('li');
    empty.textContent = '퇴원한 학생이 없어요.';
    leftListEl.append(empty);
    return;
  }
  for (const s of left) {
    const item = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'grow';
    name.textContent = s.name;
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'btn';
    back.textContent = '복귀';
    back.dataset.id = String(s.id);
    item.append(name, back);
    leftListEl.append(item);
  }
}

// 목적: 번호를 앞 세 자리와 뒤 네 자리만 남기고 '010-****-1234'처럼 가립니다. 번호가 없으면 빈 글을 돌려줍니다.
// 이유: 학생 명단 전체 팝업은 모든 학생의 번호를 한 화면에 모아 TV에 보입니다. 번호는 개발자 답(2026-12-24)대로 가려서 보이고, 전체는 학생별 "정보"에서 봅니다.
// 방법: 서버가 저장하는 번호는 숫자만 9~11자리(cleanPhone)라서, 앞 3자리와 뒤 4자리를 잘라 별표 네 개를 끼웁니다.
function maskPhone(phone) {
  return phone ? `${phone.slice(0, 3)}-****-${phone.slice(-4)}` : '';
}

// 목적: 학생 명단 전체 팝업의 안내 글과 이름 | 반 | 번호 표를 그립니다.
// 이유: 원장이 현황판에 있는 학생을 한눈에 확인할 수 있어야 합니다(R8). 퇴원생은 현황판처럼 뺍니다. 폴링이 2초마다 불러도 줄이 같으면 건드리지 않아야 훑어보던 스크롤이 맨 위로 돌아가지 않습니다.
// 방법: 퇴원하지 않은 학생을 이름 가나다순(같으면 id 순)으로 세워 이름, 반 이름(반 목록 순서, 쉼표로 잇기), 가린 번호의 줄을 만들고, 지난번 줄과 같으면 멈춥니다. 다르면 지금 스크롤 위치를 기억해 다시 그린 뒤 되돌립니다. 모든 글은 textContent로 넣습니다.
function drawRosterAll() {
  const lines = students
    .filter((s) => !s.left)
    .sort((a, b) => a.name.localeCompare(b.name, 'ko') || a.id - b.id)
    .map((s) => [s.name, classNamesOf(s, shownClasses).join(', '), maskPhone(s.phone)]);
  const key = JSON.stringify(lines);
  if (key === drawnRosterAllKey) return;
  drawnRosterAllKey = key;
  const scrolled = rosterAll.scrollTop;
  rosterAll.replaceChildren();
  if (lines.length === 0) {
    rosterAllNote.textContent = '';
    addPreviewLine('학생이 없어요.', rosterAll);
    return;
  }
  rosterAllNote.textContent = `학생 ${lines.length}명. 번호는 가려서 보여요. 전체 번호는 학생 칸의 "정보"에서 확인해 주세요.`;
  const table = document.createElement('table');
  table.className = 'result-table';
  const head = table.createTHead().insertRow();
  for (const title of ['이름', '반', '번호']) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = title;
    head.append(th);
  }
  const body = table.createTBody();
  for (const line of lines) {
    const tr = body.insertRow();
    for (const cell of line) tr.insertCell().textContent = cell;
  }
  rosterAll.append(table);
  rosterAll.scrollTop = scrolled;
}

// 목적: 표 글자(명단 텍스트 파일)를 줄과 칸으로 나눕니다.
// 이유: 엑셀은 칸 안에 줄바꿈이나 따옴표가 있으면 그 칸을 따옴표로 감쌉니다. 줄바꿈으로만 나누면 한 칸이 두 학생으로 쪼개집니다. 텍스트 파일은 탭 대신 쉼표로 칸을 나눈 것도 있습니다.
// 방법: 글자를 차례로 읽습니다. 칸은 sep(기본 탭)으로 나눕니다. 따옴표로 시작한 칸은 닫는 따옴표까지 한 칸이고, 안의 "" 는 " 하나입니다. 칸 안의 줄바꿈은 공백으로 바꿉니다.
function parseTsv(text, sep = '\t') {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch === '\r' || ch === '\n' ? ' ' : ch;
      }
    } else if (ch === '"' && cell === '') {
      quoted = true;
    } else if (ch === sep) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell.trim());
    rows.push(row);
  }
  return rows;
}

// 목적: 칸 글자 하나가 휴대폰번호 하나인지, 번호 둘 이상이 한 칸에 든 것인지 가립니다.
// 이유: 번호 칸을 값으로 찾을 때와 한 칸에 번호가 둘인 줄(고르는 창)을 알아볼 때 같은 기준을 씁니다. 한 칸에 번호가 둘이면 숫자가 18~22자리가 되어, 이전에는 번호 칸 전체가 말없이 버려졌습니다(2026-12-23 피드백).
// 방법: 숫자만 남겨 9~11자리면 'one'입니다. 아니면 0으로 시작하는 번호 모양(지역번호, 앞 3~4자리, 뒤 4자리. 사이는 하이픈·점·공백 가능)이 둘 이상 찾아질 때 'many'이고, 그 밖은 ''입니다.
function phoneKind(value) {
  const digits = value.replace(/\D/g, '');
  if (digits.length >= 9 && digits.length <= 11) return 'one';
  return numbersIn(value).length >= 2 ? 'many' : '';
}

// 목적: 칸 글자 안의 휴대폰번호를 글자 그대로 모두 찾습니다.
// 이유: 번호가 둘인 칸에서 고를 후보를 보여 줘야 합니다. 구분 글자(/, 쉼표, 공백, 줄바꿈)는 파일마다 다릅니다.
// 방법: 0으로 시작하는 번호 모양을 정규식으로 차례로 찾습니다. 붙어 있는 두 번호(01011112222…)도 11자리씩 나뉩니다.
function numbersIn(value) {
  return value.match(/0\d{1,2}[-.\s]?\d{3,4}[-.\s]?\d{4}/g) ?? [];
}

// 목적: 명단 파일에서 읽은 표(줄마다 칸 목록)를 [이름, 번호, 반] 행으로 바꿉니다.
// 이유: 학원 명단에는 학교·학년 같은 다른 칸도 있고(DEC-12), '번호'라는 이름의 칸이 휴대폰이 아니라 줄 번호일 때도 있습니다. 엑셀은 숫자로 저장한 번호의 맨 앞 0을 지웁니다(01012345678 → 1012345678). 제목 줄을 알아보지 못하면 번호와 반을 말없이 버리고 이름만 넣던 결함(R5, 2026-12-23 피드백)을 고치려고, 제목 줄을 찾는 범위와 낱말을 넓히고 못 찾았을 때의 짐작과 알림을 더했습니다(2026-12-24 개발자 답 (가)~(바)).
// 방법: 값이 있는 줄 가운데 위쪽 HEADER_SCAN_LINES(5)줄에서 이름 제목이 든 줄을 찾으면 제목 줄이고, 그 위 줄은 건너뜁니다. 이름 제목은 칸 글자가 이름·성명·성함·학생명·원생명·학생과 똑같은 것이고, 맨 윗줄은 이름·성명·성함이 들어 있는 것도 됩니다. 학생명·원생명은 똑같을 때만 보는데, 표 제목 '2026 원생 명단'의 공백을 지우면 '원생명단'이 되어 '원생명'이 들어 있기 때문입니다. 맨 윗줄이 아닌 줄도 똑같을 때만 보아 이름에 '이름'이 든 학생 줄을 제목으로 오인하지 않게 합니다. 번호 칸은 휴대폰·전화·연락처·HP 같은 제목을 먼저 보고, 그다음 '번호'가 든 제목을 보며, 값이 휴대폰번호처럼 보이는 칸만 고릅니다. 제목으로 못 찾으면 이름·반이 아닌 칸 가운데 값이 휴대폰번호처럼 보이는 첫 칸을 번호 칸으로 짐작합니다(phoneGuessed). 제목 줄이 없으면 번호 칸이 아니고 숫자만 든(줄 번호) 칸도 아닌 첫 칸을 이름으로 짐작하고, 반은 짐작하지 않습니다. 번호 칸 값이 0이 아닌 숫자로 시작하는 9~10자리 숫자뿐이면 앞에 0을 붙입니다. 우리나라 전화번호는 모두 0으로 시작합니다. 번호가 둘 든 칸은 그대로 두고 multi에 후보를 적어 둡니다(서버가 읽지 못한 줄로 돌리면 고르는 창이 그 자리를 채웁니다). 이름이 빈 줄은 건너뜁니다. lines는 빈 자리가 있는 배열일 수 있고, 줄 번호는 배열의 자리(엑셀의 행 번호)를 따릅니다.
function parsePaste(lines) {
  const filled = [];
  lines.forEach((cells, index) => {
    if (cells !== undefined && cells.some((c) => c !== '')) filled.push(index);
  });
  const strip = (cell) => cell.replace(/\s/g, '');
  const NAME_WORDS = ['이름', '성명', '성함', '학생명', '원생명', '학생'];
  const isNameTitle = (title, exact) => NAME_WORDS.includes(title) || (!exact && /이름|성명|성함/.test(title));
  let headerAt = -1;
  filled.slice(0, HEADER_SCAN_LINES).some((index, n) => {
    if (!lines[index].some((cell) => isNameTitle(strip(cell), n > 0))) return false;
    headerAt = index;
    return true;
  });
  const hasHeader = headerAt !== -1;
  const exact = hasHeader && headerAt !== filled[0];
  const titles = hasHeader ? lines[headerAt].map(strip) : [];
  const dataLines = filled.filter((index) => (hasHeader ? index > headerAt : true));
  const columnCount = Math.max(0, ...dataLines.map((index) => lines[index].length));
  const valuesAt = (col) => dataLines.map((index) => lines[index][col] ?? '').filter((v) => v !== '');
  const looksLikePhones = (col) => {
    const values = valuesAt(col).filter((v) => /\d/.test(v));
    return values.length > 0 && values.filter((v) => phoneKind(v) !== '').length * 2 >= values.length;
  };
  let nameCol = hasHeader ? titles.findIndex((c) => isNameTitle(c, exact)) : -1;
  const classCol = hasHeader ? titles.findIndex((c, i) => i !== nameCol && (/타임|수업/.test(c) || /반$/.test(c))) : -1;
  const PHONE_TITLE = /폰|휴대|전화|연락|모바일|phone|mobile|cell|tel|contact|(^|[^a-z])h\.?p([^a-z]|$)/i;
  const phoneCandidates = [
    ...titles.flatMap((c, i) => (PHONE_TITLE.test(c) && i !== nameCol && i !== classCol ? [i] : [])),
    ...titles.flatMap((c, i) => (/번호/.test(c) && !PHONE_TITLE.test(c) && i !== nameCol && i !== classCol ? [i] : [])),
  ];
  let phoneCol = phoneCandidates.find(looksLikePhones) ?? -1;
  let phoneGuessed = false;
  if (phoneCol === -1) {
    for (let col = 0; col < columnCount; col++) {
      if (col === nameCol || col === classCol || !looksLikePhones(col)) continue;
      phoneCol = col;
      phoneGuessed = true;
      break;
    }
  }
  if (!hasHeader) {
    const numbering = (col) => valuesAt(col).every((v) => /^\d{1,4}$/.test(v));
    nameCol = 0;
    for (let col = 0; col < columnCount; col++) {
      if (col === phoneCol || numbering(col)) continue;
      nameCol = col;
      break;
    }
  }
  const phoneOf = (cells) => {
    const value = phoneCol === -1 ? '' : cells[phoneCol] ?? '';
    return /^[1-9]\d{8,9}$/.test(value) ? `0${value}` : value;
  };
  const rows = [];
  const lineNumbers = [];
  const multi = new Map();
  for (const index of dataLines) {
    const cells = lines[index];
    const name = cells[nameCol] ?? '';
    if (name === '') continue;
    const phone = phoneOf(cells);
    if (phoneKind(phone) === 'many') multi.set(rows.length, numbersIn(phone));
    rows.push([name, phone, classCol === -1 ? '' : cells[classCol] ?? '']);
    lineNumbers.push(index + 1);
  }
  return {
    rows,
    lineNumbers,
    hasHeader,
    headerLine: hasHeader ? headerAt + 1 : 0,
    skipped: hasHeader ? filled.filter((index) => index < headerAt).length : 0,
    nameCol,
    phoneCol,
    classCol,
    phoneGuessed,
    multi,
  };
}

// 목적: 첨부한 명단 파일(.xlsx, .txt)을 읽어 표(줄마다 칸 목록)로 돌려줍니다.
// 이유: 원장이 명단을 붙여넣는 대신 파일로 첨부합니다(2026-12-23 요청 4). 파일 내용은 이 브라우저에서만 읽고, 서버에는 붙여넣기 때처럼 [이름, 번호, 반] 행만 보냅니다(2026-12-23 개발자 결정 (가)).
// 방법: 크기와 이름 끝을 먼저 봅니다. .xlsx는 readXlsxRows로 첫 시트를 읽고, 실패하면 까닭(오류 이름)만 콘솔에 남기고 XLSX_UNREADABLE을 던집니다. .txt는 decodeText로 글자로 바꾼 뒤, 탭이 있거나 쉼표가 없으면 탭으로, 아니면 쉼표로 칸을 나눕니다. 안내 글은 Error의 message로 던집니다.
async function readRosterFile(file) {
  const isXlsx = /\.xlsx$/i.test(file.name);
  if (!isXlsx && !/\.txt$/i.test(file.name)) throw new Error('엑셀 파일(.xlsx)이나 텍스트 파일(.txt)만 첨부할 수 있습니다.');
  if (file.size > ROSTER_FILE_MAX) throw new Error('파일이 너무 큽니다. 학생 명단만 담긴 파일을 첨부해 주세요.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isXlsx) {
    const text = decodeText(bytes);
    return parseTsv(text, text.includes('\t') || !text.includes(',') ? '\t' : ',');
  }
  try {
    return await readXlsxRows(bytes);
  } catch (e) {
    console.warn('엑셀 명단 파일을 읽지 못했습니다.', e.name);
    throw new Error(XLSX_UNREADABLE);
  }
}

// 목적: 텍스트 파일의 바이트를 글자로 바꿉니다.
// 이유: 메모장은 UTF-8로, 예전 메모장과 일부 프로그램은 한글 Windows 기본 인코딩(euc-kr)으로, 엑셀의 '유니코드 텍스트'는 UTF-16으로 저장합니다.
// 방법: 맨 앞 BOM이 UTF-16이면 그대로 읽습니다. 아니면 UTF-8로 읽어 보고(BOM은 TextDecoder가 뺍니다), UTF-8이 아닌 바이트가 있어 실패하면 euc-kr로 읽습니다.
function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // UTF-8이 아니면 한글 Windows의 기본 인코딩으로 저장한 파일입니다
    return new TextDecoder('euc-kr').decode(bytes);
  }
}

// 목적: 엑셀 파일(.xlsx)의 첫 시트를 표(줄마다 칸 목록)로 읽습니다.
// 이유: 엑셀 읽기는 서버(lib/workbook.ts)에만 있었지만, 명단 파일은 서버로 보내지 않고 브라우저에서 읽습니다(2026-12-23 개발자 결정 (가)). 의존성은 더하지 않습니다(DEC-02).
// 방법: zip 목록(zipEntries)에서 _rels/.rels → 통합 문서 → 그 관계 파일을 따라 통합 문서 순서의 첫 시트와 공유 문자열을 찾아 DOMParser로 읽습니다. 칸 값은 공유 문자열(t="s"), 인라인 글자, 수식 결과 글자(t="str"), 그 밖은 <v> 글자입니다. 읽는 법(<rPh>)은 빼고, _xHHHH_ 글자 코드는 그 글자로, 칸 안 줄바꿈은 공백으로 바꿉니다. 줄은 엑셀 행 번호 - 1 자리에 두고, 값이 없는 줄은 비워 둡니다(빈 자리가 있는 배열).
async function readXlsxRows(bytes) {
  const entries = zipEntries(bytes);
  const part = async (name) => {
    const doc = new DOMParser().parseFromString(await zipText(bytes, entries.get(name)), 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error(`${name}: XML`);
    return doc;
  };
  const byTag = (node, tag) => [...node.getElementsByTagNameNS('*', tag)];
  const relations = async (from) => {
    const slash = from.lastIndexOf('/');
    const dir = from.slice(0, slash + 1);
    const rels = await part(`${dir}_rels/${from.slice(slash + 1)}.rels`);
    return byTag(rels, 'Relationship').map((r) => ({
      id: r.getAttribute('Id'),
      type: r.getAttribute('Type') ?? '',
      target: zipPath(dir, r.getAttribute('Target') ?? ''),
    }));
  };
  const text = (node) => byTag(node, 't').filter((t) => t.parentNode.localName !== 'rPh').map((t) => t.textContent).join('');
  const clean = (value) => value.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/[\r\n]+/g, ' ').trim();
  const main = (await relations('')).find((r) => r.type.endsWith('/officeDocument'));
  if (!main) throw new Error('통합 문서 없음');
  const workbook = await part(main.target);
  const rels = await relations(main.target);
  const sheetId = [...(byTag(workbook, 'sheet')[0]?.attributes ?? [])].find((a) => a.localName === 'id')?.value;
  const sheetRel = rels.find((r) => r.id === sheetId && r.type.endsWith('/worksheet'));
  if (!sheetRel) throw new Error('시트 없음');
  const sstRel = rels.find((r) => r.type.endsWith('/sharedStrings'));
  const strings = sstRel ? byTag(await part(sstRel.target), 'si').map(text) : [];
  const lines = [];
  let r = 0;
  for (const row of byTag(await part(sheetRel.target), 'row')) {
    r = Number(row.getAttribute('r') ?? r + 1);
    const cells = [];
    let col = 0;
    for (const c of byTag(row, 'c')) {
      const ref = /^([A-Z]+)\d+$/.exec(c.getAttribute('r') ?? '');
      col = ref ? [...ref[1]].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) : col + 1;
      const t = c.getAttribute('t');
      const v = byTag(c, 'v')[0]?.textContent ?? '';
      const value = t === 's' ? strings[Number(v)] ?? '' : t === 'inlineStr' ? text(c) : v;
      while (cells.length < col - 1) cells.push('');
      cells[col - 1] = clean(value);
    }
    if (!Number.isInteger(r) || r < 1) throw new Error('행 번호');
    if (cells.some((cell) => cell !== '')) lines[r - 1] = cells;
  }
  return lines;
}

// 목적: zip(엑셀 파일)의 중앙 디렉터리를 읽어 항목 이름별 위치를 돌려줍니다.
// 이유: 브라우저에는 zip 목록을 읽는 기능이 없습니다. 압축 풀기만 DecompressionStream이 합니다.
// 방법: 파일 끝에서 끝 레코드(0x06054b50)를 찾고, 거기 적힌 위치부터 항목마다 플래그, 압축 방식, 압축한 크기, 로컬 헤더 위치, 이름을 읽습니다. 모양이 다르면 Error를 던집니다.
function zipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('zip 끝 레코드 없음');
  const count = view.getUint16(end + 10, true);
  let p = view.getUint32(end + 16, true);
  const names = new TextDecoder();
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x02014b50) throw new Error('zip 항목 아님');
    const nameLength = view.getUint16(p + 28, true);
    entries.set(names.decode(bytes.subarray(p + 46, p + 46 + nameLength)), {
      flags: view.getUint16(p + 8, true),
      method: view.getUint16(p + 10, true),
      size: view.getUint32(p + 20, true),
      local: view.getUint32(p + 42, true),
    });
    p += 46 + nameLength + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
  }
  return entries;
}

// 목적: zip 항목 하나를 풀어 UTF-8 글자로 돌려줍니다.
// 이유: 엑셀 파일의 부분(XML)은 대개 deflate로 압축돼 있습니다.
// 방법: 로컬 헤더 뒤의 내용을 잘라, 방식 8이면 DecompressionStream('deflate-raw')로 풀고 방식 0이면 그대로 씁니다. 항목이 없거나, 암호가 걸렸거나, 다른 방식이면 Error를 던집니다.
async function zipText(bytes, entry) {
  if (!entry || entry.flags & 1 || (entry.method !== 0 && entry.method !== 8)) throw new Error('zip 항목을 풀 수 없음');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (entry.local + 30 > bytes.length || view.getUint32(entry.local, true) !== 0x04034b50) throw new Error('zip 로컬 헤더 없음');
  const start = entry.local + 30 + view.getUint16(entry.local + 26, true) + view.getUint16(entry.local + 28, true);
  const raw = bytes.subarray(start, start + entry.size);
  const data = entry.method === 8
    ? await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()
    : raw;
  return new TextDecoder().decode(data);
}

// 목적: 관계 파일의 Target을 zip 안 경로로 바꿉니다.
// 이유: Target은 관계 파일이 가리키는 부분의 폴더 기준 상대 경로(worksheets/sheet1.xml, ../x.xml)이거나 /로 시작하는 절대 경로입니다.
// 방법: /로 시작하면 앞의 /만 떼고, 아니면 dir에 붙인 뒤 .과 ..을 풉니다.
function zipPath(dir, target) {
  if (target.startsWith('/')) return target.slice(1);
  const parts = [];
  for (const piece of `${dir}${target}`.split('/')) {
    if (piece === '..') parts.pop();
    else if (piece !== '.' && piece !== '') parts.push(piece);
  }
  return parts.join('/');
}

// 목적: 첨부한 명단 파일을 읽어 서버에 보내고 결과 팝업을 저절로 띄웁니다. 아직 저장하지 않습니다.
// 이유: 추가하거나 바꿀 학생과 건너뛸 행을 확인한 뒤에만 명단이 바뀌어야 합니다(DEC-12, 2026-12-14 "가"안). 붙여넣기 칸 대신 파일을 받습니다(2026-12-23 요청 4). 읽을 수 없는 파일은 보여 줄 표가 없어, 팝업 없이 창 안에 까닭과 고치는 길만 적습니다(R7, 2026-12-24 개발자 답 (라)).
// 방법: 앞서 열린 결과 팝업을 닫고 지운 뒤, 읽은 파일 이름을 창 안에 적고 "삭제" 단추를 보입니다(읽을 수 없는 파일이어도 안내 글을 지울 수 있게). readRosterFile과 parsePaste로 행을 만들어 showPreview로 넘깁니다. 그사이 다른 파일을 고르거나 "삭제"를 누르면(rosterReads가 바뀜) 이 결과는 버립니다.
async function checkPaste(file) {
  const read = ++rosterReads;
  rosterApplyBtn.disabled = true;
  pastedRows = null;
  pastedUnresolved = 0;
  rosterResultDialog.close();
  rosterResult.replaceChildren();
  pastePreview.replaceChildren();
  addPreviewLine(`읽은 파일: ${file.name}`, pastePreview);
  rosterClearBtn.hidden = false;
  let lines;
  try {
    lines = await readRosterFile(file);
  } catch (e) {
    if (read === rosterReads) addPreviewLine(e.message, pastePreview);
    return;
  }
  if (read !== rosterReads) return;
  const parsed = parsePaste(lines);
  if (parsed.rows.length === 0) {
    addPreviewLine('명단 파일에서 학생 이름을 찾지 못했습니다.', pastePreview);
    addPreviewLine(`맨 위 ${HEADER_SCAN_LINES}줄 안에 '이름' 칸 제목이 있고, 그 아래 줄에 학생 이름이 있는지 확인해 주세요.`, pastePreview);
    return;
  }
  parsed.fileName = file.name;
  parsed.choice = new Map();
  await showPreview(parsed, read);
}

// 목적: 읽은 명단 행을 서버에 보내 계산한 결과를 팝업(#roster-result-dialog)에 그리고 저절로 엽니다. 창 안에는 한 줄 요약과 "결과 다시 보기"만 남깁니다. 아직 저장하지 않습니다.
// 이유: 원장이 결과를 한눈에 잡도록 읽은 표 전체와 읽지 못한 줄을 팝업에 보이고, 경고·번호 고르기·"적용하기"도 그 안에 모읍니다(R7, 2026-12-24 개발자 답 (가)~(마)). 번호가 둘인 줄에서 번호를 고르면 파일을 다시 읽지 않고 같은 행으로 결과만 다시 그려야 합니다(2026-12-24 개발자 답 (바)). 제목 줄을 못 찾아 번호나 반이 빠지는 것을 적용하기 전에 알려야 합니다(R5, (가)).
// 방법: 크기를 확인하고 /api/import/preview를 부릅니다. 실패하면 팝업 없이 failPreview로 창 안에 까닭을 적습니다. 그사이 다른 파일을 고르거나 다시 그리거나 "삭제"를 누르면(rosterReads가 바뀜) 이 결과는 버립니다. 답이 오면 팝업의 스크롤 위치를 기억한 채 지우고, 경고, 읽은 칸, 번호 고르기, 인원 수, 표, 읽지 못한 줄 순으로 그립니다. 번호 고르기는 표 위에 둡니다(아래에 두면 스크롤해야 보입니다). 읽지 못한 줄은 까닭이 '위 줄과 이름이 같아 건너뜁니다.'인 줄의 번호를 모아 첫 번째 자리에 한 줄로 보이고(R12), 다른 까닭은 줄마다 보입니다. 아직 고르지 않은 줄 수는 pastedUnresolved에 적고, 추가하거나 바꿀 학생이 있으면 "적용하기"를 켭니다. 팝업이 이미 열려 있으면 다시 열지 않아 겹치지 않습니다.
async function showPreview(parsed, read) {
  rosterApplyBtn.disabled = true;
  pastedRows = null;
  if (new Blob([JSON.stringify({ rows: parsed.rows })]).size > PASTE_BYTES_MAX) {
    failPreview(parsed, '한 번에 넣기에는 학생이 너무 많습니다. 명단을 두세 개의 파일로 나눠 하나씩 첨부해 주세요.');
    return;
  }
  let data;
  try {
    data = await api('/api/import/preview', { rows: parsed.rows });
  } catch (e) {
    if (read === rosterReads) failPreview(parsed, e.message, true);
    return;
  }
  if (read !== rosterReads) return;
  const scrolled = rosterResult.scrollTop;
  rosterResult.replaceChildren();
  const preview = data.preview;
  const unread = new Set(preview.bad.map((b) => b.line - 1));
  const withPhone = parsed.rows.filter((row, index) => row[1] !== '' && !unread.has(index)).length;
  if (!parsed.hasHeader) addPreviewWarning(NO_TITLE_WARNING);
  if (parsed.phoneCol === -1) addPreviewWarning(NO_PHONE_WARNING);
  addPreviewLine(`읽은 파일: ${parsed.fileName}`);
  const columns = [parsed.hasHeader || parsed.nameCol > 0 ? '이름' : '첫 칸(이름)'];
  if (parsed.phoneCol !== -1) columns.push('번호');
  if (parsed.classCol !== -1) columns.push('반');
  addPreviewLine(`가져올 칸: ${columns.join(', ')}`);
  if (parsed.skipped > 0) addPreviewLine(`제목 줄: ${parsed.headerLine}번째 줄(위쪽 ${parsed.skipped}줄은 건너뛰었어요)`);
  if (!parsed.hasHeader && parsed.nameCol > 0) addPreviewLine(`이름 칸: ${parsed.nameCol + 1}번째 칸(제목이 없어 짐작했어요)`);
  if (parsed.phoneGuessed) addPreviewLine(`번호 칸: ${parsed.phoneCol + 1}번째 칸(제목을 알아보지 못해 값을 보고 짐작했어요)`);
  if (parsed.hasHeader && parsed.classCol === -1) addPreviewLine("반 칸이 없어서 반은 넣지 않아요. 반을 넣으려면 제목이 '반'이나 '타임'인 칸을 만들어 주세요.");
  if (parsed.multi.size > 0) drawPhonePicks(parsed);
  addPreviewHeading(`학생 ${parsed.rows.length}명(번호가 있는 학생 ${withPhone}명)`);
  addPreviewLine(`추가할 학생 ${preview.add.length}명`);
  if (preview.update.length > 0) addPreviewLine(`번호나 반을 바꿀 학생 ${preview.update.length}명`);
  if (preview.exists.length > 0) addPreviewLine(`바뀌는 것이 없는 학생 ${preview.exists.length}명`);
  if (preview.left.length > 0) {
    addPreviewLine(`퇴원생이라 바꾸지 않을 학생 ${preview.left.length}명`);
    addPreviewLine('다시 다니면 위쪽 "퇴원생"에서 "복귀"를 누른 뒤 파일을 다시 첨부해 주세요.');
  }
  if (preview.missing.length > 0) {
    addPreviewLine(`명단 파일에 없는 학생 ${preview.missing.length}명`);
    addPreviewLine("명단 파일에 없는 학생은 바꾸지 않아요. 퇴원생일 경우, 학생 정보를 누르면 '퇴원 처리'를 눌러 퇴원시킬 수 있어요.");
  }
  drawRosterTable(parsed.rows);
  if (preview.bad.length > 0) {
    addPreviewHeading(`읽지 못한 줄 ${preview.bad.length}개`);
    const repeated = preview.bad.filter((b) => b.reason === DUPLICATE_NAME_REASON).map((b) => parsed.lineNumbers[b.line - 1]);
    let repeatedShown = false;
    for (const b of preview.bad) {
      if (b.reason === DUPLICATE_NAME_REASON) {
        if (!repeatedShown) addPreviewLine(`${repeated.join(', ')}번째 줄: ${DUPLICATE_NAME_REASON}`);
        repeatedShown = true;
        continue;
      }
      const index = b.line - 1;
      const unpicked = parsed.multi.has(index) && !parsed.choice.has(index);
      addPreviewLine(`${parsed.lineNumbers[index]}번째 줄: ${unpicked ? '한 칸에 번호가 둘이에요. 위에서 번호를 골라 주세요.' : b.reason}`);
    }
  }
  pastedUnresolved = [...parsed.multi.keys()].filter((index) => !parsed.choice.has(index)).length;
  if (preview.add.length > 0 || preview.update.length > 0) {
    pastedRows = parsed.rows;
    rosterApplyBtn.disabled = false;
  }
  drawResultSummary(parsed);
  if (!rosterResultDialog.open) rosterResultDialog.showModal();
  rosterResult.scrollTop = scrolled;
}

// 목적: 읽은 명단 행을 이름 | 번호 | 반 표로 팝업에 그립니다.
// 이유: 원장이 파일에서 읽은 내용을 한눈에 확인해야 합니다(R7, 2026-12-24 개발자 답 (가): 읽은 표 전체). 번호는 파일에 적힌 글자 그대로 보입니다.
// 방법: 머리 한 줄과 학생마다 한 줄을 만들고, 칸 글자는 모두 textContent로 넣습니다. 번호가 둘인 줄에서 고른 번호는 rows에 이미 들어 있습니다(choosePhone).
function drawRosterTable(rows) {
  const table = document.createElement('table');
  table.className = 'result-table';
  const head = table.createTHead().insertRow();
  for (const title of ['이름', '번호', '반']) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = title;
    head.append(th);
  }
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const cell of row) tr.insertCell().textContent = cell;
  }
  rosterResult.append(table);
}

// 목적: 명단 넣기 창 안의 미리보기 자리에 한 줄 요약과 "결과 다시 보기" 버튼을 둡니다.
// 이유: 자세한 결과는 팝업에 있고, 같은 내용이 두 번 나오면 헷갈립니다(R7, (다)). 팝업을 "닫기"로 닫아도 파일을 다시 고르지 않고 결과를 다시 볼 수 있어야 합니다((나)).
// 방법: 창 안 미리보기를 지우고 "읽은 파일: 이름 · 학생 N명"과 버튼을 둡니다. 버튼은 팝업이 닫혀 있을 때만 엽니다.
function drawResultSummary(parsed) {
  pastePreview.replaceChildren();
  addPreviewLine(`읽은 파일: ${parsed.fileName} · 학생 ${parsed.rows.length}명`, pastePreview);
  const again = document.createElement('button');
  again.id = 'roster-reopen';
  again.type = 'button';
  again.className = 'btn result-reopen';
  again.textContent = '결과 다시 보기';
  again.addEventListener('click', () => {
    if (!rosterResultDialog.open) rosterResultDialog.showModal();
  });
  pastePreview.append(again);
}

// 목적: 서버가 명단을 받지 않았을 때 팝업 없이 창 안에 까닭을 적습니다.
// 이유: 보여 줄 표가 없는데 팝업을 열면 빈 화면이 됩니다. 원장이 무엇을 고치면 되는지 까닭 밑에 짧게 적어야 합니다(R7, 2026-12-24 개발자 답 (라)).
// 방법: 열려 있을 수 있는 팝업(번호를 고르다 실패한 경우)을 닫고 비운 뒤, 창 안 미리보기를 파일 이름과 까닭으로 다시 씁니다. hint가 참이면 "파일을 고쳐 다시 첨부해 주세요."를 덧붙입니다. 이 메시지에는 이미 고치는 길이 든 것도 있어 hint를 따로 받습니다.
function failPreview(parsed, message, hint = false) {
  rosterResultDialog.close();
  rosterResult.replaceChildren();
  pastePreview.replaceChildren();
  addPreviewLine(`읽은 파일: ${parsed.fileName}`, pastePreview);
  addPreviewLine(message, pastePreview);
  if (hint) addPreviewLine('파일을 고쳐 다시 첨부해 주세요.', pastePreview);
}

// 목적: 한 칸에 번호가 둘 이상인 줄마다 어떤 번호를 넣을지 고르는 상자를 결과 팝업의 표 위에 그립니다.
// 이유: 둘 중 학생 본인 번호가 무엇인지는 파일만으로 알 수 없고, 출석 기기는 저장된 번호 뒤 4자리만 봅니다(2026-12-24 개발자 답 (바)). 고르지 않은 줄은 읽지 못한 줄로 남아 들어가지 않고, 파일을 다시 첨부하면 이 상자가 다시 뜹니다.
// 방법: 줄마다 fieldset에 후보 번호 라디오와 "번호 넣지 않기"를 둡니다. 번호는 파일에 적힌 글자 그대로 textContent로 보입니다(교사 PC 화면에만 열립니다). 이미 고른 값은 choice에서 읽어 체크하고, 바꾸면 choosePhone을 부릅니다.
function drawPhonePicks(parsed) {
  addPreviewHeading(`번호를 고를 줄 ${parsed.multi.size}개`);
  addPreviewLine('한 칸에 번호가 둘 이상이에요. 학생 본인 번호를 골라 주세요. 고르지 않으면 이 줄은 넣지 않아요.');
  for (const [index, numbers] of parsed.multi) {
    const box = document.createElement('fieldset');
    box.className = 'pick';
    const legend = document.createElement('legend');
    legend.textContent = `${parsed.lineNumbers[index]}번째 줄 ${parsed.rows[index][0]}`;
    box.append(legend);
    for (const number of [...numbers, '']) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = `pick-${index}`;
      input.checked = parsed.choice.get(index) === number;
      input.addEventListener('change', () => choosePhone(parsed, index, number));
      const text = document.createElement('span');
      text.textContent = number === '' ? '번호 넣지 않기' : number;
      label.append(input, text);
      box.append(label);
    }
    rosterResult.append(box);
  }
}

// 목적: 번호가 둘인 줄에서 고른 번호를 그 줄에 넣고 결과 팝업을 다시 그립니다.
// 이유: 고른 줄은 읽을 수 있는 줄이 되어 "추가할 학생"에 올라야 합니다. 다른 번호로 다시 고를 수도 있어야 합니다.
// 방법: choice에 고른 값('' 은 번호 넣지 않기)을 적고, 그 줄의 번호 칸을 고른 값으로 바꾼 뒤, 파일을 다시 읽지 않고 같은 행으로 showPreview를 부릅니다. rosterReads를 올려 앞서 보낸 요청의 결과는 버립니다.
async function choosePhone(parsed, index, number) {
  parsed.choice.set(index, number);
  parsed.rows[index][1] = number;
  await showPreview(parsed, ++rosterReads);
}

// 목적: 결과 팝업(기본)이나 창 안 미리보기 자리에 소제목 한 줄을 더합니다.
// 이유: 인원 수, 읽지 못한 줄을 나눠 보여 줍니다. 결과가 팝업으로 옮겨 가서(R7) 붙일 자리를 고를 수 있어야 합니다.
// 방법: h3를 textContent로 만들어 into(기본 rosterResult)에 붙입니다.
function addPreviewHeading(text, into = rosterResult) {
  const heading = document.createElement('h3');
  heading.textContent = text;
  into.append(heading);
}

// 목적: 결과 팝업(기본)이나 창 안 미리보기 자리에 글 한 줄을 더합니다.
// 이유: 학생 이름이 들어가는 글이라 innerHTML을 쓰지 않습니다. 창 안 한 줄 요약과 오류 안내는 창 쪽 자리에 붙입니다(R7).
// 방법: p를 textContent로 만들어 into(기본 rosterResult)에 붙입니다.
function addPreviewLine(text, into = rosterResult) {
  const line = document.createElement('p');
  line.textContent = text;
  into.append(line);
}

// 목적: 결과 팝업에 눈에 띄는 경고 한 줄을 더합니다.
// 이유: 제목 줄이나 번호 칸을 못 찾으면 번호와 반이 빠진 채 적용되므로, 일반 안내 글에 묻히면 안 됩니다(R5, 2026-12-24 개발자 답 (가)). 경고는 팝업 안에서 표와 함께 봅니다(R7, (마)).
// 방법: addPreviewLine과 같게 p를 textContent로 만들고 warn 클래스를 붙여 rosterResult에 붙입니다. 적용하기는 막지 않습니다.
function addPreviewWarning(text) {
  const line = document.createElement('p');
  line.className = 'warn';
  line.textContent = text;
  rosterResult.append(line);
}

// 목적: 결과 팝업에서 확인한 명단을 실제로 추가하고 바꿉니다.
// 이유: 서버가 같은 계산을 다시 해서, 그 사이 바뀐 명단에도 맞게 적용합니다. 파일에 없는 재원생은 바꾸지 않으므로, 퇴원생이면 교사가 직접 퇴원 처리하도록 알립니다(2026-12-16 답).
// 방법: 결과 팝업을 그릴 때 만든 행을 /api/import/apply로 보내고, 추가·바꿈 수를 토스트로 알립니다. 파일에 없는 학생이 있으면 오른쪽 아래 팝업을 띄웁니다. 번호를 고르지 않은 줄(서버가 읽지 못한 줄로 돌려 넣지 않은 줄)이 있으면 파일을 다시 첨부해 고를 수 있다고 팝업으로 알립니다. 그다음 창 안 요약과 결과 팝업을 비우고 "삭제" 단추를 숨기며, 팝업과 명단 넣기 창을 함께 닫습니다.
async function applyPaste() {
  if (!pastedRows) return;
  rosterApplyBtn.disabled = true;
  const unresolved = pastedUnresolved;
  const data = await act('/api/import/apply', { rows: pastedRows });
  if (!data) return;
  if (unresolved > 0) showNotice(`번호를 고르지 않은 줄이 ${unresolved}개 있어요. 파일을 다시 첨부하면 다시 고를 수 있어요.`);
  const { added, updated, missing } = data.imported;
  let done = '바뀐 학생이 없어요.';
  if (added > 0 && updated > 0) done = `${added}명을 추가하고 ${updated}명을 바꿨어요.`;
  else if (added > 0) done = `${added}명을 추가했어요.`;
  else if (updated > 0) done = `${updated}명을 바꿨어요.`;
  showToast(done, 4000, 'info');
  if (missing > 0) showNotice(`명단 파일에 없는 학생이 ${missing}명 있어요. 퇴원생일 경우, 학생 정보를 누르면 '퇴원 처리'를 눌러 퇴원시킬 수 있어요.`);
  pastePreview.replaceChildren();
  rosterResult.replaceChildren();
  pastedRows = null;
  rosterClearBtn.hidden = true;
  rosterResultDialog.close();
  pasteDialog.close();
}

// 목적: 고른 명단 파일과 읽은 결과를 화면에서 한 번에 비웁니다("삭제" 단추).
// 이유: 잘못 고른 파일을 거두려면 창을 닫고 다시 열어도 지난 결과가 남아 있어, 원장이 파일을 거둘 길이 없었습니다(R9 가, 2026-12-24 개발자 요청). 서버에는 저장된 것이 없어 화면 상태만 비우고, 이미 "적용하기"로 넣은 학생은 되돌리지 않습니다(개발자 답: 학생마다 있는 퇴원·삭제로 뺍니다).
// 방법: confirm으로 먼저 묻고 취소하면 아무것도 바꾸지 않습니다. 확인하면 rosterReads를 올려 아직 오지 않은 읽기·미리보기 결과를 버리게 하고, 결과 팝업을 닫고, 읽은 행(pastedRows)·번호 고르기 수·"적용하기"·창 안 요약·팝업 본문·파일 입력의 값을 비우고, 단추를 숨깁니다. 서버 요청은 보내지 않습니다.
function clearRoster() {
  if (!confirm("고른 명단 파일과 읽은 결과를 화면에서 지울까요?\n이미 '적용하기'로 넣은 학생은 그대로 있어요.")) return;
  rosterReads += 1;
  rosterApplyBtn.disabled = true;
  pastedRows = null;
  pastedUnresolved = 0;
  rosterResultDialog.close();
  rosterResult.replaceChildren();
  pastePreview.replaceChildren();
  rosterInput.value = '';
  rosterClearBtn.hidden = true;
}

// 목적: 학생 id로 지금 이름을 찾습니다.
// 이유: 명부 알림과 창은 id만 받고 이름은 현황판의 학생 목록에서 씁니다.
// 방법: 최신 상태의 학생 목록에서 찾고, 없으면(그사이 지움) '지운 학생'입니다.
function studentName(id) {
  return state.students.find((s) => s.id === id)?.name ?? '지운 학생';
}

// 목적: 'YYYY-MM-DD'를 '12월 18일'로 바꿉니다.
// 이유: 명부 알림은 현황판의 시계와 같은 말로 날짜를 적습니다.
// 방법: 월과 일을 숫자로 읽어 붙입니다.
function shortDate(date) {
  const [, m, d] = date.split('-').map(Number);
  return `${m}월 ${d}일`;
}

// 목적: 이름 목록을 알림 한 줄에 맞게 줄입니다.
// 이유: 학생이 많으면 팝업이 길어져 다른 알림을 가립니다.
// 방법: NOTICE_NAMES_MAX명까지 쉼표로 잇고, 넘으면 '외 n명'을 붙입니다.
function shortList(items) {
  const shown = items.slice(0, NOTICE_NAMES_MAX).join(', ');
  return items.length > NOTICE_NAMES_MAX ? `${shown} 외 ${items.length - NOTICE_NAMES_MAX}명` : shown;
}

// 목적: 시각 목록(등원, 하원, …)을 한 줄 글로 적습니다.
// 이유: 시각이 다른 칸에서 출석부와 명부의 시각을 나란히 보여 줍니다.
// 방법: 쉼표로 잇고, 비었으면 '빈칸'입니다.
function timesText(times) {
  return times.length ? times.join(', ') : '빈칸';
}

// 목적: 학원 명부의 상태가 바뀌면 오른쪽 아래에 알림 팝업을 띄웁니다. 켜자마자 지난번 기록을 몰아서 썼으면 화면 가운데에 큰 안내를 띄웁니다.
// 이유: 밀린 쓰기, 시각이 다른 칸, 줄을 정할 수 없는 학생, 지난 날짜에 줄이 없는 학생, 새 학생, 줄 없는 학생은 원장이 손써야 합니다(결정 4, 6, 7, 8, 16, 2026-12-18 질문 2, 2026-12-19 결함 3). 2초마다 같은 팝업이 뜨면 안 됩니다. 명부를 엑셀로 연 채 꺼서 기록이 늦게 들어간 까닭은 원장이 놓치지 않게 크게 알립니다(2026-12-23 요청 1).
// 방법: 서버가 carried를 보내면 이 화면에서 한 번만 큰 안내를 showModal로 엽니다. 종류마다 지난번 값(registerSeen)과 비교해 바뀌었고 비어 있지 않을 때만 띄웁니다. 현황판을 새로 열면 지난번 값이 비어 있어 남은 알림이 다시 뜹니다. 성공 팝업은 처음 받은 값을 기준으로, 그 뒤 성공 시각이 바뀔 때만 띄웁니다. 서버는 실패했던 쓰기가 성공했을 때만 그 시각을 바꿉니다(2026-12-19 결정). 읽을 수 없는 칸(unreadable)은 서버가 보내지 않습니다.
function noticeRegister() {
  const reg = state.register;
  if (reg.carried && !carriedShown) {
    carriedShown = true;
    carriedDialog.showModal();
  }
  const seen = (kind, key) => {
    if (registerSeen[kind] === key) return true;
    registerSeen[kind] = key;
    return key === '';
  };
  if (!seen('failure', reg.pending ? reg.pending.reason : '')) {
    showNotice(REGISTER_FAILURE[reg.pending.reason](reg.pending.since));
  }
  if (registerSeen.written === undefined) registerSeen.written = reg.written;
  else if (reg.written !== registerSeen.written) {
    registerSeen.written = reg.written;
    if (reg.written) showNotice(`학원 명부에 기록을 썼어요(${reg.written}).`, { kind: 'ok' });
  }
  const conflicts = reg.cells.filter((c) => c.reason === 'conflict');
  if (!seen('conflict', conflicts.map((c) => `${c.date}:${c.id}`).join(','))) {
    const list = shortList(conflicts.map((c) => `${studentName(c.id)} ${shortDate(c.date)}`));
    showNotice(`기록 화면과 학원 명부의 시각이 다른 칸이 ${conflicts.length}개 있어요(${list}). '명단 넣기'의 학원 명부에서 맞는 시각을 골라 주세요.`, {
      action: { label: '시각 고르기', onClick: openPaste },
    });
  }
  const nameIds = [...new Set(reg.cells.filter((c) => c.reason === 'name').map((c) => c.id))];
  if (!seen('name', nameIds.join(','))) {
    showNotice(`학원 명부에서 학생 줄을 정할 수 없는 학생이 ${nameIds.length}명 있어요(${shortList(nameIds.map(studentName))}). 같은 부에 같은 이름이 있으면 이름 뒤에 (초3)처럼 학년을 붙이고, 이미 붙였다면 학년 칸과 맞게 고쳐 주세요. 그동안 이 학생의 시각은 명부에 쓰지 않아요.`);
  }
  const rowless = reg.cells.filter((c) => c.reason === 'row');
  if (!seen('row', rowless.map((c) => `${c.date}:${c.id}`).join(','))) {
    showNotice(`학원 명부의 지난 날짜에 학생 줄이 없어 시각을 쓰지 못했어요(${shortList(rowless.map((c) => `${studentName(c.id)} ${shortDate(c.date)}`))}). 명부의 그 날짜에 학생을 넣어 주세요.`);
  }
  if (!seen('newStudents', reg.newStudents.map((s) => s.key).join('\n'))) {
    showNotice(`명부에 새 학생 ${reg.newStudents.length}명이 확인되었습니다. 추가할까요?`, {
      action: { label: '확인하기', onClick: openNewcomers },
    });
  }
  if (!seen('unplaced', reg.unplaced.join(','))) {
    showNotice(`명부에 줄이 없는 학생이 ${reg.unplaced.length}명 있어요. 부와 학년을 골라 주세요.`, {
      action: { label: '고르기', onClick: () => openPlace(state.register.unplaced) },
    });
  }
}

// 목적: 학생 명단 전체 팝업을 엽니다.
// 이유: "명단 넣기" 창의 "학생 명단 전체 확인하기" 단추가 누릅니다(R8).
// 방법: 지난번에 그린 줄을 잊게 해서 항상 새로 그린 뒤 엽니다. 팝업을 닫은 사이에 바뀐 학생이 남지 않게 하려는 것입니다.
function openRosterAll() {
  drawnRosterAllKey = null;
  openDialog(rosterAllDialog, drawRosterAll);
}

// 목적: 명단 넣기 창을 엽니다.
// 이유: 머리줄 버튼과 시각이 다른 칸 알림의 "시각 고르기"가 같은 창을 엽니다.
// 방법: 다른 창이 열려 있으면 닫고, 학원 명부 자리를 그린 뒤 엽니다.
function openPaste() {
  for (const open of document.querySelectorAll('dialog[open]')) open.close();
  drawnRegisterKey = null;
  openDialog(pasteDialog, drawRegister);
}

// 목적: 명단 넣기 창의 학원 명부 자리(첨부한 파일과 "제거", 파일 고르기, 후보, 밀린 쓰기, 확인할 것)를 그립니다.
// 이유: 원장은 이 창에서 명부를 첨부하고(결정 20), 시각이 다른 칸을 어느 쪽으로 맞출지 고릅니다(2026-12-18 질문 2). 파일 선택 창은 작업 표시줄 단추가 없어, 가려지면 Alt+Tab으로 찾게 안내합니다(2026-12-20 시험).
// 방법: 명부 상태가 지난번과 같으면 다시 그리지 않아, 누르는 사이에 버튼이 바뀌지 않습니다(drawDevices와 같은 까닭). 버튼에는 data-act와 필요한 값을 두고, 누르기는 onRegisterClick이 받습니다. 글은 모두 textContent로 넣습니다.
function drawRegister() {
  const reg = state.register;
  const names = reg.cells.map((c) => studentName(c.id));
  const key = JSON.stringify([reg, names]);
  if (key === drawnRegisterKey) return;
  drawnRegisterKey = key;
  const lines = [];
  const line = (text, className = '') => {
    const p = document.createElement('p');
    if (className) p.className = className;
    p.textContent = text;
    lines.push(p);
    return p;
  };
  const button = (text, act, data = {}) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn';
    b.textContent = text;
    b.dataset.act = act;
    Object.assign(b.dataset, data);
    return b;
  };
  const fileLine = line(reg.file ? `첨부한 파일: ${reg.file}` : '아직 첨부한 파일이 없어요.', 'strong');
  if (reg.file) fileLine.append(button('제거', 'detach'));
  if (reg.picking) line('파일 선택 창이 열려 있어요. 창에서 파일을 골라 주세요. 창이 보이지 않으면 Alt 키를 누른 채 Tab 키를 눌러 주세요.');
  if (reg.candidates.length) {
    line(reg.candidates.length > 1 ? '같은 파일이 여러 곳에 있어요. 첨부할 파일을 골라 주세요.' : '이 파일을 첨부할까요?', 'strong');
    reg.candidates.forEach((c, index) => {
      const row = line(`${c.file} (${c.folder}, ${c.modified} 수정)`, 'candidate');
      const detail = document.createElement('span');
      detail.className = 'detail';
      detail.textContent = c.problem
        ? CANDIDATE_PROBLEM[c.problem]
        : `날짜 일지 ${c.summary.blocks}개, 가장 최근 ${shortDate(c.summary.latest)}, 학생 ${c.summary.students}명`;
      row.append(detail);
      if (!c.problem) row.append(button('첨부하기', 'attach', { index: String(index) }));
    });
    lines.at(-1).append(button('취소', 'cancel'));
  }
  if (reg.pending) line(REGISTER_FAILURE[reg.pending.reason](reg.pending.since), 'warn');
  const conflicts = reg.cells.filter((c) => c.reason === 'conflict');
  if (conflicts.length) {
    line(`기록 화면과 명부의 시각이 다른 칸 ${conflicts.length}개`, 'strong');
    for (const c of conflicts) {
      const row = line(`${studentName(c.id)} ${shortDate(c.date)}: 출석부 ${timesText(c.app)} / 명부 ${timesText(c.register)}`, 'candidate');
      const data = { date: c.date, id: String(c.id) };
      row.append(button('출석부 시각으로', 'keep-app', data), button('명부 시각으로', 'keep-register', data));
    }
  }
  const nameIds = [...new Set(reg.cells.filter((c) => c.reason === 'name').map((c) => c.id))];
  if (nameIds.length) line(`명부에서 줄을 정할 수 없는 학생: ${nameIds.map(studentName).join(', ')}. 같은 부에 같은 이름이 있으면 이름 뒤에 (초3)처럼 학년을 붙여 주세요.`);
  const rowless = reg.cells.filter((c) => c.reason === 'row');
  if (rowless.length) line(`명부의 지난 날짜에 줄이 없는 학생: ${rowless.map((c) => `${studentName(c.id)} ${shortDate(c.date)}`).join(', ')}. 명부의 그 날짜에 학생을 넣어 주세요.`);
  if (reg.newStudents.length) line(`명부에 새 학생 ${reg.newStudents.length}명이 확인되었습니다.`).append(button('확인하기', 'newcomers'));
  if (reg.unplaced.length) line(`명부에 줄이 없는 학생이 ${reg.unplaced.length}명 있어요.`).append(button('부·학년 고르기', 'place'));
  registerStatusEl.replaceChildren(...lines);
}

// 목적: 학원 명부 자리의 버튼(첨부하기, 취소, 제거, 출석부 시각으로, 명부 시각으로, 확인하기, 부·학년 고르기)을 처리합니다.
// 이유: 버튼이 상태에 따라 새로 그려지므로 이벤트 위임으로 받습니다.
// 방법: data-act로 나눠 서버에 보내거나 창을 엽니다. 명부 칸이 비어 있는데 "명부 시각으로"를 고르면 그날 기록이 지워지므로 confirm으로 한 번 묻습니다. 제거는 detachRegister가 맡습니다.
async function onRegisterClick(event) {
  const b = event.target.closest('button[data-act]');
  if (!b) return;
  const what = b.dataset.act;
  if (what === 'detach') {
    detachRegister();
  } else if (what === 'attach') {
    if (await act('/api/register/attach', { index: Number(b.dataset.index) })) showToast('학원 명부를 첨부했어요.', 4000, 'info');
  } else if (what === 'cancel') {
    act('/api/register/cancel', {});
  } else if (what === 'keep-app' || what === 'keep-register') {
    const id = Number(b.dataset.id);
    const cell = state.register.cells.find((c) => c.reason === 'conflict' && c.date === b.dataset.date && c.id === id);
    if (what === 'keep-register' && cell && cell.register.length === 0
      && !confirm(`명부 칸이 비어 있어요. ${studentName(id)} 학생의 ${shortDate(b.dataset.date)} 출석 기록을 지울까요?`)) return;
    act('/api/register/resolve', { date: b.dataset.date, id, keep: what === 'keep-app' ? 'app' : 'register' });
  } else if (what === 'newcomers') {
    openNewcomers();
  } else if (what === 'place') {
    openPlace(state.register.unplaced);
  }
}

// 목적: 첨부한 학원 명부를 앱에서 뗍니다. 엑셀 파일은 그대로입니다.
// 이유: 현황판의 "제거"입니다(R9 나, 2026-12-25). 되돌릴 방법이 없고(다시 첨부하면 그날부터 시작), 쓰지 못한 시각은 명부에 들어가지 않으므로 잃는 것을 먼저 묻습니다(개발자 답 (다)).
// 방법: 첫 confirm 뒤 force 없이 /api/register/detach를 보냅니다. 서버가 먼저 한 번 쓰고, 쓰지 못한 칸이 남아 막으면 칸 수와 까닭을 넣은 둘째 confirm(detachQuestion)을 띄워 확인하면 force로 다시 보냅니다. 서버의 detach.blocked가 거짓일 때만 "뗐어요"를 알립니다(이미 뗀 요청이 겹쳐 와도 같습니다).
async function detachRegister() {
  if (!confirm('학원 명부를 떼어요. 먼저 쓰지 못한 시각을 명부에 쓰고 떼어요. 엑셀 파일은 그대로이고, 다시 첨부하면 그날부터 시작해요.')) return;
  let data = await act('/api/register/detach', {});
  if (data && data.detach.blocked) {
    if (!confirm(detachQuestion(data.detach))) return;
    data = await act('/api/register/detach', { force: true });
  }
  if (data && !data.detach.blocked) showToast('학원 명부를 뗐어요.', 4000, 'info');
}

// 목적: 쓰지 못한 칸이 남아 떼기가 막혔을 때 띄울 둘째 질문을 만듭니다.
// 이유: 아직 쓰는 중이거나 쓰는 사이에 기록이 바뀐 것이면, 취소하고 다시 누르기만 해도 그 시각이 명부에 들어갑니다. 쓰는 중에 떼면 시각이 들어갔는지 앱이 알 수 없으므로 "들어가지 않아요"라고 하지 않습니다(2026-12-26 떼기 검토 결함 2, 3).
// 방법: 서버가 준 까닭(detach.reason)이 writing이나 added면 그 문장을, 아니면 DETACH_REASON의 까닭을 넣은 문장을 돌려줍니다.
function detachQuestion({ reason, unwritten }) {
  if (reason === 'writing') return `아직 명부에 쓰는 중이에요(남은 시각 ${unwritten}칸). 취소하고 잠시 뒤에 "제거"를 다시 눌러 주세요. 지금 떼면 이 시각은 명부에 들어갈 수도 있고 빠질 수도 있어요. 그래도 떼시겠어요?`;
  if (reason === 'added') return `명부에 쓰는 사이에 기록이 바뀌어 시각이 ${unwritten}칸 남았어요. 취소하고 "제거"를 다시 누르면 이 시각도 써요. 그래도 떼면 이 시각은 명부에 들어가지 않아요. 그래도 떼시겠어요?`;
  return `명부에 쓰지 못한 시각이 ${unwritten}칸 남았어요(${DETACH_REASON[reason || 'none']}). 그래도 떼면 이 시각은 명부에 들어가지 않아요. 그래도 떼시겠어요?`;
}

// 목적: 첨부 자리에 놓은 파일을 서버에 찾게 합니다.
// 이유: 브라우저는 놓인 파일의 경로를 알려 주지 않아, 이름, 크기, 수정 시각만 보내고 서버가 정해진 폴더에서 찾습니다(결정 22). 내용은 보내지 않습니다.
// 방법: 첫 파일만 봅니다. .xlsx가 아니면 안내만 합니다. 서버가 찾지 못하면 파일 선택 창을 띄웠다고 알립니다.
async function onRegisterDrop(event) {
  event.preventDefault();
  registerDrop.classList.remove('over');
  const file = event.dataTransfer.files[0];
  if (!file) return;
  if (!/\.xlsx$/i.test(file.name)) {
    showToast('엑셀 파일(.xlsx)만 첨부할 수 있어요.', 4000, 'error');
    return;
  }
  const data = await act('/api/register/find', { name: file.name, size: file.size, mtimeMs: file.lastModified });
  if (data && !data.found) showToast('놓은 파일을 찾지 못해 파일 선택 창을 띄웠어요. 창에서 같은 파일을 골라 주세요.', 6000, 'info');
}

// 목적: 명단 파일 자리에 놓은 파일을 읽어 결과 팝업을 띄웁니다.
// 이유: 원장이 명단 파일을 파일 탐색기에서 끌어 올 수 있어야 합니다(2026-12-23 요청 4). 학원 명부와 달리 내용만 있으면 되므로 서버가 파일을 찾지 않습니다.
// 방법: 브라우저가 파일을 열지 않게 막고, 첫 파일만 checkPaste로 넘깁니다.
function onRosterDrop(event) {
  event.preventDefault();
  rosterDrop.classList.remove('over');
  const file = event.dataTransfer.files[0];
  if (file) checkPaste(file);
}

// 목적: 끌어다 놓은 파일이 첨부 자리 밖에 떨어지면 브라우저가 열지 않게 막습니다.
// 이유: 크롬은 놓인 파일을 그 탭에서 열어 현황판이 사라집니다(결정 22).
// 방법: 파일을 끄는 dragover와 drop이 학원 명부 자리나 명단 파일 자리 밖이면 기본 동작을 막고 놓을 수 없다고 표시합니다. 글자를 끄는 것은 그대로 둡니다.
function blockStrayDrop(event) {
  if (!event.dataTransfer || !event.dataTransfer.types.includes('Files') || registerDrop.contains(event.target) || rosterDrop.contains(event.target)) return;
  event.preventDefault();
  if (event.type === 'dragover') event.dataTransfer.dropEffect = 'none';
}

// 목적: 명부의 새 학생 확인 창을 엽니다.
// 이유: 명부에만 있는 학생은 원장이 확인한 뒤에 더하거나, 이름이 바뀐 학생으로 잇습니다(결정 7).
// 방법: 다른 창이 열려 있으면 닫고, 새 학생이 없으면 열지 않습니다. 목록을 그린 뒤 엽니다.
function openNewcomers() {
  if (!state || !state.register.newStudents.length) return;
  for (const open of document.querySelectorAll('dialog[open]')) open.close();
  drawnNewcomersKey = null;
  openDialog(newcomersDialog, drawNewcomers);
}

// 목적: 새 학생마다 "새 학생으로 추가", "<이전 이름>의 새 이름", "지금은 추가하지 않음" 중에서 고르는 줄을 그립니다.
// 이유: 이름이 바뀐 학생을 새 학생으로 더하면 번호, 반, 기록이 끊깁니다(결정 7).
// 방법: 새 학생 목록이 지난번과 같으면 다시 그리지 않아 고르던 값이 남습니다. 잇기 후보가 있으면 첫 후보를, 없으면 "새 학생으로 추가"를 먼저 골라 둡니다.
function drawNewcomers() {
  const list = state.register.newStudents;
  const key = JSON.stringify(list);
  if (key === drawnNewcomersKey) return;
  drawnNewcomersKey = key;
  newcomersLead.textContent = `명부에 새 학생 ${list.length}명이 확인되었습니다. 추가할까요?`;
  newcomersList.replaceChildren();
  for (const s of list) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.className = 'grow';
    label.textContent = `${s.name} (${s.side === '초' ? '초등부' : '중고등부'} ${s.grade})`;
    const select = document.createElement('select');
    select.className = 'select';
    select.dataset.key = s.key;
    select.setAttribute('aria-label', `${s.name} 처리`);
    select.append(new Option('새 학생으로 추가', 'add'));
    for (const id of s.links) select.append(new Option(`${studentName(id)}의 새 이름`, `link:${id}`));
    select.append(new Option('지금은 추가하지 않음', 'skip'));
    select.value = s.links.length ? `link:${s.links[0]}` : 'add';
    item.append(label, select);
    newcomersList.append(item);
  }
}

// 목적: 새 학생 확인 창에서 고른 대로 서버에 보냅니다.
// 이유: 고른 학생만 더하거나 잇고, 고르지 않은 학생은 다음에 다시 묻습니다(결정 7).
// 방법: 줄마다 add 키 목록과 link { key, id } 목록을 모아 /api/register/students로 보냅니다. 같은 학생을 두 이름에 이으면 보내지 않고 알립니다. 결과를 토스트로 알리고 창을 닫습니다.
async function applyNewcomers() {
  const add = [];
  const link = [];
  for (const select of newcomersList.querySelectorAll('select')) {
    if (select.value === 'add') add.push(select.dataset.key);
    else if (select.value.startsWith('link:')) link.push({ key: select.dataset.key, id: Number(select.value.slice(5)) });
  }
  if (new Set(link.map((l) => l.id)).size !== link.length) {
    showToast('한 학생을 두 이름에 이을 수 없어요. 다시 골라 주세요.', 4000, 'error');
    return;
  }
  if (add.length + link.length > 0) {
    if (!(await act('/api/register/students', { add, link }))) return;
    const done = [add.length ? `${add.length}명을 추가` : '', link.length ? `${link.length}명의 이름을 바꿨` : ''].filter(Boolean).join('하고 ');
    showToast(`${done}${link.length ? '어요.' : '했어요.'}`, 4000, 'info');
  }
  newcomersDialog.close();
}

// 목적: 학원 명부에 줄이 없는 학생들의 부와 학년을 고르는 창을 엽니다.
// 이유: 현황판에서 추가한 학생과 명부에 없는 재원생은 고른 부와 학년의 순서 자리에 들어갑니다(결정 8).
// 방법: 열 학생이 없으면 열지 않습니다. 다른 창이 열려 있으면 닫고, 학생마다 이름과 학년 고르기 칸을 그린 뒤 엽니다. 학년은 초등부와 중고등부로 묶어 보입니다.
function openPlace(ids) {
  placeIds = ids.filter((id) => state.students.some((s) => s.id === id && !s.left));
  if (!placeIds.length) return;
  for (const open of document.querySelectorAll('dialog[open]')) open.close();
  placeList.replaceChildren();
  for (const id of placeIds) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.className = 'grow';
    label.textContent = studentName(id);
    const select = document.createElement('select');
    select.className = 'select';
    select.dataset.id = String(id);
    select.setAttribute('aria-label', `${studentName(id)} 부와 학년`);
    select.append(new Option('고르기', ''));
    for (const group of PLACE_GROUPS) {
      const optgroup = document.createElement('optgroup');
      optgroup.label = group.label;
      for (const grade of group.grades) optgroup.append(new Option(grade, `${group.side}:${grade}`));
      select.append(optgroup);
    }
    item.append(label, select);
    placeList.append(item);
  }
  placeDialog.showModal();
}

// 목적: 고른 부와 학년을 서버에 보냅니다.
// 이유: 다음 명부 쓰기가 그 자리에 학생 줄을 넣습니다(결정 8).
// 방법: 고른 학생마다 /api/register/place를 차례로 보냅니다. 하나도 고르지 않았으면 그냥 닫습니다. 실패하면 창을 그대로 둡니다.
async function applyPlace() {
  const chosen = [...placeList.querySelectorAll('select')].filter((s) => s.value);
  for (const select of chosen) {
    const [side, grade] = select.value.split(':');
    if (!(await act('/api/register/place', { id: Number(select.dataset.id), side, grade }))) return;
  }
  if (chosen.length) showToast('다음에 명부에 쓸 때 학년 순서 자리에 줄을 넣어요.', 4000, 'info');
  placeDialog.close();
}

// 목적: 출석 기기 창(주소, QR, 등록 코드, 기기 목록)을 최신 상태로 그립니다.
// 이유: 등록 코드는 10분 뒤 사라지고, 기기가 등록되면 목록에 바로 나와야 합니다.
// 방법: 주소가 바뀐 때만 QR을 다시 그립니다. 등록 코드가 열려 있으면 코드와 남은 분을, 기기마다 이름·등록일·이름 수정·등록 취소 버튼을 보여 줍니다. 버튼에는 data-act와 data-id를 둡니다. 기기 목록(id 순서)이 그대로면 줄을 새로 만들지 않고 이름 글자만 바꿉니다. 버튼을 누른 채 있는 사이에 줄을 새로 만들면 누른 버튼과 뗀 버튼이 달라져 브라우저가 click을 보내지 않기 때문입니다(2026-12-11 재현).
function drawDevices() {
  if (state.kioskUrl !== drawnQrUrl) {
    drawnQrUrl = state.kioskUrl;
    drawQr(state.kioskUrl);
  }
  deviceUrl.textContent = state.kioskUrl ?? '같은 네트워크 주소를 찾지 못했어요. PC가 Wi-Fi나 유선망에 연결돼 있는지 확인해 주세요.';
  addrNextBtn.hidden = state.addressCount < 2;
  if (state.pairing) {
    pairCodeEl.textContent = state.pairing.code;
    pairLeftEl.textContent = `출석 기기에 이 코드를 입력해 주세요. ${Math.ceil(state.pairing.expiresInMs / 60000)}분 안에 입력해야 해요.`;
  } else {
    pairCodeEl.textContent = '';
    pairLeftEl.textContent = '';
  }
  const text = (d) => `${d.label} (등록일 ${d.pairedOn})`;
  const ids = state.devices.map((d) => d.id).join(',');
  if (ids === drawnDeviceIds) {
    state.devices.forEach((d, i) => {
      // 이름을 고치는 중인 줄은 글자 칸이 입력칸으로 바뀌어 있어 건너뛴다.
      const label = deviceListEl.children[i].querySelector('span.grow');
      if (label) label.textContent = text(d);
    });
    return;
  }
  drawnDeviceIds = ids;
  deviceListEl.replaceChildren();
  for (const d of state.devices) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.className = 'grow';
    label.textContent = text(d);
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'btn';
    rename.textContent = '이름 수정';
    rename.dataset.act = 'rename';
    rename.dataset.id = String(d.id);
    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.className = 'btn danger';
    revoke.textContent = '등록 취소';
    revoke.dataset.act = 'revoke';
    revoke.dataset.id = String(d.id);
    item.append(label, rename, revoke);
    deviceListEl.append(item);
  }
}

// 목적: 출석 기기 창의 버튼(이름 수정, 등록 취소)을 처리합니다.
// 이유: 등록을 취소하면 그 기기에서 다시 등록해야 하니 확인이 필요합니다.
// 방법: 이벤트 위임. 이름 수정은 그 줄에 입력칸을 열고, 등록 취소는 confirm 후 보냅니다. 기기 이름은 누른 때의 state에서 찾습니다.
function onDeviceListClick(event) {
  const button = event.target.closest('button[data-act]');
  if (!button) return;
  const device = state.devices.find((d) => d.id === Number(button.dataset.id));
  if (!device) return;
  if (button.dataset.act === 'rename') {
    editDeviceName(button, device);
  } else if (confirm(`'${device.label}'의 등록을 취소할까요?\n그 기기에서는 다시 등록 코드를 입력해야 출석할 수 있어요.`)) {
    act('/api/devices/revoke', { id: device.id });
  }
}

// 목적: 출석 기기 이름을 그 자리에서 고치는 입력칸을 엽니다.
// 이유: 기기가 여러 대면 '기기 1'만으로는 어느 기기인지 알기 어렵습니다. 학원 이름 고치기와 같은 방식이라 따로 배울 것이 없습니다.
// 방법: 그 줄의 이름 글자를 입력칸으로 바꿉니다. Enter나 포커스를 잃으면 저장, Esc는 취소이고, 한글 조합 중 Enter는 무시합니다. Esc가 창까지 닫지 않게 막습니다. 끝나면 원래 글자로 되돌리고, 이름이 바뀌었을 때만 서버에 보냅니다. 입력 중에는 refreshDialogs가 목록을 다시 그리지 않습니다.
function editDeviceName(button, device) {
  const label = button.closest('li').querySelector('span.grow');
  if (!label) return;
  const input = document.createElement('input');
  input.className = 'field grow';
  input.value = device.label;
  input.maxLength = NAME_MAX;
  input.setAttribute('aria-label', `${device.label} 이름`);
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    input.replaceWith(label);
    const name = input.value.trim();
    if (save && name !== device.label) act('/api/devices/rename', { id: device.id, name });
  };
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter' || event.key === 'Escape') {
      event.preventDefault();
      finish(event.key === 'Enter');
      button.focus();
    }
  });
  input.addEventListener('blur', () => finish(true));
  label.replaceWith(input);
  input.focus();
  input.select();
}

// 목적: 출석 기기 주소를 QR 이미지로 그립니다.
// 이유: 교사 PC 주소가 바뀌어도 출석 기기가 QR로 새 주소를 바로 열 수 있어야 합니다.
// 방법: 번들한 qrcode 라이브러리로 SVG를 만들어 넣습니다. 주소가 없으면 안내 글자를 보여 줍니다.
function drawQr(url) {
  if (!url) {
    deviceQr.textContent = '주소 없음';
    return;
  }
  const code = qrcode(0, 'L');
  code.addData(url);
  code.make();
  deviceQr.innerHTML = code.createSvgTag({ cellSize: 1, margin: 4, scalable: true });
}

// 목적: 열려 있는 창의 내용을 최신 상태에 맞춥니다.
// 이유: 폴링으로 반, 퇴원생, 기기 목록이 바뀌면 열린 창에도 보여야 합니다. 입력 중인 창을 다시 그리면 입력이 날아갑니다.
// 방법: 열린 창마다, 그 안에서 입력칸에 포커스가 없을 때만 다시 그립니다. 명단 넣기 창의 학원 명부 자리와 새 학생 확인 창은 명부 상태가 바뀐 때만 다시 그립니다. 학생 명단 전체 팝업은 줄이 바뀐 때만 다시 그립니다(drawRosterAll).
function refreshDialogs() {
  const typing = (dialog) => dialog.contains(document.activeElement)
    && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)
    && document.activeElement.type !== 'checkbox';
  if (studentDialog.open && !typing(studentDialog)) drawStudentDialog();
  if (classesDialog.open && !typing(classesDialog)) drawClassList();
  if (leftDialog.open) drawLeftList();
  if (devicesDialog.open && !typing(devicesDialog)) drawDevices();
  if (pasteDialog.open) drawRegister();
  if (rosterAllDialog.open) drawRosterAll();
  if (newcomersDialog.open) {
    if (state.register.newStudents.length) drawNewcomers();
    else newcomersDialog.close();
  }
}

// 목적: 창을 열면서 내용을 먼저 그립니다.
// 이유: 창이 빈 채로 잠깐 보이지 않게 합니다.
// 방법: 그리기 함수를 부른 뒤 showModal.
function openDialog(dialog, draw) {
  if (state) draw();
  dialog.showModal();
}

// 목적: 페이지를 앞뒤로 넘깁니다.
// 이유: 한 페이지(PER_PAGE명)를 넘는 학생을 옆 페이지로 보기 위해서입니다.
// 방법: 범위 안으로 보정하고 바뀔 때만, 방향에 맞는 슬라이드 클래스를 예약한 뒤 렌더.
function goPage(delta) {
  const target = Math.min(Math.max(page + delta, 0), pageCount() - 1);
  if (target === page) return;
  slide = delta > 0 ? 'slide-next' : 'slide-prev';
  page = target;
  render();
}

// 목적: 키보드 입력을 처리합니다. ←/→는 페이지 이동, ↑는 머리줄 접기, ↓는 펴기입니다.
// 이유: 교사가 마우스 없이도 TV 앞에서 넘기고, 수업 중에 머리줄을 접을 수 있어야 합니다.
// 방법: 창이 열려 있거나, 입력 중이거나, 조합키가 눌려 있으면 무시합니다. ↑/↓는 이미 그 상태면 아무것도 하지 않아 여러 번 눌러도 같습니다.
function onKeydown(event) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement) return;
  if (document.querySelector('dialog[open]')) return;
  const collapsed = document.getElementById('head').classList.contains('collapsed');
  if (event.key === 'ArrowRight') goPage(1);
  else if (event.key === 'ArrowLeft') goPage(-1);
  else if (event.key === 'ArrowUp' && !collapsed) toggleHead();
  else if (event.key === 'ArrowDown' && collapsed) toggleHead();
}

grid.addEventListener('click', onGridClick);
prevBtn.addEventListener('click', () => goPage(-1));
nextBtn.addEventListener('click', () => goPage(1));
classFilterEl.addEventListener('change', () => {
  classFilter = classFilterEl.value === 'all' ? 'all' : Number(classFilterEl.value);
  page = 0;
  render();
});
for (const close of document.querySelectorAll('[data-close]')) {
  // 정보 창은 닫을 때 번호와 시각을 챙겨야 해서 따로 닫습니다
  if (close.closest('dialog') === studentDialog) close.addEventListener('click', closeStudentDialog);
  else close.addEventListener('click', () => close.closest('dialog').close());
}
studentDialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  closeStudentDialog();
});

document.getElementById('carried-why').addEventListener('click', () => whyDialog.showModal());
document.getElementById('phone-save').addEventListener('click', savePhone);
phoneInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) savePhone();
});
studentClassesEl.addEventListener('change', saveClasses);
document.getElementById('today-add').addEventListener('click', () => addTodayRow('', ''));
document.getElementById('today-save').addEventListener('click', saveToday);
document.getElementById('student-leave').addEventListener('click', leaveStudent);

document.getElementById('open-classes').addEventListener('click', () => openDialog(classesDialog, drawClassList));
classListEl.addEventListener('click', onClassListClick);
document.getElementById('class-add').addEventListener('click', addClass);
classNewInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) addClass();
});

document.getElementById('open-left').addEventListener('click', () => openDialog(leftDialog, drawLeftList));
leftListEl.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-id]');
  if (button) act('/api/return', { id: Number(button.dataset.id) });
});

document.getElementById('open-paste').addEventListener('click', openPaste);
document.getElementById('register-pick').addEventListener('click', () => act('/api/register/pick', {}));
registerStatusEl.addEventListener('click', onRegisterClick);
registerDrop.addEventListener('dragover', (event) => {
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  registerDrop.classList.add('over');
});
registerDrop.addEventListener('dragleave', () => registerDrop.classList.remove('over'));
registerDrop.addEventListener('drop', onRegisterDrop);
document.addEventListener('dragover', blockStrayDrop);
document.addEventListener('drop', blockStrayDrop);
document.getElementById('newcomers-apply').addEventListener('click', applyNewcomers);
document.getElementById('place-apply').addEventListener('click', applyPlace);
rosterDrop.addEventListener('dragover', (event) => {
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  rosterDrop.classList.add('over');
});
rosterDrop.addEventListener('dragleave', () => rosterDrop.classList.remove('over'));
rosterDrop.addEventListener('drop', onRosterDrop);
document.getElementById('roster-pick').addEventListener('click', () => rosterInput.click());
// 같은 파일을 고쳐 다시 골라도 change가 오게 값을 바로 비운다. 이미 받은 File은 그대로 읽힌다.
rosterInput.addEventListener('change', () => {
  const file = rosterInput.files[0];
  rosterInput.value = '';
  if (file) checkPaste(file);
});
rosterApplyBtn.addEventListener('click', applyPaste);
rosterClearBtn.addEventListener('click', clearRoster);
document.getElementById('roster-all-open').addEventListener('click', openRosterAll);
// 명단 넣기 창이 닫히면(바깥에서 닫아도) 결과 팝업과 학생 명단 전체 팝업이 홀로 남지 않게 함께 닫는다.
pasteDialog.addEventListener('close', () => {
  rosterResultDialog.close();
  rosterAllDialog.close();
});
// 크롬은 사용자 입력 없이 이어서 연 모달 창들을 한 묶음으로 보고 Esc 한 번에 모두 닫는다. 팝업의 Esc는 팝업만 닫도록 직접 처리한다.
rosterResultDialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  rosterResultDialog.close();
});

document.getElementById('open-devices').addEventListener('click', () => openDialog(devicesDialog, drawDevices));
document.getElementById('pair-start').addEventListener('click', () => act('/api/devices/pair', {}));
addrNextBtn.addEventListener('click', () => act('/api/address/next', {}));
deviceListEl.addEventListener('click', onDeviceListClick);
// 창을 닫으면 쓰지 않은 등록 코드를 바로 버린다 — TV에 보인 코드가 10분 동안 남지 않게.
devicesDialog.addEventListener('close', () => {
  if (state && state.pairing) act('/api/devices/cancel', {});
});

document.addEventListener('keydown', onKeydown);

// 목적: 머리줄 위 줄에 오늘 날짜와 지금 시각을 '11월 6일(금) 14:05'처럼 적습니다.
// 이유: TV를 보는 학생과 교사가 등원·하원 시각을 바로 맞춰 볼 수 있게 합니다.
// 방법: 이 PC의 시계로 그립니다. 서버도 같은 PC라 기록 시각과 어긋나지 않습니다. 분이 바뀌는 것을 놓치지 않게 10초마다 다시 그립니다.
function drawClock() {
  const now = new Date();
  const days = ['일', '월', '화', '수', '목', '금', '토'];
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  document.getElementById('clock').textContent = `${now.getMonth() + 1}월 ${now.getDate()}일(${days[now.getDay()]}) ${hh}:${mm}`;
}

// 목적: 머리줄의 학원 이름을 최신 상태로 그립니다.
// 이유: 다른 창이나 원격에서 고친 이름도 폴링으로 맞춰야 합니다. 이름이 없으면 원장이 넣을 자리를 알아야 합니다.
// 방법: 고치는 중이면 건너뜁니다. 이름이 있으면 그 이름을, 없으면 옅은 '학원 이름 넣기'를 textContent로 넣습니다.
function drawAcademy() {
  if (academyEditing || !state) return;
  const name = state.academyName;
  academyBtn.textContent = name || '학원 이름 넣기';
  academyBtn.classList.toggle('placeholder', !name);
}

// 목적: 학원 이름을 그 자리에서 고치는 입력칸을 엽니다.
// 이유: 학생 이름 고치기와 같은 방식이라 원장이 따로 배울 것이 없습니다.
// 방법: 버튼을 입력칸으로 바꿉니다. Enter나 포커스를 잃으면 저장, Esc는 취소이고, 한글 조합 중 Enter는 무시합니다. 끝나면 버튼으로 되돌리고, 이름이 바뀌었을 때만 서버에 보냅니다. 빈칸으로 저장하면 이름을 지웁니다.
function editAcademy() {
  academyEditing = true;
  const input = document.createElement('input');
  input.className = 'academy-input';
  input.value = state ? state.academyName : '';
  input.maxLength = ACADEMY_NAME_MAX;
  input.placeholder = '학원 이름';
  input.setAttribute('aria-label', '학원 이름');
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    academyEditing = false;
    input.replaceWith(academyBtn);
    const name = input.value.trim();
    if (save && state && name !== state.academyName) {
      state.academyName = name;
      act('/api/academy/rename', { name });
    }
    drawAcademy();
  };
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
      academyBtn.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
      academyBtn.focus();
    }
  });
  input.addEventListener('blur', () => finish(true));
  academyBtn.replaceWith(input);
  input.focus();
  input.select();
}
academyBtn.addEventListener('click', editAcademy);

// 목적: 학생 칸을 누르기 시작한 순간에 학원 이름을 고치는 중이었는지 기억합니다.
// 이유: 입력을 끝내려고 학생 칸을 누르면 그 학생 출석까지 넘어갔습니다(ROADMAP §1, 2026-11-06). 누르기 시작하면 입력칸이 먼저 포커스를 잃어 편집이 끝나므로, click 때 보면 늦습니다.
// 방법: 격자의 pointerdown을 capture로 받아 그때의 academyEditing을 적어 둡니다. 누를 때마다 새로 적으니 끌다 만 경우에도 다음 클릭에 남지 않습니다.
function noteEditClick() {
  swallowGridClick = academyEditing;
}

// 목적: 학원 이름 입력을 끝낸 그 클릭이 학생 칸에 닿지 않게 막습니다.
// 이유: 입력칸 밖을 누른 것은 저장하려는 뜻이지 출석을 바꾸려는 뜻이 아닙니다. 학생 이름 고치기와 같이, 끝내는 클릭은 칸 동작이 되지 않아야 합니다.
// 방법: noteEditClick이 적어 둔 클릭이면 capture 단계에서 멈춰 onGridClick까지 가지 않게 합니다. 이름 저장은 입력칸의 blur가 이미 했습니다.
function swallowEditClick(event) {
  if (!swallowGridClick) return;
  swallowGridClick = false;
  event.stopPropagation();
}
grid.addEventListener('pointerdown', noteEditClick, true);
grid.addEventListener('click', swallowEditClick, true);

// 목적: 머리줄을 접거나 펼칩니다.
// 이유: 수업 중에는 버튼이 필요 없으니 머리줄을 접어 학생 칸을 더 크게 보여 줍니다.
// 방법: collapsed 클래스만 바꾸고 움직임은 CSS가 맡습니다. 접어도 이 버튼은 화면 맨 위 가운데에 남습니다. 새로 열면 다시 펼쳐진 채로 시작합니다.
function toggleHead() {
  const head = document.getElementById('head');
  const button = document.getElementById('head-toggle');
  const collapsed = head.classList.toggle('collapsed');
  button.textContent = collapsed ? '▼ 펼치기' : '▲ 접기';
  button.setAttribute('aria-expanded', String(!collapsed));
}
document.getElementById('head-toggle').addEventListener('click', toggleHead);

drawClock();
setInterval(drawClock, 10_000);

// 첫 상태가 빈 명단이면 구조가 바뀌지 않았다고 보아 그리지 않으니, 시작할 때 한 번 그립니다.
render();
poll();
setInterval(poll, POLL_MS);
announcePage();
