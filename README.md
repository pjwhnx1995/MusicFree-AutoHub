# MusicFree AutoHub

Android 和 Windows 共用一个插件订阅地址。GitHub Actions 定时检查来源，把新发现的插件放进 Pull Request，仓库主人选好后再合并。设备上的「聚合兜底路由」负责曲目匹配、线路切换和歌词。

<!-- status:start -->
**正式插件 1 个 · 本轮候选 11 个 · 异常 27 项**

两端共用的订阅地址

    https://raw.githubusercontent.com/pjwhnx1995/MusicFree-AutoHub/main/plugins.json

<!-- status:end -->

[维护报告](REPORT.md) · [来源配置](config/sources.json) · [聚合插件](plugins/fallback-router.js) · [工作流](.github/workflows/maintain.yml)

## 先在本机试用

解压后选择 `plugins/fallback-router.js`。Windows 打开「插件管理 → 安装插件 → 本地安装」，Android 打开「插件管理 → ＋ → 从本地安装」。安装后检查「聚合兜底路由」的版本为 `2.0.0`，已有收藏可以继续按原平台名和 ID 识别。两端的本机设置分别保存。

本地安装适合试用聚合插件。要自动收集新插件，请继续部署。交付包里的 `plugins.json` 是首次运行的空清单，客户端应使用部署完成后首页给出的地址。

## 一次部署

### 1. 创建空的 GitHub 公开仓库

登录 GitHub，选择 **New repository**，建议仓库名用 `MusicFree-AutoHub`，选择 **Public**，初始化选项全部留空，创建仓库。工作流使用仓库自带的临时令牌，电脑可以关机。仓库、报告、配置和提交记录公开可见，请只填公开链接。个人凭据留在本机。

### 2. 允许工作流创建候选 PR

进入仓库 **Settings → Actions → General**，确认允许 GitHub 自有 Actions。在 **Workflow permissions** 下勾选 **Allow GitHub Actions to create and approve pull requests**，点击 **Save**。项目工作流负责创建候选 PR，合并由仓库主人操作。它在工作任务内请求 `contents: write` 和 `pull-requests: write`。默认分支需要允许该工作流推送维护结果。

### 3. 上传项目

在解压出的 `MusicFree-AutoHub` 文件夹里打开 PowerShell，确认当前位置能看到 `README.md` 和 `.github`。用已有的 Git 登录身份，替换下方的 `YOUR_ACCOUNT`。若更改了仓库名，一并替换。

```powershell
git init -b main
git add -- .github config plugins scripts tests AGENTS.md README.md REPORT.md plugins.json
git status --short
git commit -m "Initialize MusicFree AutoHub"
git remote add origin https://github.com/YOUR_ACCOUNT/MusicFree-AutoHub.git
git push -u origin main
```

`git status` 的清单应包含 `.github/workflows/maintain.yml`。以上命令适用于新解压目录和空远端仓库。若使用 GitHub 网页上传，要把目录内文件放到仓库根目录，检查隐藏的 `.github` 是否上传。缺少时用 **Add file → Create new file** 创建 `.github/workflows/maintain.yml`，粘贴包中同名文件的全部内容。

### 4. 拿到订阅地址

首次推送会触发工作流。在仓库 **Actions → MusicFree AutoHub** 查看运行状态，也可点击 **Run workflow**，选择默认分支后手动执行。成功后回到仓库首页，复制标题下方以 `/plugins.json` 结尾的完整地址。在手机或电脑浏览器打开它，确认 `plugins` 数组至少含有「聚合兜底路由」。默认分支为 `main` 时地址形如

```text
https://raw.githubusercontent.com/YOUR_ACCOUNT/MusicFree-AutoHub/main/plugins.json
```

正式清单中的内置 JS 链接指向已通过测试的提交。即使后续一次代码发布失败，旧订阅也能继续指向上次通过的内置版本。首次成功前使用前面的本地安装方式。

## 两端接入

