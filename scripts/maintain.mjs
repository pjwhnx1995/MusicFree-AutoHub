import fs from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkConfig, inspectPlugin, selectPlugins, compareVersions } from "./validate.mjs";
import { createReader, discover, scan } from "./discover.mjs";

const project = new URL("../", import.meta.url);
const stateMarker = "<!-- autohub-state ";
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const read = (path) => fs.readFileSync(new URL(path, project), "utf8");

function label(value) {
  return String(value)
    .replace(/[^\p{L}\p{N} ._+\-·]/gu, " ")
    .trim();
}

function link(url) {
  const parsed = new URL(url);
  const parts = parsed.pathname.split("/").filter(Boolean);
  const file = parts.at(-1) === "index.js" ? parts.at(-2) : parts.at(-1);
  return (
    "[" +
    parsed.hostname +
    "/" +
    label(decodeURIComponentSafe(parts[0])) +
    "/" +
    label(decodeURIComponentSafe(file || "index.js")) +
    "](" +
    url +
    ")"
  );
}

function decodeURIComponentSafe(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export function readState(report) {
  const line = report.split("\n").find((line) => line.startsWith(stateMarker));
  if (!line) return { discovery: [], catalogs: {}, failures: {} };
  const data = JSON.parse(
    Buffer.from(line.slice(stateMarker.length).split(" ")[0], "base64").toString("utf8")
  );
  if (!Array.isArray(data.discovery) || !data.catalogs || !data.failures)
    throw new Error("维护报告状态损坏");
  return data;
}

function renderReport(result) {
  const { own, chosen, scanned, state, changes, subscriptionUrl, notice } = result;
  const lines = [
    "# MusicFree 订阅维护报告",
    "",
    "上次检查时间（UTC）为 " + result.time + "。",
    "",
    "正式订阅共 " +
      chosen.plugins.length +
      " 个插件，候选 " +
      chosen.candidates.length +
      " 个，异常 " +
      scanned.problems.length +
      " 项。",
    "",
    "检查范围为文件可访问性、JS 静态导出和版本。播放与歌词效果由客户端验证。",
    "",
    "两端共用的订阅地址",
    "",
    "    " + subscriptionUrl,
    "",
  ];
  if (notice) lines.push(notice, "");
  if (scanned.deferred) lines.push("本轮达到文件上限，推迟检查 " + scanned.deferred + " 项。", "");
  lines.push(
    "## 本轮变化",
    "",
    ...(changes.length ? changes.map((s) => "- " + s) : ["与上次清单一致。"]),
    "",
    "## 插件明细",
    "",
    "| 插件 | 版本 | 声明的接口 | 本轮状态 | 源码 |",
    "| --- | --- | --- | --- | --- |"
  );
  function row(item, status) {
    const methods = item.methods.map(
      (method) =>
        ({ search: "搜索", getLyric: "歌词", getMediaSource: "播放", getMusicInfo: "详情" })[method] ||
        method
    );
    lines.push(
      "| " +
        [label(item.name), item.version, methods.join("、"), status, link(item.url)].join(" | ") +
        " |"
    );
  }
  row(own, "仓库内置");
  for (const item of scanned.inspected.values()) row(item, chosen.notes.get(item.url));
  if (scanned.problems.length) {
    lines.push("", "## 异常记录", "");
    for (const issue of scanned.problems) {
      const kept = chosen.notes.get(issue.url);
      lines.push(
        "- " +
          link(issue.url) +
          " · " +
          issue.reason +
          " · 连续 " +
          state.failures[issue.url] +
          " 次" +
          (kept ? " · " + kept : "")
      );
    }
  }
  lines.push("", "## 订阅检查", "");
  for (const [url, entries] of scanned.catalogs)
    lines.push("- " + link(url) + " · " + entries.length + " 个允许的地址");
  if (!scanned.catalogs.size) lines.push("本轮有效外部订阅为 0。");
  lines.push(
    "",
    "## 候选处理",
    "",
    "在 Pull requests 查看待选清单。合并后重新生成订阅。只想接受部分插件时，先编辑候选分支的 config/sources.json，保留选中的 approved 条目。",
    "",
    stateMarker + Buffer.from(JSON.stringify(state)).toString("base64") + " -->",
    ""
  );
  return lines.join("\n");
}

export async function maintain({
  config,
  previous,
  prior,
  repository,
  branch,
  source,
  reader,
  search,
  revision,
  now = new Date(),
}) {
  checkConfig(config);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[\w.-]+$/.test(branch))
    throw new Error("需要有效的仓库与默认分支");
  if (revision && !/^[a-f0-9]{40}$/.test(revision)) throw new Error("提交标识无效");
  const root = "https://raw.githubusercontent.com/" + repository + "/";
  const base = root + branch + "/";
  const pluginPath = "/plugins/fallback-router.js";
  const own = { ...inspectPlugin(source), url: root + (revision || branch) + pluginPath };
  const sourceHash = createHash("sha256").update(source.replace(/\r\n/g, "\n")).digest("hex");
  const last = previous.find(
    (entry) => entry.name === own.name && entry.url.startsWith(root) && entry.url.endsWith(pluginPath)
  );
  if (last && compareVersions(own.version, last.version) < 0) throw new Error("本地插件版本出现回退");
  if (
    last &&
    prior.sourceHash &&
    prior.sourceHash !== sourceHash &&
    compareVersions(own.version, last.version) === 0
  )
    throw new Error("插件代码变更需要递增版本号");
  // 发布内置插件时锁定已测试的提交，后续仅更新报告的提交可继续沿用该地址。
  if (
    last &&
    revision &&
    prior.sourceHash === sourceHash &&
    /^[a-f0-9]{40}$/.test(last.url.slice(root.length, -pluginPath.length))
  )
    own.url = last.url;
  let discovery = config.discover ? prior.discovery : [];
  let notice = "";
  if (config.discover && search) {
    try {
      discovery = await discover(reader, repository, discovery);
    } catch {
      notice = "本次项目搜索异常，沿用最近成功的发现清单。";
    }
  }
  const scanned = await scan(config, discovery, reader, prior.cursor);
  const invalid = new Set(scanned.problems.filter((issue) => issue.invalid).map((issue) => issue.url));
  const chosen = selectPlugins(own, config, scanned.inspected, previous, invalid, prior.versionFloor);
  for (const url of chosen.conflicts) scanned.problems.push({ url, reason: "已确认来源校验失败" });
  const changes = [];
  const state = {
    discovery,
    catalogs: {},
    failures: {},
    versionFloor: {},
    sourceHash,
    cursor: scanned.nextCursor,
  };
  for (const url of scanned.pending) {
    if (prior.failures[url]) state.failures[url] = prior.failures[url];
  }
  // 暂停后清单不再含有旧版本号，单独保留已确认地址的历史版本基线。
  for (const item of config.approved) {
    const matches = (entry) => entry.name === item.name && entry.url === item.url;
    const latest = chosen.plugins.find(matches) || previous.find(matches);
    const version = latest?.version || prior.versionFloor?.[item.url];
    if (version) state.versionFloor[item.url] = version;
  }
  for (const [url, list] of scanned.catalogs) {
    const before = prior.catalogs[url] || [];
    const added = list.filter((item) => !before.includes(item)).length;
    const removed = before.filter((item) => !list.includes(item)).length;
    if (added || removed) changes.push(link(url) + " 新增 " + added + " 项，移除 " + removed + " 项");
    state.catalogs[url] = list;
  }
  for (const issue of scanned.problems) {
    state.failures[issue.url] = (prior.failures[issue.url] || 0) + 1;
    if (prior.catalogs[issue.url]) state.catalogs[issue.url] = prior.catalogs[issue.url];
  }
  for (const url of [...scanned.inspected.keys(), ...scanned.catalogs.keys()]) {
    if (prior.failures[url] && !state.failures[url]) changes.push(link(url) + " 已恢复");
  }
  for (const item of chosen.plugins) {
    const old = previous.find((other) => other.name === item.name);
    if (!old) changes.push(label(item.name) + " 加入订阅");
    else if (old.version !== item.version || old.url !== item.url)
      changes.push(label(item.name) + " 更新到 " + item.version);
  }
  for (const item of previous) {
    if (!chosen.plugins.some((other) => other.name === item.name))
      changes.push(label(item.name) + " 移出订阅");
  }
  const subscriptionUrl = base + "plugins.json";
  const report = renderReport({
    own,
    chosen,
    scanned,
    state,
    changes,
    notice,
    subscriptionUrl,
    time: now.toISOString(),
  });
  const manifest = { desc: "MusicFree AutoHub", plugins: chosen.plugins };
  const proposed = {
    ...config,
    approved: [...config.approved, ...chosen.candidates.map(({ name, url }) => ({ name, url }))],
  };
  checkConfig(proposed);
  return {
    report,
    manifest,
    proposed,
    candidates: chosen.candidates,
    subscriptionUrl,
    problems: scanned.problems.length,
    notice,
  };
}

