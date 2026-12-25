import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createReader, discover, scan } from "../scripts/discover.mjs";
import { maintain, readState, updateHome } from "../scripts/maintain.mjs";
import {
  checkConfig,
  publicFile,
  parseSubscription,
  inspectPlugin,
  selectPlugins,
} from "../scripts/validate.mjs";

const one = "https://raw.githubusercontent.com/demo/test/main/one.js";
const two = "https://raw.githubusercontent.com/demo/other/main/two.js";
const own = { name: "聚合兜底路由", version: "2.0.0", url: "https://example.org/local.js" };
const source = 'module.exports = {platform:"Demo",version:"1.2.0",async search(){},getLyric:()=>null};';
const settings = {
  plugins: [one],
  subscriptions: [],
  ignored: [],
  extraHosts: [],
  approved: [],
  discover: false,
};
const projectFile = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("默认设置、内置插件元数据与协议兼容", () => {
  checkConfig(JSON.parse(projectFile("config/sources.json")));
  const plugin = inspectPlugin(projectFile("plugins/fallback-router.js"));
  assert.equal(plugin.name, own.name);
  assert.match(plugin.version, /^\d+\.\d+\.\d+/);
  for (const method of ["search", "getLyric", "getMediaSource", "getMusicInfo"])
    assert.ok(plugin.methods.includes(method));
});

test("静态解析顶层常量、简写字段及二次导出，不执行第三方代码", () => {
  const script =
    'throw Error("never run");const name="Demo";function search() {} const plugin={platform:name,search};module.exports=plugin;';
  assert.deepEqual(inspectPlugin(script), { name: "Demo", version: "0.0.0", methods: ["search"] });
  assert.deepEqual(inspectPlugin(source).methods, ["search", "getLyric"]);
  for (const text of [
    "<html>error</html>",
    "/* " + source + " */",
    source.replace('"Demo"', "load()"),
    source.replace("1.2.0", "x.y.z"),
    source.replace("Demo", "本地"),
    "module.exports={}",
  ]) {
    assert.throws(() => inspectPlugin(text));
  }
});

test("订阅去重、拒绝空列表并隔离路由配置", () => {
  const raw = JSON.stringify({ plugins: [{ url: one }, { url: one }, { url: null }, { url: two }] });
  assert.deepEqual(parseSubscription("\ufeff" + raw), [one, two]);
  for (const text of [projectFile("config/routes.json"), "[]", '{"plugins":[]}', "not json"])
    assert.throws(() => parseSubscription(text));
});

test("默认只接受公开文件链接，额外域名需显式配置", () => {
  for (const url of [
    one.replace("https:", "http:"),
    one + "?key=demo",
    one + "#fragment",
    "https://127.0.0.1/file.js",
    "https://example.org/file.js",
  ]) {
    assert.throws(() => publicFile(url, "js"));
  }
  assert.equal(publicFile(own.url, "js", ["example.org"]), own.url);
  assert.throws(() => checkConfig({ ...settings, extraHosts: ["127.0.0.1"] }));
});

test("候选同名按语义版本选取，合入后仅跟踪已确认的地址", () => {
  const files = new Map([
    [one, { name: "Demo", url: one, version: "1.9.0" }],
    [two, { name: "Demo", url: two, version: "1.10.0" }],
  ]);
  const result = selectPlugins(own, settings, files, []);
  assert.deepEqual(result.plugins, [own]);
  assert.deepEqual(result.candidates, [files.get(two)]);
  const accepted = { ...settings, approved: [{ name: "Demo", url: one }] };
  assert.deepEqual(selectPlugins(own, accepted, files, []).plugins, [own, files.get(one)]);
  assert.throws(() =>
    checkConfig({ ...accepted, approved: [...accepted.approved, { name: "Demo", url: two }] })
  );
});

test("故障沿用上次订阅，撤销选择后生效，拒绝跨地址继承和隐式替换", () => {
  const cfg = { ...settings, approved: [{ name: "Demo", url: one }] };
  const old = [own, { name: "Demo", version: "1.0.0", url: one }];
  assert.deepEqual(selectPlugins(own, cfg, new Map(), old).plugins, old);
  assert.deepEqual(selectPlugins(own, settings, new Map(), old).plugins, [own]);
  assert.deepEqual(selectPlugins(own, { ...cfg, ignored: [one] }, new Map(), old).plugins, [own]);
  const changed = new Map([[one, { name: "Other", version: "9.0.0", url: one }]]);
  assert.deepEqual(selectPlugins(own, cfg, changed, old).plugins, [own]);
  assert.deepEqual(
    selectPlugins(own, { ...cfg, approved: [{ name: "Demo", url: two }] }, new Map(), old).plugins,
    [own]
  );
});

