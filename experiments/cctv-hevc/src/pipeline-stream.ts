#!/usr/bin/env bun
// 同一链路的流式推送版：编码块通过 Bun.WebView 的 console 回调实时推给 Bun，
// 不再用 evaluate 轮询取数据。对比版见 pipeline.ts。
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
const port = Number(arg("port", "5435"));
const duration = Number(arg("duration", "0"));
const outDir = resolve(arg("out", fileURLToPath(new URL("../.out-stream/", import.meta.url))));
await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const stats = {
  state: "starting" as "starting" | "playing" | "stopped" | "failed",
  channel, hls: `http://127.0.0.1:${port}/live/index.m3u8`,
  startedAt: new Date().toISOString(),
  videoFrames: 0, videoChunks: 0, audioSamples: 0, audioPending: 0, pageTime: 0, error: "",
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
    if (path === "/") return new Response(`<!doctype html><video src="/live/index.m3u8" autoplay muted controls playsinline style="width:100vw;height:100vh;object-fit:contain"></video>`, { headers: { "Content-Type": "text/html" } });
    if (!path.startsWith("/live/")) return new Response("not found", { status: 404 });
    const name = path.slice(6);
    if (!name || name.includes("..") || name.includes("/")) return new Response("not found", { status: 404 });
    const file = Bun.file(outDir + "/" + name);
    if (!(await file.exists())) return new Response("not found", { status: 404 });
    return new Response(file, { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  },
});

let muxer: Muxer<StreamTarget> | undefined;
let videoDesc: Uint8Array | undefined;
let videoWidth = 1280;
let videoHeight = 720;
let t0 = 0;
let audioStart = 0;
let lastVideoUs = 0;
let lastVideoRelUs = 0;
let shuttingDown = false;
let started = false;
const pending = new Map<number, { t: number; data: Uint8Array; d: number }>();
let preSamples: AudioSample[] = [];
const queuedVideo: { type: "key" | "delta"; ts: number; d: number; data: Uint8Array }[] = [];
const messages: string[] = [];
let pumping = false;
const audioConfig = { channels: 2, sampleRate: 48000, asc: new Uint8Array([0x11, 0x90]) };

function fail(message: string) {
  if (shuttingDown) return;
  stats.state = "failed";
  stats.error = message;
  console.error("pipeline failed:", message);
  void shutdown(1);
}

function addVideo(type: "key" | "delta", ts: number, d: number, data: Uint8Array) {
  if (!muxer || !videoDesc) { queuedVideo.push({ type, ts, d, data }); return; }
  if (ts <= lastVideoUs) ts = lastVideoUs + 1000;
  lastVideoUs = ts;
  lastVideoRelUs = ts - Math.round(t0 * 1e6);
  muxer.addVideoChunkRaw(data, type, ts, d || 40000, {
    decoderConfig: {
      codec: "hvc1.1.6.L93.B0",
      description: videoDesc.buffer.slice(videoDesc.byteOffset, videoDesc.byteOffset + videoDesc.byteLength),
      codedWidth: videoWidth, codedHeight: videoHeight,
    },
  });
  stats.videoChunks++;
  stats.videoFrames++;
  void flushAudio(lastVideoRelUs + 1_500_000);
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
        description: audioConfig.asc.buffer.slice(0),
        sampleRate: audioConfig.sampleRate, numberOfChannels: audioConfig.channels,
      },
    });
    stats.audioSamples++;
  }
  stats.audioPending = pending.size;
}

function enqueueAudio(samples: AudioSample[]) {
  for (const sample of samples) {
    if (sample.timestamp < t0 - 0.05 || sample.data.length > 4000) continue;
    const key = Math.round((sample.timestamp - t0) * 1e6);
    if (key < 0 || pending.has(key)) continue;
    pending.set(key, { t: sample.timestamp, data: sample.data, d: sample.duration });
  }
  while (pending.size > 24_000) pending.delete(pending.keys().next().value!);
  stats.audioPending = pending.size;
}

async function handleMessage(text: string) {
  const parts = text.split("|");
  if (parts[0] === "KANAHH" && parts[2]) {
    videoDesc = Buffer.from(parts[2], "base64");
    console.log("HEVC encoder ready:", parts[1], "hvcC", videoDesc.length, "bytes");
    for (const chunk of queuedVideo.splice(0)) addVideo(chunk.type, chunk.ts, chunk.d, chunk.data);
    return;
  }
  if (parts[0] === "KANAHV" && parts[4]) {
    const type = parts[1] === "key" ? "key" : "delta";
    addVideo(type, Number(parts[2]), Number(parts[3]), Buffer.from(parts[4], "base64"));
    return;
  }
  if (parts[0] === "KANAHAA" && parts[2]) {
    const offset = Number(parts[1]);
    const data = Buffer.from(parts[2], "base64");
    if (readTrackId(data) !== 2) return;
    let samples: AudioSample[];
    try { samples = parseAudioFragment(data, 48000, offset); } catch { return; }
    if (!samples.length) return;
    if (!audioStart) audioStart = samples[0].timestamp;
    if (!t0) preSamples.push(...samples);
    else enqueueAudio(samples);
    return;
  }
  if (parts[0] === "KANAHE") fail(parts.slice(1).join("|"));
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (messages.length && !shuttingDown) {
      const message = messages.shift()!;
      await handleMessage(message);
    }
  } finally { pumping = false; }
}

