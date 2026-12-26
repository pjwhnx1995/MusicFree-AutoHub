import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const pluginPath = new URL("../plugins/fallback-router.js", import.meta.url);
const routesExamplePath = new URL("../config/routes.json", import.meta.url);

const pluginSource = fs.readFileSync(pluginPath, "utf8");

/**
 * 模拟 MusicFree 1.x sandbox.ts 编译插件，验证严格模式 + 仅依赖 axios + env 契约
 */
function compileInMusicFreeSandbox(mockAxios, userVarsRef) {
  const module_ = { exports: {} };
  const env = {
    getUserVariables: () => userVarsRef.current || {},
    get userVariables() {
      return userVarsRef.current || {};
    },
    appVersion: "1.0.2",
    os: "android",
    lang: "zh-CN",
  };
  Object.defineProperty(env, "capabilities", {
    get: () => Object.freeze({ structuredLyric: true }),
    set: () => undefined,
    enumerable: true,
    configurable: false,
  });

  const pluginRequire = (name) => {
    if (name === "axios") return mockAxios;
    throw new Error("Sandbox blocked unexpected require: " + name);
  };

  const factory = Function(
    "'use strict';return function(require,__musicfree_require,module,exports,console,env,URL,process){" +
      pluginSource +
      "\nmodule.exports.__internals = {verifyAudioStream, pickBestBiliVideo, mergeSearchResults, selectRecording, loadActiveRoutes};" +
      "\n}"
  )();

  factory(pluginRequire, pluginRequire, module_, module_.exports, console, env, URL, {
    platform: "android",
    version: "1.0.2",
    env,
  });
  return module_.exports;
}

/**
 * 构建可编程的 mock axios（同时支持 axios(config), axios.get, axios.post）
 */
function createMockAxios(handler) {
  const fn = async (config) => handler(config);
  fn.get = (url, config = {}) => handler({ ...config, method: "GET", url });
  fn.post = (url, data, config = {}) => handler({ ...config, method: "POST", url, data });
  fn.default = fn;
  return fn;
}

/**
 * 复刻 MusicFree normalizer + pickSimilarMusic 核心逻辑
 */
function normalizeMatchText(v) {
  return (typeof v === "string" ? v : "").toLowerCase().replace(/\s+/g, "");
}
function pickSimilarMusic(target, candidates) {
  const targetTitle = normalizeMatchText(target.alias || target.title);
  const targetArtist = normalizeMatchText(target.artist);
  let best = null;
  let bestTier = Infinity;
  for (const c of candidates) {
    const ct = normalizeMatchText(c.title);
    const ca = normalizeMatchText(c.artist);
    let tier = Infinity;
    if (ct === targetTitle && ca === targetArtist) tier = 0;
    else if (ct === targetTitle) tier = 2;
    if (tier < bestTier) {
      bestTier = tier;
      best = c;
    }
  }
  return best;
}

// 1. JSON 模板合法性 & 沙盒协议检查
test("1. routes.json 合法且插件通过 MusicFree 沙盒编译", async () => {
  const parsed = JSON.parse(fs.readFileSync(routesExamplePath, "utf8"));
  assert.equal(Array.isArray(parsed.routes), true);
  assert.ok(parsed.routes.length >= 2);

  const plugin = compileInMusicFreeSandbox(
    createMockAxios(async () => ({ status: 200, data: {} })),
    { current: {} }
  );
  assert.equal(typeof plugin.platform, "string");
  assert.ok(plugin.platform.length > 0);
  assert.equal(typeof plugin.search, "function");
  assert.equal(typeof plugin.getMediaSource, "function");
  assert.equal(typeof plugin.getLyric, "function");
  assert.ok(Array.isArray(plugin.userVariables) && plugin.userVariables.length >= 4);
});

// 2. 并发多源搜索 + 多平台 ID 合并 + 噪声降权 + 兼容 MusicFree 前 2 条自动换源
test("2. 多源搜索合并 QQ/酷我/网易 ID 并把伴奏/Live 降权到前 2 条之外", async () => {
  const mockAxios = createMockAxios(async (cfg) => {
    if (cfg.url.includes("u.y.qq.com")) {
      return {
        status: 200,
        data: {
          req_0: {
            data: {
              body: {
                song: {
                  list: [
                    {
                      mid: "qq-live",
                      name: "晴天 (Live)",
                      singer: [{ name: "周杰伦" }],
                      album: { name: "演唱会" },
                      interval: 280,
                    },
                    {
                      mid: "0039MnYb0qxYhV",
                      name: "晴天",
                      singer: [{ name: "周杰伦" }],
                      album: { name: "叶惠美", mid: "alb1" },
                      interval: 269,
                    },
                  ],
                },
              },
            },
          },
        },
      };
    }
    if (cfg.url.includes("search.kuwo.cn")) {
      return {
        status: 200,
        data: {
          abslist: [
            {
              MUSICRID: "MUSIC_9991",
              SONGNAME: "晴天 (伴奏)",
              ARTIST: "周杰伦",
              ALBUM: "伴奏集",
              DURATION: "269",
            },
            {
              MUSICRID: "MUSIC_228908",
              SONGNAME: "晴天",
              ARTIST: "周杰伦",
              ALBUM: "叶惠美",
              DURATION: "269",
            },
          ],
        },
      };
    }
    if (cfg.url.includes("music.163.com/api/cloudsearch")) {
      return {
        status: 200,
        data: {
          result: {
            songs: [
              {
                id: 186016,
                name: "晴天",
                ar: [{ name: "周杰伦" }],
                al: { name: "叶惠美", picUrl: "https://p.example/1.jpg" },
                dt: 269000,
              },
            ],
          },
        },
      };
    }
    throw new Error("unexpected url " + cfg.url);
  });

  const plugin = compileInMusicFreeSandbox(mockAxios, { current: {} });
  const res = await plugin.search("晴天", 1, "music");
  assert.ok(res.data.length >= 3);

  // 第 1 条必须是合并了三平台 ID 的原版《晴天》
  const top1 = res.data[0];
  assert.equal(top1.title, "晴天");
  assert.equal(top1.artist, "周杰伦");
  assert.equal(top1.qqMid, "0039MnYb0qxYhV");
  assert.equal(top1.kwRid, "228908");
  assert.equal(top1.wyId, "186016");

  // 模拟 MusicFree 只切前 2 条交给 pickSimilarMusic
  const picked = pickSimilarMusic({ title: "晴天", artist: "周杰伦" }, res.data.slice(0, 2));
  assert.equal(picked?.id, top1.id);
});

