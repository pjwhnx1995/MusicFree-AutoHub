"use strict";

/**
 * MusicFree 多源聚合插件。播放与歌词共享经过核对的曲目标识。
 * 远程 routes 配置只描述请求，插件订阅由 MusicFree 管理。
 */

const axios = require("axios");

const PLUGIN_PLATFORM = "聚合兜底路由";
const PLUGIN_VERSION = "2.2.0";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// 控制在 MusicFree 单次 getMediaSource 10s 超时预算内
const TOTAL_RESOLVE_BUDGET_MS = 8500;
const SEARCH_SOURCE_TIMEOUT_MS = 3200;
const ROUTE_REQUEST_TIMEOUT_MS = 3200;
const PROBE_TIMEOUT_MS = 2200;
const REMOTE_ROUTES_TTL_MS = 10 * 60 * 1000;
const CIRCUIT_FAIL_THRESHOLD = 2;
const CIRCUIT_COOLDOWN_MS = 5 * 60 * 1000;
const MIN_AUDIO_BYTES = 16 * 1024;

// 音质档位映射表
const QUALITY_MAPS = {
  low: { level: "standard", br: "128", kwBr: "128kmp3", vkeysQQ: 4, vkeysWY: 1, one: "128k" },
  standard: { level: "standard", br: "128", kwBr: "128kmp3", vkeysQQ: 6, vkeysWY: 2, one: "128k" },
  high: { level: "exhigh", br: "320", kwBr: "320kmp3", vkeysQQ: 8, vkeysWY: 4, one: "320k" },
  super: { level: "lossless", br: "999", kwBr: "2000kflac", vkeysQQ: 10, vkeysWY: 5, one: "flac" },
};

// 噪声标签（用于搜索排序降权，防止翻唱/伴奏/Live 占掉自动换源前 2 个槽位）
const PENALTY_KEYWORDS = [
  "伴奏",
  "纯音乐",
  "live",
  "现场",
  "dj",
  "remix",
  "翻唱",
  "cover",
  "铃声",
  "片段",
  "试听",
  "钢琴版",
  "吉他版",
  "教学",
  "鬼畜",
  "变速",
  "0.8x",
  "1.2x",
];

// 内置上游解析路由表（与远程 JSON 路由结构完全一致，方便统一调度与热更）
const BUILTIN_ROUTES = [
  {
    id: "builtin-yuanli-qq",
    name: "元力QQ解析",
    tier: 1,
    platforms: ["qq"],
    method: "GET",
    urlTemplate: "http://175.27.166.236/kgqq1/qq.php?id={qqMid}&type=json&level={qualityLevel}",
    urlPaths: ["data.url", "url"],
    headers: { "User-Agent": DEFAULT_UA },
    // 元力后台带实时换源，实测响应约 3~5.5s；因同梯队并发竞速，放宽超时不拖慢快源
    timeoutMs: 6000,
    maxAge: 300,
  },
  {
    id: "builtin-vkeys-qq",
    name: "vkeys-QQ",
    tier: 1,
    platforms: ["qq"],
    method: "GET",
    urlTemplate: "https://api.vkeys.cn/v2/music/tencent?mid={qqMid}&quality={vkeysQQ}",
    urlPaths: ["data.url", "url"],
    headers: { "User-Agent": DEFAULT_UA },
    timeoutMs: 3500,
    maxAge: 300,
  },
  {
    id: "builtin-yuanli-wy",
    name: "元力网易解析",
    tier: 1,
    platforms: ["wy"],
    method: "GET",
    urlTemplate: "http://175.27.166.236/wy1/wy.php?id={wyId}&level={qualityLevel}",
    urlPaths: ["data.url", "url"],
    headers: { "User-Agent": DEFAULT_UA },
    timeoutMs: 6000,
    maxAge: 300,
  },
  {
    id: "builtin-vkeys-wy",
    name: "vkeys-网易",
    tier: 1,
    platforms: ["wy"],
    method: "GET",
    urlTemplate: "https://api.vkeys.cn/v2/music/netease?id={wyId}&quality={vkeysWY}",
    urlPaths: ["data.url", "url"],
    headers: { "User-Agent": DEFAULT_UA },
    timeoutMs: 3000,
    maxAge: 300,
  },
  {
    id: "builtin-kuwo-mobi",
    name: "酷我官方移动直连",
    tier: 1,
    platforms: ["kw"],
    method: "GET",
    urlTemplate:
      "http://mobi.kuwo.cn/mobi.s?f=web&source=kwplayer_ar_5.1.0.0_B_jiakong_vh.apk&type=convert_url_with_sign&rid={kwRid}&br={kwBr}",
    urlPaths: ["data.url", "url"],
    headers: { "User-Agent": "okhttp/3.10.0" },
    timeoutMs: 3000,
    maxAge: 300,
  },
  {
    id: "builtin-haitang-kw",
    name: "海棠酷我解析",
    tier: 1,
    platforms: ["kw"],
    method: "GET",
    urlTemplate: "https://music.haitangw.cc/music1/kw.php?id={kwRid}&level={qualityLevel}",
    urlPaths: ["data.url", "url"],
    headers: { "User-Agent": DEFAULT_UA },
    timeoutMs: 3200,
    maxAge: 300,
  },
  {
    id: "builtin-wy-outer",
    name: "网易官方免费外链",
    tier: 1,
    platforms: ["wy"],
    directUrlTemplate: "https://music.163.com/song/media/outer/url?id={wyId}.mp3",
    audioHeaders: {
      "User-Agent": DEFAULT_UA,
      Referer: "https://music.163.com/",
    },
    timeoutMs: 2500,
    maxAge: 300,
  },
];

const state = {
  circuitMap: new Map(),
  matches: new Map(),
  recordingIds: new Map(),
  remoteRoutesCache: { url: "", routes: [], disableBuiltin: false, retryAt: 0 },
  biliAnonCookie: { value: "", fetchedAt: 0 },
};

// ============== 基础工具 ==============

function getUserVars() {
  try {
    if (typeof env !== "undefined" && env) {
      if (typeof env.getUserVariables === "function") {
        return env.getUserVariables() || {};
      }
      if (env.userVariables && typeof env.userVariables === "object") {
        return env.userVariables;
      }
    }
  } catch (_) {}
  return {};
}

function parseBoolVar(val, defaultVal) {
  if (val === undefined || val === null || val === "") return defaultVal;
  const s = String(val).trim().toLowerCase();
  if (s === "false" || s === "0" || s === "no" || s === "off") return false;
  if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
  return defaultVal;
}

function stripHtml(text) {
  return String(text || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .trim();
}

function normalizeText(text) {
  return stripHtml(text)
    .toLowerCase()
    .replace(/[\s\-_·.,，。!！?？'"`~:;：；/\\|]+/g, "");
}

function normalizeTitleCore(text) {
  return stripHtml(text)
    .toLowerCase()
    .replace(
      /[\(\（\[\【][^)\）\]\】]*(?:live|伴奏|纯音乐|翻唱|cover|dj|remix|铃声|版)[^)\）\]\】]*[\)\）\]\】]/gi,
      ""
    )
    .replace(/[\s\-_·.,，。!！?？'"`~:;：；/\\|]+/g, "");
}

function normalizeArtistKey(artist) {
  return stripHtml(artist)
    .toLowerCase()
    .split(/[\/、,&，]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort()
    .join(",");
}

function getByPath(obj, dotPath) {
  if (!obj || typeof obj !== "object" || !dotPath) return undefined;
  const parts = String(dotPath).split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[part];
  }
  return cur;
}

function isValidHttpUrl(u) {
  return typeof u === "string" && /^https?:\/\/[^\s"'<>]+$/i.test(u.trim());
}

function parseTemplate(tpl, vars, encodeValues) {
  if (typeof tpl !== "string") return "";
  return tpl.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => {
    const raw = vars[key];
    if (raw === undefined || raw === null) return "";
    const str = String(raw);
    return encodeValues ? encodeURIComponent(str) : str;
  });
}

function remainingBudget(deadline, capMs) {
  const left = Math.max(0, deadline - Date.now());
  return capMs ? Math.min(left, capMs) : left;
}

function requestTimeout(deadline, capMs) {
  const ms = deadline ? remainingBudget(deadline, capMs) : capMs;
  if (ms <= 0) throw new Error("Deadline exceeded");
  return ms;
}

// 部分桌面沙盒只提供请求超时。可用时额外限制整个异步操作的等待时间。
async function beforeDeadline(promise, deadline) {
  if (typeof setTimeout !== "function" || typeof clearTimeout !== "function") return promise;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), remainingBudget(deadline));
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function rememberBounded(map, key, value) {
  map.delete(key);
  if (map.size >= 160) map.delete(map.keys().next().value);
  map.set(key, value);
}

// ============== 熔断器 ==============

function isCircuitOpen(routeId) {
  const entry = state.circuitMap.get(routeId);
  if (!entry) return false;
  if (entry.openUntil > Date.now()) return true;
  if (entry.openUntil) state.circuitMap.delete(routeId);
  return false;
}

function recordRouteSuccess(routeId) {
  state.circuitMap.delete(routeId);
}

function recordRouteFailure(routeId) {
  const prev = state.circuitMap.get(routeId) || { failures: 0, openUntil: 0 };
  const failures = prev.failures + 1;
  const openUntil = failures >= CIRCUIT_FAIL_THRESHOLD ? Date.now() + CIRCUIT_COOLDOWN_MS : 0;
  rememberBounded(state.circuitMap, routeId, { failures, openUntil });
}

// ============== 并发竞速工具 ==============

// 胜出后停止派发排队任务，支持取消请求的宿主还会中止在途请求。
function raceFirstValid(taskFns) {
  if (!taskFns.length) return Promise.resolve(null);
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const group = { done: false, signal: controller ? controller.signal : undefined };
  let next = 0;
  let remaining = taskFns.length;
  return new Promise((resolve) => {
    async function worker() {
      while (!group.done && next < taskFns.length) {
        const fn = taskFns[next++];
        let result = null;
        try {
          result = await fn(group);
        } catch (_) {
          // 单条线路异常时继续消费队列。
        }
        if (group.done) break;
        remaining -= 1;
        if (result || remaining === 0) {
          group.done = true;
          resolve(result || null);
          if (controller) controller.abort();
        }
      }
    }
    const limit = Math.min(3, taskFns.length);
    for (let i = 0; i < limit; i++) worker();
  });
}

// ============== 音频流真·可播探活 ==============

