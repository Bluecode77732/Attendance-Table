// 목적: zip 파일을 읽고 씁니다. 바꾼 항목만 새로 압축하고, 나머지 항목은 원래 바이트를 그대로 옮깁니다.
// 사용처: lib/xlsx.ts(기록 파일 만들기)와 lib/workbook.ts(학원 명부 읽고 고쳐 쓰기)가 부릅니다.
// 근거: .xlsx는 zip인데 런타임에 npm 패키지를 쓰지 않습니다(DEC-02, DEC-23). 명부 연동이 원장 파일을 읽고 고쳐 써야 해서(ACADEMY-REGISTER §9) lib/xlsx.ts에 있던 zip 쓰기를 읽기와 함께 이곳으로 옮겨 두 곳이 같이 씁니다.

import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { ZIP_DOS_DATE, ZIP_ENTRY_MAX } from './config.ts';
import { invalid, type DomainError } from './errors.ts';

const deflateRaw = promisify(zlib.deflateRaw);
const inflateRaw = promisify(zlib.inflateRaw);

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const END_SIG = 0x06054b50;
const DESCRIPTOR_SIG = 0x08074b50;
const FLAG_ENCRYPTED = 0x1;
const FLAG_DESCRIPTOR = 0x8; // CRC와 크기가 로컬 헤더가 아니라 내용 뒤의 데이터 설명자에 있습니다
const NO_ZIP64 = 0xffffffff;

// 읽은 파일 안 항목의 원래 모습입니다. 바꾸지 않은 항목은 record와 central을 그대로 다시 씁니다.
export interface ZipSource {
  method: number; // 0 저장, 8 deflate
  crc: number;
  size: number; // 풀었을 때 크기
  packed: Buffer; // 압축된 내용
  record: Buffer; // 로컬 헤더부터 내용(있으면 데이터 설명자)까지
  central: Buffer; // 중앙 디렉터리 항목. 쓸 때 로컬 헤더 위치만 고칩니다
}

export interface ZipEntry {
  name: string;
  data: Buffer | null; // 새 내용(풀린 상태). null이면 source를 그대로 옮깁니다
  source: ZipSource | null;
}

// 목적: 읽을 수 없는 zip이라는 업무 오류를 만듭니다.
// 이유: 손상되거나 지원하지 않는 명부는 서버 오류가 아니라 "이 파일은 쓸 수 없음"으로 알려야 합니다.
// 방법: invalid(DomainError)에 공통 문구와 사정을 담습니다.
function unreadable(detail: string): DomainError {
  return invalid(`엑셀 파일을 읽을 수 없습니다. ${detail}`);
}

// 목적: zip 파일의 항목 목록을 읽습니다. 내용은 풀지 않습니다.
// 이유: 명부에서 바꿀 부분만 풀고, 나머지 항목은 원래 바이트 그대로 다시 쓰기 위해서입니다.
// 방법: 끝에서부터 끝 레코드를 찾고, 중앙 디렉터리의 항목마다 로컬 헤더를 찾아 원래 바이트(헤더, 내용, 데이터 설명자)를 잘라 둡니다. 여러 조각 zip, zip64, 암호, 저장·deflate 말고 다른 방식, 같은 이름 두 번, 범위를 벗어난 위치는 읽지 않습니다.
export function readZip(bytes: Buffer): ZipEntry[] {
  const lowest = Math.max(0, bytes.length - 22 - 0xffff); // 끝 레코드 뒤의 설명은 최대 65535바이트입니다
  let end = bytes.length - 22;
  while (end >= lowest && bytes.readUInt32LE(end) !== END_SIG) end -= 1;
  if (end < lowest) throw unreadable('zip 파일이 아니거나 끝이 잘렸습니다.');
  const count = bytes.readUInt16LE(end + 10);
  const centralSize = bytes.readUInt32LE(end + 12);
  const centralStart = bytes.readUInt32LE(end + 16);
  if (bytes.readUInt16LE(end + 4) !== 0 || bytes.readUInt16LE(end + 6) !== 0 || bytes.readUInt16LE(end + 8) !== count) {
    throw unreadable('여러 조각으로 나뉜 zip입니다.');
  }
  if (count === 0xffff || centralStart === NO_ZIP64 || centralSize === NO_ZIP64) throw unreadable('zip64 형식입니다.');
  if (centralStart + centralSize > end) throw unreadable('zip 목차가 잘렸습니다.');

  const entries: ZipEntry[] = [];
  const names = new Set<string>();
  let p = centralStart;
  for (let i = 0; i < count; i++) {
    if (p + 46 > end || bytes.readUInt32LE(p) !== CENTRAL_SIG) throw unreadable('zip 목차가 손상됐습니다.');
    const flags = bytes.readUInt16LE(p + 8);
    const method = bytes.readUInt16LE(p + 10);
    const crc = bytes.readUInt32LE(p + 16);
    const packedSize = bytes.readUInt32LE(p + 20);
    const size = bytes.readUInt32LE(p + 24);
    const nameLength = bytes.readUInt16LE(p + 28);
    const centralEnd = p + 46 + nameLength + bytes.readUInt16LE(p + 30) + bytes.readUInt16LE(p + 32);
    const local = bytes.readUInt32LE(p + 42);
    if (centralEnd > end) throw unreadable('zip 목차가 손상됐습니다.');
    const name = bytes.toString('utf8', p + 46, p + 46 + nameLength);
    if (flags & FLAG_ENCRYPTED) throw unreadable('암호가 걸린 항목이 있습니다.');
    if (method !== 0 && method !== 8) throw unreadable('지원하지 않는 압축 방식입니다.');
    if (packedSize === NO_ZIP64 || size === NO_ZIP64 || local === NO_ZIP64) throw unreadable('zip64 형식입니다.');
    if (names.has(name)) throw unreadable('이름이 같은 항목이 둘 있습니다.');
    if (local + 30 > centralStart || bytes.readUInt32LE(local) !== LOCAL_SIG) throw unreadable('zip 항목이 손상됐습니다.');
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    let recordEnd = start + packedSize;
    if (flags & FLAG_DESCRIPTOR) {
      const signed = recordEnd + 4 <= centralStart && bytes.readUInt32LE(recordEnd) === DESCRIPTOR_SIG;
      recordEnd += signed ? 16 : 12;
    }
    if (recordEnd > centralStart) throw unreadable('zip 항목이 잘렸습니다.');
    names.add(name);
    entries.push({
      name,
      data: null,
      source: {
        method,
        crc,
        size,
        packed: bytes.subarray(start, start + packedSize),
        record: bytes.subarray(local, recordEnd),
        central: bytes.subarray(p, centralEnd),
      },
    });
    p = centralEnd;
  }
  return entries;
}