// 3. 第一梯队并发竞速 + 过滤 HTML/403/超短试听流，最快有效音频流胜出
test("3. 并发竞速自动过滤 403/HTML/小文件，最快真音频流胜出", async () => {
  const mockAxios = createMockAxios(async (cfg) => {
    const url = cfg.url;
    // 上游 1：返回 403 音频链接
    if (url.includes("kgqq1/qq.php")) {
      return { status: 200, data: { code: 200, data: { url: "https://cdn.example/forbidden.mp3" } } };
    }
    // 上游 2：返回 HTML 报错页伪装 200
    if (url.includes("vkeys.cn/v2/music/tencent")) {
      return { status: 200, data: { data: { url: "https://cdn.example/html-error.mp3" } } };
    }
    // 上游 3：返回极短 2KB 空文件
    if (url.includes("wy1/wy.php")) {
      return { status: 200, data: { data: { url: "https://cdn.example/tiny.mp3" } } };
    }
    // 上游 4：酷我成功返回可播音频（纯文本 url=... 格式）
    if (url.includes("mobi.kuwo.cn")) {
      await new Promise((r) => setTimeout(r, 40));
      return { status: 200, data: "format=mp3\nurl=https://cdn.example/good-kuwo.mp3\n" };
    }
    // 上游 5：卡死慢源（2.5 秒后才回）
    if (url.includes("haitangw.cc")) {
      await new Promise((r) => setTimeout(r, 2500));
      return { status: 200, data: { data: { url: "https://cdn.example/slow.mp3" } } };
    }
    // 其他内置线路模拟失败
    if (url.includes("vkeys.cn/v2/music/netease")) {
      throw new Error("ECONNRESET");
    }
    // 探活请求校验
    if (url === "https://cdn.example/forbidden.mp3") {
      return { status: 403, headers: { "content-type": "audio/mpeg" }, data: Buffer.alloc(0) };
    }
    if (url === "https://cdn.example/html-error.mp3") {
      return {
        status: 200,
        headers: { "content-type": "text/html" },
        data: Buffer.from("<html>403</html>"),
      };
    }
    if (url === "https://cdn.example/tiny.mp3") {
      return {
        status: 206,
        headers: { "content-type": "audio/mpeg", "content-range": "bytes 0-1023/2048" },
        data: Buffer.alloc(1024),
      };
    }
    if (url === "https://cdn.example/good-kuwo.mp3") {
      return {
        status: 206,
        headers: { "content-type": "audio/mpeg", "content-range": "bytes 0-1023/4200000" },
        data: Buffer.alloc(1024, 0xff),
      };
    }
    if (url.includes("music.163.com/song/media/outer/url")) {
      return { status: 404, headers: { "content-type": "text/html" }, data: Buffer.from("Not Found") };
    }
    return { status: 404, headers: {}, data: Buffer.alloc(0) };
  });

  const plugin = compileInMusicFreeSandbox(mockAxios, { current: {} });
  const start = Date.now();
  const src = await plugin.getMediaSource(
    { id: "qq_1", title: "晴天", artist: "周杰伦", qqMid: "mid1", wyId: "186016", kwRid: "228908" },
    "high"
  );
  const elapsed = Date.now() - start;
  assert.equal(src?.url, "https://cdn.example/good-kuwo.mp3");
  assert.ok(elapsed < 1000, "快源胜出不应被 2.5s 慢源阻塞，实际耗时: " + elapsed + "ms");
});

// 4. 熔断器：同一线路连续失败 2 次自动进入冷却，不再重复打请求
test("4. 坏源连续失败 2 次后触发熔断跳过", async () => {
  let qqHits = 0;
  const mockAxios = createMockAxios(async (cfg) => {
    if (cfg.url.includes("kgqq1/qq.php")) {
      qqHits += 1;
      throw new Error("ECONNREFUSED");
    }
    throw new Error("fail");
  });

  const plugin = compileInMusicFreeSandbox(mockAxios, {
    current: { enableBilibiliFallback: "false" },
  });
  const item = {
    id: "qq_only",
    title: "测试歌",
    artist: "歌手",
    qqMid: "midX",
    wyId: "wyX",
    kwRid: "kwX",
  };
  await plugin.getMediaSource(item, "standard");
  await plugin.getMediaSource(item, "standard");
  const hitsAfter2 = qqHits;
  await plugin.getMediaSource(item, "standard");
  assert.equal(hitsAfter2, 2);
  assert.equal(qqHits, 2, "第 3 次调用时熔断应生效，不再命中元力 QQ");
});

// 5. 第二梯队跨平台补搜 ID（原歌只有 QQ ID 且 QQ 全挂，自动补搜酷我并播放）
test("5. 单平台 ID 失败时自动触发第二梯队跨平台补搜并播放", async () => {
  const mockAxios = createMockAxios(async (cfg) => {
    const u = cfg.url;
    if (u.includes("kgqq1/qq.php") || u.includes("vkeys.cn")) {
      throw new Error("qq down");
    }
    if (u.includes("search.kuwo.cn")) {
      return {
        status: 200,
        data: {
          abslist: [
            {
              MUSICRID: "MUSIC_777888",
              SONGNAME: "稻香",
              ARTIST: "周杰伦",
              ALBUM: "魔杰座",
              DURATION: "223",
            },
          ],
        },
      };
    }
    if (u.includes("music.163.com/api/cloudsearch")) {
      return { status: 200, data: { result: { songs: [] } } };
    }
    if (u.includes("mobi.kuwo.cn") && u.includes("rid=777888")) {
      return { status: 200, data: "url=https://cdn.example/daoxiang-kw.mp3" };
    }
    if (u === "https://cdn.example/daoxiang-kw.mp3") {
      return {
        status: 206,
        headers: { "content-type": "audio/mpeg", "content-range": "bytes 0-1023/3500000" },
        data: Buffer.alloc(1024, 0xaa),
      };
    }
    throw new Error("other failed: " + u);
  });

  const plugin = compileInMusicFreeSandbox(mockAxios, { current: { enableBilibiliFallback: "false" } });
  const src = await plugin.getMediaSource(
    { id: "qq_only", title: "稻香", artist: "周杰伦", qqMid: "mid-daoxiang" },
    "standard"
  );
  assert.equal(src?.url, "https://cdn.example/daoxiang-kw.mp3");
});