function parseTotalLengthFromHeaders(headers) {
  if (!headers || typeof headers !== "object") return null;
  const lower = {};
  for (const k of Object.keys(headers)) {
    lower[k.toLowerCase()] = headers[k];
  }
  const cr = lower["content-range"];
  if (typeof cr === "string") {
    const m = cr.match(/\/(\d+)\s*$/);
    if (m) return Number(m[1]);
  }
  const cl = lower["content-length"];
  if (cl !== undefined && cl !== null && cl !== "") {
    const n = Number(cl);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function isBadContentType(ct) {
  if (!ct) return false;
  const s = String(ct).toLowerCase();
  return (
    s.includes("text/html") ||
    s.includes("application/json") ||
    s.includes("text/plain") ||
    s.includes("application/xml") ||
    s.includes("text/xml")
  );
}

/**
 * 轻量音频流探活：使用 Range: bytes=0-1023 校验可访问性、Content-Type 与文件大小，
 * 过滤 403/404、HTML 报错页、JSON 限流响应和极短试听/空流。
 */
async function verifyAudioStream(url, headers, timeoutMs, signal) {
  if (!isValidHttpUrl(url)) return false;
  const cleanUrl = url.split("#")[0].split("?")[0].toLowerCase();
  const isPlaylist = cleanUrl.endsWith(".m3u8") || cleanUrl.endsWith(".mpd");

  const reqHeaders = Object.assign(
    { "User-Agent": DEFAULT_UA },
    headers || {},
    isPlaylist ? {} : { Range: "bytes=0-1023" }
  );

  try {
    const probeTimeout = Math.min(timeoutMs || PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS);
    const deadline = Date.now() + probeTimeout;
    let res = await axios.get(url, {
      headers: reqHeaders,
      signal,
      timeout: probeTimeout,
      responseType: "arraybuffer",
      maxRedirects: 5,
      validateStatus: () => true,
    });
    // 少数 CDN 拒绝 Range 请求返回 405/416/501 时，自动回退一次 HEAD 校验避免误杀
    let usedHead = false;
    if (!isPlaylist && (res.status === 405 || res.status === 416 || res.status === 501)) {
      usedHead = true;
      const headHeaders = Object.assign({ "User-Agent": DEFAULT_UA }, headers || {});
      res = await axios({
        method: "HEAD",
        url,
        headers: headHeaders,
        signal,
        timeout: requestTimeout(deadline, probeTimeout),
        maxRedirects: 5,
        validateStatus: () => true,
      });
    }
    if (Date.now() >= deadline || (res.status !== 200 && res.status !== 206)) {
      return false;
    }
    const respHeaders = res.headers || {};
    const ct = respHeaders["content-type"] || respHeaders["Content-Type"] || "";
    if (isBadContentType(ct)) {
      return false;
    }
    if (isPlaylist) {
      return Boolean(
        res.data &&
        (res.data.byteLength || String(res.data).trim().length) &&
        (typeof res.data.byteLength !== "number" || res.data.byteLength > 0)
      );
    }
    const totalLen = parseTotalLengthFromHeaders(respHeaders);
    if (totalLen !== null && totalLen < MIN_AUDIO_BYTES) {
      return false;
    }
    if (usedHead) {
      return true;
    }
    const body = res.data;
    if (!body) return false;
    if (typeof body === "string") {
      const trimmed = body.trim().slice(0, 32).toLowerCase();
      if (!trimmed) return false;
      if (trimmed.startsWith("<!doctype") || trimmed.startsWith("<html") || trimmed.startsWith("{")) {
        return false;
      }
    } else if (body && typeof body.byteLength === "number") {
      if (body.byteLength === 0) return false;
      try {
        const view = new Uint8Array(
          body.buffer || body,
          body.byteOffset || 0,
          Math.min(16, body.byteLength)
        );
        let prefix = "";
        for (let i = 0; i < view.length; i++) prefix += String.fromCharCode(view[i]);
        const lp = prefix.trim().toLowerCase();
        if (lp.startsWith("<!doc") || lp.startsWith("<html") || lp.startsWith("{")) {
          return false;
        }
      } catch (_) {}
    }
    return true;
  } catch (_) {
    return false;
  }
}

// ============== 官方公开接口搜索层 ==============

async function searchQQ(keyword, page, pageSize, deadline) {
  const limit = pageSize || 15;
  // 通道 1：musicu.fcg（QQ 桌面端统一接口）
  try {
    const res = await axios.post(
      "https://u.y.qq.com/cgi-bin/musicu.fcg",
      {
        req_0: {
          module: "music.search.SearchCgiService",
          method: "DoSearchForQQMusicDesktop",
          param: {
            query: keyword,
            page_num: page,
            num_per_page: limit,
            search_type: 0,
          },
        },
      },
      {
        headers: {
          "Content-Type": "application/json",
          Referer: "https://y.qq.com/",
          "User-Agent": DEFAULT_UA,
        },
        timeout: requestTimeout(deadline, SEARCH_SOURCE_TIMEOUT_MS),
      }
    );
    const list = getByPath(res.data, "req_0.data.body.song.list");
    if (Array.isArray(list) && list.length > 0) {
      return list
        .filter((item) => item && (item.mid || item.songmid))
        .map((item) => {
          const mid = String(item.mid || item.songmid);
          const albumMid = getByPath(item, "album.mid") || item.albummid || "";
          const singers = Array.isArray(item.singer)
            ? item.singer
                .map((s) => s && s.name)
                .filter(Boolean)
                .join("/")
            : "";
          return {
            source: "qq",
            qqMid: mid,
            qqId: item.id ? String(item.id) : undefined,
            title: stripHtml(item.name || item.title || ""),
            artist: stripHtml(singers),
            album: stripHtml(getByPath(item, "album.name") || ""),
            artwork: albumMid
              ? "https://y.gtimg.cn/music/photo_new/T002R300x300M000" + albumMid + ".jpg"
              : "",
            duration: Number(item.interval) || 0,
          };
        });
    }
  } catch (_) {}

  // 通道 2：client_search_cp 备用
  try {
    const res = await axios.get("https://c.y.qq.com/soso/fcgi-bin/client_search_cp", {
      params: { p: page, n: limit, w: keyword, format: "json" },
      headers: { Referer: "https://y.qq.com/", "User-Agent": DEFAULT_UA },
      timeout: requestTimeout(deadline, SEARCH_SOURCE_TIMEOUT_MS),
    });
    const list = getByPath(res.data, "data.song.list");
    if (Array.isArray(list)) {
      return list
        .filter((item) => item && item.songmid)
        .map((item) => {
          const singers = Array.isArray(item.singer)
            ? item.singer
                .map((s) => s && s.name)
                .filter(Boolean)
                .join("/")
            : "";
          return {
            source: "qq",
            qqMid: String(item.songmid),
            qqId: item.songid ? String(item.songid) : undefined,
            title: stripHtml(item.songname || ""),
            artist: stripHtml(singers),
            album: stripHtml(item.albumname || ""),
            artwork: item.albummid
              ? "https://y.gtimg.cn/music/photo_new/T002R300x300M000" + item.albummid + ".jpg"
              : "",
            duration: Number(item.interval) || 0,
          };
        });
    }
  } catch (_) {}

  return [];
}

async function searchKuwo(keyword, page, pageSize, deadline) {
  const limit = pageSize || 15;
  try {
    const res = await axios.get("http://search.kuwo.cn/r.s", {
      params: {
        all: keyword,
        ft: "music",
        rformat: "json",
        encoding: "utf8",
        rn: limit,
        pn: Math.max(0, page - 1),
        vipver: "MUSIC_9.1.1.2_BCS2",
      },
      headers: { "User-Agent": DEFAULT_UA },
      timeout: requestTimeout(deadline, SEARCH_SOURCE_TIMEOUT_MS),
    });
    let data = res.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch (_) {
        data = JSON.parse(data.replace(/'/g, '"'));
      }
    }
    const list = data && Array.isArray(data.abslist) ? data.abslist : [];
    return list
      .filter((item) => item && item.MUSICRID)
      .map((item) => {
        const rid = String(item.MUSICRID).replace(/^MUSIC_/i, "");
        const pic = item.hts_MVPIC || item.web_albumpic_short || "";
        const artwork = pic
          ? pic.startsWith("http")
            ? pic
            : "https://img4.kuwo.cn/star/albumcover/" + pic.replace(/^\/+/, "")
          : "";
        return {
          source: "kw",
          kwRid: rid,
          title: stripHtml(item.SONGNAME || item.NAME || ""),
          artist: stripHtml(String(item.ARTIST || "").replace(/&/g, "/")),
          album: stripHtml(item.ALBUM || ""),
          artwork,
          duration: Number(item.DURATION) || 0,
        };
      });
  } catch (_) {
    return [];
  }
}

async function searchNetease(keyword, page, pageSize, deadline) {
  const limit = pageSize || 15;
  try {
    const res = await axios.post(
      "https://music.163.com/api/cloudsearch/pc",
      "s=" +
        encodeURIComponent(keyword) +
        "&type=1&limit=" +
        limit +
        "&offset=" +
        Math.max(0, page - 1) * limit,
      {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Referer: "https://music.163.com/",
          "User-Agent": DEFAULT_UA,
        },
        timeout: requestTimeout(deadline, SEARCH_SOURCE_TIMEOUT_MS),
      }
    );
    const list = getByPath(res.data, "result.songs");
    if (!Array.isArray(list)) return [];
    return list
      .filter((item) => item && item.id)
      .map((item) => {
        const artists = Array.isArray(item.ar)
          ? item.ar
              .map((a) => a && a.name)
              .filter(Boolean)
              .join("/")
          : "";
        return {
          source: "wy",
          wyId: String(item.id),
          title: stripHtml(item.name || ""),
          artist: stripHtml(artists),
          album: stripHtml(getByPath(item, "al.name") || ""),
          artwork: getByPath(item, "al.picUrl") || "",
          duration: Math.round((Number(item.dt) || 0) / 1000),
        };
      });
  } catch (_) {
    return [];
  }
}

// ============== B 站官方音频保底模块 ==============

function parseBiliDuration(dur) {
  if (typeof dur === "number") return dur;
  const parts = String(dur || "")
    .split(":")
    .map((n) => Number(n));
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return Number(dur) || 0;
}

async function getBiliCookie(timeoutMs) {
  const vars = getUserVars();
  const userCookie = typeof vars.biliCookie === "string" ? vars.biliCookie.trim() : "";
  if (userCookie) return userCookie;

  if (state.biliAnonCookie.value && Date.now() - state.biliAnonCookie.fetchedAt < 30 * 60 * 1000) {
    return state.biliAnonCookie.value;
  }

  try {
    const res = await axios.get("https://api.bilibili.com/x/frontend/finger/spi", {
      headers: { "User-Agent": DEFAULT_UA },
      timeout: Math.min(2000, timeoutMs || 2000),
    });
    const d = res.data && res.data.data;
    if (d && d.b_3) {
      const ck = "buvid3=" + d.b_3 + (d.b_4 ? "; buvid4=" + d.b_4 : "");
      state.biliAnonCookie = { value: ck, fetchedAt: Date.now() };
      return ck;
    }
  } catch (_) {}

  return "buvid3=00000000-0000-0000-0000-00000000000000000infoc";
}

async function searchBilibiliVideos(keyword, page, pageSize, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || SEARCH_SOURCE_TIMEOUT_MS);
  const cookie = await getBiliCookie(timeoutMs);
  try {
    const res = await axios.get("https://api.bilibili.com/x/web-interface/search/type", {
      params: {
        search_type: "video",
        keyword,
        page: page || 1,
        page_size: pageSize || 10,
        platform: "pc",
      },
      headers: {
        "User-Agent": DEFAULT_UA,
        Origin: "https://search.bilibili.com",
        Referer: "https://search.bilibili.com/",
        Cookie: cookie,
      },
      timeout: requestTimeout(deadline, SEARCH_SOURCE_TIMEOUT_MS),
    });
    const list = getByPath(res.data, "data.result");
    if (!Array.isArray(list)) return [];
    return list
      .filter((item) => item && (item.bvid || item.aid))
      .map((item) => {
        let pic = item.pic || "";
        if (pic.startsWith("//")) pic = "https:" + pic;
        return {
          bvid: item.bvid ? String(item.bvid) : undefined,
          aid: item.aid ? String(item.aid) : undefined,
          title: stripHtml(item.title || ""),
          author: stripHtml(item.author || ""),
          artwork: pic,
          duration: parseBiliDuration(item.duration),
        };
      });
  } catch (_) {
    return [];
  }
}

function seconds(item) {
  const n = Number(item.duration);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.round(n)) : 0;
}

