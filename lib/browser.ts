// 목적: 현황판(TV 화면)을 확장 프로그램이 없는 출석부 전용 브라우저 프로필의 앱 창으로 엽니다.
// 사용처: server.ts가 서버를 켠 뒤 openBrowser에서 한 번 부릅니다. tests/browser.test.js가 찾기, 인자, 실행 실패를 시험합니다.
// 근거: 기본 브라우저의 평소 프로필로 열면 그 프로필의 확장 프로그램이 현황판과 /api/state(학생 번호 전체)를 읽을 수 있습니다(DEC-25). server.ts는 불러오면 서버가 떠서 시험할 수 있게 따로 뺐습니다.

import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { BROWSER_PROFILE_DIR } from './config.ts';

// Edge를 먼저, 크롬을 다음에 봅니다(DEC-25 (가)). 브라우저마다 시스템 설치 두 곳과 관리자 권한 없이 깐 사용자별 설치 한 곳입니다(DEC-25 (라))
const BOARD_BROWSERS: readonly (readonly [envName: string, parts: readonly string[]])[] = [
  ['ProgramFiles(x86)', ['Microsoft', 'Edge', 'Application', 'msedge.exe']],
  ['ProgramFiles', ['Microsoft', 'Edge', 'Application', 'msedge.exe']],
  ['LOCALAPPDATA', ['Microsoft', 'Edge', 'Application', 'msedge.exe']],
  ['ProgramFiles', ['Google', 'Chrome', 'Application', 'chrome.exe']],
  ['ProgramFiles(x86)', ['Google', 'Chrome', 'Application', 'chrome.exe']],
  ['LOCALAPPDATA', ['Google', 'Chrome', 'Application', 'chrome.exe']],
];

// 목적: 현황판 전용 창을 띄울 브라우저 실행 파일을 쓸 순서대로 돌려줍니다.
// 이유: 브라우저 위치는 PC마다 다를 수 있습니다(64비트·32비트 설치, 관리자 권한 없는 설치). 레지스트리는 읽지 않고 Windows가 정한 폴더 변수만 봅니다.
// 방법: BOARD_BROWSERS 순서로 환경 변수의 폴더에 실행 파일이 있는지 stat합니다. 변수가 없으면 건너뛰고, 32비트 Windows처럼 두 Program Files가 같아 겹치는 경로는 한 번만 넣습니다.
export async function findBoardBrowsers(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const found: string[] = [];
  for (const [envName, parts] of BOARD_BROWSERS) {
    const base = env[envName];
    if (!base) continue;
    const file = path.join(base, ...parts);
    if (found.includes(file)) continue;
    const isFile = await fsp.stat(file).then((s) => s.isFile(), () => false);
    if (isFile) found.push(file);
  }
  return found;
}

// 목적: 전용 프로필의 앱 창으로 현황판을 여는 브라우저 인자를 만듭니다.
// 이유: 새 프로필만으로는 부족합니다. 2026-12-20 시험에서 Edge는 Windows 계정으로 동기화해 평소 확장 프로그램을 들여왔고, 크롬은 다른 프로그램이 등록한 외부 확장 프로그램을 깔았습니다(DEC-25).
// 방법: --user-data-dir로 전용 프로필, --no-first-run과 --no-default-browser-check로 첫 실행 안내를 끄고, --disable-sync와 --disable-extensions로 동기화와 확장 프로그램을 끕니다. 마지막 --app이 주소창과 탭이 없는 창을 엽니다(DEC-25 (다)).
export function boardArgs(url: string, profileDir: string = BROWSER_PROFILE_DIR): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-extensions',
    `--app=${url}`,
  ];
}

// 목적: 실행 파일 하나를 띄우고, 띄웠는지를 돌려줍니다.
// 이유: Edge가 실행되지 않으면 크롬으로 넘어가야 합니다(DEC-25 (가)). 실행 파일이 없거나 권한이 없으면 spawn이 error 이벤트를 냅니다.
// 방법: 인자를 배열로 넘겨 cmd를 거치지 않으므로 한글과 띄어쓰기가 든 폴더도 그대로 갑니다. spawn 이벤트면 true, error 이벤트면 콘솔에 남기고 false입니다. 띄운 브라우저는 서버와 떼어 둡니다(detached, unref).
export function launchBrowser(file: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(file, args, { detached: true, stdio: 'ignore' });
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
      child.once('error', (e) => {
        console.warn(`브라우저를 실행하지 못했습니다(${file}).`, e.message);
        resolve(false);
      });
    } catch (e) {
      console.warn(`브라우저를 실행하지 못했습니다(${file}).`, (e as Error).message);
      resolve(false);
    }
  });
}

// 목적: 기본 브라우저로 주소를 엽니다.
// 이유: Edge와 크롬을 모두 띄우지 못한 PC에서도 현황판은 떠야 합니다(DEC-25 (라)). macOS와 리눅스(개발용)는 전용 창 없이 이것만 씁니다.
// 방법: OS별 기본 열기 명령을 떼어 실행합니다. 실패하면 콘솔에 주소를 직접 열라고 남깁니다.
function openDefault(url: string): void {
  const [cmd, args] =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] as const
    : process.platform === 'darwin' ? ['open', [url]] as const
    : ['xdg-open', [url]] as const;
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', (e) => console.warn('브라우저를 자동으로 열지 못했습니다. 주소를 직접 열어 주세요.', e.message));
    child.unref();
  } catch (e) {
    console.warn('브라우저를 자동으로 열지 못했습니다. 주소를 직접 열어 주세요.', (e as Error).message);
  }
}

// 목적: 현황판을 전용 프로필의 앱 창으로 열고, 그럴 수 없으면 기본 브라우저로 엽니다.
// 이유: 확장 프로그램이 현황판의 학생 번호를 읽지 못하게 합니다(DEC-25). 전용 창을 못 열어도 수업은 해야 하므로 현황판은 띄우고 알립니다.
// 방법: Windows에서 findBoardBrowsers의 순서대로 하나가 뜰 때까지 launchBrowser를 부릅니다. 모두 실패하면 검은 창에 알리고 openDefault를 부릅니다. 같은 프로필의 브라우저가 이미 떠 있으면 브라우저가 그 창에 넘겨 현황판 창을 하나 더 엽니다.
export async function openBoard(url: string): Promise<void> {
  if (process.platform === 'win32') {
    const args = boardArgs(url);
    for (const file of await findBoardBrowsers()) {
      if (await launchBrowser(file, args)) return;
    }
    console.warn('출석부 전용 창(Edge나 크롬)을 열지 못해 평소 브라우저로 열었습니다. 설명서 7번을 확인해 주세요.');
  }
  openDefault(url);
}