const catalog = "https://raw.githubusercontent.com/demo/demo/main/plugins.json";
function input(overrides = {}) {
  return {
    config: settings,
    previous: [],
    prior: readState(""),
    repository: "test/AutoHub",
    branch: "main",
    source: projectFile("plugins/fallback-router.js").replace(
      /PLUGIN_VERSION = "[^"]+"/,
      'PLUGIN_VERSION = "2.0.0"'
    ),
    search: false,
    reader: { file: async () => source },
    ...overrides,
  };
}

test("首次发布、合并提案后激活、连续故障后恢复", async () => {
  const first = await maintain(input());
  assert.equal(first.manifest.plugins.length, 1);
  assert.equal(
    first.manifest.plugins[0].url,
    "https://raw.githubusercontent.com/test/AutoHub/main/plugins/fallback-router.js"
  );
  assert.equal(first.candidates.length, 1);
  assert.equal(first.proposed.approved[0].url, one);
  const ready = await maintain(input({ config: first.proposed, previous: first.manifest.plugins }));
  assert.equal(ready.candidates.length, 0);
  assert.equal(ready.manifest.plugins.length, 2);
  let prior = readState(ready.report);
  for (const count of [1, 2]) {
    const offline = await maintain(
      input({
        config: first.proposed,
        prior,
        previous: ready.manifest.plugins,
        reader: {
          file: async () => {
            throw Error("offline");
          },
        },
      })
    );
    assert.deepEqual(offline.manifest, ready.manifest);
    prior = readState(offline.report);
    assert.equal(prior.failures[one], count);
  }
  const back = await maintain(
    input({ prior, config: first.proposed, previous: ready.manifest.plugins })
  );
  assert.ok(back.report.includes("已恢复"));
  assert.deepEqual(readState(back.report).failures, {});
});

test("同地址内容变为 HTML、名称变化或版本回退时暂停", async () => {
  const cfg = { ...settings, approved: [{ name: "Demo", url: one }] };
  for (const text of [
    "<html></html>",
    source.replace("Demo", "New"),
    source.replace("1.2.0", "0.9.0"),
  ]) {
    const result = await maintain(
      input({
        config: cfg,
        previous: [{ name: "Demo", version: "1.0.0", url: one }],
        reader: { file: async () => text },
      })
    );
    assert.equal(result.manifest.plugins.length, 1);
    assert.equal(result.candidates.length, 0);
  }
});

test("订阅和独立链接合并后只读一次，识别恢复与删除", async () => {
  const cfg = { ...settings, subscriptions: [catalog] };
  const hits = [];
  const reader = {
    file: async (url) => {
      hits.push(url);
      if (url === catalog) return JSON.stringify({ plugins: [{ url: one }, { url: two }] });
      return url === one ? source : source.replace("Demo", "Two");
    },
  };
  const first = await maintain(input({ reader, config: cfg }));
  assert.deepEqual(hits, [catalog, one, two]);
  const second = await maintain(
    input({
      prior: readState(first.report),
      config: cfg,
      reader: {
        file: async (url) => (url === catalog ? JSON.stringify({ plugins: [{ url: one }] }) : source),
      },
    })
  );
  assert.ok(second.report.includes("移除 1 项"));
  assert.equal(second.candidates.length, 1);
});