// 6. 第三梯队 B 站音频终极保底 + 开关控制
test("6. 三平台全挂时自动触发 B 站音频保底（过滤短视频/翻唱，选原版 DASH 并带 Referer）", async () => {
  let biliCalled = false;
  const mockAxios = createMockAxios(async (cfg) => {
    const u = cfg.url;
    if (u.includes("finger/spi")) {
      return { status: 200, data: { code: 0, data: { b_3: "test-buvid3", b_4: "test-buvid4" } } };
    }
    if (u.includes("search/type")) {
      biliCalled = true;
      return {
        status: 200,
        data: {
          code: 0,
          data: {
            result: [
              { bvid: "BV1short", title: "夜曲片段", author: "路人", duration: "0:15" },
              { bvid: "BV1cover", title: "夜曲 周杰伦 吉他翻唱版", author: "翻唱UP", duration: "3:40" },
              {
                bvid: "BV1orig",
                title: "周杰伦 - 夜曲 官方原版无损",
                author: "官方音乐",
                duration: "3:46",
              },
            ],
          },
        },
      };
    }
    if (u.includes("web-interface/view")) {
      assert.equal(cfg.params?.bvid, "BV1orig");
      return { status: 200, data: { code: 0, data: { cid: 556677 } } };
    }
    if (u.includes("x/player/playurl")) {
      assert.equal(cfg.params?.cid, 556677);
      return {
        status: 200,
        data: {
          code: 0,
          data: {
            dash: {
              audio: [
                { bandwidth: 64000, baseUrl: "https://upos.bilivideo.com/low.m4s" },
                { bandwidth: 192000, baseUrl: "https://upos.bilivideo.com/high.m4s" },
                { bandwidth: 320000, baseUrl: "https://upos.bilivideo.com/super.m4s" },
              ],
            },
          },
        },
      };
    }
    if (u === "https://upos.bilivideo.com/super.m4s") {
      assert.equal(cfg.headers?.referer, "https://www.bilibili.com/video/BV1orig");
      return {
        status: 206,
        headers: { "content-type": "audio/mp4", "content-range": "bytes 0-1023/5120000" },
        data: Buffer.alloc(1024, 0x11),
      };
    }
    throw new Error("music platform down: " + u);
  });

  // 6a: 关闭 B 站兜底时不触发
  const varsRef = { current: { enableBilibiliFallback: "false" } };
  const pluginOff = compileInMusicFreeSandbox(mockAxios, varsRef);
  const resOff = await pluginOff.getMediaSource(
    { id: "qq_yq", title: "夜曲", artist: "周杰伦", qqMid: "m1", wyId: "w1", kwRid: "k1" },
    "super"
  );
  assert.equal(resOff, null);
  assert.equal(biliCalled, false);

  // 6b: 默认开启时命中 B 站官方原版高码率音频并附带 Referer
  varsRef.current = { enableBilibiliFallback: "true" };
  const pluginOn = compileInMusicFreeSandbox(mockAxios, varsRef);
  const resOn = await pluginOn.getMediaSource(
    { id: "qq_yq", title: "夜曲", artist: "周杰伦", qqMid: "m1", wyId: "w1", kwRid: "k1" },
    "super"
  );
  assert.equal(biliCalled, true);
  assert.equal(resOn?.url, "https://upos.bilivideo.com/super.m4s");
  assert.equal(resOn?.headers?.referer, "https://www.bilibili.com/video/BV1orig");
});

// 7. 远程路由 JSON 热更新 + extraApiTemplate 优先生效
test("7. 远程 customRoutesUrl 热更新与缓存 + extraApiTemplate 生效", async () => {
  let remoteFetchCount = 0;
  const mockAxios = createMockAxios(async (cfg) => {
    const u = cfg.url;
    if (u === "https://routes.example/routes.json") {
      remoteFetchCount += 1;
      return {
        status: 200,
        data: {
          version: 1,
          disableBuiltin: false,
          routes: [
            {
              id: "remote-vip-post",
              name: "远程热更站",
              tier: 0,
              platforms: ["qq"],
              method: "POST",
              urlTemplate: "https://hot.example/resolve/{platform}",
              bodyTemplate: '{"id":"{id}","q":"{oneQuality}"}',
              urlPaths: ["result.stream"],
            },
          ],
        },
      };
    }
    if (u === "https://hot.example/resolve/qq") {
      assert.equal(cfg.method, "POST");
      assert.deepEqual(cfg.data, { id: "mid-hot", q: "320k" });
      return { status: 200, data: { result: { stream: "https://cdn.example/hot-320.mp3" } } };
    }
    if (u === "https://cdn.example/hot-320.mp3") {
      return {
        status: 206,
        headers: { "content-type": "audio/mpeg", "content-range": "bytes 0-1023/6000000" },
        data: Buffer.alloc(1024, 0x22),
      };
    }
    if (u.startsWith("https://extra.example/api?id=mid-extra")) {
      return { status: 200, data: { url: "https://cdn.example/extra.mp3" } };
    }
    if (u === "https://cdn.example/extra.mp3") {
      return {
        status: 206,
        headers: { "content-type": "audio/mpeg", "content-range": "bytes 0-1023/4000000" },
        data: Buffer.alloc(1024, 0x33),
      };
    }
    throw new Error("unused: " + u);
  });

  const varsRef = { current: { customRoutesUrl: "https://routes.example/routes.json" } };
  const plugin = compileInMusicFreeSandbox(mockAxios, varsRef);

  const r1 = await plugin.getMediaSource(
    { id: "qq_hot", title: "七里香", artist: "周杰伦", qqMid: "mid-hot" },
    "high"
  );
  assert.equal(r1?.url, "https://cdn.example/hot-320.mp3");
  // 第二次调用应命中 10 分钟内存缓存，不重复拉取 routes.json
  const r2 = await plugin.getMediaSource(
    { id: "qq_hot", title: "七里香", artist: "周杰伦", qqMid: "mid-hot" },
    "high"
  );
  assert.equal(r2?.url, "https://cdn.example/hot-320.mp3");
  assert.equal(remoteFetchCount, 1);

  // 测试 extraApiTemplate
  varsRef.current = { extraApiTemplate: "https://extra.example/api?id={id}&q={qualityLevel}" };
  const r3 = await plugin.getMediaSource(
    { id: "qq_extra", title: "兰亭序", artist: "周杰伦", qqMid: "mid-extra" },
    "standard"
  );
  assert.equal(r3?.url, "https://cdn.example/extra.mp3");
});

