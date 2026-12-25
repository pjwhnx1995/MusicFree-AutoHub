# MusicFree AutoHub 维护说明

## 项目约定

- 插件入口为 `plugins/fallback-router.js`，使用 CommonJS 导出，运行时依赖宿主提供的 `axios`。保留平台名「聚合兜底路由」、`id` 主键、旧收藏前缀和五个用户变量。调试辅助函数由测试沙盒注入。
- `config/sources.json` 管理公开插件和订阅来源，`config/routes.json` 用于客户端远端路由。源列表含 `plugins`，路由表含 `routes`。两者使用不同的加载入口。
- 维护器仅将外部 JS 当作文本做静态分析。新增来源走候选 PR，同名来源以已确认的 `name` 和 `url` 为准。第三方源码由客户端按原地址读取。
- `scripts/discover.mjs` 处理公开项目搜索和文件读取，`scripts/validate.mjs` 处理格式、版本和选择规则，`scripts/maintain.mjs` 生成订阅、报告、首页摘要和候选配置。
- 工作流在默认分支一起提交 `plugins.json`、`REPORT.md` 和 `README.md`。保留报告尾部的状态注释和首页的两个状态标记。工作流通过 `AUTOHUB_REVISION` 将内置插件固定到已验证的 Git 提交。
- 公开仓库只存可公开的地址与配置。设备专属的登录信息留在客户端。

## 发布与回归

1. 使用 README 的 PowerShell 步骤准备 Node.js 24、Acorn 和 semver。修复故障时先在对应测试文件添加可复现的失败用例。
2. 执行 `node --test tests/router.test.mjs tests/subscription.test.mjs`。网络、音频和歌词均使用模拟数据。检查定时器缺失、并发预算、远端配置恢复和歌词 ID 复用。
3. 修改云端逻辑后，用 `node scripts/maintain.mjs --discover --dry-run` 预览，需设置 `GITHUB_REPOSITORY`。核对空订阅、暂时离线、版本回退、同名来源和候选确认后的状态。修改工作流时运行 `actionlint .github/workflows/maintain.yml`。
4. 内置插件源码有变化时递增 `PLUGIN_VERSION`。桌面端更新依赖版本递增。回滚采用旧逻辑加新版本号，订阅故障可按 README 恢复同一次成功发布的文件。
5. 发布后分别在 Android 和 Windows 同步订阅，用具备使用权限的本地测试素材核对收藏、歌词与播放效果。报告里的静态接口检查和客户端实测分别记录。
