// 목적: 교사 PC에서 학원 명부 파일을 고르게 합니다. 파일 선택 창을 띄우거나 현황판에 끌어다 놓은 파일을 찾고, 읽어서 양식을 확인한 뒤 첨부 후보로 둡니다.
// 사용처: lib/teacher.ts의 명부 경로(/api/register/pick, /find, /attach, /cancel)가 부르고, server.ts가 꺼질 때 closePicker를 부릅니다.
// 근거: 명부 연동 5단계 후반(ACADEMY-REGISTER §9, 결정 21, 22, 사). 브라우저는 파일의 경로를 알려 주지 않아 서버가 파일 선택 창을 띄우거나 같은 파일을 찾아야 하고, 이 일은 PowerShell과 파일 읽기가 필요해 명부 쓰기(lib/sync.ts)와 나눴습니다.

import { spawn, type ChildProcess } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FILE_NAME_BAD_RE, REGISTER_FILE_MAX, REGISTER_FOLDERS_TIMEOUT_MS, REGISTER_MTIME_SLACK_MS } from './config.ts';
import { conflict, invalid } from './errors.ts';
import { findLayout, sideRows } from './register.ts';
import { localDate, localTime } from './time.ts';
import type { RegisterCandidateView, RegisterReason, RegisterSummary } from './types.ts';
import { openWorkbook } from './workbook.ts';

// 끌어다 놓은 파일을 찾을 폴더 하나. label은 현황판에 보일 이름입니다
interface Folder {
  dir: string;
  label: string;
}

// 첨부를 기다리는 파일. 경로는 서버 메모리에만 둡니다
interface Candidate {
  path: string;
  view: RegisterCandidateView;
}

// 테스트에서 바탕 화면 등과 파일 선택 창을 바꿔 끼우는 값
interface PickerOptions {
  folders?: Folder[];
  dialog?: (startDir: string | null) => Promise<string | null>;
}

const PICK_TITLE = '학원 명부 파일 고르기';
const PICK_FILTER = '엑셀 파일 (*.xlsx)|*.xlsx';

// 파일 선택 창. 한 번에 하나만 엽니다(결정 21)
// 주인 창은 화면 가운데에 둡니다. (0,0)에 두면 주인 창과 파일 선택 창의 TopMost가 떨어져 최대화한 Chrome 뒤에 뜹니다(2026-12-18 시험, ACADEMY-REGISTER §9)
const PICK_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  '[System.Windows.Forms.Application]::EnableVisualStyles()',
  '$owner = New-Object System.Windows.Forms.Form',
  "$owner.FormBorderStyle = 'None'",
  '$owner.ShowInTaskbar = $false',
  "$owner.StartPosition = 'CenterScreen'",
  '$owner.Size = New-Object System.Drawing.Size(1, 1)',
  '$owner.Opacity = 0',
  '$owner.TopMost = $true',
  '$owner.Show()',
  '$owner.Activate()',
  '$dialog = New-Object System.Windows.Forms.OpenFileDialog',
  '$dialog.Title = $env:ATTENDANCE_PICK_TITLE',
  '$dialog.Filter = $env:ATTENDANCE_PICK_FILTER',
  '$dialog.Multiselect = $false',
  '$dialog.CheckFileExists = $true',
  'if ($env:ATTENDANCE_PICK_DIR) { $dialog.InitialDirectory = $env:ATTENDANCE_PICK_DIR }',
  '$result = $dialog.ShowDialog($owner)',
  '$owner.Close()',
  'if ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.FileName) }',
].join('\r\n');

// 바탕 화면, 문서, 다운로드의 실제 위치. OneDrive로 옮겨졌거나 위치를 바꾼 PC도 있어 Windows에 묻습니다
const FOLDERS_SCRIPT = [
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  "$desktop = [Environment]::GetFolderPath('Desktop')",
  "$documents = [Environment]::GetFolderPath('MyDocuments')",
  "$downloads = ''",
  "try { $downloads = (New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path } catch { $downloads = '' }",
  '[Console]::Out.Write($desktop + [char]10 + $documents + [char]10 + $downloads)',
].join('\r\n');

let options: PickerOptions = {};
let knownFolders: Promise<Folder[]> | null = null;
let picking: Promise<void> | null = null;
let child: ChildProcess | null = null;
let candidates: Candidate[] = [];

