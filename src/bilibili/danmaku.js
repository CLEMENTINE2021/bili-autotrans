import zlib from 'node:zlib';
import {
  buildBiliLocaleJson,
  resolveTargetLanguage,
} from '../../public/langDetect.js';
import {
  fetchWithTimeout,
  getHeaders,
  isRiskControlCode,
  resetVisitorSession,
  RiskControlError,
  WWW_REFERER,
} from './cookies.js';
import { getWbiResult, resetWbiKeyCache } from './wbi.js';

export const QUERY_VIDEO_BULLET_COMMENTS_URL = 'https://api.bilibili.com/x/v1/dm/list.so?oid=';
export const DM_SEG_WBI_URL = 'https://api.bilibili.com/x/v2/dm/wbi/web/seg.so';

const XML_ENTITY_MAP = {
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&',
  '&quot;': '"',
  '&apos;': "'",
};

export function unescapeXmlText(raw) {
  return String(raw || '').replace(
    /&(lt|gt|amp|quot|apos);|&#(\d+);|&#x([0-9a-fA-F]+);/g,
    (match, named, dec, hex) => {
      if (named) return XML_ENTITY_MAP[`&${named};`] || match;
      if (dec) return String.fromCodePoint(Number.parseInt(dec, 10));
      if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
      return match;
    }
  );
}

/**
 * Decodes Bilibili's list.so response body.
 * Note: Node fetch() automatically inflates HTTP Content-Encoding: deflate, while raw socket/buffer
 * callers may receive raw deflate bytes (matching PipePipe utils.decompress).
 */
export function decodeDanmakuPayload(rawBuffer) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
  const head = buf.subarray(0, 64).toString('utf8').trimStart();
  if (head.startsWith('<')) {
    return buf.toString('utf8');
  }
  for (const fn of [zlib.inflateRawSync, zlib.inflateSync, zlib.gunzipSync]) {
    try {
      return fn(buf).toString('utf8');
    } catch {
      // try next decompression format
    }
  }
  return buf.toString('utf8');
}

function intColorToHex(rawColor) {
  const num = Number.parseInt(rawColor, 10);
  if (!Number.isFinite(num) || num < 0) return '#ffffff';
  const rgb = num & 0xffffff;
  return `#${rgb.toString(16).padStart(6, '0')}`;
}

function extractCommentText(rawText) {
  const text = unescapeXmlText(rawText).trim();
  if (!text) return '';
  if (text.startsWith('[')) {
    try {
      const arr = JSON.parse(text);
      if (Array.isArray(arr) && typeof arr[4] === 'string' && arr[4].trim()) {
        return arr[4].trim();
      }
    } catch {
      // treat as plain text
    }
  }
  return text;
}

function normalizeDanmakuMode(modeCode) {
  if (modeCode === 4 || modeCode === '4') return 'bottom';
  if (modeCode === 5 || modeCode === '5') return 'top';
  return 'scroll';
}

function readVarint(buf, pos) {
  let res = 0n;
  let shift = 0n;
  while (pos < buf.length) {
    const byte = BigInt(buf[pos++]);
    res |= (byte & 0x7fn) << shift;
    if ((byte & 0x80n) === 0n) break;
    shift += 7n;
  }
  return [res, pos];
}

function decodeDanmakuElem(slice) {
  let pos = 0;
  let progress = 0;
  let modeCode = 1;
  let size = 25;
  let colorInt = 16777215;
  let content = '';
  let pool = 0;
  let idStr = '';

  while (pos < slice.length) {
    const [tag, p1] = readVarint(slice, pos);
    pos = p1;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);

    if (wire === 0) {
      const [val, p2] = readVarint(slice, pos);
      pos = p2;
      if (field === 2) progress = Number(val);
      else if (field === 3) modeCode = Number(val);
      else if (field === 4) size = Number(val);
      else if (field === 5) colorInt = Number(val);
      else if (field === 11) pool = Number(val);
    } else if (wire === 2) {
      const [len, p2] = readVarint(slice, pos);
      pos = p2;
      const byteLen = Number(len);
      if (field === 7) {
        content = slice.subarray(pos, pos + byteLen).toString('utf8');
      } else if (field === 12) {
        idStr = slice.subarray(pos, pos + byteLen).toString('utf8');
      }
      pos += byteLen;
    } else if (wire === 5) {
      pos += 4;
    } else if (wire === 1) {
      pos += 8;
    } else {
      break;
    }
  }

  return { progress, modeCode, size, colorInt, content, pool, idStr };
}

/**
 * Decodes Bilibili's `DmSegMobileReply` protobuf payload into normalized bullet comment items.
 */
export function decodeDmSegProto(buffer, { officialTranslated = false } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const items = [];
  let pos = 0;

  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 2) {
      const [len, p2] = readVarint(buf, pos);
      pos = p2;
      const byteLen = Number(len);
      if (field === 1) {
        const elem = decodeDanmakuElem(buf.subarray(pos, pos + byteLen));
        if (elem.pool <= 1 && elem.modeCode >= 1 && elem.modeCode <= 6) {
          const text = extractCommentText(elem.content);
          const time = Math.max(0, elem.progress / 1000);
          if (text) {
            items.push({
              id: elem.idStr || undefined,
              time,
              mode: normalizeDanmakuMode(elem.modeCode),
              size: elem.size > 0 ? elem.size : 25,
              color: intColorToHex(elem.colorInt),
              text,
              officialTranslated,
            });
          }
        }
      }
      pos += byteLen;
    } else if (wire === 0) {
      const [, p2] = readVarint(buf, pos);
      pos = p2;
    } else if (wire === 5) {
      pos += 4;
    } else if (wire === 1) {
      pos += 8;
    } else {
      break;
    }
  }

  return items;
}

