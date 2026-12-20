// 목적: 현황판을 여는 전용 브라우저 창(lib/browser.ts)의 브라우저 찾기, 인자, 실행 실패 처리를 시험합니다.
// 사용처: `node --test "tests/*.test.js"`가 실행합니다. 실제 브라우저는 띄우지 않습니다.
// 근거: 다른 시험은 모두 NO_OPEN=1로 서버를 띄워 브라우저 여는 코드가 한 번도 돌지 않습니다. 전용 프로필(DEC-25)의 순서와 인자가 바뀌면 확장 프로그램이 있는 창이 열릴 수 있어 고정해 둡니다.

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeDir } = require('./helpers');

// lib/config.ts는 불러올 때 DATA_FILE을 한 번 읽으므로, 불러오기 전에 임시 폴더를 가리킵니다.
const dir = makeTempDir();
process.env.DATA_FILE = path.join(dir, 'data.json');

const EDGE = ['Microsoft', 'Edge', 'Application', 'msedge.exe'];
const CHROME = ['Google', 'Chrome', 'Application', 'chrome.exe'];

// 목적: 가짜 설치 위치에 빈 실행 파일 이름을 만듭니다.
// 이유: 브라우저 찾기는 파일이 있는지만 봅니다. 실제 브라우저 없이 순서를 시험합니다.
// 방법: 폴더를 만들고 빈 파일을 씁니다. 만든 경로를 돌려줍니다.
function fakeInstall(root, parts) {
  const file = path.join(root, ...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
}

describe('현황판 전용 브라우저 창', () => {
  let browser;
  let config;

  before(async () => {
    config = await import('../lib/config.ts');
    browser = await import('../lib/browser.ts');
  });

  after(() => removeDir(dir));

  it('전용 프로필 폴더는 data.json 폴더 안의 browser-profile이에요', () => {
    assert.equal(config.BROWSER_PROFILE_DIR, path.join(dir, 'browser-profile'));
  });

  it('인자는 전용 프로필, 첫 실행 안내 끄기, 동기화와 확장 프로그램 끄기, 앱 창 순서예요', () => {
    const profile = path.join(dir, '출석 시험', 'browser-profile');
    assert.deepEqual(browser.boardArgs('http://localhost:8080', profile), [
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-extensions',
      '--app=http://localhost:8080',
    ]);
  });

  it('인자를 따로 주지 않으면 BROWSER_PROFILE_DIR을 써요', () => {
    assert.equal(browser.boardArgs('http://localhost:8080')[0], `--user-data-dir=${config.BROWSER_PROFILE_DIR}`);
  });

  it('Edge를 크롬보다 먼저, 세 설치 위치를 모두 찾아요', async () => {
    const roots = { x86: path.join(dir, 'pf86'), x64: path.join(dir, 'pf'), local: path.join(dir, 'local') };
    const env = { 'ProgramFiles(x86)': roots.x86, ProgramFiles: roots.x64, LOCALAPPDATA: roots.local };
    assert.deepEqual(await browser.findBoardBrowsers(env), []);
    const chromeLocal = fakeInstall(roots.local, CHROME);
    const edgeX64 = fakeInstall(roots.x64, EDGE);
    assert.deepEqual(await browser.findBoardBrowsers(env), [edgeX64, chromeLocal]);
    const edgeX86 = fakeInstall(roots.x86, EDGE);
    const chromeX64 = fakeInstall(roots.x64, CHROME);
    assert.deepEqual(await browser.findBoardBrowsers(env), [edgeX86, edgeX64, chromeX64, chromeLocal]);
  });

  it('32비트 Windows처럼 두 Program Files가 같으면 한 번만 넣고, 없는 환경 변수는 건너뛰어요', async () => {
    const root = path.join(dir, 'same');
    const edge = fakeInstall(root, EDGE);
    assert.deepEqual(await browser.findBoardBrowsers({ 'ProgramFiles(x86)': root, ProgramFiles: root }), [edge]);
  });

  it('실행 파일을 띄우지 못하면 false, 띄우면 true예요', async () => {
    assert.equal(await browser.launchBrowser(path.join(dir, '없는 폴더', 'msedge.exe'), []), false);
    assert.equal(await browser.launchBrowser(process.execPath, ['-e', '']), true);
  });
});
