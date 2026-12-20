// Minimal protobuf decoder for Bilibili DmSegMobileReply (bilibili-API-collect dm.proto).
// DmSegMobileReply { repeated DanmakuElem elems = 1; }
// DanmakuElem { int64 id=1; int32 progress=2 (ms); int32 mode=3; int32 fontsize=4; uint32 color=5;
//   string midHash=6; string content=7; int64 ctime=8; int32 weight=9; string action=10; int32 pool=11; string idStr=12; }

const utf8 = new TextDecoder('utf-8');

function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    if (pos >= buf.length) throw new Error('protobuf: truncated varint');
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) return [result, pos];
    shift += 7n;
    if (shift >= 70n) throw new Error('protobuf: varint too long');
  }
}

/** Iterate (field, wireType, value) over one message; value is BigInt (varint) or Uint8Array. */
function* fields(buf) {
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      let v;
      [v, pos] = readVarint(buf, pos);
      yield [field, wire, v];
    } else if (wire === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      if (len > BigInt(buf.length - pos)) throw new Error('protobuf: truncated length-delimited field');
      const end = pos + Number(len);
      yield [field, wire, buf.subarray(pos, end)];
      pos = end;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) throw new Error('protobuf: truncated fixed64');
      yield [field, wire, buf.subarray(pos, pos + 8)];
      pos += 8;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw new Error('protobuf: truncated fixed32');
      yield [field, wire, buf.subarray(pos, pos + 4)];
      pos += 4;
    } else {
      throw new Error(`protobuf: unsupported wire type ${wire}`);
    }
  }
}

function decodeElem(buf) {
  const e = { id: '', progress: 0, mode: 0, color: 0, content: '', ctime: 0 };
  for (const [field, wire, v] of fields(buf)) {
    if (wire === 0) {
      switch (field) {
        case 1: e.id = BigInt.asIntN(64, v).toString(); break;
        case 2: e.progress = Number(BigInt.asIntN(32, v)); break;
        case 3: e.mode = Number(BigInt.asIntN(32, v)); break;
        case 5: e.color = Number(BigInt.asUintN(32, v)); break;
        case 8: e.ctime = Number(BigInt.asIntN(64, v)); break;
        default: break;
      }
    } else if (wire === 2) {
      if (field === 7) e.content = utf8.decode(v);
      else if (field === 12 && !e.id) e.id = utf8.decode(v);
    }
  }
  return e;
}

/** Decode one DmSegMobileReply into an array of DanmakuElem objects. */
export function decodeDmSegReply(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const out = [];
  for (const [field, wire, v] of fields(buf)) {
    if (field === 1 && wire === 2) out.push(decodeElem(v));
  }
  return out;
}
