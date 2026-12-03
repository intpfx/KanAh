#!/usr/bin/env bun
// CCTV 原页面 -> Bun.WebView 解码 -> WebCodecs HEVC 编码 -> fMP4 -> HLS
// 仅用于验证链路，不属于 KanAh！正式播放路径。
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Muxer, StreamTarget } from "mp4-muxer";
import { parseAudioFragment, readTrackId, type AudioSample } from "./mp4-audio";

const argv = Bun.argv.slice(2);
function arg(name: string, fallback: string) {
  const index = argv.indexOf("--" + name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}
const channel = arg("channel", "cctv13");
const port = Number(arg("port", "5427"));
const duration = Number(arg("duration", "0"));
const outDir = resolve(arg("out", fileURLToPath(new URL("../.out/", import.meta.url))));
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid --port");
if (!["cctv1", "cctv2", "cctv3", "cctv4", "cctv5", "cctv5plus", "cctv6", "cctv7", "cctv8",
  "cctvjilu", "cctv10", "cctv11", "cctv12", "cctv13", "cctvchild", "cctv15", "cctv16", "cctv17"].includes(channel)) {
  throw new Error("unsupported channel: " + channel);
}

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
const pageUrl = "https://tv.cctv.com/live/" + channel + "/";
const hlsUrl = "http://127.0.0.1:" + port + "/live/index.m3u8";

type Stats = {
  state: "starting" | "playing" | "stopped" | "failed";
  channel: string;
  hls: string;
  startedAt: string;
  videoFrames: number;
  videoChunks: number;
  videoDropped: number;
  audioSamples: number;
  audioPending: number;
  pageTime: number;
  error: string;
};
const stats: Stats = {
  state: "starting", channel, hls: hlsUrl, startedAt: new Date().toISOString(),
  videoFrames: 0, videoChunks: 0, videoDropped: 0, audioSamples: 0, audioPending: 0, pageTime: 0, error: "",
};

const ffmpeg = Bun.spawn([
  "ffmpeg", "-hide_banner", "-loglevel", "error",
  "-f", "mp4", "-i", "pipe:0",
  "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-tag:v", "hvc1",
  "-f", "hls", "-hls_time", "1", "-hls_list_size", "8",
  "-hls_flags", "delete_segments+append_list+omit_endlist",
  "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4",
  "-hls_segment_filename", outDir + "/seg%05d.m4s", outDir + "/index.m3u8",
], { stdin: "pipe", stdout: "inherit", stderr: "inherit" });

const server = Bun.serve({
  hostname: "127.0.0.1", port,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/status") return Response.json(stats);
    if (path === "/") {
      return new Response(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="margin:0;background:#111"><video src="/live/index.m3u8" autoplay muted controls playsinline
style="width:100vw;height:100vh;object-fit:contain"></video>`, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if (!path.startsWith("/live/")) return new Response("not found", { status: 404 });
    const name = path.slice("/live/".length);
    if (!name || name.includes("..") || name.includes("/")) return new Response("not found", { status: 404 });
    const file = Bun.file(outDir + "/" + name);
    if (!(await file.exists())) return new Response("not found", { status: 404 });
    return new Response(file, { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  },
});

const view = new Bun.WebView({ backend: "webkit", width: 1280, height: 720, dataStore: "ephemeral" });
view.onNavigationFailed = error => { stats.error = String(error); stats.state = "failed"; console.error("navigation failed:", error.message); };

let muxer: Muxer<StreamTarget> | undefined;
let stopped = false;
let shuttingDown = false;
const pending = new Map<number, { t: number; data: Uint8Array; d: number }>();
let preSamples: AudioSample[] = [];
let lastVideoUs = 0;
let lastVideoRelUs = 0;
let videoDesc: Uint8Array | undefined;
let audioInfo = { channels: 2, sampleRate: 48000, asc: new Uint8Array([0x11, 0x90]) };
let startedEncoded = false;
let videoWidth = 1280;
let videoHeight = 720;
let lastPageCheck = 0;

function fail(message: string) {
  stats.state = "failed";
  stats.error = message;
  console.error("pipeline failed:", message);
  void shutdown(1);
}

async function pageState() {
  return view.evaluate<{ t: number; ready: number; paused: boolean; err?: { code: number; message: string }; frame: boolean } | null>(`(() => {
    const v = document.querySelector('video');
    if (!v) return null;
    let frame = false;
    try { const f = new VideoFrame(v); f.close(); frame = true; } catch {}
    return { t: +v.currentTime.toFixed(3), ready: v.readyState, paused: v.paused,
      err: v.error && { code: v.error.code, message: v.error.message }, frame };
  })()`);
}

async function flushAudio(limit: number) {
  if (!muxer) return;
  const keys = [...pending.keys()].sort((a, b) => a - b);
  for (const key of keys) {
    if (key > limit) break;
    const sample = pending.get(key)!;
    pending.delete(key);
    muxer.addAudioChunkRaw(sample.data, "key", Math.round(sample.t * 1e6), Math.round(sample.d * 1e6), {
      decoderConfig: {
        codec: "mp4a.40.2",
        description: audioInfo.asc.buffer.slice(audioInfo.asc.byteOffset, audioInfo.asc.byteOffset + audioInfo.asc.byteLength),
        sampleRate: audioInfo.sampleRate,
        numberOfChannels: audioInfo.channels,
      },
    });
    stats.audioSamples++;
  }
  stats.audioPending = pending.size;
}

function enqueue(samples: AudioSample[], t0: number) {
  for (const sample of samples) {
    if (sample.timestamp < t0 - 0.05 || sample.data.length > 2000) continue;
    const key = Math.round((sample.timestamp - t0) * 1e6);
    if (key < 0 || pending.has(key)) continue;
    pending.set(key, { t: sample.timestamp, data: sample.data, d: sample.duration });
  }
  while (pending.size > 24_000) pending.delete(pending.keys().next().value!);
  stats.audioPending = pending.size;
}

async function handleBatch(batch: any, t0: number) {
  if (batch.desc && !videoDesc) {
    videoDesc = Buffer.from(batch.desc.b, "base64");
    console.log("HEVC encoder ready:", batch.desc.codec, "hvcC", videoDesc.length, "bytes");
  }
  const meta = videoDesc ? {
    decoderConfig: {
      codec: "hvc1.1.6.L93.B0",
      description: videoDesc.buffer.slice(videoDesc.byteOffset, videoDesc.byteOffset + videoDesc.byteLength),
      codedWidth: videoWidth, codedHeight: videoHeight,
    },
  } : undefined;
  for (const chunk of batch.q) {
    let timestamp = Number(chunk.ts);
    if (timestamp <= lastVideoUs) timestamp = lastVideoUs + 1000;
    lastVideoUs = timestamp;
    lastVideoRelUs = timestamp - Math.round(t0 * 1e6);
    muxer!.addVideoChunkRaw(Buffer.from(chunk.b, "base64"), chunk.t, timestamp, Number(chunk.d) || 40000, meta);
    stats.videoChunks++;
    stats.videoFrames = batch.stats.frames;
  }
  for (const fragment of batch.aq) {
    if (!fragment.off || Math.abs(fragment.off) < 1) continue;
    const data = new Uint8Array(Buffer.from(fragment.b, "base64"));
    if (readTrackId(data) !== 2) continue;
    let parsed: AudioSample[];
    try { parsed = parseAudioFragment(data, 48000, fragment.off); } catch { continue; }
    enqueue(parsed, t0);
  }
  if (startedEncoded && stats.videoChunks) await flushAudio(lastVideoRelUs + 1_500_000);
  stats.videoDropped = batch.stats.dropped ?? 0;
  stats.audioPending = pending.size;
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  stats.state = code === 0 ? "stopped" : "failed";
  console.log("stopping…");
  try {
    await Promise.race([
      view.evaluate(`window.__kanahEnc && window.__kanahEnc.stop()`),
      Bun.sleep(1500),
    ]);
  } catch { /* page may be gone */ }
  await Bun.sleep(600);
  try {
    const final = await Promise.race([
      view.evaluate<any>(`window.__kanahEnc && window.__kanahEnc.drain ? window.__kanahEnc.drain() : { q: [], aq: [], desc: null, stats: {} }`),
      Bun.sleep(2000).then(() => ({ q: [], aq: [], desc: null, stats: {} })),
    ]);
    if (muxer) {
      await handleBatch(final, (startedEncoded ? Number((globalThis as any).__t0 ?? 0) : 0));
      await flushAudio(lastVideoRelUs + 500_000);
    }
  } catch { /* ignore */ }
  try { muxer?.finalize(); } catch (error) { console.error("muxer finalize:", String(error)); }
  await Bun.sleep(400);
  try { ffmpeg.stdin.end(); } catch { /* already closed */ }
  const timeout = setTimeout(() => { try { ffmpeg.kill(); } catch { /* ignore */ } }, 8000);
  try { await ffmpeg.exited; } catch { /* ignore */ }
  clearTimeout(timeout);
  try { server.stop(true); } catch { /* ignore */ }
  try { view.close(); } catch { /* ignore */ }
  console.log("stopped");
  process.exit(code);
}

process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));
if (duration > 0) setTimeout(() => void shutdown(0), duration * 1000);

try {
  await view.navigate(pageUrl);
  console.log("opened", pageUrl, "—", view.title);
  await Bun.sleep(7000);

  let state = await pageState();
  if (!state || state.t < 2 || state.err) {
    // A native click resumes playback if the page starts paused or stalled.
    await view.click(640, 360).catch(() => {});
    await Bun.sleep(3000);
    state = await pageState();
  }
  if (!state || !state.frame || state.err) {
    fail("CCTV page did not reach a playable video frame" + (state?.err ? ": " + state.err.message : ""));
    throw new Error("page not ready");
  }
  console.log("page playing at", state.t.toFixed(2) + "s");

  // Patch only after playback is healthy. Replacing MediaSource APIs before the
  // player initializes makes this CCTV player fail video decode.
  await view.evaluate(`(() => {
    window.__kanahAudio = { q: [], on: true, errors: [], seen: 0 };
    function b64(bytes) {
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(s);
    }
    window.__kanahB64 = b64;
    function trackId(bytes) {
      const limit = Math.min(bytes.length - 12, 8192);
      for (let i = 0; i < limit; i++) {
        if (bytes[i] === 0x74 && bytes[i + 1] === 0x66 && bytes[i + 2] === 0x68 && bytes[i + 3] === 0x64) {
          return (bytes[i + 8] << 24) | (bytes[i + 9] << 16) | (bytes[i + 10] << 8) | bytes[i + 11];
        }
      }
      return 0;
    }
    const original = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function(data) {
      try {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const capture = window.__kanahAudio;
        capture.seen++;
        if (capture.on && trackId(bytes) === 2) {
          const video = document.querySelector('video');
          // Copy only. Base64 conversion must not run inside appendBuffer: that
          // delays the player's MSE append and eventually triggers MEDIA_ERR_DECODE.
          capture.q.push({ u: bytes.slice(), n: bytes.length, off: this.timestampOffset,
            vt: video ? +video.currentTime.toFixed(3) : -1 });
        }
      } catch (error) { window.__kanahAudio.errors.push(String(error)); }
      return original.call(this, data);
    };
  })()`);
  console.log("audio capture installed");

  // Wait for the first media-timeline audio fragment. The CCTV MSE pipeline
  // buffers about 8 seconds ahead, so this often starts later than video time.
  let audioStart = 0;
  for (let attempt = 0; attempt < 300 && !audioStart; attempt++) {
    const fragments = await view.evaluate<any[]>(`(() => {
      const q = window.__kanahAudio.q; window.__kanahAudio.q = [];
      return q.map(item => ({ b: window.__kanahB64(item.u), n: item.n, off: item.off, vt: item.vt }));
    })()`);
    for (const fragment of fragments) {
      if (!fragment.off || Math.abs(fragment.off) < 1) continue;
      const data = new Uint8Array(Buffer.from(fragment.b, "base64"));
      if (readTrackId(data) !== 2) continue;
      let samples: AudioSample[];
      try { samples = parseAudioFragment(data, 48000, fragment.off); } catch { continue; }
      if (samples.length < 2) continue;
      const first = samples[0].timestamp;
      if (first < 0 || samples.at(-1)!.timestamp - first < 0.5) continue;
      preSamples.push(...samples);
      audioStart = first;
      break;
    }
    if (!audioStart) await Bun.sleep(200);
  }
  if (!audioStart) fail("no AAC fragments were exposed by the CCTV player");
  console.log("audio timeline starts at", audioStart.toFixed(3) + "s");

  // Video and audio share the MSE media clock. Wait until video catches up to
  // the first captured audio sample so both tracks can start at the same point.
  let reached: any;
  for (let attempt = 0; attempt < 400; attempt++) {
    reached = await pageState();
    if (reached?.err) { fail("playback failed while waiting for audio sync: " + reached.err.message); break; }
    if (reached && reached.frame && reached.t >= audioStart - 0.02) break;
    // Keep draining fragments captured during the wait.
    const fragments = await view.evaluate<any[]>(`(() => {
      const q = window.__kanahAudio.q; window.__kanahAudio.q = [];
      return q.map(item => ({ b: window.__kanahB64(item.u), n: item.n, off: item.off, vt: item.vt }));
    })()`);
    for (const fragment of fragments) {
      if (!fragment.off) continue;
      const data = new Uint8Array(Buffer.from(fragment.b, "base64"));
      if (readTrackId(data) !== 2) continue;
      try { preSamples.push(...parseAudioFragment(data, 48000, fragment.off)); } catch { /* skip */ }
    }
    await Bun.sleep(150);
  }
  if (!reached || reached.err || !reached.frame || reached.t < audioStart - 0.1) {
    fail("video did not reach the captured audio timeline");
    throw new Error("no sync");
  }

  const started = await view.evaluate<any>(`(() => {
    const video = document.querySelector('video');
    const state = { q: [], desc: null, frames: 0, dropped: 0, chunks: 0, errors: [], queue: 0, started: performance.now(), videoT0: video.currentTime };
    function b64(bytes) {
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(s);
    }
    const encoder = new VideoEncoder({
      output(chunk, meta) {
        const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data);
        state.q.push({ t: chunk.type, ts: chunk.timestamp, d: chunk.duration, b: b64(data) });
        state.chunks++;
        if (!state.desc && meta?.decoderConfig?.description) {
          state.desc = { codec: meta.decoderConfig.codec, b: b64(new Uint8Array(meta.decoderConfig.description)) };
        }
      },
      error(error) { state.errors.push(String(error)); },
    });
    encoder.configure({
      codec: 'hvc1.1.6.L93.B0', width: video.videoWidth, height: video.videoHeight,
      bitrate: video.videoWidth >= 1920 ? 5000000 : 3000000, framerate: 25, latencyMode: 'realtime', hardwareAcceleration: 'prefer-hardware',
    });
    let running = true;
    function tick() {
      if (!running) return;
      try {
        if (encoder.encodeQueueSize > 4) state.dropped++;
        else {
          const frame = new VideoFrame(video, { timestamp: Math.round(video.currentTime * 1e6), duration: 40000 });
          encoder.encode(frame, { keyFrame: state.frames % 50 === 0 });
          frame.close();
          state.frames++;
        }
        state.queue = encoder.encodeQueueSize;
      } catch (error) {
        state.dropped++;
        if (state.errors.length < 3) state.errors.push(String(error));
      }
      setTimeout(tick, 40);
    }
    tick();
    window.__kanahEnc = {
      drain() {
        const q = state.q; state.q = [];
        const raw = window.__kanahAudio.q; window.__kanahAudio.q = [];
        const aq = raw.map(item => ({ b: window.__kanahB64(item.u), n: item.n, off: item.off, vt: item.vt }));
        return { q, aq, desc: state.desc, stats: { ...state, q: undefined, desc: undefined } };
      },
      stop() { running = false; window.__kanahAudio.on = false; try { encoder.close(); } catch {} },
      video() { const v = document.querySelector('video'); return { t: +v.currentTime.toFixed(2), err: v.error && v.error.code, paused: v.paused }; },
    };
    return { w: video.videoWidth, h: video.videoHeight, t: video.currentTime };
  })()`);
  console.log("HEVC encoder started at", Number(started.t).toFixed(2) + "s");
  const t0 = Number(started.t);
  videoWidth = Number(started.w);
  videoHeight = Number(started.h);
  (globalThis as any).__t0 = t0;

  muxer = new Muxer({
    target: new StreamTarget({
      onData(data, position) {
        try { ffmpeg.stdin.write(data); ffmpeg.stdin.flush(); }
        catch (error) { fail("ffmpeg input closed: " + String(error)); }
      },
      chunked: false,
    }),
    video: { codec: "hevc", width: started.w, height: started.h, frameRate: 25 },
    audio: { codec: "aac", numberOfChannels: audioInfo.channels, sampleRate: audioInfo.sampleRate },
    fastStart: "fragmented",
    minFragmentDuration: 1,
    // Each track starts at zero; the two first timestamps came from the same
    // media clock and differ by less than one AAC frame.
    firstTimestampBehavior: "offset",
  });

  // Seed the audio track before any video, otherwise mp4-muxer omits it from
  // the moov box because the first video fragment is finalized first.
  enqueue(preSamples, t0);
  const seed = preSamples.find(sample => sample.timestamp >= t0 - 0.02);
  if (seed) {
    muxer.addAudioChunkRaw(seed.data, "key", Math.round(seed.timestamp * 1e6), Math.round(seed.duration * 1e6), {
      decoderConfig: {
        codec: "mp4a.40.2",
        description: audioInfo.asc.buffer.slice(0), sampleRate: audioInfo.sampleRate, numberOfChannels: audioInfo.channels,
      },
    });
    pending.delete(Math.round((seed.timestamp - t0) * 1e6));
    stats.audioSamples++;
    console.log("seeded audio at", seed.timestamp.toFixed(3) + "s");
  }
  preSamples = [];
  startedEncoded = true;
  stats.state = "playing";

  while (!shuttingDown) {
    await Bun.sleep(200);
    const batch = await view.evaluate<any>(`window.__kanahEnc.drain()`);
    await handleBatch(batch, t0);
    if (Date.now() - lastPageCheck > 5000) {
      lastPageCheck = Date.now();
      const current = await view.evaluate<any>(`window.__kanahEnc.video()`);
      stats.pageTime = current.t;
      if (current.err) { fail("page video error " + current.err); break; }
      if (current.t < t0 - 2) { fail("page timeline regressed (reload?)"); break; }
      console.log(`t=${current.t.toFixed(1)}s frames=${stats.videoChunks} dropped=${stats.videoDropped} audio=${stats.audioSamples} pending=${pending.size}`);
    }
  }
} catch (error) {
  if (!shuttingDown) fail(error instanceof Error ? error.message : String(error));
}