function comparableDuration(a, b) {
  return a > 0 && b > 0 && Math.abs(a - b) <= Math.max(6, Math.min(a, b) * 0.05);
}

// 搜索、歌词和播放使用同一套消歧规则。先比较有时长的版本，再处理缺失值。
function selectRecording(target, candidates) {
  const title = normalizeText(target.title);
  const artist = normalizeArtistKey(target.artist);
  if (!title || !artist) return null;
  const duration = seconds(target);
  const album = normalizeText(target.album);
  let pool = candidates.filter(x =>
    normalizeText(x.title) === title && normalizeArtistKey(x.artist) === artist &&
    (!duration || !seconds(x) || comparableDuration(duration, seconds(x)))
  );
  if (duration && pool.some(seconds)) pool = pool.filter(seconds);
  const sameAlbum = x => album && normalizeText(x.album) === album;
  if (pool.some(sameAlbum)) pool = pool.filter(sameAlbum);
  if (duration && pool.some(seconds)) {
    const distance = x => Math.abs(seconds(x) - duration);
    const nearest = Math.min(...pool.map(distance));
    pool = pool.filter(x => distance(x) === nearest);
  } else if (album) {
    pool = pool.filter(x => !normalizeText(x.album) || sameAlbum(x));
  }
  return pool.length === 1 ? pool[0] : null;
}