// 8. Range 返回 416 时自动回退 HEAD 探活避免误杀正常 CDN
test("8. 音频探活遇到 Range 416 自动回退 HEAD 校验通过", async () => {
  const methodsSeen = [];
  const mockAxios = createMockAxios(async (cfg) => {
    methodsSeen.push(cfg.method);
    if (cfg.method === "GET") {
      return { status: 416, headers: {}, data: Buffer.alloc(0) };
    }
    if (cfg.method === "HEAD") {
      return {
        status: 200,
        headers: { "content-type": "audio/mpeg", "content-length": "3800000" },
        data: Buffer.alloc(0),
      };
    }
    return { status: 404, headers: {}, data: Buffer.alloc(0) };
  });
  const plugin = compileInMusicFreeSandbox(mockAxios, { current: {} });
  const ok = await plugin.__internals.verifyAudioStream("https://cdn.example/no-range.mp3", {}, 1500);
  assert.equal(ok, true);
  assert.deepEqual(methodsSeen, ["GET", "HEAD"]);
});

const track = {
  id: "qq_A",
  title: "Sunrise",
  artist: "Artist A",
  duration: 240,
  qqMid: "A",
  wyId: "1",
  kwRid: "2",
};
const settingsUrl = "https://routes.example/config.json";
const sampleUrl = "https://media.example/mock";
const route = { id: "one", platforms: ["qq"], urlTemplate: "https://one.example/{id}/{quality}" };

function fixture(handler, vars = {}) {
  const ref = { current: { enableBilibiliFallback: "false", ...vars } };
  const plugin = compileInMusicFreeSandbox(createMockAxios(handler), ref);
  return { plugin, vars: ref.current };
}

function remote(routes = [route]) {
  return { status: 200, data: { disableBuiltin: true, routes } };
}

function validProbe() {
  return {
    status: 206,
    headers: { "content-type": "audio/mpeg", "content-range": "bytes 0-1023/91000" },
    data: Buffer.alloc(1024, 0xff),
  };
}

function fakeClock(t) {
  let at = 1000000;
  t.mock.method(Date, "now", () => at);
  return (ms) => {
    at += ms;
  };
}

test("单曲缺失或音质不可用不会熔断整条线路", async () => {
  const { plugin } = fixture(
    async (cfg) => {
      if (cfg.url === settingsUrl) return remote();
      if (cfg.url === sampleUrl) return validProbe();
      return { status: 200, data: { url: cfg.url.endsWith("standard") ? sampleUrl : null } };
    },
    { customRoutesUrl: settingsUrl }
  );
  for (const quality of ["super", "high"])
    assert.equal(await plugin.getMediaSource(track, quality), null);
  assert.equal((await plugin.getMediaSource({ ...track, qqMid: "B" }, "standard"))?.url, sampleUrl);
});

test("更换自定义模板后立即恢复，旧配置的熔断记录隔离", async () => {
  const { plugin, vars } = fixture(
    async (cfg) => {
      if (cfg.url.startsWith("https://new.example/")) return { status: 200, data: { url: sampleUrl } };
      if (cfg.url === sampleUrl) return validProbe();
      throw Error("offline");
    },
    { extraApiTemplate: "https://old.example/{platform}/{id}" }
  );
  await plugin.getMediaSource(track);
  await plugin.getMediaSource(track);
  vars.extraApiTemplate = "https://new.example/{platform}/{id}";
  assert.equal((await plugin.getMediaSource(track))?.url, sampleUrl);
});

test("补搜过滤同名不同歌手、版本不符和时长差异过大的结果", async () => {
  const source = { ...track, wyId: undefined, kwRid: undefined };
  for (const [name, artist, seconds] of [
    ["Sunrise", "Artist B", 240],
    ["Sunrise (Live)", track.artist, 240],
    ["Sunrise", track.artist, 116],
    ["Sunrise Remix", track.artist, 240],
  ]) {
    const { plugin } = fixture(async (cfg) => {
      if (cfg.url.includes("search.kuwo.cn"))
        return {
          data: {
            abslist: [{ MUSICRID: "MUSIC_777", SONGNAME: name, ARTIST: artist, DURATION: seconds }],
          },
        };
      if (cfg.url.includes("mobi.kuwo.cn")) return { status: 200, data: { url: sampleUrl } };
      if (cfg.url === sampleUrl) return validProbe();
      throw Error("offline");
    });
    assert.equal(await plugin.getMediaSource(source), null);
  }
});

test("视频全部不合格时返回空，包括无关标题、过短、过长、翻唱、同名异人", () => {
  const pick = fixture(async () => ({})).plugin.__internals.pickBestBiliVideo;
  for (const [title, duration] of [
    ["Clouds", 240],
    ["Artist A Sunrise", 12],
    ["Artist A Sunrise", 1200],
    ["Sunrise Artist A Cover", 240],
    ["Sunrise Artist B", 240],
  ]) {
    assert.equal(pick([{ title, duration, author: "Other" }], track.title, track.artist, 240), null);
  }
});

test("同名同歌手但时长冲突时保留独立结果", () => {
  const merge = fixture(async () => ({})).plugin.__internals.mergeSearchResults;
  const items = [track, { title: track.title, artist: track.artist, wyId: "11", duration: 110 }];
  assert.equal(merge(items, track.title).length, 2);
});

test("补搜和 QQ 备用请求共享总截止时间", async (t) => {
  const tick = fakeClock(t);
  const start = Date.now();
  const { plugin } = fixture(async (cfg) => {
    if (cfg.timeout === 6000 || cfg.url.includes("qq.com/")) tick(cfg.timeout);
    throw Error("timeout");
  });
  await plugin.getMediaSource({ ...track, qqMid: undefined });
  assert.ok(Date.now() - start <= 8500, "elapsed " + (Date.now() - start));
});

test("预算不足时拒绝未验证的链接", async (t) => {
  const tick = fakeClock(t);
  const { plugin } = fixture(
    async (cfg) => {
      if (cfg.url === settingsUrl) {
        tick(1900);
        return remote([{ ...route, timeoutMs: 6500 }]);
      }
      if (cfg.url === sampleUrl) return { status: 403 };
      tick(6200);
      return { status: 200, data: { url: sampleUrl } };
    },
    { customRoutesUrl: settingsUrl }
  );
  assert.equal(await plugin.getMediaSource(track), null);
});

test("HEAD 重试只使用剩余探测时间", async (t) => {
  const tick = fakeClock(t);
  const { plugin } = fixture(async (cfg) => {
    if (cfg.method === "GET") {
      tick(900);
      return { status: 416 };
    }
    return { status: cfg.timeout <= 100 ? 200 : 500, headers: { "content-length": "65536" } };
  });
  assert.equal(await plugin.__internals.verifyAudioStream(sampleUrl, {}, 1000), true);
});