// 목적: zip 항목 하나의 풀린 내용을 돌려줍니다.
// 이유: 명부에서 읽거나 고칠 부분(통합 문서, 시트, 공유 문자열, 스타일)만 풀기 위해서입니다.
// 방법: 새 내용이 있으면 그것을, 없으면 원래 내용을 풉니다(방식 8은 inflateRaw). 풀린 크기를 적힌 크기로 묶어 손상된 파일이 메모리를 다 쓰지 않게 하고, 크기와 CRC-32가 맞는지 확인합니다.
export async function unzipEntry(entry: ZipEntry): Promise<Buffer> {
  if (entry.data) return entry.data;
  const source = entry.source;
  if (!source) throw new Error(`${entry.name}: zip 항목에 내용이 없습니다.`);
  if (source.size > ZIP_ENTRY_MAX) throw unreadable('항목이 너무 큽니다.');
  let data = source.packed;
  if (source.method === 8) {
    try {
      data = await inflateRaw(source.packed, { maxOutputLength: Math.max(1, source.size) });
    } catch {
      throw unreadable('압축을 풀 수 없습니다.');
    }
  }
  if (data.length !== source.size || zlib.crc32(data) !== source.crc) throw unreadable('항목이 손상됐습니다.');
  return data;
}

// 목적: 항목 목록을 zip 하나로 묶습니다.
// 이유: .xlsx를 만들거나(기록 파일) 고쳐 쓸 때(학원 명부) 런타임 npm 패키지 없이 묶어야 합니다(DEC-02).
// 방법: 새 내용(data)이 있는 항목은 내장 zlib로 deflate하고 CRC-32를 구해 로컬 헤더와 내용을 잇습니다. 두 헤더에 똑같이 들어가는 26바이트는 한 번만 만듭니다. data가 null인 항목은 읽은 원래 바이트를 그대로 잇고, 중앙 디렉터리 항목에서는 로컬 헤더 위치만 고칩니다. 끝에 중앙 디렉터리와 끝 레코드를 붙입니다. 파일이 작아 zip64는 쓰지 않습니다.
export async function writeZip(entries: ZipEntry[]): Promise<Buffer> {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    if (entry.data === null) {
      if (!entry.source) throw new Error(`${entry.name}: zip 항목에 내용이 없습니다.`);
      const head = Buffer.from(entry.source.central);
      head.writeUInt32LE(offset, 42);
      parts.push(entry.source.record);
      central.push(head);
      offset += entry.source.record.length;
      continue;
    }
    const data = entry.data;
    const packed = await deflateRaw(data);
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const common = Buffer.alloc(26); // 풀 때 필요한 버전부터 추가 필드 길이까지
    common.writeUInt16LE(20, 0); // zip 2.0
    common.writeUInt16LE(8, 4); // deflate
    common.writeUInt16LE(ZIP_DOS_DATE, 8);
    common.writeUInt32LE(zlib.crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(nameBytes.length, 22);
    const localSig = Buffer.alloc(4);
    localSig.writeUInt32LE(LOCAL_SIG, 0);
    const entryHead = Buffer.alloc(6);
    entryHead.writeUInt32LE(CENTRAL_SIG, 0);
    entryHead.writeUInt16LE(20, 4); // 만든 버전 zip 2.0
    const entryTail = Buffer.alloc(14); // 설명 길이, 디스크 번호, 속성은 0이고 끝 4바이트가 로컬 헤더 위치입니다
    entryTail.writeUInt32LE(offset, 10);
    parts.push(localSig, common, nameBytes, packed);
    central.push(entryHead, common, entryTail, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_SIG, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBytes, end]);
}
