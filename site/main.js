import { createTimeline } from "./assets/anime.esm.min.js";

const REPO = "evilmordy/animation-workbench";
const RELEASES_API = "https://api.github.com/repos/" + REPO + "/releases/latest";
const FALLBACK = {
  tag: "v1.2.0",
  version: "1.2.0",
  date: "",
  assets: {
    "win-setup": "https://github.com/evilmordy/animation-workbench/releases/download/v1.2.0/Htmlcise_1.2.0_x64-setup.exe",
    "win-msi": "https://github.com/evilmordy/animation-workbench/releases/download/v1.2.0/Htmlcise_1.2.0_x64_en-US.msi",
    "mac-arm": "https://github.com/evilmordy/animation-workbench/releases/download/v1.2.0/Htmlcise_1.2.0_aarch64.dmg",
    "mac-intel": "https://github.com/evilmordy/animation-workbench/releases/download/v1.2.0/Htmlcise_1.2.0_x64.dmg",
    "linux-deb": "https://github.com/evilmordy/animation-workbench/releases/download/v1.2.0/Htmlcise_1.2.0_amd64.deb",
    "linux-appimage": "https://github.com/evilmordy/animation-workbench/releases/download/v1.2.0/Htmlcise_1.2.0_amd64.AppImage",
    sums: "https://github.com/evilmordy/animation-workbench/releases/download/v1.2.0/SHA256SUMS.txt",
  },
};

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/* ---------------- nav ---------------- */
const nav = $("#nav");
const onScroll = () => nav.classList.toggle("is-scrolled", window.scrollY > 8);
window.addEventListener("scroll", onScroll, { passive: true });
onScroll();
const navToggle = $("#nav-toggle");
const navLinks = $("#nav-links");
navToggle.addEventListener("click", () => {
  const open = navLinks.classList.toggle("is-open");
  navToggle.setAttribute("aria-expanded", String(open));
});
navLinks.addEventListener("click", (e) => {
  if (e.target.closest("a")) { navLinks.classList.remove("is-open"); navToggle.setAttribute("aria-expanded", "false"); }
});
const sections = ["features", "download", "quickstart", "beginner"].map((id) => document.getElementById(id));
if ("IntersectionObserver" in window) {
  const spy = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      $$(".nav-links a").forEach((a) => a.classList.toggle("is-active", a.getAttribute("href") === "#" + en.target.id));
    }
  }, { rootMargin: "-40% 0px -55% 0px" });
  sections.forEach((s) => s && spy.observe(s));
  const reveal = new IntersectionObserver((entries) => {
    for (const en of entries) if (en.isIntersecting) { en.target.classList.add("is-in"); reveal.unobserve(en.target); }
  }, { rootMargin: "0px 0px -8% 0px" });
  $$(".reveal").forEach((el) => reveal.observe(el));
} else {
  $$(".reveal").forEach((el) => el.classList.add("is-in"));
}

/* ---------------- download: OS detect + latest release ---------------- */
function detectOS() {
  const ua = navigator.userAgent || "";
  const plat = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
  if (/Android/i.test(ua)) return "android";
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  if (/Win/i.test(plat) || /Windows/i.test(ua)) return "windows";
  if (/Mac/i.test(plat) || /Mac OS X/i.test(ua)) return "mac";
  if (/Linux|X11/i.test(plat) || /Linux/i.test(ua)) return "linux";
  return "other";
}
async function detectMacArch() {
  try {
    if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
      const v = await navigator.userAgentData.getHighEntropyValues(["architecture"]);
      if (v.architecture === "arm") return "arm";
      if (v.architecture === "x86") return "x86";
    }
  } catch { /* ignore */ }
  // Safari / Firefox 不暴露架构：用 WebGL 渲染器字符串判断 Apple GPU
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl");
    const ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
    const r = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "";
    if (/Apple/i.test(r)) return "arm";
    if (/Intel|AMD|Radeon|NVIDIA/i.test(r)) return "x86";
  } catch { /* ignore */ }
  return "arm";
}