| 设备 | 添加地址 | 获取插件和后续更新 |
| --- | --- | --- |
| Android | 左上角菜单 → 插件管理 → 右上角 ⋮ → 订阅设置，添加首页的订阅地址 | 插件管理 → ⋮ → 同步订阅源 |
| Windows | 左下角插件管理 → 右上角订阅设置，添加相同地址 | 在订阅设置内点击「全部更新」 |

两端分别同步。云端维护没有向设备主动推送安装的权限。插件列表里出现同一个名称只会占一个位置。若某次更新后 Windows 仍显示旧版，先核对插件自身的 `version`。桌面端要求提高版本号。

## 日常使用

- **新插件**　打开 **Pull requests → 审核新增 MusicFree 插件**。查看名称、作者仓库、版本和声明的接口，在 **Files changed** 确认只增加了认可的 `approved` 项。接受整批就点 **Merge pull request → Confirm merge**。接受部分时，先在候选分支编辑 `config/sources.json`，留好原有项及要新增的条目，再合并。默认分支的维护任务完成后，两端各同步一次。
- **长期忽略**　把不想再看到的 JS 完整地址加入 `ignored`，已选用的项也从 `approved` 移除。关闭 PR 会跳过相同配置的整批提案。候选组合变化后可能重新提议其中的链接。已有待处理 PR 时，后续新发现会先出现在报告里。
- **某首歌或某个源失效**　聚合插件先按可用 ID 和当前配置尝试其他线路。单曲缺失或某个音质不可用时继续尝试，同一配置和平台累计两次请求故障会暂停 5 分钟，成功后清除失败计数。切换模板会使用独立的故障记录。
- **所有线路失效**　手动运行一次工作流可立即搜索公开项目，检查报告和候选 PR。合并后同步并在客户端选用新插件。发现按计划或手动触发，手机上的一次播放失败不会触发 GitHub 搜索。公开项目只能提供候选，链接可读、声明播放接口和具体曲目可用需要分开判断。
- **歌词**　插件会先使用已有 ID，再用歌名、歌手和时长补搜。已有的 ID 匹配在当前插件实例中缓存 30 分钟。歌名中的 Live、翻唱、伴奏等版本信息参与匹配。支持普通 LRC、翻译和音译。有逐字时间数据且客户端支持时才传递逐字信息。无法匹配就返回空，其他歌词插件是否接手取决于客户端设置。可在歌词搜索中手动选用已安装的歌词插件。

## 什么情况下要改文件

| 需求 | 入口 |
| --- | --- |
| 跟踪已有 JS、JSON，接受公开仓库发现的插件 | 在 [sources.json](config/sources.json) 添加地址或合并候选 PR |
| 多台设备共用一组自定义路由 | 编辑 [routes.json](config/routes.json)，在插件设置的 `customRoutesUrl` 填该文件的 Raw 地址 |
| 在一台设备上临时换解析模板 | 在该设备的聚合插件设置里修改 `extraApiTemplate` |
| 发布聚合插件代码更新 | 更改 JS 并递增 `PLUGIN_VERSION`，提交后等待工作流通过 |

### 来源配置

`subscriptions` 放带 `plugins` 数组的公开 JSON 直链，`plugins` 放独立 JS 直链。两者先进入候选检查。`approved` 按 `name` 和 `url` 精确选择可信来源。`ignored` 放要屏蔽的 JS 地址。`discover` 控制公开项目搜索。默认允许 `raw.githubusercontent.com` 与 `gitee.com`，额外公共站点可在 `extraHosts` 列出完整小写主机名。使用 HTTPS 文件直链，去掉查询参数和片段。

初始配置跟踪 MusicFree 官方示例订阅和两个歌词插件，第三方授权列表初始为空。云端只读取源码做静态检查。动态导出、无法识别的字段、重定向及超过 1 MiB 的文件可能被跳过。接受来源后，设备从该第三方地址获取插件，作者可以继续更新该地址的内容。报告中的版本是检查时的记录。

### 远程路由