const view = new Bun.WebView({
  backend: "webkit", width: 1920, height: 1080, dataStore: "ephemeral",
  console: (type, ...args) => {
    if (type !== "log" || typeof args[0] !== "string" || !args[0].startsWith("KANAH")) return;
    messages.push(args[0]);
    void pump();
  },
});
view.onNavigationFailed = error => fail("navigation failed: " + error.message);

async function pageState() {
  return view.evaluate<{ t: number; w: number; h: number; ready: number; paused: boolean; err?: { code: number; message: string }; frame: boolean } | null>(`(() => {
    const v = document.querySelector('video');
    if (!v) return null;
    let frame = false;
    try { const f = new VideoFrame(v); f.close(); frame = true; } catch {}
    return { t: +v.currentTime.toFixed(3), w: v.videoWidth, h: v.videoHeight, ready: v.readyState, paused: v.paused,
      err: v.error && { code: v.error.code, message: v.error.message }, frame };
  })()`);
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  stats.state = code === 0 ? "stopped" : "failed";
  console.log("stopping…");
  try {
    await Promise.race([view.evaluate(`window.__kanahEnc && window.__kanahEnc.stop()`), Bun.sleep(1500)]);
  } catch { /* ignore */ }
  // Let the console bridge deliver the last chunks.
  for (let i = 0; i < 20 && (messages.length || pumping); i++) await Bun.sleep(50);
  await flushAudio(lastVideoRelUs + 500_000);
  try { muxer?.finalize(); } catch (error) { console.error("muxer finalize:", String(error)); }
  await Bun.sleep(300);
  try { ffmpeg.stdin.end(); } catch { /* ignore */ }
  const timer = setTimeout(() => { try { ffmpeg.kill(); } catch { /* ignore */ } }, 8000);
  try { await ffmpeg.exited; } catch { /* ignore */ }
  clearTimeout(timer);
  try { server.stop(true); } catch { /* ignore */ }
  try { view.close(); } catch { /* ignore */ }
  console.log("stopped");
  process.exit(code);
}

process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));
if (duration > 0) setTimeout(() => void shutdown(0), duration * 1000);