let release = FALLBACK;
function applyRelease(rel) {
  release = rel;
  $$("[data-version-text]").forEach((el) => { el.textContent = rel.tag; });
  const dateEl = $("[data-release-date]");
  if (dateEl) dateEl.textContent = rel.date ? "（发布于 " + rel.date + "）" : "";
  $$("[data-asset]").forEach((a) => {
    const url = rel.assets[a.dataset.asset];
    if (url) a.href = url;
  });
  for (const [k, size] of Object.entries(rel.sizes || {})) {
    $$('[data-size="' + k + '"]').forEach((el) => { el.textContent = size; });
  }
  renderHeroDownload();
}
function fmtSize(n) { return (n / 1024 / 1024).toFixed(2) + " MB"; }
function classify(name) {
  if (/setup\.exe$/i.test(name)) return "win-setup";
  if (/\.msi$/i.test(name)) return "win-msi";
  if (/aarch64\.dmg$/i.test(name)) return "mac-arm";
  if (/x64\.dmg$/i.test(name)) return "mac-intel";
  if (/\.deb$/i.test(name)) return "linux-deb";
  if (/\.AppImage$/i.test(name)) return "linux-appimage";
  if (/^SHA256SUMS\.txt$/i.test(name)) return "sums";
  return null;
}
async function loadLatest() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(RELEASES_API, { signal: ctrl.signal, headers: { Accept: "application/vnd.github+json" } });
    clearTimeout(timer);
    if (!res.ok) return;
    const j = await res.json();
    if (!j || !j.tag_name || !Array.isArray(j.assets)) return;
    const assets = { ...FALLBACK.assets };
    const sizes = {};
    for (const a of j.assets) {
      const k = classify(a.name || "");
      if (!k) continue;
      assets[k] = a.browser_download_url;
      if (a.size) sizes[k] = fmtSize(a.size);
    }
    let date = "";
    if (j.published_at) {
      const d = new Date(j.published_at);
      date = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(d).replace(/\//g, "-");
    }
    applyRelease({ tag: j.tag_name, version: String(j.tag_name).replace(/^v/, ""), date, assets, sizes });
  } catch { /* 离线或触发 API 限额时保留内置的 v1.2.0 链接 */ }
}

let osInfo = { os: "other", arch: "" };
function renderHeroDownload() {
  const { os, arch } = osInfo;
  const tag = release.tag;
  const actions = $("#dl-hero-actions");
  const detected = $("#dl-detected");
  const sub = $("#dl-hero-sub");
  const mk = (label, key, primary) => '<a class="btn ' + (primary ? "btn-primary" : "btn-ghost") + ' btn-lg" href="' + release.assets[key] + '">' + label + " " + tag + "</a>";
  let html = "";
  let cardOs = "";
  let heroLabel = "下载 " + tag;
  if (os === "windows") { html = mk("下载 Windows 安装程序 (.exe)", "win-setup", true) + mk("MSI 安装包", "win-msi", false); cardOs = "windows"; heroLabel = "下载 Windows 版 " + tag; detected.textContent = "已识别：Windows"; sub.textContent = "推荐下载 NSIS 安装程序，也可选 MSI"; }
  else if (os === "mac") {
    if (arch === "x86") { html = mk("下载 macOS 版 (.dmg, Intel)", "mac-intel", true) + mk("Apple Silicon 版", "mac-arm", false); cardOs = "mac-intel"; heroLabel = "下载 macOS (Intel) " + tag; detected.textContent = "已识别：macOS · Intel"; }
    else { html = mk("下载 macOS 版 (.dmg, Apple Silicon)", "mac-arm", true) + mk("Intel 版", "mac-intel", false); cardOs = "mac-arm"; heroLabel = "下载 macOS (Apple Silicon) " + tag; detected.textContent = "已识别：macOS · Apple Silicon"; }
    sub.textContent = "首次打开若提示未签名，见下方放行说明";
  } else if (os === "linux") { html = mk("下载 Linux (.deb)", "linux-deb", true) + mk("AppImage（通用）", "linux-appimage", false); cardOs = "linux"; heroLabel = "下载 Linux (.deb) " + tag; detected.textContent = "已识别：Linux"; sub.textContent = "Debian / Ubuntu 选 .deb，其他发行版选 AppImage"; }
  else { html = '<a class="btn btn-primary btn-lg" href="#dl-grid">查看全部安装包 ' + tag + "</a>"; detected.textContent = os === "android" || os === "ios" ? "Htmlcise 是桌面软件，请在电脑上下载" : "请在下方选择你的系统"; sub.textContent = "支持 Windows、macOS 与 Linux"; }
  actions.innerHTML = html;
  $$("[data-download-label]").forEach((el) => { el.textContent = heroLabel; });
  const heroBtn = $("#hero-download");
  if (os === "windows") heroBtn.href = release.assets["win-setup"];
  else if (os === "mac") heroBtn.href = release.assets[arch === "x86" ? "mac-intel" : "mac-arm"];
  else if (os === "linux") heroBtn.href = release.assets["linux-deb"];
  else heroBtn.href = "#download";
  $$(".dl-card").forEach((c) => {
    const on = c.dataset.os === cardOs;
    c.classList.toggle("is-detected", on);
    const tagEl = $(".dl-tag", c);
    if (on) { if (!tagEl.dataset.orig) tagEl.dataset.orig = tagEl.textContent; tagEl.textContent = "适合你的系统"; }
    else if (tagEl.dataset.orig) tagEl.textContent = tagEl.dataset.orig;
  });
}
(async () => {
  osInfo.os = detectOS();
  if (osInfo.os === "mac") osInfo.arch = await detectMacArch();
  renderHeroDownload();
  loadLatest();
})();

