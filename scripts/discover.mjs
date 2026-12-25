import { publicFile, parseSubscription, inspectPlugin } from "./validate.mjs";

const github = "https://api.github.com";
const limit = 1024 * 1024;
const rawHost = "raw.githubusercontent.com";

async function readText(url, headers = {}) {
  const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(10000) });
  if (!response.ok || !response.body) throw new Error("HTTP " + response.status);
  const chunks = [];
  let bytes = 0;
  for await (const part of response.body) {
    bytes += part.length;
    if (bytes > limit) throw new Error("文件超过 1 MiB");
    chunks.push(part);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createReader() {
  async function api(path, raw = false) {
    const headers = { Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json" };
    if (process.env.GITHUB_TOKEN) headers.Authorization = "Bearer " + process.env.GITHUB_TOKEN;
    const text = await readText(github + path, headers);
    return raw ? text : JSON.parse(text);
  }
  async function file(url) {
    const parsed = new URL(url);
    if (parsed.hostname !== rawHost) return readText(url);
    const [, owner, repo, branch, ...parts] = parsed.pathname.split("/");
    if (!owner || !repo || !branch || !parts.length) throw new Error("GitHub 文件地址无效");
    try {
      return await api(
        "/repos/" + owner + "/" + repo + "/contents/" + parts.join("/") + "?ref=" + branch,
        true
      );
    } catch {
      return readText(url);
    }
  }
  return { api, file };
}

async function mapLimited(values, fn) {
  const output = [];
  let cursor = 0;
  async function worker() {
    while (cursor < values.length) {
      const index = cursor++;
      output[index] = await fn(values[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(values.length, 4) }, worker));
  return output;
}

export async function discover(reader, repository, previous) {
  const result = await reader.api(
    "/search/repositories?q=musicfree+plugin+in:name,description+archived:false&sort=updated&per_page=10"
  );
  if (!Array.isArray(result.items) || result.incomplete_results) throw new Error("搜索结果不完整");
  const repos = result.items.filter(
    (item) =>
      item.full_name !== repository &&
      !item.fork &&
      !item.archived &&
      /^[\w.-]+\/[\w.-]+$/.test(item.full_name) &&
      /^[\w.-]+$/.test(item.default_branch)
  );
  if (!repos.length) throw new Error("搜索结果为空");
  let completeTrees = 0;
  const groups = await mapLimited(repos, async (item) => {
    const root = "https://" + rawHost + "/" + item.full_name + "/";
    const base = root + item.default_branch + "/";
    try {
      const tree = await reader.api(
        "/repos/" +
          item.full_name +
          "/git/trees/" +
          encodeURIComponent(item.default_branch) +
          "?recursive=1"
      );
      if (!Array.isArray(tree.tree) || tree.truncated) throw new Error("目录缺失");
      const paths = tree.tree
        .filter(
          (f) =>
            f.type === "blob" &&
            f.size <= limit &&
            /^[\p{L}\p{N}_. /-]+$/u.test(f.path) &&
            !/(?:^|\/)(?:node_modules|test|tests|vendor|scripts|\.\.)(?:\/|$)/i.test(f.path)
        )
        .map((f) => f.path);
      const manifests = paths.filter((p) =>
        /(^|\/)(plugins?|subscription|subscribe|sources?)\.json$/i.test(p)
      );
      const files = paths.filter((p) => /^(?:[^/]+|(?:plugins?|dist|build|release)\/.+)\.js$/i.test(p));
      const links = [...manifests.slice(0, 2), ...files.slice(0, 3)]
        .map((p) => new URL(p, base).href)
        .filter((url) => url.length <= 1024);
      completeTrees++;
      return links;
    } catch {
      return previous.filter((url) => url.startsWith(root));
    }
  });
  if (!completeTrees) throw new Error("无法读取项目目录");
  const found = [...new Set(groups.flat())];
  if (!found.length) throw new Error("未找到候选文件");
  return found;
}

export async function scan(config, discovery, reader, cursor = 0) {
  const files = new Set();
  const problems = [];
  const catalogs = new Map();
  const skipped = new Set(config.ignored);
  const hosts = config.extraHosts;
  const add = (url) => {
    if (!skipped.has(url)) files.add(url);
  };
  for (const { url } of config.approved) add(url);
  for (const url of config.plugins) add(publicFile(url, "js", hosts));
  const priorityCount = files.size;
  const subscriptions = new Set(config.subscriptions.map((url) => publicFile(url, "json", hosts)));
  for (const link of discovery) {
    if (link.toLowerCase().endsWith(".json")) subscriptions.add(publicFile(link, "json", hosts));
    else add(publicFile(link, "js", hosts));
  }
  const lists = await mapLimited([...subscriptions], async (url) => {
    try {
      const urls = parseSubscription(await reader.file(url), hosts);
      return { url, urls };
    } catch {
      return { url, urls: null };
    }
  });
  for (const { url, urls } of lists) {
    if (!urls) problems.push({ url, reason: "订阅读取或格式异常" });
    else {
      catalogs.set(url, urls);
      urls.forEach(add);
    }
  }
  // 已确认来源与单独指定的链接每轮检查。其余候选从上次结束处继续。
  const ordered = [...files];
  const pool = ordered.slice(priorityCount).sort();
  const start = pool.length ? cursor % pool.length : 0;
  const capacity = Math.max(10, 80 - priorityCount);
  const window = pool.slice(start).concat(pool.slice(0, start)).slice(0, capacity);
  const deferred = pool.length - window.length;
  const nextCursor = deferred ? (start + window.length) % pool.length : 0;
  const selected = ordered.slice(0, priorityCount).concat(window);
  const checked = await mapLimited(selected, async (url) => {
    let text;
    try {
      text = await reader.file(url);
    } catch {
      return { url, reason: "链接读取失败" };
    }
    try {
      return { ...inspectPlugin(text), url };
    } catch {
      return { url, reason: "静态检查未通过", invalid: true };
    }
  });
  const inspected = new Map();
  for (const row of checked) {
    if (row.reason) problems.push(row);
    else inspected.set(row.url, row);
  }
  const pending = deferred ? pool.filter((url) => !window.includes(url)) : [];
  return { inspected, problems, catalogs, deferred, nextCursor, pending };
}