// 不把艺术家、音质说明或相邻汉字中的一个字误当作歌名。
function hasShortTitle(videoTitle, title, artist) {
  const raw = stripHtml(videoTitle).toLowerCase();
  const fields = raw.split(/[《》〈〉「」【】\[\]()（）"'“”|｜:：,，、]+/);
  return fields.some(field => {
    const text = normalizeText(field);
    if (text === title && text !== artist) return true;
    const bare = text.replace(/^(?:官方|原版|无损|高清|高音质|音频|音质|hires|flac|mv|4k)+/, "")
      .replace(/(?:官方|原版|无损|高清|高音质|音频|音质|hires|flac|mv|4k)+$/, "");
    return [text, bare].some(value => value === title + artist ||
      value === artist + title || (value === title && value !== artist));
  });
}

function pickBestBiliVideo(videos, targetTitle, targetArtist, targetDuration) {
  if (!Array.isArray(videos) || videos.length === 0) return null;
  const normTitle = normalizeText(targetTitle);
  const normArtist = normalizeText(targetArtist);
  if (!normTitle || !normArtist) return null;
  const queryLower = String(targetTitle).toLowerCase();

  let best = null;
  let bestScore = -Infinity;

  for (const v of videos) {
    // 过滤明显非单曲的短视频(<30s)或超长合集(>15分钟)
    if (v.duration > 0 && (v.duration < 30 || v.duration > 900)) continue;
    if (v.duration && targetDuration && !comparableDuration(v.duration, targetDuration)) continue;
    if (Array.from(normTitle).length <= 2 && !hasShortTitle(v.title, normTitle, normArtist)) continue;
    const vt = normalizeText(v.title);
    const va = normalizeText(v.author);
    if (!vt.includes(normTitle) || !(vt.includes(normArtist) || va === normArtist)) continue;
    const rawLower = v.title.toLowerCase();
    if (PENALTY_KEYWORDS.some((word) => rawLower.includes(word) && !queryLower.includes(word))) continue;
    let score =
      vt === normTitle || vt === normTitle + normArtist || vt === normArtist + normTitle ? 30 : 10;
    if (targetDuration && v.duration) score -= Math.abs(v.duration - targetDuration);
    if (/官方|原版|无损|hi-res|flac|mv/.test(rawLower)) score += 8;

    if (score > bestScore) {
      bestScore = score;
      best = v;
    }
  }

  return best;
}

async function resolveBilibiliAudio(musicItem, quality, deadline, verifyAudio) {
  const vars = getUserVars();
  let bvid = musicItem.bvid;
  let aid = musicItem.aid;
  let cid = musicItem.cid;

  if (!bvid && !aid) {
    const leftSearch = remainingBudget(deadline, 2600);
    if (leftSearch < 600) return null;
    const query = [musicItem.title, musicItem.artist].filter(Boolean).join(" ").trim();
    if (!query) return null;
    const videos = await searchBilibiliVideos(query, 1, 8, leftSearch);
    const picked = pickBestBiliVideo(videos, musicItem.title, musicItem.artist, musicItem.duration);
    if (!picked) return null;
    bvid = picked.bvid;
    aid = picked.aid;
  }

  if (!cid) {
    const leftCid = remainingBudget(deadline, 2000);
    if (leftCid < 500) return null;
    try {
      const viewRes = await axios.get("https://api.bilibili.com/x/web-interface/view", {
        params: bvid ? { bvid } : { aid },
        headers: { "User-Agent": DEFAULT_UA, Referer: "https://www.bilibili.com/" },
        timeout: leftCid,
      });
      cid = getByPath(viewRes.data, "data.cid") || getByPath(viewRes.data, "data.pages.0.cid");
    } catch (_) {
      return null;
    }
  }

  if (!cid) return null;

  const leftPlay = remainingBudget(deadline, 2200);
  if (leftPlay < 500) return null;

  const referer = "https://www.bilibili.com/video/" + (bvid || aid || "");
  const userCookie = typeof vars.biliCookie === "string" ? vars.biliCookie.trim() : "";
  const playHeaders = {
    "User-Agent": DEFAULT_UA,
    Referer: referer,
  };
  if (userCookie) {
    playHeaders.Cookie = userCookie;
  }

  try {
    const res = await axios.get("https://api.bilibili.com/x/player/playurl", {
      params: Object.assign(bvid ? { bvid } : { aid }, { cid, fnval: 16 }),
      headers: playHeaders,
      timeout: leftPlay,
    });
    const payload = res.data;
    if (!payload || payload.code !== 0 || !payload.data) return null;

    let audioUrl = "";
    const dashAudios = getByPath(payload, "data.dash.audio");
    if (Array.isArray(dashAudios) && dashAudios.length > 0) {
      const sorted = dashAudios
        .filter((a) => a && (a.baseUrl || a.base_url))
        .sort((a, b) => (Number(a.bandwidth) || 0) - (Number(b.bandwidth) || 0));
      const len = sorted.length;
      if (len > 0) {
        let pickIdx = len - 1;
        if (quality === "low") pickIdx = 0;
        else if (quality === "standard") pickIdx = Math.min(1, len - 1);
        else if (quality === "high") pickIdx = Math.min(2, len - 1);
        const pickedAudio = sorted[pickIdx] || sorted[len - 1];
        audioUrl = pickedAudio.baseUrl || pickedAudio.base_url || "";
      }
    } else if (Array.isArray(payload.data.durl) && payload.data.durl.length > 0) {
      audioUrl = payload.data.durl[0].url || "";
    }

    if (!isValidHttpUrl(audioUrl)) return null;

    const streamHeaders = {
      "user-agent": DEFAULT_UA,
      referer: referer,
      accept: "*/*",
    };

    if (verifyAudio) {
      const leftProbe = remainingBudget(deadline, PROBE_TIMEOUT_MS);
      if (leftProbe < 600 || !(await verifyAudioStream(audioUrl, streamHeaders, leftProbe))) return null;
    }
    if (!remainingBudget(deadline)) return null;
    return {
      url: audioUrl,
      headers: streamHeaders,
      maxAge: 180,
    };
  } catch (_) {
    return null;
  }
}

// ============== 搜索结果合并与排序 ==============

function computeMatchScore(item, rawKeyword) {
  const kwLower = String(rawKeyword || "")
    .trim()
    .toLowerCase();
  const kwNorm = normalizeText(rawKeyword);
  const titleLower = String(item.title || "").toLowerCase();
  const titleNorm = normalizeText(item.title);
  const titleCore = normalizeTitleCore(item.title);
  const artistNorm = normalizeText(item.artist);
  const combinedNorm = titleNorm + artistNorm;

  let score = 0;

  // 1. 歌名精确匹配（高度契合 MusicFree pickSimilarMusic 规则）
  if (titleNorm && titleNorm === kwNorm) score += 120;
  else if (titleCore && titleCore === kwNorm) score += 105;
  else if (combinedNorm && combinedNorm === kwNorm) score += 115;
  else {
    const tokens = kwLower.split(/\s+/).filter(Boolean);
    let tokenHits = 0;
    for (const tk of tokens) {
      const ntk = normalizeText(tk);
      if (!ntk) continue;
      if (titleNorm === ntk) {
        score += 55;
        tokenHits += 1;
      } else if (titleNorm.includes(ntk)) {
        score += 32;
        tokenHits += 1;
      } else if (artistNorm.includes(ntk)) {
        score += 30;
        tokenHits += 1;
      }
    }
    if (tokens.length > 1 && tokenHits === tokens.length) {
      score += 30;
    }
  }

  // 2. 跨平台覆盖度加分（越多平台有同一首歌，播放成功率越高）
  const platformCount = (item.qqMid ? 1 : 0) + (item.kwRid ? 1 : 0) + (item.wyId ? 1 : 0);
  score += platformCount * 18;

  // 3. 噪声版本降权（除非用户显式搜索该词）
  for (const pen of PENALTY_KEYWORDS) {
    if (titleLower.includes(pen) && !kwLower.includes(pen)) {
      score -= 35;
    }
  }

  return score;
}

// 来源只用于解析。新搜索的主键按录音信息生成，旧收藏不改写。
// 六秒分组小于不同版本的最小时长差。跨组的微小偏差可通过共同来源 ID 复用。
function recordingId(entry, used) {
  const title = normalizeText(entry.title);
  const artist = normalizeArtistKey(entry.artist);
  const duration = seconds(entry);
  const album = normalizeText(entry.album);
  const base = [title, artist];
  const aliases = ["qqMid", "wyId", "kwRid", "bvid"].filter(k => entry[k])
    .map(k => JSON.stringify(base.concat(k, entry[k])));
  const key = duration ? ["s", Math.round(duration / 6)] : ["album", album];
  if (!artist || !title) key.push(aliases[0] || entry.title);
  let id = "item_" + encodeURIComponent(JSON.stringify(base.concat(key)));
  for (const alias of aliases) {
    const prev = state.recordingIds.get(alias);
    if (prev && !used.has(prev.id) && (comparableDuration(prev.duration, duration) ||
        (!prev.duration && !duration && prev.album === album))) {
      id = prev.id;
      break;
    }
  }
  if (used.has(id)) {
    const distinct = id + "_" + encodeURIComponent(aliases[0] || String(used.size));
    id = distinct;
    for (let i = 2; used.has(id); i++) id = distinct + "_" + i;
  }
  used.add(id);
  for (const alias of aliases) rememberBounded(state.recordingIds, alias, { id, duration, album });
  return id;
}

function mergeSearchResults(rawItems, keyword) {
  const bucketMap = new Map();
  const inputIndex = new Map(rawItems.map((x, i) => [x, i]));
  const rank = new Map();
  // 有时长的结果先建立版本集合，排序不修改上游数组。
  const orderKey = x => JSON.stringify([normalizeText(x.album), x.qqMid, x.wyId, x.kwRid, x.bvid]);
  const rows = rawItems.filter(x => x && x.title).sort((a, b) => {
    const byDuration = Number(!seconds(a)) - Number(!seconds(b)) || seconds(a) - seconds(b);
    if (byDuration) return byDuration;
    const left = orderKey(a);
    const right = orderKey(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (const item of rows) {
    const key = JSON.stringify([normalizeText(item.title), normalizeArtistKey(item.artist)]);
    const versions = bucketMap.get(key) || [];
    let merged = selectRecording(item, versions);
    // 不能把同一平台的两个曲目 ID 写进同一个槽位。
    if (merged && ["qqMid", "qqId", "wyId", "kwRid", "bvid", "aid"].some(
      k => item[k] && merged[k] && String(item[k]) !== String(merged[k])
    )) merged = null;
    if (!merged) {
      merged = {
        id: "",
        title: item.title,
        artist: item.artist || "",
        album: item.album || "",
        artwork: item.artwork || "",
        duration: seconds(item),
        qqMid: item.qqMid,
        qqId: item.qqId,
        kwRid: item.kwRid,
        wyId: item.wyId,
        bvid: item.bvid,
        aid: item.aid,
      };
      versions.push(merged);
      bucketMap.set(key, versions);
    } else {
      if (!merged.qqMid && item.qqMid) merged.qqMid = item.qqMid;
      if (!merged.qqId && item.qqId) merged.qqId = item.qqId;
      if (!merged.kwRid && item.kwRid) merged.kwRid = item.kwRid;
      if (!merged.wyId && item.wyId) merged.wyId = item.wyId;
      if (!merged.bvid && item.bvid) merged.bvid = item.bvid;
      if (!merged.aid && item.aid) merged.aid = item.aid;
      if (!merged.artwork && item.artwork) merged.artwork = item.artwork;
      if (!merged.album && item.album) merged.album = item.album;
      if (!merged.artist && item.artist) merged.artist = item.artist;
    }
    rank.set(merged, Math.min(rank.has(merged) ? rank.get(merged) : Infinity, inputIndex.get(item)));
  }

  const recordings = [];
  for (const versions of bucketMap.values()) recordings.push(...versions);
  const used = new Set();
  const list = recordings.map((entry) => {
    entry.id = recordingId(entry, used);
    return {
      entry,
      score: computeMatchScore(entry, keyword),
    };
  });

  list.sort((a, b) => b.score - a.score || rank.get(a.entry) - rank.get(b.entry));
  return list.map((x) => x.entry);
}

// ============== 远程路由热更新 ==============

function buildExtraTemplateRoute(tpl) {
  const clean = String(tpl || "").trim();
  if (!clean) return null;
  return {
    id: "user-extra-template",
    name: "用户自定义模板",
    tier: 0,
    platforms: ["qq", "wy", "kw"],
    method: "GET",
    urlTemplate: clean,
    urlPaths: ["data.url", "url", "data.data.url", "result.url", "link"],
    headers: { "User-Agent": DEFAULT_UA },
    timeoutMs: 3200,
    maxAge: 300,
  };
}

function validRemoteRoutes(data) {
  if (!data || !Array.isArray(data.routes) || data.routes.length > 100) return null;
  if (data.disableBuiltin !== undefined && typeof data.disableBuiltin !== "boolean") return null;
  const routes = [];
  for (const route of data.routes) {
    if (!route || typeof route !== "object") return null;
    if (route.enabled === false) continue;
    if (route.enabled !== undefined && route.enabled !== true) return null;
    if (!isValidHttpUrl(route.directUrlTemplate || route.urlTemplate)) return null;
    if (route.method && !/^(get|post)$/i.test(route.method)) return null;
    const timeout = Number(route.timeoutMs);
    if (route.timeoutMs !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) return null;
    if (route.tier !== undefined && !Number.isFinite(Number(route.tier))) return null;
    if (
      route.urlPaths !== undefined &&
      (!Array.isArray(route.urlPaths) ||
        route.urlPaths.some((path) => typeof path !== "string" || !path.trim()))
    )
      return null;
    for (const headers of [route.headers, route.audioHeaders]) {
      if (headers !== undefined && (!headers || typeof headers !== "object" || Array.isArray(headers)))
        return null;
    }
    if (
      route.platforms &&
      (!Array.isArray(route.platforms) || route.platforms.some((p) => !["qq", "kw", "wy"].includes(p)))
    )
      return null;
    routes.push(route);
  }
  return routes.length || !data.disableBuiltin ? routes : null;
}

async function refreshRoutes(cache, timeout) {
  try {
    const res = await axios.get(cache.url, { headers: { "User-Agent": DEFAULT_UA }, timeout });
    const data = typeof res.data === "string" ? JSON.parse(res.data) : res.data;
    const routes = validRemoteRoutes(data);
    if (!routes) throw new Error("Invalid route config");
    cache.routes = routes;
    cache.disableBuiltin = data.disableBuiltin === true;
    cache.failures = 0;
    cache.retryAt = Date.now() + REMOTE_ROUTES_TTL_MS;
  } catch (_) {
    cache.failures = Math.min(6, cache.failures + 1);
    cache.retryAt = Date.now() + Math.min(300000, 15000 * Math.pow(2, cache.failures - 1));
  }
}

async function loadActiveRoutes(deadline) {
  const vars = getUserVars();
  const url = typeof vars.customRoutesUrl === "string" ? vars.customRoutesUrl.trim() : "";
  let cache = state.remoteRoutesCache;
  if (cache.url !== url) {
    // 旧地址的在途响应只能写回旧对象。
    cache = { url, routes: [], disableBuiltin: false, failures: 0, retryAt: 0 };
    state.remoteRoutesCache = cache;
  }
  const timeout = remainingBudget(deadline, 2000);
  if (isValidHttpUrl(url) && Date.now() >= cache.retryAt && timeout >= 400) {
    if (!cache.pending) {
      cache.pending = refreshRoutes(cache, timeout).then(() => {
        cache.pending = null;
      });
    }
    await beforeDeadline(cache.pending, Date.now() + timeout);
  }
  const combined = [];
  const extra = buildExtraTemplateRoute(vars.extraApiTemplate);
  if (extra) combined.push(extra);
  combined.push(...cache.routes);
  if (!cache.disableBuiltin) combined.push(...BUILTIN_ROUTES);
  return combined;
}

// ============== 通用路由执行器 ==============

function buildRouteVars(musicItem, quality, targetPlatform) {
  const qm = QUALITY_MAPS[quality] || QUALITY_MAPS.standard;
  const platformId =
    targetPlatform === "qq"
      ? musicItem.qqMid || ""
      : targetPlatform === "wy"
        ? musicItem.wyId || ""
        : targetPlatform === "kw"
          ? musicItem.kwRid || ""
          : musicItem.id || "";

  return {
    platform: targetPlatform || "",
    id: platformId,
    qqMid: musicItem.qqMid || "",
    qqId: musicItem.qqId || "",
    wyId: musicItem.wyId || "",
    kwRid: musicItem.kwRid || "",
    title: musicItem.title || "",
    artist: musicItem.artist || "",
    quality: quality || "standard",
    qualityLevel: qm.level,
    br: qm.br,
    kwBr: qm.kwBr,
    vkeysQQ: qm.vkeysQQ,
    vkeysWY: qm.vkeysWY,
    oneQuality: qm.one,
  };
}

function extractUrlFromResponse(data, urlPaths) {
  if (!data) return "";
  if (typeof data === "string") {
    const trimmed = data.trim();
    if (isValidHttpUrl(trimmed)) return trimmed;
    // 兼容酷我 mobi.s 纯文本返回: "url=http://...\r\n"
    const m = trimmed.match(/(?:^|\n)\s*url\s*=\s*(https?:\/\/[^\s\r\n]+)/i);
    if (m && isValidHttpUrl(m[1])) return m[1];
    try {
      const parsed = JSON.parse(trimmed);
      return extractUrlFromResponse(parsed, urlPaths);
    } catch (_) {
      return "";
    }
  }
  if (typeof data === "object") {
    const paths =
      Array.isArray(urlPaths) && urlPaths.length > 0
        ? urlPaths
        : ["data.url", "url", "data.data.url", "result.url"];
    for (const p of paths) {
      const v = getByPath(data, p);
      if (isValidHttpUrl(v)) return v.trim();
    }
  }
  return "";
}

function renderBody(template, vars) {
  if (typeof template === "string") {
    try {
      // 先解析 JSON，再替换字段值，保留歌名中的引号和换行。
      const parsed = JSON.parse(template);
      if (typeof parsed === "string") return parseTemplate(parsed, vars, false);
      return renderBody(parsed, vars);
    } catch (_) {
      const raw = parseTemplate(template, vars, false);
      try {
        return JSON.parse(raw);
      } catch (_) {
        return raw;
      }
    }
  }
  return JSON.parse(
    JSON.stringify(template, (_, value) =>
      typeof value === "string" ? parseTemplate(value, vars, false) : value
    )
  );
}

function routeIdentity(route, platform) {
  return platform + ":" + JSON.stringify(route);
}

async function executeRoute(route, musicItem, quality, targetPlatform, deadline, verifyAudio, group) {
  const routeKey = routeIdentity(route, targetPlatform);
  if (isCircuitOpen(routeKey)) {
    return null;
  }

  const vars = buildRouteVars(musicItem, quality, targetPlatform);
  if (targetPlatform && !vars.id) {
    return null;
  }

  const left = remainingBudget(deadline, route.timeoutMs || ROUTE_REQUEST_TIMEOUT_MS);
  if (left < 500) return null;

  let audioUrl = "";
  let audioHeaders = route.audioHeaders ? Object.assign({}, route.audioHeaders) : undefined;

  if (route.directUrlTemplate) {
    audioUrl = parseTemplate(route.directUrlTemplate, vars, true);
  } else {
    const reqUrl = parseTemplate(route.urlTemplate, vars, true);
    if (!isValidHttpUrl(reqUrl)) return null;

    const method = String(route.method || "GET").toUpperCase();
    const reqHeaders = Object.assign({ "User-Agent": DEFAULT_UA }, route.headers || {});
    let bodyData;
    if (method !== "GET" && route.bodyTemplate) {
      bodyData = renderBody(route.bodyTemplate, vars);
    }

    try {
      const res = await axios({
        method,
        url: reqUrl,
        headers: reqHeaders,
        data: bodyData,
        signal: group.signal,
        timeout: left,
        validateStatus: (s) => s >= 200 && s < 400,
      });
      if (group.done) return null;
      if (res.status === 429 || res.status >= 500) {
        recordRouteFailure(routeKey);
        return null;
      }
      audioUrl = extractUrlFromResponse(res.data, route.urlPaths);
    } catch (err) {
      const status = err && err.response && err.response.status;
      if (!group.done && (!status || status === 429 || status >= 500)) recordRouteFailure(routeKey);
      return null;
    }
  }

  // 单曲缺资源、链接失效或指定音质缺失不计入接口故障。
  if (!isValidHttpUrl(audioUrl) || group.done) return null;
  if (verifyAudio) {
    const probeLeft = remainingBudget(deadline, PROBE_TIMEOUT_MS);
    if (probeLeft < 500 || !(await verifyAudioStream(audioUrl, audioHeaders, probeLeft, group.signal))) {
      return null;
    }
  }
  if (!remainingBudget(deadline) || group.done) return null;
  recordRouteSuccess(routeKey);
  const result = {
    url: audioUrl,
    maxAge: Number.isFinite(Number(route.maxAge)) ? Number(route.maxAge) : 300,
  };
  if (audioHeaders && Object.keys(audioHeaders).length > 0) {
    result.headers = audioHeaders;
  }
  return result;
}

function buildRouteTasksForItem(routes, item, quality, deadline, verifyAudio, allowedPlatforms) {
  const tasks = [];
  for (const route of routes) {
    const platforms =
      Array.isArray(route.platforms) && route.platforms.length > 0
        ? route.platforms
        : ["qq", "wy", "kw"];
    for (const p of platforms) {
      if (allowedPlatforms && !allowedPlatforms.includes(p)) continue;
      if (p === "qq" && !item.qqMid) continue;
      if (p === "wy" && !item.wyId) continue;
      if (p === "kw" && !item.kwRid) continue;
      const key = routeIdentity(route, p);
      if (isCircuitOpen(key)) continue;
      const history = state.circuitMap.get(key);
      tasks.push({
        tier: Number.isFinite(Number(route.tier)) ? Number(route.tier) : 1,
        deferred: Boolean(route.directUrlTemplate && !verifyAudio),
        failures: history ? history.failures : 0,
        run: (group) => executeRoute(route, item, quality, p, deadline, verifyAudio, group),
      });
    }
  }
  return tasks;
}

async function runTieredRace(tasks, deadline) {
  if (!tasks.length) return null;
  tasks.sort(
    (a, b) => Number(a.deferred) - Number(b.deferred) || a.tier - b.tier || a.failures - b.failures
  );
  let i = 0;
  while (i < tasks.length && remainingBudget(deadline) >= 400) {
    const first = tasks[i];
    const group = [];
    while (i < tasks.length && tasks[i].tier === first.tier && tasks[i].deferred === first.deferred) {
      group.push(tasks[i++].run);
    }
    const won = await beforeDeadline(raceFirstValid(group), deadline);
    if (won && remainingBudget(deadline)) return won;
  }
}

// 同一首歌在播放、详情与歌词请求间可跨对象复用 ID，不修改收藏对象。
function matchKey(item) {
  return JSON.stringify([
    item.platform || PLUGIN_PLATFORM,
    item.id || "",
    normalizeText(item.title),
    normalizeArtistKey(item.artist),
    normalizeText(item.album),
    seconds(item),
  ]);
}

function cachedIds(item) {
  const entry = state.matches.get(matchKey(item));
  if (!entry || Date.now() >= entry.expires) return {};
  return entry.ids;
}

function withKnownIds(item) {
  const copy = Object.assign({}, item);
  const ids = cachedIds(item);
  for (const key of Object.keys(ids)) {
    if (!copy[key]) copy[key] = ids[key];
  }
  return copy;
}

function isVideoItem(item) {
  return (
    (item.bvid || item.aid) &&
    (String(item.id || "").startsWith("bili_") || !(item.qqMid || item.wyId || item.kwRid))
  );
}

async function getMusicInfo(item) {
  if (!item) return null;
  // 视频的歌词匹配仅用于当前插件实例，避免客户端把音频 ID 写入视频收藏。
  return isVideoItem(item) ? {} : Object.assign({}, cachedIds(item));
}

async function enrichMissingPlatformIds(musicItem, deadline, lyricsOnly) {
  const enriched = withKnownIds(musicItem);
  const addedPlatforms = [];
  const result = { enriched, addedPlatforms };
  const query = [musicItem.title, musicItem.artist].filter(Boolean).join(" ").trim();
  const left = remainingBudget(deadline, 2400);
  if (!musicItem.title || !musicItem.artist || left < 300) return result;
  const end = Date.now() + left;
  const lookups = [
    ["qq", "qqMid", searchQQ],
    ["wy", "wyId", searchNetease],
    ["kw", "kwRid", searchKuwo],
  ];
  const pending = [];
  for (const [platform, field, searchFn] of lookups) {
    if (enriched[field] || (lyricsOnly && platform === "kw")) continue;
    pending.push(
      beforeDeadline(searchFn(query, 1, 5, end), end).then((list) => {
        if (!list || Date.now() >= deadline) return;
        const best = selectRecording(musicItem, list.filter(x => x[field]));
        if (!best || !best[field]) return;
        enriched[field] = best[field];
        if (platform === "qq" && best.qqId) enriched.qqId = best.qqId;
        addedPlatforms.push(platform);
      })
    );
  }
  await Promise.all(pending);
  if (addedPlatforms.length) {
    const ids = Object.assign({}, cachedIds(musicItem));
    for (const key of ["wyId", "qqMid", "qqId", "kwRid"]) {
      if (enriched[key]) ids[key] = enriched[key];
    }
    rememberBounded(state.matches, matchKey(musicItem), { ids, expires: Date.now() + 1800000 });
  }
  return result;
}

// ============== 歌词支持 ==============

function parseLyric(data, netease) {
  if (!data) return null;
  const rawLrc = netease ? getByPath(data, "lrc.lyric") : data.lyric;
  const translation = netease ? getByPath(data, "tlyric.lyric") : data.trans;
  const romanization = netease ? getByPath(data, "romalrc.lyric") : data.romanization;
  const result = {};
  if (typeof rawLrc === "string" && rawLrc.trim()) result.rawLrc = rawLrc;
  if (typeof translation === "string" && translation.trim()) result.translation = translation;
  if (typeof romanization === "string" && romanization.trim()) result.romanization = romanization;
  const structured =
    typeof env !== "undefined" && env && env.capabilities && env.capabilities.structuredLyric === true;
  if (structured && Array.isArray(data.lines) && data.lines.length && data.lines.every(validLyricLine)) {
    result.lines = data.lines;
  }
  return result.rawLrc || result.lines ? result : null;
}

function validLyricLine(line, index, lines) {
  if (!line || !Number.isFinite(line.start) || line.start < 0) return false;
  if (index > 0 && line.start < lines[index - 1].start) return false;
  if (line.end != null && (!Number.isFinite(line.end) || line.end < line.start)) return false;
  return (
    validLyricText(line.original, line) &&
    (line.translation == null || validLyricText(line.translation, line)) &&
    (line.romanization == null || validLyricText(line.romanization, line))
  );
}

function validLyricText(text, line) {
  if (typeof text === "string") return Boolean(text.trim());
  if (!Array.isArray(text) || !text.length) return false;
  let last = line.start;
  for (const word of text) {
    if (!word || typeof word.text !== "string" || !Number.isFinite(word.start) || word.start < last)
      return false;
    if (word.end != null && (!Number.isFinite(word.end) || word.end < word.start)) return false;
    if (line.end != null && (word.start > line.end || word.end > line.end)) return false;
    last = word.start;
  }
  return true;
}

async function fetchLyrics(musicItem, deadline) {
  if (musicItem.wyId) {
    try {
      const res = await axios.get("https://music.163.com/api/song/lyric", {
        params: { id: musicItem.wyId, lv: 1, tv: 1, rv: 1 },
        headers: { Referer: "https://music.163.com/", "User-Agent": DEFAULT_UA },
        timeout: requestTimeout(deadline, 3000),
      });
      const lyric = parseLyric(res.data, true);
      if (lyric) return lyric;
    } catch (_) {}
  }
  if (musicItem.qqMid) {
    try {
      const res = await axios.get("https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg", {
        params: {
          songmid: musicItem.qqMid,
          format: "json",
          nobase64: 1,
        },
        headers: { Referer: "https://y.qq.com/", "User-Agent": DEFAULT_UA },
        timeout: requestTimeout(deadline, 3000),
      });
      return parseLyric(res.data, false);
    } catch (_) {}
  }
  return null;
}

async function getLyric(musicItem) {
  if (!musicItem) return null;
  const known = withKnownIds(musicItem);
  const deadline = Date.now() + 8500;
  const direct = await fetchLyrics(known, deadline);
  if (direct || (known.wyId && known.qqMid)) return direct;
  const match = await enrichMissingPlatformIds(known, deadline, true);
  const missing = {};
  if (!known.wyId) missing.wyId = match.enriched.wyId;
  if (!known.qqMid) missing.qqMid = match.enriched.qqMid;
  return fetchLyrics(missing, deadline);
}
// 分类结果用来源和类型区分 ID。进入详情后恢复单曲 ID，继续走已有播放和歌词路由。
const CATALOG_SIZE = 20;
const WY_API = "https://music.163.com/api/";
const KW_API = "https://search.kuwo.cn/r.s";
const CATALOG_TYPES = { album: 10, artist: 100, playlist: 1000 };

async function catalogGet(url, params) {
  const res = await axios.get(url, {
    params, timeout: SEARCH_SOURCE_TIMEOUT_MS,
    headers: { "User-Agent": DEFAULT_UA, Referer: url.startsWith(WY_API) ? "https://music.163.com/" : "https://www.kuwo.cn/" },
  });
  if (typeof res.data !== "string") return res.data || {};
  try {
    return JSON.parse(res.data);
  } catch (_) {
    // 酷我部分接口使用单引号字符串，仅转换字符串，不执行响应。
    const json = res.data.replace(/'((?:[^'\\]|\\.)*)'/g, (_, value) =>
      '"' + value.replace(/\\'/g, "'").replace(/\\?"/g, '\\"') + '"'
    );
    return JSON.parse(json);
  }
}

function artistsOf(list) {
  return Array.isArray(list) ? list.map(x => x && stripHtml(x.name)).filter(Boolean).join("/") : "";
}

function catalogItems(source, type, rows) {
  const data = [];
  for (const x of rows) {
    if (!x) continue;
    const id = x.playlistid || x.albumid || x.ARTISTID || x.idStr || x.id;
    const name = stripHtml(x.name || x.ARTIST);
    if (!/^\d+$/.test(String(id)) || !name) continue;
    const artwork = x.picUrl || x.coverImgUrl || x.hts_img || x.hts_pic || x.hts_PICPATH || x.img || x.pic || "";
    const item = {
      id: source + "_" + type + "_" + id, platform: PLUGIN_PLATFORM,
      description: stripHtml(x.description || x.intro || x.info || x.desc || ""),
    };
    if (type === "artist") {
      data.push({ ...item, name, avatar: artwork });
    } else {
      const artist = type === "playlist" ? (x.creator && x.creator.nickname) || x.nickname :
        artistsOf(x.artists) || (x.artist && x.artist.name) || x.artist;
      data.push({ ...item, title: name, artwork, artist: stripHtml(artist),
        worksNum: Number(x.trackCount || x.size || x.musiccnt || x.songnum) || 0,
        playCount: Number(x.playCount || x.playcnt) || 0 });
    }
  }
  return data;
}

function ended(rows, page, total) {
  return !rows.length || (Number(total) > 0 ? page * CATALOG_SIZE >= Number(total) : rows.length < CATALOG_SIZE);
}

async function catalogSearch(source, keyword, page, type, artistId) {
  const wy = source === "wy";
  const r = wy ? await catalogGet(WY_API + "cloudsearch/pc", {
    s: keyword, type: CATALOG_TYPES[type], limit: CATALOG_SIZE, offset: (page - 1) * CATALOG_SIZE,
  }) : await catalogGet(KW_API, {
    all: keyword, ft: type, rn: CATALOG_SIZE, pn: page - 1, encoding: "utf8", rformat: "json",
  });
  const result = wy ? r.result || {} : r;
  const rows = (wy ? result[type + "s"] : result.albumlist || result.abslist) || [];
  const total = wy ? result[type + "Count"] : result.total || result.TOTAL;
  const selected = artistId ? rows.filter(x => [x.artist].concat(x.artists || [])
    .some(a => a && String(a.id) === artistId)) : rows;
  return { data: catalogItems(source, type, selected), isEnd: ended(rows, page, total) };
}

function emptyCatalog() { return { data: [], isEnd: true }; }

function coverUrl(value) {
  const url = String(value || "").replace(/^\/\//, "https://");
  return isValidHttpUrl(url) ? url.replace(/^http:/, "https:") : "";
}

async function qqRequest(moduleName, method, param, timeout = SEARCH_SOURCE_TIMEOUT_MS) {
  const res = await axios.post("https://u.y.qq.com/cgi-bin/musicu.fcg", {
    comm: { ct: 24, cv: 0 }, req_0: { module: moduleName, method, param },
  }, { headers: { Referer: "https://y.qq.com/", "User-Agent": DEFAULT_UA,
    "Content-Type": "application/json" }, timeout });
  const req = res.data && res.data.req_0;
  if (!req || Number(req.code) || !req.data) throw Error("QQ Music catalog unavailable");
  return req.data;
}

function qqCover(mid, artist) {
  return mid ? "https://y.gtimg.cn/music/photo_new/" + (artist ? "T001" : "T002") +
    "R300x300M000" + mid + ".jpg" : "";
}

function qqItems(type, rows) {
  const items = [];
  for (const x of rows) {
    if (!x) continue;
    const artist = type === "artist";
    const list = type === "playlist";
    const key = list ? x.dissid || x.tid || x.id :
      artist ? x.singerMID || x.singerMid || x.singer_mid || x.mid :
        x.albumMID || x.albumMid || x.albummid || x.mid;
    if (!key || !(list ? /^\d+$/ : /^[a-zA-Z0-9]+$/).test(key)) continue;
    const title = stripHtml((list ? x.dissname || x.dirName : artist ? x.singerName || x.singer_name : x.albumName) ||
      x.name || x.title);
    if (!title) continue;
    const id = "qq_" + type + "_" + key;
    const artwork = coverUrl(x.pic || x.singerPic || x.albumPic || x.picurl || x.logo || x.cover || x.picUrl)
      || (list ? "" : qqCover(key, artist));
    const base = { platform: PLUGIN_PLATFORM, id, description: stripHtml(x.desc || x.description) };
    if (artist) items.push({ ...base, name: title, avatar: artwork });
    else items.push({ ...base, title, artwork,
      artist: stripHtml(list ? x.nickname || x.creator_name : artistsOf(x.singer_list || x.singer) ||
        x.singerName || (typeof x.singer === "string" ? x.singer : "")),
      worksNum: Number(x.songnum || x.songNum || x.song_cnt || x.totalNum) || 0,
      playCount: Number(x.listennum || x.play_cnt) || 0 });
  }
  return items;
}

async function qqCatalog(keyword, page, type) {
  const field = { artist: "singer", album: "album", playlist: "songlist" }[type];
  const searchType = { artist: 1, album: 2, playlist: 3 }[type];
  const deadline = Date.now() + SEARCH_SOURCE_TIMEOUT_MS;
  const r = await qqRequest("music.search.SearchCgiService", "DoSearchForQQMusicDesktop", {
    query: keyword, page_num: page, num_per_page: CATALOG_SIZE, search_type: searchType,
  }, 2100).catch(() => ({}));
  const body = r.body || {};
  const group = body[field] || body["item_" + field] || [];
  const rows = group.list || group;
  const data = qqItems(type, rows);
  if (!data.length && type === "playlist") {
    const mobile = await qqRequest("music.search.SearchCgiService", "DoSearchForQQMusicMobile", {
      query: keyword, page_num: page, num_per_page: CATALOG_SIZE, search_type: searchType,
      highlight: 0, grp: true,
    }, requestTimeout(deadline, SEARCH_SOURCE_TIMEOUT_MS));
    const playlists = getByPath(mobile, "body.item_songlist") || [];
    return { data: qqItems(type, playlists), isEnd: Number(getByPath(mobile, "meta.nextpage")) === -1 ||
      ended(playlists, page, getByPath(mobile, "meta.sum")) };
  }
  if (data.length || page > 1) {
    return { data, isEnd: !data.length || (r.meta && Number(r.meta.nextpage) === -1) ||
      ended(rows, page, r.meta && r.meta.sum) };
  }
  // 搜索建议只提供一页，不能作为第二页重复展示。
  const res = await axios.get("https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg", {
    params: { format: "json", key: keyword }, timeout: requestTimeout(deadline, SEARCH_SOURCE_TIMEOUT_MS),
    headers: { Referer: "https://y.qq.com/", "User-Agent": DEFAULT_UA },
  });
  return { data: qqItems(type, getByPath(res.data, "data." + field + ".itemlist") || []), isEnd: true };
}

async function qqBrowse(item, id, kind, page, type) {
  const num = CATALOG_SIZE;
  const begin = (page - 1) * num;
  let r;
  if (kind === "playlist") {
    if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))) return emptyCatalog();
    r = await qqRequest("music.srfDissInfo.aiDissInfo", "uniform_get_Dissinfo",
      { disstid: Number(id), song_begin: begin, song_num: num, onlysonglist: 1 });
  } else if (kind === "album") {
    r = await qqRequest("music.musichallAlbum.AlbumSongList", "GetAlbumSongList",
      { albumMid: id, begin, num, order: 2 });
  } else if (type === "album") {
    r = await qqRequest("music.musichallAlbum.AlbumListServer", "GetAlbumList",
      { singerMid: id, begin, num, order: 0 });
    const albums = r.albumList || [];
    return { data: qqItems("album", albums), isEnd: ended(albums, page, r.total) };
  } else {
    r = await qqRequest("musichall.song_list_server", "GetSingerSongList",
      { singerMid: id, begin, num, order: 1 });
  }
  const rows = r.songList || r.songlist || [];
  const data = [];
  const used = new Set();
  for (const row of rows) {
    const x = row && (row.songInfo || row);
    if (!x || !x.mid || !(x.name || x.title)) continue;
    const song = { platform: PLUGIN_PLATFORM, qqMid: String(x.mid), qqId: x.id ? String(x.id) : undefined,
      title: stripHtml(x.name || x.title), artist: artistsOf(x.singer) || item.name || "",
      album: stripHtml(x.album && x.album.name) || (kind === "album" ? item.title : ""),
      duration: Number(x.interval) || 0, artwork: qqCover(x.album && x.album.mid) || item.artwork || "" };
    song.id = recordingId(song, used);
    data.push(song);
  }
  return { data, isEnd: ended(rows, page, r.totalNum || (r.dirinfo && r.dirinfo.songnum)) };
}

