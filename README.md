# dsh-memory

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/suishixingkong/dsh-memory/blob/main/LICENSE)

为 DeepSeek Harness 提供两层可持久化、可追溯的 Markdown 记忆：

- **长期记忆**：`~/.dsh/memory/memory.md` 是关于长期有用信息的**汇总索引**，只概要介绍 `~/.dsh/memory/` 下的其它记忆文件。每个详细文件按信息类型分类保存，开头是该文件自己的检索目录，正文按稳定章节 ID 保存。
- **工作区记忆**：当前工作区根目录的 `memory.md`，开头是带概要和章节 ID 的检索目录，其后是与目录一致的详细章节。

记忆如何进入主模型上下文是可配置的：默认（`inject`）只把选定类别/预算内的长期记忆与工作区记忆的**头部索引/目录**（章节 ID、标题、简短概要）注入系统提示，**不注入章节正文**；模型必须据此调用 `memory_read_section` 自行读取相关正文。也可以要求模型在处理任务前主动检索索引（`proactive` / `hybrid`），或退回只提供路径提示与三个分阶段只读工具的旧模式（`passive`）。插件的注入与提示完全独立于 `AGENTS.md`。

## 自动更新

插件监听每个会话已提交的 `turn/end`，每轮满足以下条件就排队更新一次：

1. 本轮包含来源为 `user` 或 `goal` 的用户侧文本（`goal` 轮次会去掉其中自动附加的 `<system-reminder>`）。纯运行时提醒、技能目录、环境说明和审批策略通知会被忽略；助手只取可见的 text 内容，不取私有推理或原始工具输出。
2. 使用辅助模型调用从本轮对话与**已有记忆**中提炼两类新信息：
   - `longTerm`：跨会话、跨工作区仍有用的稳定偏好、身份背景、可复用知识、长期项目关系等；
   - `workspace`：只对当前工作区成立的命令、架构、规范、选型、约束、决定和已知陷阱等。
3. 提示词要求先做语义去重，忽略寒暄、临时进度、未验证推测、工具过程、凭据和敏感秘密；没有重要且非重复的新信息时返回空数组。
4. 写入前存储层再按当前磁盘内容做一次规范化文本精确去重；串行队列保证不同会话/工作区的写入不相互覆盖。

**没有有效新条目时，不创建目录、不创建文件、不重写已有文件。** 新条目以原子替换方式写入单个文件，并在有长期新条目时重建长期记忆汇总索引。

每轮符合条件的对话会额外消耗一次模型请求（失败时按 `maxAttempts` 重试，单次受 `timeoutMs` 限制）；默认沿用该会话最近一次 `request/header` 的 provider/model。该轮已有完整记忆时，已有记忆正文只会发给这个辅助提炼调用用于去重，仍不会进入主对话上下文。插件启用前已结束的轮次不会被补处理；DSH 若在后台提炼完成前退出，这一轮可能来不及落盘。后台提炼失败只记录宿主警告，不打断对话。

## 回忆模式与上下文注入

`recallMode` 决定插件如何让主模型使用已保存的记忆：

| 值 | 行为 |
| --- | --- |
| `passive` | 旧行为：只注入路径与工具说明，是否查阅由模型自行决定。 |
| `proactive` | 在系统提示中明确要求模型在每轮任务开始前先调用 `memory_read_index` 检查长期与工作区索引，再按需读取章节并应用相关规范。 |
| `inject`（默认） | 在系统提示中注册动态段 `memory:injected`，只带入选定记忆文件的头部索引/目录（Sxx/Wxx ID、标题、概要），不含正文；提示词要求模型先调用 `memory_read_section` 读取相关条目正文，再应用其中的规范。 |
| `hybrid` | 同时自动注入头部索引，并强制模型每轮主动检查索引、读取相关正文；未注入或被预算省略的索引仍通过 `memory_read_index` / `memory_read_toc` 查询。 |

自动注入的范围、类别和预算可配置：