/* ---------------- copy buttons ---------------- */
const toast = $("#toast");
let toastTimer = 0;
function showToast(msg) {
  toast.textContent = msg;
  toast.classList.add("is-show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("is-show"), 1800);
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fallthrough */ }
  const ta = document.createElement("textarea");
  ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
  document.body.appendChild(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch { ok = false; }
  ta.remove();
  return ok;
}
$$(".copy-btn").forEach((btn) => btn.addEventListener("click", async () => {
  const ok = await copyText(btn.dataset.copy || "");
  btn.textContent = ok ? "已复制" : "复制失败";
  btn.classList.toggle("is-done", ok);
  showToast(ok ? "已复制到剪贴板" : "复制失败，请手动选择复制");
  setTimeout(() => { btn.textContent = "复制"; btn.classList.remove("is-done"); }, 1600);
}));

/* ---------------- tabs helper ---------------- */
function setupTabs(tabSel, panelSel, key, onChange) {
  const tabs = $$(tabSel);
  const panels = $$(panelSel);
  const activate = (idx, focus = false) => {
    tabs.forEach((t, i) => { const on = i === idx; t.classList.toggle("is-active", on); t.setAttribute("aria-selected", String(on)); t.tabIndex = on ? 0 : -1; });
    panels.forEach((p) => { const on = Number(p.dataset[key]) === idx; p.hidden = !on; p.classList.toggle("is-active", on); });
    if (focus) tabs[idx].focus();
    onChange && onChange(idx);
  };
  tabs.forEach((t, i) => {
    t.addEventListener("click", () => activate(i));
    t.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        activate((i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length, true);
      }
    });
  });
  return { activate, count: tabs.length };
}

/* quickstart */
let qsIndex = 0;
const qs = setupTabs(".qs-tab", ".qs-panel", "step", (i) => {
  qsIndex = i;
  $("#qs-progress").textContent = (i + 1) + " / 5";
  $("#qs-prev").disabled = i === 0;
  $("#qs-next").disabled = i === 4;
});
$("#qs-prev").addEventListener("click", () => qs.activate(Math.max(0, qsIndex - 1)));
$("#qs-next").addEventListener("click", () => qs.activate(Math.min(4, qsIndex + 1)));
qs.activate(0);

/* beginner guide */
const guideKeys = ["html", "key", "tts", "search"];
const guideTabs = $$(".guide-tab");
const guidePanels = $$(".guide-panel");
function activateGuide(key) {
  guideTabs.forEach((t) => { const on = t.dataset.guide === key; t.classList.toggle("is-active", on); t.setAttribute("aria-selected", String(on)); });
  guidePanels.forEach((p) => { const on = p.dataset.guide === key; p.hidden = !on; p.classList.toggle("is-active", on); });
}
guideTabs.forEach((t) => t.addEventListener("click", () => activateGuide(t.dataset.guide)));
$$("[data-guide]").filter((el) => el.tagName === "A").forEach((a) => a.addEventListener("click", () => activateGuide(a.dataset.guide)));
activateGuide(guideKeys[0]);