/**
 * Parses Bilibili bullet comment XML (mirrors BilibiliBulletCommentsExtractor & InfoItemExtractor).
 */
export function parseDanmakuXml(xml) {
  if (!xml || typeof xml !== 'string') return [];
  const stateMatch = xml.match(/<state>(\d+)<\/state>/);
  if (stateMatch && stateMatch[1] === '1') {
    return [];
  }

  const items = [];
  const tagRe = /<d\s+p="([^"]+)">([\s\S]*?)<\/d>/g;
  let match;
  while ((match = tagRe.exec(xml)) !== null) {
    const attr = match[1].split(',');
    if (attr.length < 4) continue;
    if (attr[5] === '3') continue; // skip voting danmaku

    const time = Number.parseFloat(attr[0]);
    if (!Number.isFinite(time) || time < 0) continue;

    const text = extractCommentText(match[2]);
    if (!text) continue;

    const sizeNum = Number.parseInt(attr[2], 10);
    const size = Number.isFinite(sizeNum) && sizeNum > 0 ? sizeNum : 25;

    items.push({
      time,
      mode: normalizeDanmakuMode(attr[1]),
      size,
      color: intColorToHex(attr[3]),
      text,
    });
  }

  items.sort((a, b) => a.time - b.time);
  return items;
}

async function fetchXmlDanmaku(numCid, fetcher) {
  const url = `${QUERY_VIDEO_BULLET_COMMENTS_URL}${numCid}`;
  const headers = await getHeaders(WWW_REFERER, fetcher);
  const res = await fetchWithTimeout(fetcher, url, { headers });
  if (!res.ok) {
    throw new Error(`弹幕获取失败: HTTP ${res.status}`);
  }
  const rawBuffer = Buffer.from(await res.arrayBuffer());
  const xml = decodeDanmakuPayload(rawBuffer);
  return parseDanmakuXml(xml);
}

async function fetchLocalizedSegDanmaku({ numCid, aid, bvid, duration, langObj, localeJson, fetcher }) {
  const totalSegments = Math.max(
    1,
    Math.min(30, Math.ceil((Number(duration) || 360) / 360))
  );
  const referer = bvid
    ? `https://www.bilibili.com/${langObj.biliLocale}/video/${bvid}/`
    : WWW_REFERER;

  const collected = [];
  const seenKeys = new Set();
  const batchConcurrency = 4;

  for (let start = 1; start <= totalSegments; start += batchConcurrency) {
    const segIndices = [];
    for (let s = start; s < start + batchConcurrency && s <= totalSegments; s++) {
      segIndices.push(s);
    }
    const segBatches = await Promise.all(
      segIndices.map(async (segmentIndex) => {
        const signed = await getWbiResult(
          DM_SEG_WBI_URL,
          {
            type: '1',
            oid: String(numCid),
            pid: String(aid),
            segment_index: String(segmentIndex),
            'x-bili-locale-json': localeJson,
          },
          (u) => getHeaders(u, fetcher),
          fetcher
        );
        const headers = await getHeaders(referer, fetcher);
        const res = await fetchWithTimeout(fetcher, signed.url, { headers });
        if (res.status === 412) {
          throw new RiskControlError('HTTP 412', signed.url);
        }
        if (!res.ok) {
          throw new Error(`分段弹幕获取失败: HTTP ${res.status}`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 0 && buf[0] === 0x7b) {
          const errJson = JSON.parse(buf.toString('utf8'));
          if (isRiskControlCode(errJson.code)) {
            throw new RiskControlError(`code ${errJson.code}`, signed.url);
          }
          if (errJson.code && errJson.code !== 0) {
            throw new Error(errJson.message || `seg.so code ${errJson.code}`);
          }
          return [];
        }
        return decodeDmSegProto(buf, { officialTranslated: true });
      })
    );

    for (const segItems of segBatches) {
      for (const item of segItems) {
        const dedupKey = item.id || `${item.time.toFixed(2)}|${item.mode}|${item.text}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
        collected.push({
          time: item.time,
          mode: item.mode,
          size: item.size,
          color: item.color,
          text: item.text,
          officialTranslated: true,
        });
      }
    }
  }

  collected.sort((a, b) => a.time - b.time);
  return collected;
}

export async function fetchVideoDanmaku(
  cid,
  { aid = 0, bvid = '', duration = 0, lang = '', fetcher = fetch } = {}
) {
  const numCid = Number(cid);
  if (!Number.isFinite(numCid) || numCid <= 0) {
    throw new Error('无效的 cid');
  }

  const langObj = resolveTargetLanguage(lang);
  const localeJson = buildBiliLocaleJson(lang);
  const numAid = Number(aid);

  if (localeJson && numAid > 0) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const items = await fetchLocalizedSegDanmaku({
          numCid,
          aid: numAid,
          bvid,
          duration,
          langObj,
          localeJson,
          fetcher,
        });
        if (items.length > 0) {
          return {
            officialLang: langObj.biliLocale,
            items,
          };
        }
        break;
      } catch (err) {
        if (err instanceof RiskControlError && attempt === 0) {
          resetVisitorSession({ regenerateDevice: true });
          resetWbiKeyCache();
          continue;
        }
        // Fallback to standard XML list.so if seg.so fails cleanly
        break;
      }
    }
  }

  const items = await fetchXmlDanmaku(numCid, fetcher);
  return {
    officialLang: null,
    items,
  };
}