async function biliCatalogGet(path, params, referer) {
  const deadline = Date.now() + SEARCH_SOURCE_TIMEOUT_MS;
  const cookie = await getBiliCookie(1400);
  const res = await axios.get("https://api.bilibili.com/x/" + path, {
    params, headers: { "User-Agent": DEFAULT_UA, Referer: referer || "https://search.bilibili.com/", Cookie: cookie },
    timeout: requestTimeout(deadline, SEARCH_SOURCE_TIMEOUT_MS),
  });
  if (!res.data || Number(res.data.code) || !res.data.data) throw Error("Bilibili catalog unavailable");
  return res.data.data;
}

function biliVideo(x, type, author) {
  if (!x || !/^BV[a-zA-Z0-9]+$/.test(x.bvid) || !x.title) return null;
  return { platform: PLUGIN_PLATFORM, id: (type === "album" ? "bili_album_" : "bili_") + x.bvid,
    bvid: x.bvid, aid: x.aid, title: stripHtml(x.title), artist: stripHtml(x.author || author),
    artwork: coverUrl(x.pic), duration: parseBiliDuration(x.duration || x.length) };
}

async function biliCatalog(keyword, page, type) {
  const artist = type === "artist";
  const r = await biliCatalogGet("web-interface/search/type", {
    search_type: artist ? "bili_user" : "video", keyword, page, page_size: CATALOG_SIZE, platform: "pc",
  });
  const rows = r.result || [];
  const data = artist ? rows.filter(x => x && x.uname && /^\d+$/.test(x.mid)).map(x => ({
    platform: PLUGIN_PLATFORM, id: "bili_artist_" + x.mid, name: stripHtml(x.uname),
    avatar: coverUrl(x.upic), description: stripHtml(x.usign), fans: Number(x.fans) || 0,
  })) : rows.map(x => biliVideo(x, "album")).filter(Boolean);
  return { data, isEnd: r.numPages ? page >= r.numPages : ended(rows, page, r.numResults) };
}