test("远端结构异常、空禁用规则、超时都恢复旧配置并退避", async (t) => {
  const tick = fakeClock(t);
  let count = 0;
  let response = remote();
  const { plugin } = fixture(
    async () => {
      count++;
      if (!response) throw Error("timeout");
      return response;
    },
    { customRoutesUrl: settingsUrl }
  );
  const load = () => plugin.__internals.loadActiveRoutes(Date.now() + 8500);
  assert.deepEqual(await load(), [route]);
  for (const bad of [
    { data: {} },
    remote([]),
    remote([{ ...route, enabled: false }]),
    remote([{ urlTemplate: "invalid" }]),
    null,
  ]) {
    response = bad;
    tick(601000);
    const before = count;
    assert.deepEqual(await load(), [route]);
    assert.deepEqual(await load(), [route]);
    assert.equal(count, before + 1);
  }
});

test("并发刷新同一地址只请求一次，切换地址隔离旧缓存", async () => {
  let hits = 0;
  const { plugin, vars } = fixture(
    async (cfg) => {
      hits++;
      return remote([{ ...route, id: cfg.url === settingsUrl ? "old" : "new" }]);
    },
    { customRoutesUrl: settingsUrl }
  );
  const load = () => plugin.__internals.loadActiveRoutes(Date.now() + 8500);
  await Promise.all([load(), load(), load()]);
  assert.equal(hits, 1);
  vars.customRoutesUrl = "https://routes.example/other.json";
  assert.equal((await load())[0].id, "new");
});

test("同梯队最多三路并发，获胜后停止派发", async () => {
  let started = 0;
  const { plugin } = fixture(
    async (cfg) => {
      if (cfg.url === settingsUrl)
        return remote(
          Array.from({ length: 9 }, (_, i) => ({
            ...route,
            id: String(i),
            urlTemplate: "https://one.example/" + i + "/{id}",
          }))
        );
      if (cfg.url === sampleUrl) return validProbe();
      started++;
      return { status: 200, data: { url: sampleUrl } };
    },
    { customRoutesUrl: settingsUrl }
  );
  assert.equal((await plugin.getMediaSource(track))?.url, sampleUrl);
  assert.ok(started <= 3, "started " + started);
});

test("关闭探活时按需解析优先于未经校验的直链", async () => {
  const { plugin } = fixture(
    async (cfg) => {
      if (cfg.url.includes("wy1/wy.php")) return { status: 200, data: { url: sampleUrl } };
      throw Error("offline");
    },
    { verifyAudio: "false" }
  );
  assert.equal((await plugin.getMediaSource(track))?.url, sampleUrl);
});

test("JSON 模板准确保留歌名中的引号、换行与反斜线", async () => {
  const title = 'Test "A"\n\\B';
  let posted;
  const { plugin } = fixture(
    async (cfg) => {
      if (cfg.url === settingsUrl)
        return remote([{ ...route, method: "POST", bodyTemplate: '{"title":"{title}"}' }]);
      if (cfg.url === sampleUrl) return validProbe();
      posted = cfg.data;
      return { status: 200, data: { url: sampleUrl } };
    },
    { customRoutesUrl: settingsUrl }
  );
  await plugin.getMediaSource({ ...track, title });
  assert.deepEqual(posted, { title });
});

function lyricFixture() {
  let searches = 0;
  const { plugin } = fixture(async (cfg) => {
    if (cfg.url.includes("/cloudsearch/")) {
      searches++;
      return {
        data: {
          result: { songs: [{ id: 101, name: track.title, ar: [{ name: track.artist }], dt: 240000 }] },
        },
      };
    }
    if (cfg.url.includes("/api/song/lyric"))
      return {
        data: {
          lrc: { lyric: "mock" },
          tlyric: { lyric: "test translation" },
          romalrc: { lyric: "test romanization" },
          lines: [{ start: 30, original: [{ start: 30, text: "mock" }] }],
        },
      };
    if (cfg.url.includes("wy1/wy.php")) return { status: 200, data: { url: sampleUrl } };
    if (cfg.url === sampleUrl) return validProbe();
    throw Error("offline");
  });
  return { plugin, searches: () => searches };
}

test("播放补搜结果供歌词复用，不写入原收藏", async () => {
  const item = Object.freeze({ ...track, id: "kw_2", qqMid: undefined, wyId: undefined });
  const { plugin, searches } = lyricFixture();
  assert.equal((await plugin.getMediaSource(item))?.url, sampleUrl);
  assert.equal((await plugin.getMusicInfo({ ...item })).wyId, "101");
  assert.equal((await plugin.getLyric({ ...item }))?.rawLrc, "mock");
  assert.equal(searches(), 1);
});

test("歌词搜索、独立补搜、原文、翻译、音译和原生逐字数据", async () => {
  const { plugin } = lyricFixture();
  assert.ok(plugin.supportedSearchType.includes("lyric"));
  const res = await plugin.search(track.title, 1, "lyric");
  assert.equal(res.data[0]?.wyId, "101");
  const lyric = await plugin.getLyric({ title: track.title, artist: track.artist });
  assert.equal(lyric?.translation, "test translation");
  assert.equal(lyric?.romanization, "test romanization");
  assert.equal(lyric?.lines?.[0].original[0].text, "mock");
});

test("无可信歌词匹配时交给客户端", async () => {
  const { plugin } = lyricFixture();
  assert.equal(await plugin.getLyric({ title: track.title, artist: "Someone Else" }), null);
});

test("歌词补搜后，纯视频条目和合并过详情的收藏保持自己的播放入口", async () => {
  const calls = [];
  const { plugin } = fixture(async (cfg) => {
    calls.push(cfg.url);
    if (cfg.url.includes("/cloudsearch/"))
      return {
        data: {
          result: { songs: [{ id: 101, name: track.title, ar: [{ name: track.artist }], dt: 240000 }] },
        },
      };
    if (cfg.url.includes("/api/song/lyric")) return { data: { lrc: { lyric: "mock" } } };
    throw Error("offline");
  });
  const item = { title: track.title, artist: track.artist, bvid: "BVexample", id: "bili_BVexample" };
  assert.equal((await plugin.getLyric(item)).rawLrc, "mock");
  calls.length = 0;
  const details = await plugin.getMusicInfo(item);
  await plugin.getMediaSource({ ...item, ...details });
  assert.ok(calls[0]?.includes("web-interface/view"));
  assert.equal(details.wyId, undefined);
});

