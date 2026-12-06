'use strict';
/* 零依赖 Office 文本提取：docx / xlsx / pptx（zip + XML） */
const fs = require('fs');
const zlib = require('zlib');

function readZipEntries(buf) {
  // 找 EOCD
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66 * 1024); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return {};
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');
    out[name] = { method, compSize, localOff };
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
function readEntry(buf, ent) {
  const lo = ent.localOff;
  if (buf.readUInt32LE(lo) !== 0x04034b50) return null;
  const nameLen = buf.readUInt16LE(lo + 26);
  const extraLen = buf.readUInt16LE(lo + 28);
  const dataStart = lo + 30 + nameLen + extraLen;
  const data = buf.slice(dataStart, dataStart + ent.compSize);
  try {
    if (ent.method === 0) return data.toString('utf8');
    if (ent.method === 8) return zlib.inflateRawSync(data).toString('utf8');
  } catch (e) { return null; }
  return null;
}
function xmlToText(xml) {
  if (!xml) return '';
  return xml
    .replace(/<w:tab[^>]*\/>/g, '\t')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/a:p>/g, '\n')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
function extract(filePath, nameHint) {
  const buf = fs.readFileSync(filePath);
  const entries = readZipEntries(buf);
  const names = Object.keys(entries);
  const lower = String(nameHint || filePath).toLowerCase();
  if (/\.docx$/.test(lower)) {
    const t = xmlToText(readEntry(buf, entries['word/document.xml']) || '');
    return t ? { kind: 'docx', text: t } : { error: '无法解析 docx' };
  }
  if (/\.xlsx$/.test(lower)) {
    const shared = xmlToText(readEntry(buf, entries['xl/sharedStrings.xml']) || '');
    const sharedLines = shared ? shared.split('\n') : [];
    const sheets = names.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort();
    const parts = [];
    sheets.forEach((sn, i) => {
      const xml = readEntry(buf, entries[sn]) || '';
      const texts = [];
      const re = /<c[^>]*?(?:t="s"[^>]*)?>[\s\S]*?<v>([\s\S]*?)<\/v>[\s\S]*?<\/c>/g;
      let m;
      while ((m = re.exec(xml))) {
        const raw = m[1];
        if (/t="s"/.test(m[0])) {
          const idx = parseInt(raw, 10);
          if (!isNaN(idx) && sharedLines[idx] != null) texts.push(sharedLines[idx]);
        } else texts.push(raw);
      }
      parts.push('【Sheet ' + (i + 1) + '】\n' + texts.join('\t'));
    });
    return { kind: 'xlsx', text: parts.join('\n\n') };
  }
  if (/\.pptx$/.test(lower)) {
    const slides = names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
    const parts = slides.map((sn, i) => '【第 ' + (i + 1) + ' 页】\n' + xmlToText(readEntry(buf, entries[sn]) || ''));
    return { kind: 'pptx', text: parts.join('\n\n') };
  }
  return { error: '不支持的格式' };
}
module.exports = { extract };