async function biliBrowse(item, id, kind, page, type) {
  if (kind === "album" && /^BV[a-zA-Z0-9]+$/.test(id) && page === 1) {
    const v = await biliCatalogGet("web-interface/view", { bvid: id }, "https://www.bilibili.com/video/" + id);
    const parts = v.pages || [];
    return { isEnd: true, data: parts.filter(p => p && p.cid).map(p => ({
      platform: PLUGIN_PLATFORM, id: "bili_" + id + "_" + p.cid, bvid: id, aid: v.aid || item.aid,
      cid: p.cid, album: item.title, artist: item.artist, artwork: item.artwork,
      title: parts.length > 1 ? stripHtml(p.part) || item.title : item.title,
      duration: parseBiliDuration(p.duration || (parts.length === 1 ? item.duration : 0)),
    })) };
  }
  if (kind !== "artist" || !/^\d+$/.test(id)) return emptyCatalog();
  const r = await biliCatalogGet("space/arc/search", {
    mid: id, pn: page, ps: CATALOG_SIZE, order: "pubdate",
  }, "https://space.bilibili.com/" + id + "/video").catch(() => null);
  if (!getByPath(r, "list.vlist") && item.name) {
    // 按作者名搜出的同名投稿不能用名字认领，必须核对 UID。
    const videos = await biliCatalogGet("web-interface/search/type", {
      search_type: "video", keyword: item.name, page, page_size: CATALOG_SIZE, platform: "pc",
    });
    const found = videos.result || [];
    const data = found.filter(x => String(x.mid) === id).map(x => biliVideo(x, type, item.name)).filter(Boolean);
    return { data, isEnd: !data.length || ended(found, page, videos.numResults) };
  }
  const rows = getByPath(r, "list.vlist") || [];
  return { data: rows.filter(x => !x.mid || String(x.mid) === id)
    .map(x => biliVideo(x, type, item.name)).filter(Boolean),
    isEnd: ended(rows, page, r.page && r.page.count) };
}