test("Windows 风格沙盒没有定时器、取消控制器时支持旧收藏和歌词", async () => {
  const env = { userVariables: { enableBilibiliFallback: "false" }, os: "windows", capabilities: {} };
  const ax = createMockAxios(async (cfg) => {
    if (cfg.url.includes("/api/song/lyric"))
      return { data: { lrc: { lyric: "mock" }, lines: [{ start: 10, original: "mock" }] } };
    if (cfg.url.includes("wy1/wy.php")) return { status: 200, data: { url: sampleUrl } };
    if (cfg.url === sampleUrl) return validProbe();
    throw Error("offline");
  });
  const mod = { exports: {} };
  Function(
    "require",
    "module",
    "env",
    "setTimeout",
    "clearTimeout",
    "AbortController",
    pluginSource
  )(() => ax, mod, env);
  const item = { id: "wy_1", wyId: "1", title: "Demo", artist: "A" };
  const lrc = await mod.exports.getLyric(item);
  assert.equal(lrc.rawLrc, "mock");
  assert.equal(lrc.lines, undefined);
  assert.equal((await mod.exports.getMediaSource(item))?.url, sampleUrl);
});

test("结构化歌词使用曲目起点的毫秒时间，乱序时回退到普通歌词", async () => {
  const word = { start: 1000, end: 1100, text: "demo" };
  const lines = [{ start: 1000, end: 1200, original: [word] }];
  const { plugin } = fixture(async () => ({ data: { lrc: { lyric: "mock" }, lines } }));
  const valid = await plugin.getLyric(track);
  assert.deepEqual(valid.lines, lines);
  lines.push({ start: 20, original: "bad" });
  assert.equal((await plugin.getLyric(track)).lines, undefined);
  lines.pop();
  lines[0].translation = [{ start: 500, text: "early" }];
  assert.equal((await plugin.getLyric(track)).lines, undefined);
});

test("无效远端路由字段不能覆盖当前可用配置", async (t) => {
  const tick = fakeClock(t);
  let response = remote();
  const { plugin } = fixture(async () => response, { customRoutesUrl: settingsUrl });
  const load = () => plugin.__internals.loadActiveRoutes(Date.now() + 8500);
  assert.deepEqual(await load(), [route]);
  for (const bad of [
    { tier: "bad" },
    { urlTemplate: "https://" },
    { urlPaths: 123 },
    { audioHeaders: "bad" },
    { timeoutMs: "Infinity" },
  ]) {
    tick(601000);
    response = remote([{ ...route, ...bad }]);
    assert.deepEqual(await load(), [route]);
  }
});

test("关闭逐字能力时对没有普通歌词的响应返回空", async () => {
  const env = { userVariables: {}, os: "windows" };
  const ax = createMockAxios(async () => ({ data: { lines: [{ start: 1000, original: "mock" }] } }));
  const mod = { exports: {} };
  Function("require", "module", "env", pluginSource)(() => ax, mod, env);
  assert.equal(await mod.exports.getLyric(track), null);
});

test("客户端订阅的插件仅导出 MusicFree 公共接口", () => {
  const mod = { exports: {} };
  Function("require", "module", "env", pluginSource)(() => createMockAxios(async () => ({})), mod, {});
  assert.equal(mod.exports.__internals, undefined);
});

const helpers = () => fixture(async () => ({})).plugin.__internals;
const original = { title: "晴天", artist: "周杰伦", duration: 240, album: "叶惠美" };
const studio = { ...original, qqMid: "A" };
const alternate = { ...original, qqMid: "B", duration: 310, album: "巡演" };
const unknown = { ...original, wyId: "1", duration: 0, album: "" };

test("同录音在不同来源、顺序及插件重载下使用相同主键", () => {
  const wy = { ...original, wyId: "1" };
  const id = rows => helpers().mergeSearchResults(rows, "晴天")[0].id;
  for (const rows of [[studio], [wy, studio], [studio, wy], [{ ...original, kwRid: "2" }]]) {
    assert.equal(id(rows), id([wy]));
  }
  assert.notEqual(id([studio]), id([alternate]));
  const merge = helpers().mergeSearchResults;
  assert.equal(merge([wy], "")[0].id, merge([{ ...studio, duration: 241 }, wy], "")[0].id);
});

test("未知时长不随机归入任一版本，唯一专辑可以消歧", () => {
  for (const rows of [[studio, alternate, unknown], [unknown, alternate, studio], [alternate, unknown, studio]]) {
    const out = helpers().mergeSearchResults(rows, "晴天");
    assert.equal(out.length, 3);
    assert.equal(new Set(out.map(x => x.id)).size, 3);
    assert.equal(out.find(x => x.wyId).qqMid, undefined);
  }
  const out = helpers().mergeSearchResults([studio, alternate, { ...unknown, album: "巡演" }], "");
  assert.equal(out.find(x => x.wyId).qqMid, "B");
});

test("歌词及播放补搜不在不确定的版本间猜测", () => {
  const pick = helpers().selectRecording;
  assert.equal(pick(unknown, [studio, alternate]), null);
  assert.equal(pick({ ...unknown, album: "巡演" }, [studio, alternate]), alternate);
  assert.equal(pick(original, [alternate, studio]), studio);
  assert.equal(pick(original, [{ ...alternate, duration: 0 }]), null);
});

test("短歌名须完整出现，支持书名号、作者和音质标注", () => {
  const pick = helpers().pickBestBiliVideo;
  const ok = (title, song) => !!pick([{ title, author: "周杰伦", duration: 240 }], song, "周杰伦", 240);
  for (const title of ["晴天", "周杰伦 - 晴天", "周杰伦《晴天》", "雨过天晴", "晴天 周杰伦"]) {
    assert.equal(ok(title, "晴"), false);
  }
  assert.equal(ok("周杰伦 - 夜曲 官方原版无损", "夜曲"), true);
  assert.equal(ok("【无损】周杰伦《晴》", "晴"), true);
  assert.equal(ok("晴天", "晴天"), true);
  assert.equal(ok("夜曲集", "夜曲"), false);
});

test("同平台不同 ID 不互相覆盖，跨平台缺时长时主键不依赖来源", () => {
  const a = { ...unknown, wyId: "2" };
  const b = { ...unknown, wyId: undefined, qqMid: "C" };
  const merge = helpers().mergeSearchResults;
  assert.equal(merge([a], "")[0].id, helpers().mergeSearchResults([b], "")[0].id);
  const out = merge([unknown, a], "");
  assert.equal(out.length, 2);
  assert.equal(new Set(out.map(x => x.id)).size, 2);
  assert.deepEqual(out.map(x => x.wyId).sort(), ["1", "2"]);
});

test("短歌名不能只命中歌手名字或较长歌名，保留带分隔符的标题", () => {
  const pick = helpers().pickBestBiliVideo;
  const candidate = title => [{ title, author: "晴子", duration: 200 }];
  assert.equal(pick(candidate("晴子 - 明天"), "晴", "晴子", 200), null);
  assert.ok(pick(candidate("晴子 - 晴 | 官方"), "晴", "晴子", 200));
});

