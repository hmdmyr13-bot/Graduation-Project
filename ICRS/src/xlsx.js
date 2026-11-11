// Minimal Excel (.xlsx) reader built on Node's zlib: enough to read the cell text of every sheet
// (shared strings, inline strings, numbers, booleans) including merged cells. An .xlsx file is a
// ZIP archive of XML parts, so this reads the ZIP directory, inflates the parts it needs and pulls
// the values out of the sheet XML.
import zlib from 'node:zlib';
import { bad } from './http.js';

const MAX_PART = 64 * 1024 * 1024; // refuse parts that inflate beyond this (zip bombs)

export const isZip = buf => buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
export const isOldExcel = buf => buf.length > 8 && buf.readUInt32LE(0) === 0xe011cfd0 && buf.readUInt32LE(4) === 0xe11ab1a1;

function openZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw bad('bad_file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw bad('bad_file');
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    entries.set(buf.toString('utf8', p + 46, p + 46 + nameLen), { method, size, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return name => {
    const e = entries.get(name);
    if (!e) return null;
    if (buf.readUInt32LE(e.offset) !== 0x04034b50) throw bad('bad_file');
    const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
    const data = buf.subarray(start, start + e.size);
    if (e.method === 0) return data.toString('utf8');
    if (e.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_PART }).toString('utf8');
    throw bad('bad_file');
  };
}

const attrs = tag => {
  const out = {};
  for (const m of tag.matchAll(/([\w:]+)="([^"]*)"/g)) out[m[1]] = decode(m[2]);
  return out;
};

function decode(s) {
  return s
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e) => {
      if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
      return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()];
    })
    .replace(/_x([0-9a-f]{4})_/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

// Text of a shared/inline string: all <t> runs, without phonetic guides.
const runText = xml => [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(m => decode(m[1])).join('');

function colIndex(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function numberText(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  return Math.abs(n - Math.round(n)) < 1e-9 ? String(Math.round(n)) : String(n);
}

function readSheet(xml, strings) {
  const rows = [];
  let rowNo = 0;
  for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const ra = attrs(rm[1]);
    rowNo = ra.r ? Number(ra.r) : rowNo + 1;
    const cells = [];
    let col = -1;
    for (const cm of (rm[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ca = attrs(cm[1]);
      const ref = ca.r && ca.r.match(/^([A-Z]+)\d+$/);
      col = ref ? colIndex(ref[1]) : col + 1;
      const body = cm[2] || '';
      const v = body.match(/<v>([\s\S]*?)<\/v>/);
      let text = '';
      if (ca.t === 's') text = v ? strings[Number(v[1])] ?? '' : '';
      else if (ca.t === 'inlineStr') text = runText(body);
      else if (ca.t === 'b') text = v ? (v[1] === '1' ? 'TRUE' : 'FALSE') : '';
      else if (ca.t === 'str' || ca.t === 'e') text = v ? decode(v[1]) : '';
      else text = v ? numberText(v[1]) : '';
      cells[col] = text;
    }
    rows[rowNo - 1] = Array.from(cells, c => c ?? '');
  }
  for (let i = 0; i < rows.length; i++) rows[i] ??= [];

  // A merged range shows its value in every cell it covers.
  for (const mm of xml.matchAll(/<mergeCell\b[^>]*ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"/g)) {
    const c1 = colIndex(mm[1]); const r1 = Number(mm[2]) - 1;
    const c2 = colIndex(mm[3]); const r2 = Number(mm[4]) - 1;
    const value = rows[r1]?.[c1] ?? '';
    if (value === '' || (r2 - r1 + 1) * (c2 - c1 + 1) > 10000) continue;
    for (let r = r1; r <= r2; r++) {
      rows[r] ??= [];
      for (let c = c1; c <= c2; c++) if (!rows[r][c]) rows[r][c] = value;
    }
  }
  return rows.map(r => Array.from(r, c => c ?? ''));
}

// Returns every visible worksheet in workbook order: [{ name, rows: string[][] }].
// rows[i] is spreadsheet row i + 1, so row numbers in messages match what Excel shows.
export function readXlsx(buf) {
  let part;
  try {
    part = openZip(buf);
  } catch (err) {
    if (err.code) throw err;
    throw bad('bad_file');
  }
  const workbook = part('xl/workbook.xml');
  if (!workbook) throw bad('bad_file');
  const rels = new Map();
  for (const m of (part('xl/_rels/workbook.xml.rels') || '').matchAll(/<Relationship\b[^>]*>/g)) {
    const a = attrs(m[0]);
    rels.set(a.Id, a.Target);
  }
  const sst = part('xl/sharedStrings.xml') || '';
  const strings = [...sst.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>|<si\s*\/>/g)].map(m => runText(m[1] || ''));

  const sheets = [];
  for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const a = attrs(m[0]);
    if (a.state === 'hidden' || a.state === 'veryHidden') continue;
    let target = rels.get(a['r:id']);
    if (!target) continue;
    target = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
    const xml = part(target.replace(/[^/]+\/\.\.\//g, ''));
    if (xml) sheets.push({ name: a.name, rows: readSheet(xml, strings) });
  }
  if (!sheets.length) throw bad('bad_file');
  return sheets;
}
