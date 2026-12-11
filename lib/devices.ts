// 목적: 출석 기기의 일회용 등록 코드, 기기 등록, 기기 찾기, 이름 바꾸기, 등록 취소를 맡습니다.
// 사용처: lib/teacher.ts(코드 열기, 취소, 목록, 이름 바꾸기)와 lib/http.ts(출석 기기 요청)가 불러 씁니다.
// 근거: 등록된 기기만 출석할 수 있게 하는 규칙(DEC-10)을 server.js를 나누면서 한 파일로 모았습니다(DEC-14).

import crypto from 'node:crypto';
import { PAIR_CODE_TTL_MS, PAIR_MAX_TRIES, MAX_DEVICES } from './config.ts';
import { conflict, notFound } from './errors.ts';
import { cleanName } from './roster.ts';
import { getDb, persist } from './store.ts';
import { localDate } from './time.ts';
import type { Device, PairResult } from './types.ts';

// 지금 열려 있는 출석 기기 등록 코드(메모리에만)
const pairing: { code: string | null; expiresAt: number; tries: number } = { code: null, expiresAt: 0, tries: 0 };

// 목적: 쿠키의 기기 식별자를 저장용 해시로 바꿉니다.
// 이유: 저장 파일이 새어도 폰에 든 식별자를 그대로 쓸 수는 없게 합니다.
// 방법: SHA-256 hex.
function hashDevice(deviceId: string): string {
  return crypto.createHash('sha256').update(deviceId).digest('hex');
}

// 목적: 출석 기기 등록용 6자리 일회용 코드를 새로 만듭니다.
// 이유: 등록 절차가 없으면 학원 Wi-Fi의 아무 기기나 출석을 찍을 수 있습니다(DEC-10).
// 방법: 암호학적 난수 6자리, 10분 유효. 새로 만들면 이전 코드는 버립니다.
export function startPairing(now: number): void {
  pairing.code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  pairing.expiresAt = now + PAIR_CODE_TTL_MS;
  pairing.tries = 0;
}

// 목적: 열려 있는 등록 코드를 닫습니다.
// 이유: 현황판에서 창을 닫으면 TV에 보였던 코드가 10분 동안 남지 않게 합니다.
// 방법: code를 비웁니다.
export function cancelPairing(): void {
  pairing.code = null;
}

// 목적: 열려 있는 등록 코드를 현황판에 보여 줄 모양으로 돌려줍니다.
// 이유: 교사만 코드를 보고, 지난 코드는 보이지 않아야 합니다.
// 방법: 코드가 있고 마감 전이면 코드와 남은 시간을, 아니면 null을 돌려줍니다.
export function pairingView(now: number): { code: string; expiresInMs: number } | null {
  return pairing.code !== null && now <= pairing.expiresAt ? { code: pairing.code, expiresInMs: pairing.expiresAt - now } : null;
}

// 목적: 출석 기기가 입력한 등록 코드를 확인하고, 맞으면 기기를 등록합니다.
// 이유: 코드를 본 사람만 기기를 등록할 수 있어야 하고, 코드를 맞힐 때까지 계속 시도할 수는 없어야 합니다.
// 방법: 만료되었거나 5번 틀리면 코드를 버립니다(expired). 맞으면 새 식별자를 만들어 해시만 저장하고, 이 기기가 쓰던 등록은 지웁니다. 식별자는 쿠키로만 내보냅니다.
export function pairDevice(code: unknown, previousDeviceId: string | null, now: number): PairResult {
  const db = getDb();
  if (pairing.code === null || now > pairing.expiresAt) {
    pairing.code = null;
    return { state: 'expired' };
  }
  if (code !== pairing.code) {
    pairing.tries += 1;
    if (pairing.tries >= PAIR_MAX_TRIES) pairing.code = null;
    return { state: pairing.code === null ? 'expired' : 'wrong' };
  }
  if (previousDeviceId) {
    const previousHash = hashDevice(previousDeviceId);
    db.devices = db.devices.filter((d) => d.tokenHash !== previousHash);
  }
  if (db.devices.length >= MAX_DEVICES) return { state: 'full' };
  const deviceId = crypto.randomBytes(16).toString('hex');
  const device: Device = { id: db.nextDeviceId, label: `기기 ${db.nextDeviceId}`, tokenHash: hashDevice(deviceId), pairedOn: localDate(now) };
  db.nextDeviceId += 1;
  db.devices.push(device);
  pairing.code = null;
  persist();
  return { state: 'paired', label: device.label, deviceId };
}

// 목적: 쿠키의 기기 식별자로 등록된 출석 기기를 찾습니다.
// 이유: 등록된 기기만 출석을 찍을 수 있습니다.
// 방법: 식별자를 해시해 저장된 tokenHash와 비교합니다.
export function findDevice(deviceId: string): Device | undefined {
  const tokenHash = hashDevice(deviceId);
  return getDb().devices.find((d) => d.tokenHash === tokenHash);
}

// 목적: 출석 기기의 등록을 취소합니다.
// 이유: 잃어버리거나 바꾼 기기로 더 출석할 수 없어야 합니다.
// 방법: id가 없으면 "없음" 업무 오류, 있으면 목록에서 빼고 persist합니다.
export function revokeDevice(id: unknown): void {
  const db = getDb();
  if (!db.devices.some((d) => d.id === id)) throw notFound('해당 출석 기기를 찾을 수 없습니다.');
  db.devices = db.devices.filter((d) => d.id !== id);
  persist();
}

// 목적: 출석 기기 이름을 바꿉니다.
// 이유: 기기가 여러 대면 '기기 1'처럼 번호만으로는 어느 기기인지 알기 어렵습니다. '입구 갤럭시'처럼 바꿔 두면 등록을 취소할 기기를 헷갈리지 않습니다.
// 방법: id가 없으면 "없음", 이름은 학생 이름과 같은 규칙(cleanName)으로 다듬고, 다른 기기와 겹치면 "상태와 맞지 않음"입니다. 이름이 그대로면 저장하지 않아 같은 요청이 두 번 와도 결과가 같습니다.
export function renameDevice(id: unknown, name: unknown): void {
  const db = getDb();
  const device = db.devices.find((d) => d.id === id);
  if (!device) throw notFound('해당 출석 기기를 찾을 수 없습니다.');
  const clean = cleanName(name);
  if (device.label === clean) return;
  if (db.devices.some((d) => d.id !== device.id && d.label === clean)) throw conflict('같은 이름의 출석 기기가 이미 있습니다.');
  device.label = clean;
  persist();
}