// 목적: 테스트가 바탕 화면 등의 폴더와 파일 선택 창을 바꿔 끼웁니다.
// 이유: 시험에서 사용자의 실제 바탕 화면을 뒤지거나 실제 창을 띄우지 않아야 합니다(5단계 후반 인계 "시험").
// 방법: 받은 값을 기억하고 후보와 폴더 기억을 비웁니다. 서버 코드는 부르지 않습니다.
export function setPickerForTest(next: PickerOptions): void {
  options = next;
  knownFolders = null;
  candidates = [];
}

// 목적: 현황판에 보낼 파일 고르기 상태를 돌려줍니다.
// 이유: teacherState.register의 picking과 candidates입니다. 경로는 브라우저에 보내지 않습니다(§9).
// 방법: 창이 열려 있는지와 후보의 보기용 값을 복사합니다.
export function pickState(): { picking: boolean; candidates: RegisterCandidateView[] } {
  return {
    picking: picking !== null,
    candidates: candidates.map((c) => ({ ...c.view, summary: c.view.summary && { ...c.view.summary } })),
  };
}

// 목적: 파일 선택 창을 띄우고, 고른 파일을 첨부 후보로 둡니다.
// 이유: 브라우저의 파일 고르기는 경로를 알려 주지 않아 서버가 Windows의 창을 띄웁니다(결정 21). 창이 브라우저 뒤에 숨지 않게 맨 앞에 있는 보이지 않는 창을 주인으로 둡니다.
// 방법: 이미 열려 있으면 그 Promise를 돌려줍니다(같은 요청이 두 번 와도 창은 하나). 아니면 picking을 바로 켜고, 창이 닫히면 고른 파일을 inspect해 후보 하나로 둡니다. 취소하면 후보를 그대로 둡니다. 창을 띄우지 못하면 콘솔에만 남깁니다.
export function pickRegister(startDir: string | null): Promise<void> {
  if (picking) return picking;
  picking = (async () => {
    try {
      const chosen = await (options.dialog ?? openDialog)(startDir);
      if (chosen) candidates = [await inspect(chosen)];
    } catch (e) {
      console.warn('파일 선택 창을 띄우지 못했습니다.', (e as Error).message);
    } finally {
      picking = null;
    }
  })();
  return picking;
}

// 목적: 현황판에 끌어다 놓은 파일을 이름, 크기, 수정 시각으로 찾아 첨부 후보로 둡니다.
// 이유: 브라우저는 끌어다 놓은 파일의 경로를 알려 주지 않습니다. 원장은 보통 바탕 화면, 문서, 다운로드나 전에 첨부한 명부의 폴더에서 끌어 옵니다(결정 22).
// 방법: 이름은 폴더가 없는 .xlsx 이름이어야 합니다. 폴더마다 그 이름의 파일을 stat만 하고(하위 폴더는 보지 않음) 크기가 같고 수정 시각이 REGISTER_MTIME_SLACK_MS 안이면 inspect해 후보로 둡니다. 여럿이면 모두 후보입니다. 하나도 없으면 후보를 그대로 두고 false입니다.
export async function findRegister(name: unknown, size: unknown, mtimeMs: unknown, registerPath: string | null): Promise<boolean> {
  if (typeof name !== 'string' || name !== name.trim() || FILE_NAME_BAD_RE.test(name) || !/\.xlsx$/i.test(name) || name.length > 255) {
    throw invalid('엑셀 파일(.xlsx)만 첨부할 수 있습니다.');
  }
  if (!Number.isSafeInteger(size) || (size as number) < 0) throw invalid('파일 크기가 올바르지 않습니다.');
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) throw invalid('파일 수정 시각이 올바르지 않습니다.');
  const folders = await searchFolders(registerPath);
  const found: string[] = [];
  for (const { dir } of folders) {
    const file = path.join(dir, name);
    try {
      const stats = await fsp.stat(file);
      if (stats.isFile() && stats.size === size && Math.abs(stats.mtimeMs - mtimeMs) < REGISTER_MTIME_SLACK_MS) found.push(file);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (code !== 'ENOENT' && code !== 'ENOTDIR') console.warn('명부 파일을 찾는 중 폴더 하나를 보지 못했습니다.', code);
    }
  }
  if (found.length === 0) return false;
  const next: Candidate[] = [];
  for (const file of found) next.push(await inspect(file));
  candidates = next;
  return true;
}