// 仅在不同来源之间合并。保留括号、版本号和标点，避免 Live、伴奏或重制版串台。
function catalogKey(item, type) {
  const clean = v => stripHtml(v).toLowerCase().replace(/\s+/g, " ").trim();
  if (type === "artist") return clean(item.name);
  const title = clean(item.title);
  const credit = type === "playlist" ? clean(item.artist) : normalizeArtistKey(item.artist);
  if (!title || !credit || (type === "playlist" && !item.worksNum)) return "";
  return JSON.stringify([title, credit, type === "playlist" ? item.worksNum : 0]);
}

function sameCatalogItem(a, b, type) {
  const key = catalogKey(a, type);
  if (!key || key !== catalogKey(b, type)) return false;
  if (type !== "album") return true;
  if (a.worksNum && b.worksNum && a.worksNum !== b.worksNum) return false;
  return !a.date || !b.date || a.date === b.date;
}

function mergeCatalog(rows, type) {
  const out = [];
  const ids = new Set();
  for (const x of rows) {
    if (!x || ids.has(x.id)) continue;
    ids.add(x.id);
    const source = x.id.split("_")[0];
    const matches = out.filter(y => [y].concat(y.catalogAlternates || []).every(z =>
      !z.id.startsWith(source + "_") && sameCatalogItem(z, x, type)));
    if (matches.length !== 1) out.push({ ...x });
    else {
      const primary = matches[0];
      primary.catalogAlternates = (primary.catalogAlternates || []).concat(x);
    }
  }
  return out;
}

// 同一次翻页最多保留 8 个查询的最近 10 页。重复加载同一页不与自己去重。
const catalogHistory = new Map();
function catalogSession(keyword, page, type) {
  const key = JSON.stringify([keyword, type]);
  if (page === 1 || !catalogHistory.has(key)) {
    catalogHistory.delete(key);
    if (catalogHistory.size >= 8) catalogHistory.delete(catalogHistory.keys().next().value);
    catalogHistory.set(key, new Map());
  }
  return catalogHistory.get(key);
}

async function searchCatalog(keyword, page, type) {
  const history = catalogSession(keyword, page, type);
  const jobs = ["wy", "kw"].map(s => catalogSearch(s, keyword, page, type));
  jobs.push(qqCatalog(keyword, page, type));
  if (type !== "playlist") jobs.push(biliCatalog(keyword, page, type));
  const results = await Promise.all(jobs.map(job => job.catch(emptyCatalog)));
  const rows = [];
  for (let i = 0; i < CATALOG_SIZE; i++) {
    for (const result of results) if (result.data[i]) rows.push(result.data[i]);
  }
  const previous = new Map();
  for (const [pn, items] of history) {
    if (pn >= page) continue;
    for (const prior of items) {
      const key = catalogKey(prior, type);
      if (!previous.has(key)) previous.set(key, []);
      previous.get(key).push(prior);
    }
  }
  const data = mergeCatalog(rows, type).filter(item => {
    const group = previous.get(catalogKey(item, type)) || [];
    return !group.some(old => old.id === item.id ||
      (old.id.split("_")[0] !== item.id.split("_")[0] && sameCatalogItem(old, item, type)));
  });
  history.set(page, data.map(({id, name, title, artist, worksNum, date}) =>
    ({id, name, title, artist, worksNum, date})));
  if (history.size > 10) history.delete(history.keys().next().value);
  return { data, isEnd: results.every(x => x.isEnd) };
}

function catalogSongs(rows, source, parent) {
  const used = new Set();
  const musicList = [];
  for (const x of rows) {
    if (!x || !x.name) continue;
    const id = String(x.musicrid || x.id || "").replace(/^MUSIC_/, "");
    if (!/^\d+$/.test(id)) continue;
    const wy = source === "wy";
    const album = x.al || x.album || {};
    const song = {
      platform: PLUGIN_PLATFORM, title: stripHtml(x.name),
      artist: (wy ? artistsOf(x.ar || x.artists) : stripHtml(x.artist).replace(/&/g, "/")) || parent.name || parent.artist || "",
      album: stripHtml(typeof album === "string" ? album : album.name) || parent.title || "",
      artwork: album.picUrl || x.picUrl || parent.artwork || "",
      duration: Math.round((Number(x.dt || x.duration) || 0) / (wy ? 1000 : 1)),
      [wy ? "wyId" : "kwRid"]: id,
    };
    song.id = recordingId(song, used);
    musicList.push(song);
  }
  return musicList;
}

async function wyPlaylist(id, page) {
  const r = await catalogGet(WY_API + "v6/playlist/detail", { id, n: CATALOG_SIZE, s: 0 });
  const p = r.playlist || r.result || {};
  const tracks = p.tracks || [];
  const ids = (p.trackIds && p.trackIds.length ? p.trackIds : tracks).map(x => String(x.id));
  const slice = ids.slice((page - 1) * CATALOG_SIZE, page * CATALOG_SIZE);
  const byId = new Map(tracks.map(x => [String(x.id), x]));
  const missing = slice.filter(x => /^\d+$/.test(x) && !byId.has(x));
  if (missing.length) {
    try {
      const more = await catalogGet(WY_API + "song/detail", { ids: "[" + missing.join(",") + "]" });
      for (const x of more.songs || []) byId.set(String(x.id), x);
    } catch (_) { /* 仍返回已有曲目 */ }
  }
  return { rows: slice.map(x => byId.get(x)).filter(Boolean), total: ids.length };
}