- `injectScope`：`long_term`、`workspace` 或 `both`（默认），决定注入哪些记忆文件的头部索引。
- `injectCategories`：长期记忆五个分类的任意非空子集，默认全部；决定注入哪些长期记忆文件的头部目录。工作区记忆索引不受该列表限制。
- `injectMaxChars`：每轮注入头部索引的字符预算（默认 `6000`，范围 `500`–`100000`，仅计章节 ID、标题、概要及小标题）。预算在可用的工作区、偏好、身份、知识、项目、其他组之间**轮流分配**，避免某一庞大索引独占预算；放不下的**整个索引条目**会被省略并提示模型用回忆工具查看，索引行不会被截断，任何章节正文都不会进入注入。

注入由 `systemPrompt.section` 的同步回调在每次提示组装时读取当前磁盘上的 Markdown，因此新写入的记忆在下一次模型组装时即可出现。注入是只读投影，只解析头部检索目录，不读取章节正文用于拼装提示，不创建或修改记忆文件；文件缺失、不可读或格式不符时安全降级为空；工作区路径优先从运行中的 `workingDirectory` 服务解析，其次使用会话 header 的 `cwd`。切到 `inject`/`hybrid` 后，相关记忆的标题与概要会随系统提示发送给主模型，正文只会在模型主动调用 `memory_read_section` 时返回。

## 文件格式

长期记忆目录示例（分类固定为 `preferences`、`profile`、`knowledge`、`projects`、`other`）：

```text
~/.dsh/memory/
├── memory.md          # 所有长期详细文件的汇总索引（文件 → 类型 → 概要）
├── preferences.md     # 用户偏好与协作；开头是 S01、S02… 的本文件目录
├── knowledge.md       # 可复用知识与经验
└── ...
```

一个详细记忆文件的结构：

```markdown
# 长期记忆 · 用户偏好与协作

> 稳定的偏好、沟通风格、输出格式与协作约定。先读下方本文件检索目录，再只读取目标章节。

<!-- dsh-memory:long-term-file:v1 category=preferences -->

## 本文件检索目录

- [S01 · 默认使用中文](#s01) — 沟通语言偏好

<a id="s01"></a>
## S01 · 默认使用中文

用户默认使用简体中文沟通。
```

工作区根目录的 `memory.md`：

```markdown
# 工作区记忆

> 本文件只保存与当前工作区相关的长期有用信息。先读下方检索目录定位章节，再只读取目标章节。

<!-- dsh-memory:workspace-file:v1 -->

## 记忆检索目录

- [W01 · 测试命令](#w01) — 使用 pnpm test

---

<a id="w01"></a>
## W01 · 测试命令

提交前运行 `pnpm test`。
```

- `S01`、`S02`… 是长期详细文件的章节 ID；`W01`、`W02`… 是工作区文件的章节 ID；均单调递增。
- 汇总索引会列出 `~/.dsh/memory/` 下除 `memory.md` 之外所有 `.md` 文件，包括用户手工加入的文件（若不符合插件格式，只列出文件与尽力提取的概要，不覆盖）。
- 若某个待追加的目标文件已有非空内容但不是 dsh-memory 格式，插件拒绝覆盖并在宿主日志中报告；其它文件也不会在同一批中写入。

## 模型如何检索

系统提示段 `memory:paths` 提供记忆文件路径、用途、工具使用顺序与当前模式的回忆要求，本身不包含索引或正文。`inject` / `hybrid` 模式另注册 `memory:injected` 动态段，只把预算内选定的头部索引/目录（章节 ID、标题、概要）注入上下文，并明确要求模型调用 `memory_read_section` 获取正文；`passive` 和 `proactive` 不注入任何索引或正文，只靠工具检索。如下只读工具始终可用：

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `memory_read_index` | `scope: "long_term" \| "workspace"` | 长期：完整的 `~/.dsh/memory/memory.md` 汇总索引；工作区：**仅**根 `memory.md` 开头到首个章节锚点之前的索引，不含详细正文。文件不存在时返回 `exists: false`，不会创建文件。 |
| `memory_read_toc` | `file` | 仅长期详细文件开头的目录：`[{ id, title, summary }]`，不含正文。`file` 必须是汇总索引中的准确文件名（如 `preferences.md`），不能是 `memory.md` 或路径。 |
| `memory_read_section` | `scope`、`section`，长期还需 `file` | 恰好一个指定章节的 `id/title/summary/content`；不会返回相邻章节或整份详细文件。 |

