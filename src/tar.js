const BLOCK = 512;

function octal(buf, offset, len, value) {
  const s = Math.floor(value).toString(8).padStart(len - 1, '0');
  if (s.length > len - 1) throw new Error(`tar: ${value} does not fit in ${len} bytes`);
  buf.write(s, offset, len - 1, 'ascii');
  buf[offset + len - 1] = 0;
}

function isAscii(s) {
  return /^[\x20-\x7e]*$/.test(s);
}

function split(path) {
  if (!isAscii(path)) return null;
  if (path.length <= 100) return { prefix: '', name: path };
  for (let i = path.length - 101; i < path.length; i++) {
    if (i <= 0 || path[i] !== '/') continue;
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (prefix.length <= 155 && name.length <= 100 && name.length > 0) return { prefix, name };
  }
  return null;
}

function header(e) {
  const buf = Buffer.alloc(BLOCK);
  const parts = split(e.path) ?? { prefix: '', name: Buffer.from(e.path).subarray(0, 100).toString('latin1') };
  buf.write(parts.name, 0, 100, 'latin1');
  octal(buf, 100, 8, e.mode ?? 0o644);
  octal(buf, 108, 8, 0);
  octal(buf, 116, 8, 0);
  octal(buf, 124, 12, e.size ?? 0);
  octal(buf, 136, 12, e.mtime ?? 0);
  buf.fill(0x20, 148, 156);
  buf.write(e.type, 156, 1, 'ascii');
  if (e.linkname) buf.write(e.linkname, 157, 100, 'latin1');
  buf.write('ustar\0', 257, 6, 'ascii');
  buf.write('00', 263, 2, 'ascii');
  buf.write(parts.prefix, 345, 155, 'latin1');
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += buf[i];
  buf.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  buf[154] = 0;
  buf[155] = 0x20;
  return buf;
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bodyLen = Buffer.byteLength(body);
  let len = bodyLen + 1;
  while (String(len).length + bodyLen !== len) len = String(len).length + bodyLen;
  return `${len}${body}`;
}

export function padding(size) {
  const rest = size % BLOCK;
  return rest === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - rest);
}

export function entryHeader(entry) {
  const type = { file: '0', dir: '5', symlink: '2' }[entry.type];
  if (!type) throw new Error(`tar: unknown entry type ${entry.type}`);
  let path = entry.path;
  if (entry.type === 'dir' && !path.endsWith('/')) path += '/';
  const out = [];
  const records = [];
  if (!split(path)) records.push(paxRecord('path', path));
  const link = entry.linkname ?? '';
  if (link && (!isAscii(link) || link.length > 100)) records.push(paxRecord('linkpath', link));
  if (records.length) {
    const data = Buffer.from(records.join(''));
    out.push(
      header({ path: 'PaxHeader', type: 'x', size: data.length, mode: 0o644, mtime: entry.mtime }),
      data,
      padding(data.length),
    );
  }
  out.push(
    header({
      path,
      type,
      size: entry.type === 'file' ? entry.size : 0,
      mode: entry.mode,
      mtime: entry.mtime,
      linkname: isAscii(link) && link.length <= 100 ? link : undefined,
    }),
  );
  return Buffer.concat(out);
}

export function end() {
  return Buffer.alloc(BLOCK * 2);
}

export function list(buf) {
  const out = [];
  let off = 0;
  let pax = {};
  while (off + BLOCK <= buf.length) {
    const h = buf.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) break;
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 0x30);
    const prefix = str(345, 500);
    const name = prefix ? `${prefix}/${str(0, 100)}` : str(0, 100);
    const data = buf.subarray(off + BLOCK, off + BLOCK + size);
    off += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x') {
      pax = {};
      let rest = data;
      while (rest.length) {
        const sp = rest.indexOf(0x20);
        const len = parseInt(rest.subarray(0, sp).toString('ascii'), 10);
        if (!(len > sp)) break;
        const kv = rest.subarray(sp + 1, len - 1).toString('utf8');
        const eq = kv.indexOf('=');
        pax[kv.slice(0, eq)] = kv.slice(eq + 1);
        rest = rest.subarray(len);
      }
      continue;
    }
    out.push({
      path: pax.path ?? name,
      type: { 0: 'file', 5: 'dir', 2: 'symlink' }[type] ?? type,
      mode: parseInt(str(100, 108).trim() || '0', 8),
      size,
      linkname: pax.linkpath ?? str(157, 257),
      data: type === '0' ? Buffer.from(data) : undefined,
    });
    pax = {};
  }
  return out;
}