async function browseCatalog(item, page, kind, type) {
  const empty = { data: [], isEnd: true };
  const extra = /^(qq|bili)_(album|artist|playlist)_([a-zA-Z0-9]+)$/.exec(item && item.id);
  if (extra && extra[2] === kind && ["album", "music"].includes(type)) {
    const fn = extra[1] === "qq" ? qqBrowse : biliBrowse;
    return fn(item, extra[3], kind, page, type);
  }
  const match = /^(wy|kw)_(album|artist|playlist)_(\d+)$/.exec(item && item.id);
  if (!match || match[2] !== kind || !["music", "album"].includes(type)) return empty;
  const [, source, , id] = match;
  const wy = source === "wy";
  const limit = CATALOG_SIZE;
  const offset = (page - 1) * limit;
  let rows, total, isEnd;
  if (wy && kind === "album") {
    if (page > 1) return empty;
    const r = await catalogGet(WY_API + "album/" + id, {}).catch(() => ({}));
    rows = r.songs || (r.album && r.album.songs) || [];
    if (!rows.length && !item.catalogAlternates && item.title && item.artist) {
      const alt = await catalogSearch("kw", item.title, 1, "album");
      const matches = alt.data.filter(x =>
        normalizeText(x.title) === normalizeText(item.title) &&
        normalizeArtistKey(x.artist) === normalizeArtistKey(item.artist) &&
        (!item.worksNum || x.worksNum === Number(item.worksNum))
      );
      if (matches.length === 1) {
        const fallback = await browseCatalog(matches[0], 1, "album", "music");
        if (fallback.isEnd && (!item.worksNum || fallback.data.length === Number(item.worksNum))) {
          return fallback;
        }
      }
    }
    isEnd = true;
  } else if (wy && kind === "playlist") {
    ({ rows, total } = await wyPlaylist(id, page));
  } else if (wy && type === "album") {
    const r = await catalogGet(WY_API + "artist/albums/" + id, { limit, offset }).catch(() => ({}));
    if (!Array.isArray(r.hotAlbums) && item.name) return catalogSearch("wy", item.name, page, "album", id);
    rows = r.hotAlbums || [];
    if (typeof r.more === "boolean") isEnd = !r.more;
  } else if (wy) {
    const r = await catalogGet(WY_API + "v1/artist/songs", { id, limit, offset, order: "hot" });
    rows = r.songs || [];
    total = r.total;
    if (typeof r.more === "boolean") isEnd = !r.more;
  } else {
    const list = kind === "playlist";
    const params = list ? { op: "getlistinfo", pid: id, encode: "utf8", keyset: "pl2012", identity: "kuwo" }
      : kind === "album" ? { stype: "albuminfo", albumid: id }
      : { stype: type === "album" ? "albumlist" : "artist2music", artistid: id };
    const r = await catalogGet(list ? "https://nplserver.kuwo.cn/pl.svc" : KW_API,
      { ...params, pn: page - 1, rn: limit, encoding: "utf8", rformat: "json" });
    rows = r.albumlist || r.musiclist || [];
    total = r.total || r.songnum;
    if (kind === "album" && (!Number(total) || rows.length >= Number(total))) {
      if (page > 1) return empty;
      isEnd = true;
    }
  }
  const data = type === "album" ? catalogItems(source, type, rows) :
    catalogSongs(rows, source, kind === "playlist" ? {} : item);
  return { data, isEnd: isEnd === undefined ? ended(rows, page, total) : isEnd };
}

// 只在第一页选择来源。后续请求沿用同一来源的分页方式，避免整张专辑又出现一遍。
const selectedCatalogSources = new Map();
async function browse(item, page, kind, type = "music") {
  if (!item || !item.id) return emptyCatalog();
  const pn = Math.max(1, Math.floor(Number(page) || 1));
  const key = JSON.stringify([item.id, kind, type]);
  const choices = [item].concat(Array.isArray(item.catalogAlternates) ?
    item.catalogAlternates.filter(x => x && sameCatalogItem(item, x, kind)).slice(0, 3) : []);
  const load = candidate => browseCatalog(candidate, pn, kind, type).catch(emptyCatalog);
  if (pn > 1) return load(choices.find(x => x.id === selectedCatalogSources.get(key)) || item);
  selectedCatalogSources.delete(key);
  const result = await load(item);
  if (result.data.length || choices.length === 1) return result;
  const backups = await Promise.all(choices.slice(1).map(load));
  const found = backups.findIndex(x => x.data.length);
  if (found < 0) return result;
  rememberBounded(selectedCatalogSources, key, choices[found + 1].id);
  return backups[found];
}

async function collectionInfo(item, page, kind) {
  const result = await browse(item, page, kind);
  return { musicList: result.data, isEnd: result.isEnd };
}

function getAlbumInfo(item, page) { return collectionInfo(item, page, "album"); }
function getPlaylistInfo(item, page) { return collectionInfo(item, page, "playlist"); }
function getArtistWorks(item, page, type) { return browse(item, page, "artist", type); }

// ============== 插件核心入口 ==============

async function search(query, page, type) {
  if (type === "sheet") type = "playlist";
  if (type && !["music", "lyric", "album", "playlist", "artist"].includes(type)) {
    return { isEnd: true, data: [] };
  }
  const keyword = String(query || "").trim();
  if (!keyword) {
    return { isEnd: true, data: [] };
  }
  const pageNum = Math.max(1, Math.floor(Number(page) || 1));
  if (CATALOG_TYPES[type]) return searchCatalog(keyword, pageNum, type);

  const [qqList, kwList, wyList] = await Promise.all([
    searchQQ(keyword, pageNum, 15),
    type === "lyric" ? [] : searchKuwo(keyword, pageNum, 15),
    searchNetease(keyword, pageNum, 15),
  ]);

  let merged = mergeSearchResults([...qqList, ...kwList, ...wyList], keyword);

  // 三大平台全部为空时，如开启 B 站兜底则补充 B 站搜索结果
  const vars = getUserVars();
  const enableBili = parseBoolVar(vars.enableBilibiliFallback, true);
  if (type !== "lyric" && merged.length === 0 && enableBili) {
    const biliVideos = await searchBilibiliVideos(keyword, pageNum, 10, SEARCH_SOURCE_TIMEOUT_MS);
    merged = biliVideos.map((v) => ({
      id: "bili_" + (v.bvid || v.aid),
      title: v.title,
      artist: v.author,
      album: "Bilibili",
      artwork: v.artwork,
      duration: v.duration,
      bvid: v.bvid,
      aid: v.aid,
    }));
  }

  return {
    isEnd:
      qqList.length < 15 &&
      kwList.length < 15 &&
      wyList.length < 15 &&
      !(merged.length >= 10 && merged[0].album === "Bilibili"),
    data: merged,
  };
}

async function getMediaSource(musicItem, quality) {
  if (!musicItem) return null;
  const deadline = Date.now() + TOTAL_RESOLVE_BUDGET_MS;
  const item = isVideoItem(musicItem) ? musicItem : withKnownIds(musicItem);
  const result = await beforeDeadline(resolveTrack(item, quality, deadline), deadline);
  return remainingBudget(deadline) ? result : null;
}

async function resolveTrack(musicItem, quality, deadline) {
  const vars = getUserVars();
  const verifyAudio = parseBoolVar(vars.verifyAudio, true);
  const enableBili = parseBoolVar(vars.enableBilibiliFallback, true);
  const q = QUALITY_MAPS[quality] ? quality : "standard";

  if (isVideoItem(musicItem)) {
    return await resolveBilibiliAudio(musicItem, q, deadline, verifyAudio);
  }

  // 加载远程热更路由 + 用户模板 + 内置路由
  const routes = await loadActiveRoutes(deadline);

  // 第一梯队：直接用已有的多平台 ID 并发竞速
  if (musicItem.qqMid || musicItem.wyId || musicItem.kwRid) {
    const tier1Tasks = buildRouteTasksForItem(routes, musicItem, q, deadline, verifyAudio);
    const tier1Result = await runTieredRace(tier1Tasks, deadline);
    if (tier1Result) return tier1Result;
  }

  // 第二梯队：跨平台补搜缺失的 ID，再针对新补到的平台并发竞速
  if (remainingBudget(deadline) >= 1200) {
    const { enriched, addedPlatforms } = await enrichMissingPlatformIds(musicItem, deadline);
    if (addedPlatforms.length > 0) {
      const tier2Tasks = buildRouteTasksForItem(
        routes,
        enriched,
        q,
        deadline,
        verifyAudio,
        addedPlatforms
      );
      const tier2Result = await runTieredRace(tier2Tasks, deadline);
      if (tier2Result) return tier2Result;
    }
  }

  // 第三梯队（终极保底）：三大平台全挂或受限时，走 B 站官方音频流
  if (enableBili && remainingBudget(deadline) >= 900) {
    const biliResult = await resolveBilibiliAudio(musicItem, q, deadline, verifyAudio);
    if (biliResult) return biliResult;
  }

  return null;
}

module.exports = {
  platform: PLUGIN_PLATFORM,
  author: "Codex Fallback Router",
  version: PLUGIN_VERSION,
  description:
    "网易云/酷我/QQ音乐分类搜索，B站视频专辑及UP主，跨源去重；单曲并发搜索 QQ/酷我/网易并合并 ID，多路竞速 + 音频流探活 + 熔断 + 远程路由热更新 + B站音频终极保底",
  cacheControl: "no-cache",
  primaryKey: ["id"],
  defaultSearchType: "music",
  supportedSearchType: ["music", "album", "artist", "playlist", "lyric"],
  userVariables: [
    {
      key: "customRoutesUrl",
      name: "远程路由 JSON 地址（热更新）",
      hint: "可选。路由缓存 10 分钟，过期后在下次解析时刷新",
    },
    {
      key: "extraApiTemplate",
      name: "自定义额外解析接口模板",
      hint: "可选：支持 {platform}/{id}/{qqMid}/{wyId}/{kwRid}/{title}/{artist}/{qualityLevel}/{br}",
    },
    {
      key: "verifyAudio",
      name: "开启音频流可播探活（true/false）",
      hint: "默认 true：过滤 403、HTML 报错页与空音频流；网络极慢时可设为 false",
    },
    {
      key: "enableBilibiliFallback",
      name: "开启 B 站音频终极保底（true/false）",
      hint: "默认 true：仅在 QQ/酷我/网易全部不可播时触发 B 站音频流保底",
    },
    {
      key: "biliCookie",
      name: "B 站 Cookie（可选）",
      hint: "仅在本机配置",
    },
  ],
  search,
  getAlbumInfo,
  getPlaylistInfo,
  getMusicSheetInfo: getPlaylistInfo,
  getArtistWorks,
  getMediaSource,
  getMusicInfo,
  getLyric,
};
