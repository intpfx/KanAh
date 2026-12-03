// Minimal fragmented-MP4 audio reader for the MSE segments the CCTV page
// appends to its SourceBuffer. It extracts raw AAC samples, their media
// timeline timestamps and the AudioSpecificConfig needed for remuxing.

type Box = { type: string; start: number; size: number; body: number; end: number };

function view(data: Uint8Array) {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

function u32(data: Uint8Array, offset: number) {
  return view(data).getUint32(offset);
}

function u64(data: Uint8Array, offset: number) {
  return Number(view(data).getBigUint64(offset));
}

function i32(data: Uint8Array, offset: number) {
  return view(data).getInt32(offset);
}

function boxes(data: Uint8Array, start = 0, end = data.length): Box[] {
  const result: Box[] = [];
  for (let offset = start; offset + 8 <= end;) {
    let size = u32(data, offset);
    const type = String.fromCharCode(...data.subarray(offset + 4, offset + 8));
    let body = offset + 8;
    if (size === 1) {
      size = u64(data, offset + 8);
      body = offset + 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < 8 || offset + size > end) break;
    result.push({ type, start: offset, size, body, end: offset + size });
    offset += size;
  }
  return result;
}

export interface AudioTrackInfo {
  timescale: number;
  channels: number;
  sampleRate: number;
  /** AudioSpecificConfig from the esds box. */
  asc: Uint8Array;
}

export interface AudioSample {
  data: Uint8Array;
  /** Media time in seconds after applying the SourceBuffer timestampOffset. */
  timestamp: number;
  /** Duration in seconds. */
  duration: number;
}

export function parseAudioInit(data: Uint8Array): AudioTrackInfo {
  const moov = boxes(data).find(box => box.type === "moov");
  if (!moov) throw new Error("audio init has no moov");
  const trak = boxes(data, moov.body, moov.end).find(box => box.type === "trak");
  if (!trak) throw new Error("audio init has no trak");
  const mdia = boxes(data, trak.body, trak.end).find(box => box.type === "mdia");
  if (!mdia) throw new Error("audio init has no mdia");
  const mdhd = boxes(data, mdia.body, mdia.end).find(box => box.type === "mdhd");
  if (!mdhd) throw new Error("audio init has no mdhd");
  const version = data[mdhd.body];
  const timescale = version === 1 ? u32(data, mdhd.body + 20) : u32(data, mdhd.body + 12);
  const minf = boxes(data, mdia.body, mdia.end).find(box => box.type === "minf");
  if (!minf) throw new Error("audio init has no minf");
  const stbl = boxes(data, minf.body, minf.end).find(box => box.type === "stbl");
  if (!stbl) throw new Error("audio init has no stbl");
  const stsd = boxes(data, stbl.body, stbl.end).find(box => box.type === "stsd");
  if (!stsd) throw new Error("audio init has no stsd");
  const entry = boxes(data, stsd.body + 8, stsd.end).find(box => box.type === "mp4a");
  if (!entry) throw new Error("audio init has no mp4a");
  const channels = view(data).getUint16(entry.body + 16);
  const sampleRate = view(data).getUint32(entry.body + 24) >>> 16;
  let asc = new Uint8Array([0x11, 0x90]); // AAC-LC, 48 kHz, stereo
  const esds = boxes(data, entry.body + 28, entry.end).find(box => box.type === "esds");
  if (esds) {
    const payload = data.subarray(esds.body + 4, esds.end);
    for (let index = 0; index + 2 < payload.length; index++) {
      if (payload[index] !== 0x05) continue;
      let length = 0;
      let cursor = index + 1;
      while (cursor < payload.length) {
        const byte = payload[cursor++];
        length = (length << 7) | (byte & 0x7f);
        if (!(byte & 0x80)) break;
      }
      if (length > 0 && length < 32) asc = payload.slice(cursor, cursor + length);
      break;
    }
  }
  return { timescale, channels, sampleRate, asc };
}

export function readTrackId(data: Uint8Array): number | undefined {
  const moof = boxes(data).find(box => box.type === "moof");
  if (!moof) return undefined;
  const traf = boxes(data, moof.body, moof.end).find(box => box.type === "traf");
  if (!traf) return undefined;
  const tfhd = boxes(data, traf.body, traf.end).find(box => box.type === "tfhd");
  if (!tfhd) return undefined;
  return u32(data, tfhd.body + 4);
}

/** Parse one audio moof+mdat. `timestampOffset` comes from the SourceBuffer. */
export function parseAudioFragment(data: Uint8Array, timescale: number, timestampOffset: number): AudioSample[] {
  const top = boxes(data);
  const moof = top.find(box => box.type === "moof");
  if (!moof) return [];
  const traf = boxes(data, moof.body, moof.end).find(box => box.type === "traf");
  if (!traf) return [];
  const tfhd = boxes(data, traf.body, traf.end).find(box => box.type === "tfhd");
  const trun = boxes(data, traf.body, traf.end).find(box => box.type === "trun");
  if (!tfhd || !trun) return [];

  const tfhdFlags = u32(data, tfhd.body) & 0xffffff;
  let cursor = tfhd.body + 4 + 4; // flags + track_ID
  let baseDataOffset = moof.start;
  if (tfhdFlags & 0x1) { baseDataOffset = u64(data, cursor); cursor += 8; }
  if (tfhdFlags & 0x2) cursor += 4;
  let defaultDuration = 0;
  let defaultSize = 0;
  if (tfhdFlags & 0x8) { defaultDuration = u32(data, cursor); cursor += 4; }
  if (tfhdFlags & 0x10) { defaultSize = u32(data, cursor); cursor += 4; }
  if (tfhdFlags & 0x20) cursor += 4;

  const trunFlags = u32(data, trun.body) & 0xffffff;
  let offset = trun.body + 4;
  const count = u32(data, offset);
  offset += 4;
  let dataOffset = 0;
  if (trunFlags & 0x1) { dataOffset = i32(data, offset); offset += 4; }
  if (trunFlags & 0x4) offset += 4;

  const tfdt = boxes(data, traf.body, traf.end).find(box => box.type === "tfdt");
  let decodeTime = 0;
  if (tfdt) {
    const version = data[tfdt.body];
    decodeTime = version === 1 ? u64(data, tfdt.body + 4) : u32(data, tfdt.body + 4);
  }

  let dataCursor = baseDataOffset + dataOffset;
  let time = decodeTime;
  const samples: AudioSample[] = [];
  for (let index = 0; index < count; index++) {
    let duration = defaultDuration;
    let size = defaultSize;
    if (trunFlags & 0x100) { duration = u32(data, offset); offset += 4; }
    if (trunFlags & 0x200) { size = u32(data, offset); offset += 4; }
    if (trunFlags & 0x400) offset += 4;
    if (trunFlags & 0x800) offset += 4;
    if (!size || dataCursor + size > data.length) break;
    samples.push({
      data: data.slice(dataCursor, dataCursor + size),
      timestamp: time / timescale + timestampOffset,
      duration: (duration || 1024) / timescale,
    });
    dataCursor += size;
    time += duration || 1024;
  }
  return samples;
}