test("搜索结果过滤自身、分叉、归档和测试目录，服务故障时保留候选", async () => {
  const repo = { full_name: "demo/plugin", default_branch: "master" };
  const reader = {
    api: async (path) =>
      path.startsWith("/search/")
        ? {
            items: [
              repo,
              { ...repo, full_name: "test/AutoHub" },
              { ...repo, fork: true },
              { ...repo, archived: true },
            ],
          }
        : {
            tree: [
              { type: "blob", size: 221, path: "dist/simple/index.js" },
              { type: "blob", size: 100, path: "plugins.json" },
              { type: "blob", size: 100, path: "tests/example.js" },
              { type: "blob", size: 2300000, path: "huge.js" },
            ],
          },
    file: async () => source,
  };
  const items = await discover(reader, "test/AutoHub", []);
  assert.equal(items.length, 2);
  assert.ok(items.some((url) => url.endsWith("/dist/simple/index.js")));
  const result = await maintain(
    input({
      config: { ...settings, plugins: [], discover: true },
      search: true,
      prior: { ...readState(""), discovery: [one] },
      reader: {
        file: reader.file,
        api: async () => {
          throw Error("offline");
        },
      },
    })
  );
  assert.equal(result.candidates.length, 1);
  assert.ok(result.report.includes("搜索异常"));
});

test("文件读取限制体积，不跟随跳转，不向第三方传 GitHub 认证", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    calls.push({ url, opts });
    if (url.startsWith("https://api.github.com/")) return new Response("", { status: 503 });
    if (url.includes("large.js")) return new Response("a".repeat(1024 * 1024 + 1));
    return new Response(source);
  });
  const reader = createReader();
  assert.equal(await reader.file(one), source);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].opts.headers.Authorization, undefined);
  assert.equal(calls[1].opts.redirect, "error");
  await assert.rejects(reader.file("https://gitee.com/demo/large.js"));
});

test("多次失败不会覆盖历史订阅，配置错误时整体中止", async () => {
  const previous = [
    {
      ...own,
      version: "3.0.0",
      url: "https://raw.githubusercontent.com/test/AutoHub/main/plugins/fallback-router.js",
    },
  ];
  await assert.rejects(maintain(input({ previous })), /版本出现回退/);
  await assert.rejects(maintain(input({ repository: undefined })), /仓库/);
  const result = await scan({ ...settings, ignored: [one] }, [], {
    file: async () => {
      throw new Error("unexpected request");
    },
  });
  assert.equal(result.problems.length, 0);
  assert.equal(result.inspected.size, 0);
});

test("连续两轮版本回退或故障也须保持暂停，等原版恢复", async () => {
  const cfg = { ...settings, approved: [{ name: "Demo", url: one }] };
  let state = await maintain(input({ config: cfg }));
  for (const text of [source.replace("1.2.0", "0.9.0"), source.replace("1.2.0", "0.9.0"), null]) {
    state = await maintain(
      input({
        config: cfg,
        prior: readState(state.report),
        previous: state.manifest.plugins,
        reader: {
          file: async () => {
            if (!text) throw Error("offline");
            return text;
          },
        },
      })
    );
    assert.equal(state.manifest.plugins.length, 1);
  }
  const restored = await maintain(
    input({ config: cfg, prior: readState(state.report), previous: state.manifest.plugins })
  );
  assert.equal(restored.manifest.plugins.length, 2);
});

test("所有项目目录读取失败时保留整张上一轮发现清单", async () => {
  const reader = {
    api: async (path) => {
      if (path.startsWith("/search/"))
        return { items: [{ full_name: "demo/test", default_branch: "main" }] };
      throw Error("offline");
    },
    file: async () => source,
  };
  const prior = { ...readState(""), discovery: [one, two] };
  const result = await maintain(
    input({ config: { ...settings, discover: true }, search: true, prior, reader })
  );
  assert.deepEqual(readState(result.report).discovery, [one, two]);
});

test("配置中的多余字段不会携带进自动生成的候选提交", () => {
  assert.throws(() =>
    checkConfig({ ...settings, approved: [{ name: "Demo", url: one }], unexpected: "demo" })
  );
});

test("来源过多时轮换处理候选，同时每轮检查正式插件与用户指定的链接", async () => {
  const links = Array.from({ length: 90 }, (_, i) => one.replace("one.js", i + ".js"));
  const cfg = { ...settings, approved: [{ name: "Demo", url: two }], subscriptions: [catalog] };
  const visits = new Set();
  const reader = {
    file: async (url) => {
      if (url === catalog) return JSON.stringify({ plugins: links.map((url) => ({ url })) });
      visits.add(url);
      return source;
    },
  };
  const first = await maintain(input({ config: cfg, reader }));
  assert.ok(visits.has(one) && visits.has(two));
  assert.ok(visits.size < links.length);
  visits.delete(two);
  await maintain(
    input({ config: cfg, reader, prior: readState(first.report), previous: first.manifest.plugins })
  );
  assert.ok(visits.has(two));
  assert.ok(links.every((url) => visits.has(url)));
});