test("按时长分组不改变同分的搜索顺序，也不改写输入", () => {
  const rows = [alternate, studio];
  const before = JSON.stringify(rows);
  const out = helpers().mergeSearchResults(rows, "晴天");
  assert.deepEqual(out.map(x => x.qqMid), ["B", "A"]);
  assert.equal(JSON.stringify(rows), before);
});

const sampleSong = { id: 22, name: "风", ar: [{ name: "甲" }], dt: 180000 };
test("分类搜索：专辑能打开且保留曲序和路由字段", async () => {
  const { plugin } = fixture(async cfg => {
    if (cfg.url.includes("kuwo")) throw Error("offline");
    if (cfg.url.includes("cloudsearch")) {
      assert.equal(cfg.params.type, 10);
      return { data: { result: { albums: [{ id: 7, name: "风之章", artist: { name: "甲" } }] } } };
    }
    return { data: { album: { songs: [sampleSong, { id: 3, name: "雪", duration: 80000 }] } } };
  });
  for (const type of ["album", "playlist", "artist"]) assert.ok(plugin.supportedSearchType.includes(type));
  const [album] = (await plugin.search("风", 1, "album")).data;
  assert.equal(album.artist, "甲");
  const result = await plugin.getAlbumInfo(album, 1);
  assert.deepEqual(result.musicList.map(x => x.wyId), ["22", "3"]);
  assert.equal(result.musicList[0].duration, 180);
  assert.equal(result.musicList[1].album, "风之章");
  assert.equal((await plugin.getAlbumInfo(album, 2)).musicList.length, 0);
});

test("分类搜索：新旧歌单接口、分页补齐和原始顺序", async () => {
  const { plugin } = fixture(async cfg => {
    if (cfg.url.includes("kuwo")) return { data: {} };
    if (cfg.url.includes("cloudsearch")) return { data: { result: { playlists: [{ id: 8, name: "合集" }] } } };
    if (cfg.url.includes("playlist/detail")) return { data: { playlist: {
      tracks: [sampleSong], trackIds: Array.from({ length: 22 }, (_, i) => ({ id: i + 1 }))
    } } };
    return { data: { songs: [{ ...sampleSong, id: 21 }] } };
  });
  for (const type of ["sheet", "playlist"]) {
    const [sheet] = (await plugin.search("合集", 1, type)).data;
    const method = type === "sheet" ? "getMusicSheetInfo" : "getPlaylistInfo";
    const result = await plugin[method](sheet, 2);
    assert.deepEqual(result.musicList.map(x => x.wyId), ["21", "22"]);
    assert.ok(result.isEnd);
  }
});

test("分类搜索：酷我歌手作品、专辑列表与单源失败", async () => {
  const { plugin } = fixture(async cfg => {
    if (!cfg.url.includes("kuwo")) throw Error("offline");
    if (cfg.params.stype === "albumlist") return { data: { albumlist: [{ id: "9", name: "专辑" }] } };
    if (cfg.params.stype === "artist2music") return { data: { musiclist: [{ musicrid: "MUSIC_33", name: "歌", duration: "61" }] } };
    return { data: "{'abslist':[{'ARTISTID':'1','ARTIST':'甲'}],'TOTAL':'1'}" };
  });
  const [artist] = (await plugin.search("甲", 1, "artist")).data;
  assert.equal(artist.name, "甲");
  assert.equal((await plugin.getArtistWorks(artist, 1, "music")).data[0].kwRid, "33");
  assert.equal((await plugin.getArtistWorks(artist, 1, "album")).data[0].title, "专辑");
});

test("分类搜索：网易歌手接口不可用时只展示本人专辑", async () => {
  const { plugin } = fixture(async cfg => {
    if (!cfg.url.includes("cloudsearch")) throw Error("unavailable");
    return { data: { result: { albums: [
      { id: 4, name: "作品", artists: [{ id: 12, name: "甲" }] },
      { id: 5, name: "同名", artist: { id: 6, name: "乙" } },
    ] } } };
  });
  const r = await plugin.getArtistWorks({ id: "wy_artist_12", name: "甲" }, 1, "album");
  assert.deepEqual(r.data.map(x => x.title), ["作品"]);
});

test("分类搜索：跨源同号歌单独立，酷我翻页且不拿创建人当歌手", async () => {
  const { plugin } = fixture(async cfg => {
    if (cfg.url.includes("cloudsearch")) return { data: { result: { playlists: [{ id: 11, name: "同号" }] } } };
    if (cfg.params.ft) return { data: { abslist: [{ playlistid: 11, name: "集", nickname: "创建人" }] } };
    return { data: { total: 21, musiclist: [{ id: 20 + cfg.params.pn, name: "纯音乐" }] } };
  });
  const r = await plugin.search("合集", 1, "playlist");
  assert.equal(new Set(r.data.map(x => x.id)).size, 2);
  const last = await plugin.getPlaylistInfo(r.data.find(x => x.title === "集"), 2);
  assert.equal(last.musicList[0].kwRid, "21");
  assert.equal(last.musicList[0].artist, "");
  assert.ok(last.isEnd);
});

test("分类搜索：专辑详情失败时仅接受唯一同名、同歌手且曲数一致的备用专辑", async () => {
  const album = { id: "wy_album_1", title: "原神", artist: "HOYO-MiX", worksNum: 2 };
  const { plugin } = fixture(async cfg => {
    if (cfg.url.includes("163.com")) return { data: { code: -462 } };
    if (cfg.params.ft) return { data: { albumlist: [{ id: 55, name: "原神", artist: "HOYO-MiX", musiccnt: "2" }] } };
    return { data: { songnum: 2, musiclist: [{ name: "一", id: 1 }, { name: "二", id: 2 }] } };
  });
  assert.equal((await plugin.getAlbumInfo(album, 1)).musicList.length, 2);
  for (const diff of [{ artist: "其他" }, { worksNum: 3 }]) {
    assert.equal((await plugin.getAlbumInfo({ ...album, ...diff }, 1)).musicList.length, 0);
  }
});

function qqResult(data) { return { data: { code: 0, req_0: { code: 0, data } } }; }

