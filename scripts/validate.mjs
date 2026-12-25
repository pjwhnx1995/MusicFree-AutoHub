import { createRequire } from "node:module";
import { isIP } from "node:net";

const require = createRequire(import.meta.url);
const { parse } = require("acorn");
const semver = require("semver");

const defaultHosts = ["raw.githubusercontent.com", "gitee.com"];
const capabilities = [
  "search",
  "getLyric",
  "getMediaSource",
  "importMusicSheet",
  "importMusicItem",
  "getMusicInfo",
  "getTopLists",
  "getAlbumInfo",
  "getRecommendSheetTags",
  "getRecommendSheetsByTag",
  "getArtistWorks",
  "getMusicSheetInfo",
  "getPlaylistInfo",
  "getComments",
  "getMusicComments",
  "getTopListDetail",
  "getRecommendPlaylistTags",
  "getRecommendPlaylistsByTag",
  "importPlaylist",
];

export function publicFile(value, kind, hosts = []) {
  if (typeof value !== "string" || value.length > 1024 || /[\s()<>\\?#]/u.test(value)) {
    throw new Error("文件地址格式无效");
  }
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    ![...defaultHosts, ...hosts].includes(url.hostname) ||
    !url.pathname.toLowerCase().endsWith("." + kind)
  ) {
    throw new Error("仅接受允许域名下的公开 HTTPS 文件直链");
  }
  return url.href;
}

function validName(name) {
  return (
    typeof name === "string" &&
    name.length <= 80 &&
    name.trim() === name &&
    name !== "本地" &&
    name.length > 0 &&
    !/[\p{C}<>\r\n]/u.test(name)
  );
}

export function checkConfig(config) {
  const lists = ["plugins", "subscriptions", "approved", "ignored", "extraHosts"];
  if (Object.keys(config).some((key) => key !== "discover" && !lists.includes(key))) {
    throw new Error("来源配置含有未知字段");
  }
  for (const key of lists) {
    if (!Array.isArray(config[key])) throw new Error("配置缺少数组 " + key);
  }
  if (typeof config.discover !== "boolean") throw new Error("discover 必须是布尔值");
  const hosts = config.extraHosts;
  for (const host of hosts) {
    if (
      typeof host !== "string" ||
      !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(host) ||
      isIP(host) ||
      /\.(local|internal|localhost)$/.test(host)
    )
      throw new Error("额外域名无效");
  }
  for (const url of config.plugins) publicFile(url, "js", hosts);
  for (const url of config.subscriptions) publicFile(url, "json", hosts);
  for (const url of config.ignored) {
    if (publicFile(url, "js", hosts) !== url) throw new Error("忽略列表需要标准地址");
  }
  const names = new Set();
  const urls = new Set();
  for (const item of config.approved) {
    const url = publicFile(item.url, "js", hosts);
    if (
      !validName(item.name) ||
      names.has(item.name) ||
      urls.has(url) ||
      url !== item.url ||
      Object.keys(item).length !== 2
    ) {
      throw new Error("正式来源需使用唯一的名称和标准地址");
    }
    names.add(item.name);
    urls.add(url);
  }
  return config;
}

export function parseSubscription(text, hosts = []) {
  const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (!Array.isArray(parsed?.plugins) || !parsed.plugins.length || parsed.plugins.length > 500) {
    throw new Error("缺少有效的 plugins 数组");
  }
  const urls = new Set();
  for (const entry of parsed.plugins) {
    try {
      urls.add(publicFile(entry?.url, "js", hosts));
    } catch {
      // 单个条目被拒绝时继续检查同一订阅中的其余条目。
    }
  }
  if (!urls.size) throw new Error("订阅中没有符合条件的 JS 地址");
  return [...urls];
}