try {
  await view.navigate("https://tv.cctv.com/live/" + channel + "/");
  console.log("opened", channel, "—", view.title);
  await Bun.sleep(7000);
  let state = await pageState();
  if (!state || state.t < 2 || state.err) {
    await view.click(960, 540).catch(() => {});
    await Bun.sleep(3000);
    state = await pageState();
  }
  if (!state || !state.frame || state.err) {
    fail("CCTV page did not reach a playable video frame" + (state?.err ? ": " + state.err.message : ""));
    throw new Error("page not ready");
  }
  console.log("page playing at", state.t.toFixed(2) + "s", state.w + "×" + state.h);

  // Capture raw MSE audio appends. Base64 conversion happens in the 30 ms
  // flusher, never inside appendBuffer.
  await view.evaluate(`(() => {
    function b64(bytes) {
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(s);
    }
    function trackId(bytes) {
      const limit = Math.min(bytes.length - 12, 8192);
      for (let i = 0; i < limit; i++) {
        if (bytes[i] === 0x74 && bytes[i + 1] === 0x66 && bytes[i + 2] === 0x68 && bytes[i + 3] === 0x64) {
          return (bytes[i + 8] << 24) | (bytes[i + 9] << 16) | (bytes[i + 10] << 8) | bytes[i + 11];
        }
      }
      return 0;
    }
    window.__kanahAudio = { q: [], on: true, errors: [] };
    const original = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function(data) {
      try {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (trackId(bytes) === 2) window.__kanahAudio.q.push({ u: bytes.slice(), off: this.timestampOffset });
      } catch (error) { window.__kanahAudio.errors.push(String(error)); }
      return original.call(this, data);
    };
    setInterval(() => {
      const item = window.__kanahAudio.q.shift();
      if (item) console.log('KANAHAA|' + item.off + '|' + b64(item.u));
    }, 30);
  })()`);
  console.log("audio capture installed (console push)");

  for (let attempt = 0; attempt < 300 && !audioStart; attempt++) await Bun.sleep(200);
  if (!audioStart) fail("no AAC fragments were exposed by the CCTV player");
  console.log("audio timeline starts at", audioStart.toFixed(3) + "s");

  let reached: any;
  for (let attempt = 0; attempt < 400; attempt++) {
    reached = await pageState();
    if (reached?.err) { fail("playback failed while waiting for audio sync: " + reached.err.message); break; }
    if (reached && reached.frame && reached.t >= audioStart - 0.02) break;
    await Bun.sleep(150);
  }
  if (!reached || reached.err || !reached.frame || reached.t < audioStart - 0.1) {
    fail("video did not reach the captured audio timeline");
    throw new Error("no sync");
  }

  t0 = Number(reached.t);
  videoWidth = Number(reached.w);
  videoHeight = Number(reached.h);
  muxer = new Muxer({
    target: new StreamTarget({
      onData(data, position) {
        try { ffmpeg.stdin.write(data); ffmpeg.stdin.flush(); }
        catch (error) { fail("ffmpeg input closed: " + String(error)); }
      },
      chunked: false,
    }),
    video: { codec: "hevc", width: videoWidth, height: videoHeight, frameRate: 25 },
    audio: { codec: "aac", numberOfChannels: audioConfig.channels, sampleRate: audioConfig.sampleRate },
    fastStart: "fragmented", minFragmentDuration: 1, firstTimestampBehavior: "offset",
  });
  // Seed audio before video so moov contains the audio track.
  const seed = preSamples.find(sample => sample.timestamp >= t0 - 0.02);
  const seedKey = seed ? Math.round((seed.timestamp - t0) * 1e6) : undefined;
  if (seed) {
    muxer.addAudioChunkRaw(seed.data, "key", Math.round(seed.timestamp * 1e6), Math.round(seed.duration * 1e6), {
      decoderConfig: { codec: "mp4a.40.2", description: audioConfig.asc.buffer.slice(0), sampleRate: audioConfig.sampleRate, numberOfChannels: audioConfig.channels },
    });
    stats.audioSamples++;
  }
  pending.clear();
  for (const sample of preSamples) {
    if (sample.timestamp < t0 - 0.05) continue;
    const key = Math.round((sample.timestamp - t0) * 1e6);
    if (key >= 0 && key !== seedKey) pending.set(key, { t: sample.timestamp, data: sample.data, d: sample.duration });
  }
  preSamples = [];
  console.log("seeded audio at", seed ? seed.timestamp.toFixed(3) + "s" : "none", "T0", t0.toFixed(3));

  const start = await view.evaluate<any>(`(() => {
    const video = document.querySelector('video');
    const state = { frames: 0, dropped: 0, errors: [] };
    function b64(bytes) {
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(s);
    }
    let headerSent = false;
    const encoder = new VideoEncoder({
      output(chunk, meta) {
        if (!headerSent && meta?.decoderConfig?.description) {
          headerSent = true;
          console.log('KANAHH|' + meta.decoderConfig.codec + '|' + b64(new Uint8Array(meta.decoderConfig.description)));
        }
        const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data);
        console.log('KANAHV|' + chunk.type + '|' + chunk.timestamp + '|' + chunk.duration + '|' + b64(data));
      },
      error(error) { console.log('KANAHE|' + String(error)); },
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
      } catch (error) { state.dropped++; if (state.errors.length < 3) state.errors.push(String(error)); }
      setTimeout(tick, 40);
    }
    tick();
    window.__kanahEnc = {
      stop() { running = false; try { encoder.close(); } catch {} },
      video() { const v = document.querySelector('video'); return { t: +v.currentTime.toFixed(2), err: v.error && v.error.code, w: v.videoWidth, h: v.videoHeight }; },
    };
    return { w: video.videoWidth, h: video.videoHeight, t: video.currentTime };
  })()`);
  started = true;
  stats.state = "playing";
  console.log("HEVC encoder started at", Number(start.t).toFixed(2) + "s", start.w + "×" + start.h);

  let lastCheck = 0;
  while (!shuttingDown) {
    await Bun.sleep(1000);
    if (Date.now() - lastCheck > 5000) {
      lastCheck = Date.now();
      const current = await view.evaluate<any>(`window.__kanahEnc.video()`);
      stats.pageTime = current.t;
      if (current.err) { fail("page video error " + current.err); break; }
      if (current.t < t0 - 2) { fail("page timeline regressed (reload?)"); break; }
      console.log(`t=${current.t.toFixed(1)}s chunks=${stats.videoChunks} audio=${stats.audioSamples} pending=${pending.size}`);
    }
  }
} catch (error) {
  if (!shuttingDown) fail(error instanceof Error ? error.message : String(error));
}