// 목적: 승인한 후보의 경로를 꺼내고 후보를 비웁니다.
// 이유: 첨부(/api/register/attach)는 서버 메모리의 후보로만 하고, 브라우저가 보낸 경로는 받지 않습니다(§9).
// 방법: 후보가 없으면(이미 첨부했거나 취소함) null이라 같은 요청이 두 번 와도 한 번만 첨부합니다. 번호가 틀리면 잘못된 입력, 쓸 수 없는 파일이면 상태와 맞지 않음입니다.
export function takeCandidate(index: unknown): string | null {
  if (candidates.length === 0) return null;
  if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= candidates.length) throw invalid('첨부할 파일을 다시 골라 주세요.');
  const chosen = candidates[index as number];
  if (chosen.view.problem) throw conflict('이 파일은 첨부할 수 없습니다. 다른 파일을 골라 주세요.');
  candidates = [];
  return chosen.path;
}

// 목적: 첨부 후보를 버립니다.
// 이유: 현황판의 "취소"입니다. 같은 요청이 두 번 와도 결과가 같습니다.
// 방법: 후보 목록을 비웁니다.
export function clearCandidates(): void {
  candidates = [];
}

// 목적: 열려 있는 파일 선택 창을 닫습니다.
// 이유: 출석부가 꺼질 때 창이 혼자 남지 않게 합니다.
// 방법: 창을 띄운 PowerShell 프로세스가 있으면 끝냅니다.
export function closePicker(): void {
  if (child && child.exitCode === null) child.kill();
}

// 목적: PowerShell로 파일 선택 창을 띄우고 고른 파일의 경로를 돌려줍니다.
// 이유: Node에는 파일 선택 창이 없고, 의존성을 더하지 않습니다(DEC-02). 한국어 제목과 경로는 명령줄이 아니라 환경 변수로 넘겨 스크립트는 ASCII로 둡니다.
// 방법: 스크립트를 UTF-16LE base64로 -EncodedCommand에 넘기고(-STA, 창 숨김), 표준 출력을 UTF-8로 읽습니다. 취소하면 빈 출력이라 null입니다. 0이 아닌 코드로 끝나면 던집니다.
function openDialog(startDir: string | null): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const proc = runPowerShell(PICK_SCRIPT, {
      ATTENDANCE_PICK_TITLE: PICK_TITLE,
      ATTENDANCE_PICK_FILTER: PICK_FILTER,
      ATTENDANCE_PICK_DIR: startDir ?? '',
    }, (code, out) => {
      child = null;
      if (code !== 0) reject(new Error(`PowerShell이 ${code} 코드로 끝났습니다.`));
      else resolve(out === '' ? null : out);
    });
    child = proc;
  });
}

// 목적: PowerShell 스크립트를 창 없이 돌리고 표준 출력을 넘겨줍니다.
// 이유: 파일 선택 창과 폴더 위치 묻기가 같은 방법으로 PowerShell을 부릅니다.
// 방법: -NoProfile -NonInteractive -STA -EncodedCommand로 spawn하고, 끝나면 출력을 UTF-8로 읽어 앞의 BOM과 끝 줄바꿈을 떼어 넘깁니다. 띄우지 못하면 코드 -1입니다.
function runPowerShell(script: string, env: Record<string, string>, done: (code: number, out: string) => void): ChildProcess {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ...env },
  });
  const chunks: Buffer[] = [];
  let finished = false;
  const finish = (code: number) => {
    if (finished) return;
    finished = true;
    let out = Buffer.concat(chunks).toString('utf8');
    if (out.startsWith(String.fromCodePoint(0xfeff))) out = out.slice(1);
    done(code, out.replace(/[\r\n]+$/, ''));
  };
  proc.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
  proc.on('error', () => finish(-1));
  proc.on('close', (code) => finish(code ?? -1));
  return proc;
}