// 只接受可从顶层静态确定的导出对象。不会运行插件或加载插件声明的依赖。
export function inspectPlugin(source) {
  if (typeof source !== "string" || source.length > 1024 * 1024) throw new Error("源码长度无效");
  const tree = parse(source, { ecmaVersion: "latest", sourceType: "script" });
  const constants = new Map();
  let exported;
  for (const statement of tree.body) {
    if (statement.type === "VariableDeclaration" && statement.kind === "const") {
      for (const decl of statement.declarations) {
        if (decl.id.type === "Identifier") constants.set(decl.id.name, decl.init);
      }
    }
    if (statement.type === "FunctionDeclaration" && statement.id)
      constants.set(statement.id.name, statement);
    const expr = statement.expression;
    if (expr?.type !== "AssignmentExpression" || expr.operator !== "=") continue;
    const key = expr.left;
    if (
      key.type === "MemberExpression" &&
      key.object.name === "module" &&
      !key.computed &&
      key.property.name === "exports"
    )
      exported = expr.right;
  }
  function resolve(node) {
    return node?.type === "Identifier" ? constants.get(node.name) : node;
  }
  const object = resolve(exported);
  if (object?.type !== "ObjectExpression") throw new Error("需要人工检查动态导出");
  const fields = new Map();
  for (const property of object.properties) {
    if (property.type !== "Property" || property.computed || property.kind !== "init") {
      throw new Error("需要人工检查动态属性");
    }
    fields.set(property.key.name ?? property.key.value, resolve(property.value));
  }
  const name = fields.get("platform")?.value;
  const version = fields.has("version") ? fields.get("version")?.value : "0.0.0";
  if (!validName(name) || !semver.valid(version)) throw new Error("名称或版本无效");
  const methods = capabilities.filter((key) =>
    ["FunctionExpression", "ArrowFunctionExpression", "FunctionDeclaration"].includes(
      fields.get(key)?.type
    )
  );
  if (!methods.length) throw new Error("缺少可识别的接口");
  return { name, version, methods };
}

export function compareVersions(left, right) {
  return semver.compare(left, right);
}

// 同名异源只产生一个候选。正式来源由用户选定，优先级高于其他同名插件。
export function selectPlugins(own, config, inspected, previous, invalid = new Set(), versionFloor = {}) {
  const plugins = [{ name: own.name, version: own.version, url: own.url }];
  const approved = new Map(config.approved.map((entry) => [entry.name, entry]));
  const known = new Map(previous.map((entry) => [entry.name, entry]));
  const candidates = new Map();
  const notes = new Map();
  const conflicts = [];
  for (const { name, url } of config.approved) {
    if (name === own.name) throw new Error("本项目插件名已保留");
    if (config.ignored.includes(url)) continue;
    const item = inspected.get(url);
    const prior = known.get(name);
    const last = prior?.url === url ? prior : null;
    const baseline = last?.version || versionFloor[url];
    if (item?.name === name && (!baseline || compareVersions(item.version, baseline) >= 0)) {
      plugins.push({ name, url, version: item.version });
      notes.set(url, last && item.version !== last.version ? "已更新" : "已选用");
    } else if (last && !item && !invalid.has(url)) {
      plugins.push({ name, url, version: last.version });
      notes.set(url, "暂时无法校验，保留记录");
    } else if (!item) {
      notes.set(url, "暂停发布");
    } else {
      notes.set(url, "名称变化或版本回退，暂停发布");
      conflicts.push(url);
    }
  }
  for (const item of inspected.values()) {
    if (notes.has(item.url) || config.ignored.includes(item.url)) continue;
    if (item.name === own.name || approved.has(item.name)) {
      notes.set(item.url, "同名来源，跳过");
      continue;
    }
    const best = candidates.get(item.name);
    if (!best || compareVersions(item.version, best.version) > 0) candidates.set(item.name, item);
    notes.set(item.url, "同名来源，跳过");
  }
  for (const candidate of candidates.values()) notes.set(candidate.url, "待确认");
  const sorted = [...candidates.values()].sort((a, b) => a.url.localeCompare(b.url, "en"));
  return { plugins, candidates: sorted, notes, conflicts };
}