/* ---------------- lightbox ---------------- */
const lightbox = $("#lightbox");
const lightboxImg = $("#lightbox-img");
let lastFocus = null;
function openLightbox(src, caption, alt) {
  lastFocus = document.activeElement;
  lightboxImg.src = src;
  lightboxImg.alt = alt || caption || "";
  $("#lightbox-caption").textContent = caption || "";
  lightbox.hidden = false;
  document.body.style.overflow = "hidden";
  $("#lightbox-close").focus();
}
function closeLightbox() {
  if (lightbox.hidden) return;
  lightbox.hidden = true;
  lightboxImg.removeAttribute("src");
  document.body.style.overflow = "";
  if (lastFocus && lastFocus.focus) lastFocus.focus();
}
$$("[data-lightbox]").forEach((btn) => btn.addEventListener("click", () => {
  const img = $("img", btn);
  openLightbox(btn.dataset.lightbox, btn.dataset.caption, img ? img.alt : "");
}));
$("#lightbox-close").addEventListener("click", closeLightbox);
lightbox.addEventListener("click", (e) => { if (e.target === lightbox || e.target.tagName === "FIGURE") closeLightbox(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeLightbox(); });

/* ---------------- hero stage: Fourier square-wave synthesis (anime.js 4 timeline) ---------------- */
(() => {
  const svg = $("#fourier-svg");
  if (!svg) return;
  const NS = "http://www.w3.org/2000/svg";
  const DURATION = 16000;
  const CX = 215, CY = 262;
  const WAVE_X = 440, WAVE_W = 480;
  const WINDOW = 5200; // ms of history shown in the wave
  const clock = { t: 0 };
  const state = { playing: true, userPaused: false };

  const grid = $("#fq-grid");
  for (let x = 0; x <= 960; x += 40) { const l = document.createElementNS(NS, "line"); l.setAttribute("x1", x); l.setAttribute("x2", x); l.setAttribute("y1", 0); l.setAttribute("y2", 540); grid.appendChild(l); }
  for (let y = 0; y <= 540; y += 40) { const l = document.createElementNS(NS, "line"); l.setAttribute("y1", y); l.setAttribute("y2", y); l.setAttribute("x1", 0); l.setAttribute("x2", 960); grid.appendChild(l); }

  // harmonics: k = 1, 3, 5, ...; each appears at a cue time
  const harmonics = [1, 3, 5, 7, 9, 11, 13].map((n, i) => ({ n, amp: 96 / n, appear: i === 0 ? 0 : 2600 + (i - 1) * 1500 }));
  const circlesG = $("#fq-circles"), radiiG = $("#fq-radii");
  const circles = [], radii = [];
  for (let i = 0; i < harmonics.length; i++) {
    const c = document.createElementNS(NS, "circle"); circlesG.appendChild(c); circles.push(c);
    const r = document.createElementNS(NS, "line"); radiiG.appendChild(r); radii.push(r);
  }
  const chips = $("#fq-harmonics");
  const chipEls = harmonics.map((h, i) => {
    const g = document.createElementNS(NS, "g");
    const rect = document.createElementNS(NS, "rect");
    const x = 32 + i * 62;
    rect.setAttribute("x", x); rect.setAttribute("y", 470); rect.setAttribute("width", 54); rect.setAttribute("height", 26); rect.setAttribute("rx", 7);
    const t = document.createElementNS(NS, "text");
    t.setAttribute("x", x + 27); t.setAttribute("y", 488); t.setAttribute("text-anchor", "middle");
    t.textContent = "n=" + h.n;
    g.appendChild(rect); g.appendChild(t); chips.appendChild(g);
    return { rect, t };
  });

  const captions = [
    { at: 0, text: "任何一个周期信号，都能拆成一圈圈转动的圆。" },
    { at: 2600, text: "加上 3 次谐波：转速 3 倍，半径只有 1/3。" },
    { at: 5600, text: "谐波越多，波形越接近方波。" },
    { at: 9000, text: "继续叠加 7、9 次谐波，边角越来越陡。" },
    { at: 12000, text: "方波 = (4/π) · Σ sin((2k−1)ωt) / (2k−1)" },
    { at: 14400, text: "这就是傅里叶级数：把复杂波形拆成简单的圆。" },
  ];
  const captionEl = $("#stage-caption");
  const sceneEls = $$(".stage-scenes span");
  const wave = $("#fq-wave"), target = $("#fq-target"), link = $("#fq-link"), tip = $("#fq-tip");
  const omega = (Math.PI * 2) / 2600; // one base turn per 2.6 s

  const easeOut = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);
  function activeHarmonics(t) {
    return harmonics.map((h) => ({ ...h, w: h.appear === 0 ? 1 : easeOut((t - h.appear) / 700) })).filter((h) => h.w > 0.001);
  }
  function tipAt(t, hs) {
    let x = CX, y = CY;
    const pts = [[x, y]];
    for (const h of hs) {
      const a = h.n * omega * t - Math.PI / 2;
      x += h.amp * h.w * Math.cos(a);
      y += h.amp * h.w * Math.sin(a);
      pts.push([x, y]);
    }
    return { x, y, pts };
  }
  function render() {
    const t = clock.t;
    const hs = activeHarmonics(t);
    const { x, y, pts } = tipAt(t, hs);
    circles.forEach((c, i) => {
      const h = hs[i];
      if (!h) { c.setAttribute("r", 0); radii[i].setAttribute("x1", 0); radii[i].setAttribute("x2", 0); return; }
      c.setAttribute("cx", pts[i][0]); c.setAttribute("cy", pts[i][1]); c.setAttribute("r", Math.max(0.5, h.amp * h.w));
      c.setAttribute("opacity", String(0.35 + 0.5 * h.w));
      radii[i].setAttribute("x1", pts[i][0]); radii[i].setAttribute("y1", pts[i][1]);
      radii[i].setAttribute("x2", pts[i + 1][0]); radii[i].setAttribute("y2", pts[i + 1][1]);
    });
    tip.setAttribute("cx", x); tip.setAttribute("cy", y);
    link.setAttribute("d", "M " + x + " " + y + " L " + WAVE_X + " " + y);
    // waveform history
    let d = "";
    const steps = 240;
    for (let i = 0; i <= steps; i++) {
      const tt = t - (i / steps) * WINDOW;
      if (tt < 0) break;
      const p = tipAt(tt, activeHarmonics(tt));
      const px = WAVE_X + (i / steps) * WAVE_W;
      d += (i === 0 ? "M " : " L ") + px.toFixed(1) + " " + p.y.toFixed(1);
    }
    wave.setAttribute("d", d);
    // target square wave (faint reference)
    let td = "";
    for (let i = 0; i <= steps; i++) {
      const tt = t - (i / steps) * WINDOW;
      if (tt < 0) break;
      const s = Math.sin(omega * tt) >= 0 ? -1 : 1;
      const px = WAVE_X + (i / steps) * WAVE_W;
      td += (i === 0 ? "M " : " L ") + px.toFixed(1) + " " + (CY + s * 96 * Math.PI / 4).toFixed(1);
    }
    target.setAttribute("d", td);
    target.setAttribute("opacity", t > 5600 ? "1" : "0");
    chipEls.forEach((c, i) => {
      const on = hs.some((h) => h.n === harmonics[i].n);
      c.rect.setAttribute("fill", on ? "rgba(56,189,248,0.18)" : "rgba(148,163,184,0.06)");
      c.rect.setAttribute("stroke", on ? "rgba(125,211,252,0.7)" : "rgba(148,163,184,0.18)");
      c.t.setAttribute("fill", on ? "#e0f2fe" : "#64748b");
    });
    let cap = captions[0];
    for (const c of captions) if (t >= c.at) cap = c;
    if (captionEl.textContent !== cap.text) captionEl.textContent = cap.text;
    const scene = t < 2600 ? 0 : t < 9000 ? 1 : t < 14400 ? 2 : 3;
    sceneEls.forEach((s, i) => s.classList.toggle("is-active", i === scene));
    const sec = t / 1000;
    $("#stage-time").textContent = Math.floor(sec / 60) + ":" + (sec % 60).toFixed(1).padStart(4, "0");
    $("#stage-seek").value = String(Math.round(t));
  }

  const tl = createTimeline({
    autoplay: false,
    loop: true,
    defaults: { ease: "linear" },
    onUpdate: render,
  });
  tl.add(clock, { t: DURATION, duration: DURATION, ease: "linear" });

  const playBtn = $("#stage-play");
  const seek = $("#stage-seek");
  function setPlaying(p) {
    state.playing = p;
    playBtn.classList.toggle("is-paused", !p);
    playBtn.setAttribute("aria-label", p ? "暂停" : "播放");
    if (p) tl.play(); else tl.pause();
  }
  playBtn.addEventListener("click", () => { state.userPaused = state.playing; setPlaying(!state.playing); });
  $("#stage-replay").addEventListener("click", () => { tl.seek(0); render(); state.userPaused = false; setPlaying(true); });
  seek.addEventListener("input", () => { tl.seek(Number(seek.value)); render(); });
  render();

  const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce) { tl.seek(11000); render(); setPlaying(false); state.userPaused = true; return; }
  // play only while visible
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (en.isIntersecting) { if (!state.userPaused) setPlaying(true); }
        else if (state.playing) { tl.pause(); }
      }
    }, { threshold: 0.15 });
    io.observe($("#stage-window"));
  }
  setPlaying(true);
})();