典型顺序：`memory_read_index(long_term)` → 选定详细文件 → `memory_read_toc(file)` → 选定 Sxx → `memory_read_section`。工作区则：`memory_read_index(workspace)` → 选定 Wxx → `memory_read_section`。

工具对当前工作区根目录的解析优先使用运行中的 `workingDirectory` 服务，其次回退到会话 header 的 `cwd`。工具运行在 DSH 宿主本地文件系统，标记为 `host: "independent"`。

## 安装

- 在 DSH 的 **Plugins** 页面使用 **Add plugin** 选择本目录；或
- 使用 `plugin_manager` 的 `install_bundle`，`target` 为本目录绝对路径。

这是一个 Host 插件与浏览器设置页组合的 bundle：安装包已包含预构建的 `client.js`，安装时没有构建步骤，也没有 npm 运行时依赖；浏览器端只使用 Harness 注入的 React 模块。设置页与插件使用同一份源码构建，源码在 `client/`，可用 `npm run build:client` 重新生成。

`engines.dsh` 声明为 `^0.3.0-alpha.1`，兼容整个 `0.3.0` 系列（已发布的 `0.3.0-alpha.1`、`0.3.0-rc.1`～`0.3.0-rc.4` 以及后续 `0.3.0` 正式版/补丁版），不包含 `0.2.x` 或 `0.4.x`。已在真实的 `0.3.0-alpha.1`、`0.3.0-rc.3` 与 `0.3.0-rc.4` Harness 中验证设置页加载、读取和保存；`rc.1`/`rc.2` 与本插件所用的设置、连接、配置编辑器接口与 `rc.3` 一致。安装后对新开始的轮次生效；已在进行中的轮次若没有捕获到 `turn/start` 则不处理。

停用插件后：自动提炼、系统提示段和三个工具都会被卸载；已经写入的 Markdown 文件保留，不会删除。

## 配置

### 在 Harness 设置中配置

打开 **设置 → 记忆**，即可在界面中修改全部配置：长期记忆目录、辅助模型与推理强度、输出与输入预算、超时/重试/队列以及用户消息来源。界面使用 Harness 的语言与主题，支持浅色和深色。

新增的“记忆注入与检索”分组可选择记忆使用模式、头部索引注入范围、要注入索引的长期记忆类别及索引字符预算。

- 字段有中文/英文说明、范围和默认值；无效输入会在提交前标出，不发送给 Host。
- 点击 **保存** 后，Host 校验并通过 Harness 的配置编辑器原子写入当前 profile；保存成功后页面会显示“已保存并应用”。配置行会按 Harness 的常规生命周期重新加载，正在进行的记忆提炼会被取消，已写入的 Markdown 不受影响。
- 修改会与当前 profile 中实际运行的配置比较，并用快照修订标记检测并发修改。若配置在别处已更新，保存会被拒绝并提示重新编辑，旧版本不会覆盖新版本。
- **恢复默认** 把所有字段填回默认值，只重置表单草稿，仍需点击 **保存** 才会写入；重置后可点 **撤销重置** 找回重置前的草稿。设置表单不显示未知字段，但保存时会保留同一配置行中的其它字段。
- 读取和保存通过插件自有的认证 `/api/dsh-memory/settings` 精确路由完成，不修改其它插件路由或配置。无法保存（只读、profile 不管理该插件或请求失败）时页面会给出提示，而不会假装成功。

### 手工编辑配置行