export function updateHome(page, result) {
  const block = /<!-- status:start -->[\s\S]*?<!-- status:end -->/;
  if (!block.test(page)) return page;
  const status =
    "正式插件 " +
    result.manifest.plugins.length +
    " 个 · 本轮候选 " +
    result.candidates.length +
    " 个 · 异常 " +
    result.problems +
    " 项";
  const summary = [
    "<!-- status:start -->",
    "**" + status + "**",
    "",
    "两端共用的订阅地址",
    "",
    "    " + result.subscriptionUrl,
    "",
  ];
  if (result.notice) summary.push(result.notice, "");
  summary.push("<!-- status:end -->");
  return page.replace(block, summary.join("\n"));
}

function write(path, text) {
  const target = new URL(path, project);
  const temp = new URL(path + ".tmp", project);
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, target);
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const config = JSON.parse(read("config/sources.json"));
  const manifest = JSON.parse(read("plugins.json"));
  if (!Array.isArray(manifest.plugins)) throw new Error("正式清单数据异常");
  const result = await maintain({
    config,
    previous: manifest.plugins,
    prior: readState(read("REPORT.md")),
    repository: process.env.GITHUB_REPOSITORY,
    branch: process.env.DEFAULT_BRANCH || "main",
    revision: process.env.AUTOHUB_REVISION,
    source: read("plugins/fallback-router.js"),
    reader: createReader(),
    search: args.has("--discover"),
  });
  console.log("订阅地址", result.subscriptionUrl);
  console.log("正式插件", result.manifest.plugins.length, "候选", result.candidates.length);
  if (args.has("--dry-run")) {
    console.log(result.report.split(stateMarker)[0]);
    return;
  }
  const home = updateHome(read("README.md"), result);
  write("README.md", home);
  write("REPORT.md", result.report);
  write("plugins.json", json(result.manifest));
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, result.report.split(stateMarker)[0]);
  if (result.candidates.length && process.env.RUNNER_TEMP) {
    fs.writeFileSync(resolve(process.env.RUNNER_TEMP, "proposal.json"), json(result.proposed));
    const body = [
      "本次只更新来源清单。请核对各个插件的作者、地址及功能后选择要合并的条目。",
      "",
      "| 插件 | 版本 | 接口 | 来源 |",
      "| --- | --- | --- | --- |",
    ];
    for (const item of result.candidates) {
      body.push(
        "| " +
          [label(item.name), item.version, item.methods.join(", "), link(item.url)].join(" | ") +
          " |"
      );
    }
    body.push("", "合并后主分支工作流会按名称和地址重新检查。移除不需要的新增条目即可部分接受。");
    fs.writeFileSync(resolve(process.env.RUNNER_TEMP, "proposal.md"), body.join("\n") + "\n");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
