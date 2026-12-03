#!/usr/bin/env bun
// 把实验流导入 KanAh！Web 的直播页并验证能够起播。
// 先启动 web：cd web && bun start，再运行本脚本。
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const argv = Bun.argv.slice(2);
function arg(name: string, fallback: string) {
  const index = argv.indexOf("--" + name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}
const app = arg("app", "http://127.0.0.1:5217");
const hls = arg("hls", "http://127.0.0.1:5427/live/index.m3u8");
const shot = resolve(arg("shot", fileURLToPath(new URL("../.out/kanah.png", import.meta.url))));
const channelId = "iptv-hevc-test";
const channelTitle = "CCTV-13 HEVC";

const library = {
  playlists: [{
    name: "HEVC 测试",
    channels: [{
      id: channelId,
      title: channelTitle,
      subtitle: "HEVC 直播",
      group: "HEVC 测试",
      streams: [{ url: hls, hls: true }],
    }],
  }],
  sources: [],
  movies: [],
  tracks: [],
};

const view = new Bun.WebView({ backend: "webkit", width: 1280, height: 720, dataStore: "ephemeral" });
view.onNavigationFailed = error => console.error("navigation failed:", error.message);

await view.navigate(app + "/");
await view.evaluate(`(() => {
  localStorage.setItem("kanah-web:v1:library", ${JSON.stringify(JSON.stringify(library))});
  // readLocal() runs JSON.parse, so the channel id must be a JSON string.
  localStorage.setItem("kanah-web:v1:channel", ${JSON.stringify(JSON.stringify(channelId))});
  localStorage.setItem("kanah-web:v1:view", ${JSON.stringify(JSON.stringify("live"))});
  localStorage.removeItem("kanah-web:v1:progress");
  return localStorage.getItem("kanah-web:v1:channel");
})()`);
await view.reload();
console.log("KanAh！ loaded; waiting for playback…");

let playing = false;
for (let attempt = 0; attempt < 30; attempt++) {
  await Bun.sleep(1000);
  const state = await view.evaluate<any>(`(() => {
    const video = document.querySelector('video');
    const status = [...document.querySelectorAll('[role="status"],.tv-status')].map(node => node.textContent).join(" | ");
    return {
      time: video ? +video.currentTime.toFixed(2) : 0,
      ready: video ? video.readyState : 0,
      width: video ? video.videoWidth : 0,
      height: video ? video.videoHeight : 0,
      paused: video ? video.paused : true,
      error: video && video.error ? { code: video.error.code, message: video.error.message } : null,
      status,
      selected: document.querySelector('.tv-row[aria-current="true"]')?.textContent?.trim() || "",
    };
  })()`);
  console.log(JSON.stringify(state));
  if (state.selected === channelTitle && state.ready >= 2 && state.time > 1 && !state.error) {
    playing = true;
    break;
  }
}

await mkdir(dirname(shot), { recursive: true });
await Bun.write(shot, await view.screenshot({ encoding: "buffer" }));
view.close();
console.log(playing ? "OK: " + channelTitle + " is playing " + hls : "FAILED: channel did not play " + hls);
process.exit(playing ? 0 : 1);