在 bundle 对应行（`cordis.patch.yml` 中的 `dsh-memory`）的 `config` 里覆盖以下字段；全部可选。插件在激活时严格校验，未知字段会报错。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `memoryDir` | `~/.dsh/memory` | 长期记忆目录；支持 `~` 展开，实际使用解析后的绝对路径。 |
| `provider` | 空 | 辅助提炼的 provider；必须与 `model` 同时设置。留空则沿用会话模型。 |
| `model` | 空 | 辅助提炼的 model。 |
| `reasoningEffort` | 空 | 可选的辅助调用推理档位；仅在显式设置 provider/model 时允许。 |
| `maxTokens` | `2048` | 辅助调用输出上限（128–32768）。 |
| `temperature` | `0.1` | 辅助采样温度（0–2）。 |
| `timeoutMs` | `60000` | 单次辅助调用超时（毫秒）。 |
| `maxInputChars` | `40000` | 发送给提炼模型的对话文本字符预算；超限时优先保留首条请求与最后结论。 |
| `maxExistingChars` | `60000` | 发送给提炼模型的已有记忆字符预算；先压缩正文，再只保留标题/概要。 |
| `maxAttempts` | `2` | 单轮辅助调用最多尝试次数（1–5），包括 JSON 无效或模型错误。 |
| `maxQueue` | `100` | 等待提炼的轮次上限；超过时丢弃最早排队的轮次并记录警告。 |
| `userSourceKinds` | `["user","goal"]` | 视为用户侧指令的 `user/message.source.kind` 集合。 |
| `recallMode` | `inject` | `passive` / `proactive` / `inject` / `hybrid`，见“回忆模式与上下文注入”。 |
| `injectScope` | `both` | `long_term` / `workspace` / `both`：注入哪些记忆文件的头部索引。 |
| `injectCategories` | 五个类别全部 | 注入索引的长期记忆分类非空子集：`preferences`、`profile`、`knowledge`、`projects`、`other`。重复项会去重。 |
| `injectMaxChars` | `6000` | 注入头部索引的字符预算（500–100000，不含正文）；预算按工作区与各长期类别轮流分配，放不下的条目整条省略。 |

示例（只覆盖辅助提炼模型）：

```yaml
- id: dsh-memory
  name: dsh-memory
  config:
    provider: deepseek
    model: deepseek-chat
```

## 隐私与限制

- 记忆以明文 Markdown 保存在 `~/.dsh/memory/` 与工作区根目录。不要在其中手工放入不打算长期保存的秘密。
- 默认 `inject` 模式只把选定记忆文件的头部索引（章节标题与概要）放入主模型系统提示，不会自动注入章节正文；模型读取正文时会通过 `memory_read_section` 返回内容。索引本身仍属于会随普通模型请求发送给当前模型服务的数据，无需此行为可将 `recallMode` 设为 `passive` 或 `proactive`。`hybrid` 同样只注入索引。
- 会话文本与已有记忆会发送给会话所用（或配置的）模型路由进行提炼；是否允许发送取决于你对所用模型服务的信任。
- 提示词明确禁止记录密码、API key、访问令牌、私钥、Cookie 等敏感凭据，但模型提炼可能有误；请在共享或提交工作区 `memory.md` 前自行复核。
- 语义去重由提炼模型判断，存储层额外做规范化文本精确去重，不能保证识别所有改写的重复表述。
- 新信息与旧记忆冲突时目前只追加新条目，不自动改写或删除旧章节；可手工整理对应 Markdown 文件，保持章节锚点与目录一致即可。
- 插件不补处理启用前的历史轮次，也不处理没有 `turn/start` 缓冲的进行中轮次。

## 开发与测试

```powershell
cd dsh-memory
npm test
```

测试使用 Node 内置测试运行器与临时目录；单元测试不访问网络、真实模型或用户记忆。`npm test` 覆盖文件格式、去重、失败回滚、工具边界、四种回忆模式、只注入头部索引绝不泄露正文、工作区/类别/预算/轮流分配/整条省略/缺失降级、设置字段/差异补丁、配置读取与过期修订拒绝、中英文翻译和真实 React 服务端渲染；设置页测试使用本机开发环境中的 TypeScript/React 包，不随插件发布。`node --test` 不启动 Harness。

在支持完整 Harness 的机器上重新构建浏览器模块需要 TypeScript（可用 `DSH_TYPESCRIPT` 指向本机已有的 TypeScript 包目录）：`npm run build:client`。脚本不会替换宿主 React，构建产物只有 `client.js`，其 `meta` 和工厂均无副作用，由 Harness 模块装载器按需执行。

## 许可

本项目采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)（`LicenseRef-MITNC-1.0`）。完整条款和版权声明见 [`LICENSE`](LICENSE)。