// 목적: 끌어다 놓은 파일을 찾을 폴더 목록을 만듭니다.
// 이유: 바탕 화면, 문서, 다운로드와 전에 첨부한 명부의 폴더만 봅니다(결정 22). 같은 폴더를 두 번 보지 않습니다.
// 방법: 알려진 폴더(한 번만 묻고 기억)에 명부 폴더를 더하고, 대소문자를 무시한 경로로 겹친 것을 뺍니다.
async function searchFolders(registerPath: string | null): Promise<Folder[]> {
  const folders = [...(await folderList())];
  if (registerPath) folders.push({ dir: path.dirname(registerPath), label: path.basename(path.dirname(registerPath)) });
  const seen = new Set<string>();
  return folders.filter((f) => {
    const key = path.resolve(f.dir).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// 목적: 바탕 화면, 문서, 다운로드의 위치를 구합니다.
// 이유: 이 폴더들은 OneDrive나 다른 드라이브로 옮겨져 있을 수 있어 사용자 폴더 아래 이름만으로는 틀릴 수 있습니다.
// 방법: 테스트 값이 있으면 그것을 씁니다. 아니면 PowerShell에 한 번 묻고 결과를 기억합니다. 늦거나 실패하거나 빈 값이면 사용자 폴더 아래 Desktop, Documents, Downloads를 씁니다.
function folderList(): Promise<Folder[]> {
  if (options.folders) return Promise.resolve(options.folders);
  knownFolders ??= new Promise((resolve) => {
    const home = os.homedir();
    const fallback = [path.join(home, 'Desktop'), path.join(home, 'Documents'), path.join(home, 'Downloads')];
    const labels = ['바탕 화면', '문서', '다운로드'];
    const timer = setTimeout(() => {
      proc.kill();
    }, REGISTER_FOLDERS_TIMEOUT_MS);
    const proc = runPowerShell(FOLDERS_SCRIPT, {}, (code, out) => {
      clearTimeout(timer);
      const lines = code === 0 ? out.split('\n').map((l) => l.trim()) : [];
      resolve(labels.map((label, i) => ({ dir: lines[i] || fallback[i], label })));
    });
  });
  return knownFolders;
}

// 목적: 파일이 든 폴더를 현황판에 보일 이름으로 바꿉니다.
// 이유: 원장이 어느 파일인지 알아보게 하되 전체 경로는 보내지 않습니다(§9).
// 방법: 알려진 폴더면 그 이름(바탕 화면 등), 아니면 폴더 이름입니다.
async function folderLabel(file: string): Promise<string> {
  const dir = path.resolve(path.dirname(file)).toLowerCase();
  const known = (await folderList()).find((f) => path.resolve(f.dir).toLowerCase() === dir);
  return known ? known.label : path.basename(path.dirname(file)) || path.dirname(file);
}

// 목적: 고른 파일을 읽어 학원 명부로 쓸 수 있는지 보고 후보로 만듭니다.
// 이유: 첨부하기 전에 원장에게 파일 이름, 폴더, 날짜 블록 수를 보여 맞는 파일인지 확인받습니다(결정 사). 쓸 수 없는 파일은 그 까닭을 보여 줍니다.
// 방법: stat으로 크기를 보고 REGISTER_FILE_MAX를 넘거나 읽을 수 없으면 missing, 엑셀로 열 수 없으면 damaged, 양식을 못 찾으면 layout, 다루지 못하는 내용이 있으면 unsupported입니다. 쓸 수 있으면 블록 수, 가장 최근 날짜, 그 블록의 학생 줄 수를 요약합니다. 콘솔에는 경로를 찍지 않습니다.
async function inspect(file: string): Promise<Candidate> {
  const view: RegisterCandidateView = { file: path.basename(file), folder: await folderLabel(file), size: 0, modified: '', summary: null, problem: null };
  const result = (problem: RegisterReason | null, summary: RegisterSummary | null = null): Candidate => ({ path: file, view: { ...view, problem, summary } });
  let bytes: Buffer;
  try {
    const stats = await fsp.stat(file);
    view.size = stats.size;
    view.modified = `${localDate(stats.mtimeMs)} ${localTime(stats.mtimeMs)}`;
    if (!stats.isFile() || stats.size > REGISTER_FILE_MAX) return result('missing');
    bytes = await fsp.readFile(file);
  } catch (e) {
    console.warn('고른 명부 파일을 읽지 못했습니다.', (e as NodeJS.ErrnoException).code ?? '');
    return result('missing');
  }
  try {
    const book = await openWorkbook(bytes);
    const found = await findLayout(book);
    if (!found.ok) return result(found.problem === 'layout' ? 'layout' : 'unsupported');
    const { sheet, blocks } = found.layout;
    const latest = [...blocks].sort((a, b) => (a.date < b.date ? 1 : -1))[0];
    const students = latest ? latest.sides.reduce((sum, side) => sum + sideRows(book, sheet, latest, side).length, 0) : 0;
    return result(null, { blocks: blocks.length, latest: latest?.date ?? '', students });
  } catch (e) {
    console.warn('고른 명부 파일을 엑셀 파일로 열 수 없습니다.', (e as Error).message);
    return result('damaged');
  }
}