test("内置代码更新必须升版，纯换行变动可重复发布", async () => {
  const data = input();
  const first = await maintain(data);
  const prior = readState(first.report);
  const next = { ...data, prior, previous: first.manifest.plugins };
  await maintain({ ...next, source: data.source.replace(/\r?\n/g, "\r\n") });
  await assert.rejects(maintain({ ...next, source: data.source + "\n// Edited\n" }), /版本/);
  const newer = await maintain({
    ...next,
    source: data.source.replace('PLUGIN_VERSION = "2.0.0"', 'PLUGIN_VERSION = "2.0.1"'),
  });
  assert.equal(newer.manifest.plugins[0].version, "2.0.1");
});

test("正式地址版本回退计入异常，恢复后清除失败计数", async () => {
  const cfg = { ...settings, approved: [{ name: "Demo", url: one }] };
  const first = await maintain(input({ config: cfg }));
  const failure = await maintain(
    input({
      config: cfg,
      previous: first.manifest.plugins,
      prior: readState(first.report),
      reader: { file: async () => source.replace("1.2.0", "1.0.0") },
    })
  );
  assert.equal(readState(failure.report).failures[one], 1);
  const back = await maintain(
    input({ config: cfg, previous: failure.manifest.plugins, prior: readState(failure.report) })
  );
  assert.ok(back.report.includes("已恢复"));
});

test("GitHub 路径较长或带空格的候选不会中断整轮", async () => {
  const reader = {
    api: async (path) =>
      path.startsWith("/search/")
        ? { items: [{ full_name: "demo/test", default_branch: "main" }] }
        : {
            tree: [
              { type: "blob", size: 130, path: "dist/" + "x".repeat(1024) + ".js" },
              { type: "blob", size: 130, path: "dist/a b.js" },
            ],
          },
    file: async () => source,
  };
  const result = await maintain(
    input({ search: true, config: { ...settings, discover: true }, reader })
  );
  assert.deepEqual(readState(result.report).discovery, [
    "https://raw.githubusercontent.com/demo/test/main/dist/a%20b.js",
  ]);
});

test("配置中的 approved 只允许使用规定的两个字段", () => {
  assert.throws(() => checkConfig({ ...settings, approved: [{ name: "Demo", url: one, other: 123 }] }));
});

test("同一份候选配置在远端返回顺序变化时保持一致，便于复用 PR", async () => {
  const reader = { file: async (url) => (url === one ? source : source.replace("Demo", "Another")) };
  const cfg = { ...settings, discover: true, plugins: [] };
  const run = (discovery) =>
    maintain(input({ config: cfg, reader, prior: { ...readState(""), discovery } }));
  const first = await run([one, two]);
  const second = await run([two, one]);
  assert.deepEqual(first.proposed, second.proposed);
});

test("正式发布的内置插件使用已通过测试的提交，后续更新报告保留同一份源码", async () => {
  const revision = "a".repeat(40);
  const first = await maintain(input({ revision }));
  assert.ok(first.manifest.plugins[0].url.includes("/" + revision + "/"));
  assert.equal(
    first.subscriptionUrl,
    "https://raw.githubusercontent.com/test/AutoHub/main/plugins.json"
  );
  const next = input({
    revision: "b".repeat(40),
    previous: first.manifest.plugins,
    prior: readState(first.report),
  });
  const second = await maintain(next);
  assert.deepEqual(second.manifest, first.manifest);
  await assert.rejects(maintain({ ...next, source: next.source + "\n// changed\n" }), /版本/);
  await assert.rejects(maintain({ ...next, revision: "bad/ref" }));
});

test("仓库首页只更新标记之间的摘要，保留部署步骤且可以重复生成", async () => {
  const page = "Intro\n<!-- status:start -->\nold\n<!-- status:end -->\nGuide\n";
  const result = await maintain(input());
  const updated = updateHome(page, result);
  assert.ok(updated.includes(result.subscriptionUrl));
  assert.ok(updated.startsWith("Intro\n") && updated.endsWith("\nGuide\n"));
  assert.equal(updateHome(updated, result), updated);
});