test("扩展目录：QQ 三分类、歌手两种作品和曲目来源", async () => {
  const { plugin } = fixture(async cfg => {
    if (!cfg.url.includes("musicu")) throw Error("offline");
    const { method, param } = cfg.data.req_0;
    if (method.includes("Search")) {
      const key = ["", "singer", "album", "songlist"][param.search_type];
      return qqResult({ body: { [key]: { list: [{ singerName: "甲", singerMID: "S1", albumMID: "A1",
        albumName: "风", dissid: "32", dissname: "风歌单", nickname: "乙" }] } } });
    }
    if (method === "GetAlbumList") return qqResult({ albumList: [{ albumMid: "A1", albumName: "风" }] });
    const song = { id: 233, mid: "Q1", name: "夏", interval: 123, singer: [{ name: "甲" }] };
    if (param.disstid === 32) return qqResult({ songlist: [song], dirinfo: { songnum: 1 } });
    if (param.singerMid === "S1" || param.albumMid === "A1") return qqResult({ songList: [{ songInfo: song }] });
    throw Error("bad params");
  });
  const find = async type => (await plugin.search("风", 1, type)).data[0];
  const artist = await find("artist");
  assert.equal(artist.name, "甲");
  assert.equal((await plugin.getArtistWorks(artist, 1, "album")).data[0].title, "风");
  assert.equal((await plugin.getArtistWorks(artist, 1, "music")).data[0].qqId, "233");
  assert.equal((await plugin.getAlbumInfo(await find("album"), 1)).musicList[0].qqMid, "Q1");
  assert.equal((await plugin.getPlaylistInfo(await find("playlist"), 1)).musicList[0].duration, 123);
});

test("扩展目录：B站分P独立、UP主作品、歌单不发B站请求", async () => {
  const calls = [];
  const { plugin } = fixture(async cfg => {
    if (!cfg.url.includes("bilibili")) throw Error("offline");
    calls.push(cfg.url);
    const v = { bvid: "BVdemo", title: "<em>原神</em>", author: "甲", mid: 9, duration: "2:03" };
    let data;
    if (cfg.url.includes("/view")) data = { pages: [{ cid: 11, part: "一" }, { cid: 12, part: "二" }] };
    else if (cfg.url.includes("/space/")) data = { list: { vlist: [v] }, page: { count: 1 } };
    else data = { result: cfg.params.search_type === "bili_user" ? [{ mid: 9, uname: "甲" }] : [v] };
    return { data: { code: 0, data } };
  }, { biliCookie: "mock" });
  await plugin.search("甲", 1, "playlist");
  assert.equal(calls.length, 0);
  const [album] = (await plugin.search("原神", 1, "album")).data;
  const songs = (await plugin.getAlbumInfo(album, 1)).musicList;
  assert.deepEqual(songs.map(x => x.cid), [11, 12]);
  assert.notEqual(songs[0].id, songs[1].id);
  assert.equal(songs[1].bvid, "BVdemo");
  const [up] = (await plugin.search("甲", 1, "artist")).data;
  assert.equal((await plugin.getArtistWorks(up, 1, "album")).data[0].id, album.id);
  assert.equal((await plugin.getArtistWorks(up, 1, "music")).data[0].duration, 123);
});

test("扩展目录：跨源同专辑保留备用入口，现场版、不同曲数独立", async () => {
  const { plugin } = fixture(async cfg => {
    if (cfg.url.includes("cloudsearch")) return { data: { result: { albums: [
      { id: 1, name: "夏", size: 1, artist: { name: "甲" } }] } } };
    if (!cfg.url.includes("kuwo")) throw Error("offline");
    if (cfg.params.ft) return { data: { albumlist: [
      { id: 2, name: "夏", artist: "甲", musiccnt: 1 }, { id: 3, name: "夏 (Live)", artist: "甲", musiccnt: 1 },
      { id: 4, name: "夏", artist: "甲", musiccnt: 3 }] } };
    return { data: { songnum: 1, musiclist: [{ id: 5, name: "夏" }] } };
  });
  const r = await plugin.search("夏", 1, "album");
  assert.equal(r.data.length, 3);
  assert.equal((await plugin.getAlbumInfo(r.data[0], 1)).musicList[0].kwRid, "5");
});

test("扩展目录：跨页同歌手不重复，第一页刷新不沿用旧查询", async () => {
  const { plugin } = fixture(async cfg => {
    if (cfg.url.includes("cloudsearch")) return { data: { result: { artists: cfg.params.offset ? [] :
      [{ id: 1, name: "HOYO-MiX" }], artistCount: 1 } } };
    if (cfg.url.includes("kuwo")) return { data: { abslist: cfg.params.pn ?
      [{ ARTISTID: 2, ARTIST: "HOYO-MiX" }, { ARTISTID: 3, ARTIST: "乙" }] :
      [{ ARTISTID: 4, ARTIST: "甲" }], TOTAL: 22 } };
    throw Error("offline");
  });
  const search = async page => (await plugin.search("原神", page, "artist")).data.map(x => x.name);
  assert.deepEqual(await search(1), ["HOYO-MiX", "甲"]);
  assert.deepEqual(await search(2), ["乙"]);
  assert.deepEqual(await search(2), ["乙"]);
  assert.deepEqual(await search(1), ["HOYO-MiX", "甲"]);
});

test("扩展目录：QQ歌单备用格式、同名不同创建者分别保留", async () => {
  const { plugin } = fixture(async cfg => {
    if (cfg.url.includes("cloudsearch")) return { data: { result: { playlists: [
      { id: 1, name: "收藏", creator: { nickname: "甲" }, trackCount: 50 }] } } };
    if (!cfg.url.includes("musicu")) throw Error("offline");
    if (cfg.data.req_0.method.endsWith("Desktop")) return qqResult({ body: {} });
    return qqResult({ body: { item_songlist: [
      { tid: 5, title: "收藏", song_cnt: 50, nickname: "甲" },
      { tid: 6, title: "收藏", song_cnt: 50, nickname: "乙" }] } });
  });
  const r = await plugin.search("收藏", 1, "playlist");
  assert.deepEqual(r.data.map(x => x.artist), ["甲", "乙"]);
  assert.equal(r.data[0].catalogAlternates[0].id, "qq_playlist_5");
});

test("扩展目录：UP 主空间不可用时只接受相同 mid 的投稿", async () => {
  const { plugin } = fixture(async cfg => {
    if (!cfg.url.includes("search/type")) throw Error("offline");
    return { data: { data: { result: [{ mid: 42, bvid: "BVyes", title: "作品" },
      { mid: 99, bvid: "BVno", title: "同名" }] } } };
  }, { biliCookie: "mock" });
  const r = await plugin.getArtistWorks({id:"bili_artist_42", name:"甲"}, 1, "music");
  assert.deepEqual(r.data.map(x => x.bvid), ["BVyes"]);
});