只用订阅管理时 `customRoutesUrl` 留空即可。需要同步路由时，在两端各设置一次，地址从仓库首页的订阅地址把末尾的 `plugins.json` 换成 `config/routes.json`。文件中的两条示例初始关闭，按需填入自己有权使用的接口并启用。`disableBuiltin` 默认为 `false`。改动路由只需提交这个 JSON，插件在下次解析时按 10 分钟缓存刷新。刷新失败时，在本次插件实例内沿用同一地址上次通过校验的配置，重试间隔从 15 秒增加至最多 5 分钟。

同步第三方 JS 后，MusicFree 会将它作为独立插件管理。`routes.json` 只处理聚合插件自己的请求配置。两种入口的格式不同，第三方 JS 无法直接填进路由模板。

## 维护、恢复与回滚

工作流计划在 UTC 00:17、06:17、12:17 和 18:17 检查来源，00:17 同时搜索公开仓库。手动运行和推送相关文件也会搜索。每次最多查看搜索结果中的 10 个项目，每个项目最多选择 2 个订阅和 3 个 JS。优先处理已确认来源和单独填写的 JS，其余按批次轮换。报告在 [REPORT.md](REPORT.md) 中，末尾的隐藏注释保存下一轮所需的版本、失败次数和发现记录。

| 现象 | 操作 |
| --- | --- |
| 首页仍显示首次部署待运行 | 检查工作流路径、默认分支和 Actions 日志。首次运行前的空清单仅用于初始化 |
| 订阅已生成，但候选 PR 创建失败 | 检查第 2 步权限，重新运行，或使用任务摘要里的比较链接手动建 PR |
| 维护任务推送冲突 | 确认默认分支允许写入，在最新默认分支重新运行 |
| GitHub 报告成功，设备打不开地址 | 用同一台设备分别打开订阅地址和其中的 JS 直链。维护器读取 GitHub 内容接口成功时，设备访问 Raw 仍可能遇到网络问题 |
| 已接受的第三方链接失败 | 短时读取失败会保留原地址并累计异常次数。源码无效、名称变化或版本降低时暂停列出，合格后恢复。长期失效时移除原条目并确认新来源。已安装项可在客户端手动停用 |
| 定时任务停了 | 查看 Actions 中该工作流的状态，若已停用，选择 **Enable workflow** 后手动运行。公开仓库连续 60 天没有活动可能被暂停 |

要恢复订阅，先在历史提交中找到上次有效的 `config/sources.json`，把内容恢复到当前分支并重新运行。紧急恢复生成结果时，从同一份成功提交一并恢复 `plugins.json`、`REPORT.md` 及 README 状态块。第三方地址指向可变文件，恢复清单只能恢复链接。

要回滚聚合插件，取出上一次正常的 JS 逻辑，保留当前平台名和用户变量，把版本提高到比已发布版本更高的补丁号，例如 `2.0.0` 后使用 `2.0.1`。提交并通过测试后两端再同步。若首次升级需要恢复原版逻辑，可以使用升级前另存的 `1.0.0` 文件作为基线。

## 本地复验

在项目根目录打开 PowerShell，使用 Node.js 24，依赖装到临时目录。下面的测试只用模拟响应。最后两行可选，用实际账号和仓库名替换示例后，联网预览来源检查及公开项目搜索结果。

```powershell
$toolsDir = Join-Path $env:TEMP 'musicfree-autohub-tools'
npm.cmd install --prefix $toolsDir --no-save --no-package-lock --ignore-scripts --no-audit --no-fund acorn@8.19.2 semver@7.8.6
$env:NODE_PATH = Join-Path $toolsDir 'node_modules'
node --test tests/router.test.mjs tests/subscription.test.mjs
$env:GITHUB_REPOSITORY = 'YOUR_ACCOUNT/MusicFree-AutoHub'
node scripts/maintain.mjs --discover --dry-run
```

官方资料见 [Android 安装与订阅](https://musicfree.catcat.work/en/usage/mobile/install-plugin.html)、[桌面端安装与订阅](https://musicfree.catcat.work/en/usage/pc/install-plugin.html)、[MusicFree 插件协议](https://musicfree.catcat.work/en/plugin/protocol.html)、[GitHub Actions 权限](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository) 和 [定时任务说明](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)。
