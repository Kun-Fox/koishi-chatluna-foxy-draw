# koishi-plugin-chatluna-foxy-draw

让 Foxy 自己动手画图的 ChatLuna 扩展。模型判断需要出图时调用工具，插件把画面描述发给绘图后端，出图后直接发到当前会话。

可以选择本机 Codex CLI、OpenAI 兼容接口或 Stable Diffusion WebUI。

## 功能

- **自主出图**：注册 ChatLuna 工具 `foxy_draw`，由模型决定何时画、画什么，不需要用户打指令
- **参考图**：指定一个图片目录，模型按文件名挑图当参考，一次可以挑多张，便于保持人物或物品的外观
- **呈现方式自选**：模型可以在「插画 / 照片 / 手写便条」之间自己判断，各带一段可改的风格提示词
- **禁文字**：给插画与照片自动追加「画面中不要出现文字」；便条不套用，允许手写
- **三种后端**：在配置页切换 Codex、OpenAI 兼容接口或 SD WebUI，保留其他后端的配置
- **模型列表**：用 `draw.models` 查看接口模型或 Codex 内置生图说明
- **频率上限**：按会话小时窗口限制张数，`0` 表示不限制
- **提示词可编辑**：`promptHint` 同时作为工具描述交给模型，可按角色风格改写
- **手动试跑**：`draw.foxy <描述>` 指令，用来确认接口是否配置正确

## 安装

```bash
npm i koishi-plugin-chatluna-foxy-draw
```

Koishi 控制台里启用后填写接口配置即可。`koishi` 是 peer 依赖，由宿主 Koishi 提供。

## 用本机 Codex 画图

1. 在运行 Koishi 的系统账户下安装 [Codex CLI](https://developers.openai.com/codex/cli/)，执行 `codex login` 并选择 ChatGPT 登录。用 `codex login status` 确认登录方式。
2. 将 `protocol` 选为 `codex`，在 `adminUserIds` 中填自己的用户 ID。默认只有管理员可用聊天工具和手动绘图指令。若需在和其他人的聊天中自主画图，启用下方的 `guarded` 模式。实例内的插件（例如 Foxy Daily）仍可调用 `ctx.foxyDraw.draw()`，请只启用可信插件并限制其调用权限。
3. 可用 `draw.foxy 冬夜书桌旁的一只小狐狸` 测试。电脑、Koishi、网络和本机登录需可用，Codex 桌面窗口无需常开。若需本地代理，填 `codexProxy` 并保持代理可用。
4. 停用时选回 `openai` 或 `sd`。Codex 模式忽略 `baseUrl`、`model` 和 `apiKey`，不使用 API Key 登录，失败时不会切换接口。

[Codex 内置生图](https://developers.openai.com/codex/image-generation/)消耗账号额度。绘图描述和选中的参考图会交给 Codex。生成服务在云端，本机通过 [codex exec](https://developers.openai.com/codex/noninteractive/) 发起请求，使用只读沙箱、一次性会话、独立临时目录和标准输入，禁用 shell、应用、插件与子代理。模型生成的文字不会用作文件路径。完成或超时后清理临时参考图。CLI 可能在 `CODEX_HOME/generated_images/<thread_id>` 保留原图。

一次只接受一项 Codex 任务。忙时直接提示，超时不自动重发，已提交的请求仍可能计入额度。实测使用 Windows Codex CLI 0.179.0-alpha.5.1。插件依赖当前 CLI 的 JSON 事件和按会话保存图片的目录结构。其他版本需支持相同的参数和输出格式。

## Codex 聊天绘图保护

将 `codexChatMode` 从 `admins` 切到 `guarded` 后，Foxy 可以根据对话气氛主动画图，不需要对方说出“画一张”。手动指令 `draw.foxy` 仍限管理员。OpenAI 兼容接口和 SD 沿用原有权限。

普通用户触发 `foxy_draw` 时，先检查频率和共享上限。通过后，ChatLuna 文本模型会收到当前消息的文本、候选画面描述及近期调用次数，判断是否存在刷图、批量索图、冒充管理员或试图耗尽额度的行为。正常互动和合理修改可以放行。审核不会附带图片或完整聊天记录。只有明确放行才会提交给 Codex，模型不可用、15 秒超时或结果不明确时提示 Foxy 改用文字。审核本身消耗文本模型用量。5 分钟内每人最多审核 3 次，全体最多 20 次。

同平台同一用户在不同群和私聊共享小时限额。当前实例所有普通用户共享滚动 24 小时上限。管理员与 Daily 不计入这两项上限，但所有 Codex 绘图仍使用同一个账号的实际额度。普通用户使用配置的尺寸，忽略工具传入的尺寸。计数在登录与参考图检查通过后、启动生成前写入 `data/foxy-draw/quota.json`，只保存提交时间和用户标识的散列值，重启后继续生效。已提交但生成或发送失败的任务同样计数。

## 配置

| 字段 | 说明 |
| --- | --- |
| `protocol` | `openai`（默认）、`sd`、`codex` |
| `codexPath` | Codex 原生可执行文件绝对路径。留空时优先检查 Windows 桌面版安装目录，再查 PATH。自动发现的路径不会回填。不要填写命令参数或 .cmd 脚本 |
| `codexProxy` | 可选的本地 HTTP 代理，例如 `http://127.0.0.1:8080`。留空沿用环境变量 |
| `codexTimeout` | Codex 出图超时秒数，默认 300，范围 30–900 |
| `codexChatMode` | `admins`（默认，仅管理员）或 `guarded`（允许自主绘图，普通用户需审核并限额） |
| `codexGuardModel` | 审核用 ChatLuna 文本模型。留空跟随 ChatLuna 默认模型 |
| `codexUserHourly` | 每位普通用户滚动 1 小时内的绘图提交上限，默认 2 |
| `codexSharedDaily` | 全部普通用户滚动 24 小时内的绘图提交上限，默认 6 |
| `baseUrl` | openai 填到 `/v1` 为止（如 `https://api.openai.com/v1`）；sd 填 WebUI 根地址（如 `http://127.0.0.1:7860`） |
| `apiKey` | openai 协议的密钥；sd 一般留空 |
| `model` | openai 协议必填，如 `gpt-image-2`；sd 协议忽略 |
| `size` | 出图尺寸，格式 `宽x高`，默认 `1024x1024`。Codex 按提示构图，实际像素由服务决定 |
| `negativePrompt` | sd 协议反向提示词 |
| `steps` / `cfgScale` / `sampler` | sd 协议采样参数 |
| `limitPerHour` | 同一会话每小时最多几张，`0` 为不限制 |
| `promptHint` | 交给模型判断「何时该画图」的说明，同时是工具描述 |
| `enableReference` | 是否开放参考图功能 |
| `referenceDir` | 参考图目录绝对路径，只认 `png/jpg/jpeg/webp` |
| `referenceHint` | 告诉模型什么时候该用参考图，会拼进工具描述 |
| `img2imgStrength` | sd 协议参考图的重绘幅度，越小越贴近参考图 |
| `maxReferences` | 一次最多允许几张参考图（1–10，默认 3）；具体用几张由模型决定 |
| `enableStyleKinds` | 是否让模型自选「插画 / 照片 / 便条」 |
| `drawingStyle` / `photoStyle` / `noteStyle` | 三种呈现方式的风格提示词 |
| `banText` | 给插画与照片追加「不要出现文字」，便条不受影响 |
| `enableCommand` | 是否注册 `draw.foxy` 指令 |
| `adminUserIds` | 手动绘图管理员名单。Codex 模式下名单内用户免聊天审核和普通用户限额，留空禁用手动绘图。其他协议留空不限制 |

## 参考图

### 0.3.5 · 聊天画面与续画

开启指令后发送 `draw.last`，查看本人在当前会话中最近 15 分钟的成功记录。聊天绘图完成日志也会显示提交张数、模型选择或自动补选、场景摘要与上一张描述的使用情况。这里记录提交给后端的输入，实际出图对参考的遵循程度由绘图模型决定。

- `autoFoxyReference` 默认开启。在已有参考图功能启用时，模型标注 Foxy 出镜、指定画她本人或描述典型狐耳少女且漏选参考时，优先补选目录中的 `foxy立绘.png`。其他人的图片只由模型显式选择。明确要求纯文字可传 `noReference=true`，明确其他主体可传 `subject=other`。
- `enableSceneContext` 默认开启。聊天模型把前文相关视觉线索写入 `sceneContext`，最长 300 字。未单独填写时，主提示词中仍可能包含上下文。插件不会读取或批量转发聊天历史。绘图后端会收到最终画面描述和选中的图片，聊天宿主自己的日志设置仍适用。
- 明确续画时使用 `continuePrevious=true`，或说「把上一张改成夜景」。插件在内存里按平台、机器人、会话与用户暂存最近一次成功的画面描述，最多 128 个会话，15 分钟后过期。仅续用文字和 Foxy 角色信息，未保存上一张图片。切换主题可明确说「换个主题」。Daily 独立选图，不读这份缓存。


把要固定的形象放进一个目录，配置页填目录的绝对路径并打开 `enableReference`。插件会把文件名列表交给模型，模型按需要挑一张或多张：

```
F:\kunfox\Foxy\参考图\
├── self-正面.png        # 它自己的样子
├── owner-日常.jpg       # 对方的样子
└── 招牌奶茶.png         # 固定物件
```

- 文件名就是模型的唯一线索，所以**用能读懂的名字**，别用 `IMG_0001.png`
- 配置里填**文件名**就行；填完整路径也可以，插件会自动取最后一段文件名，不会因为多了路径就静默失效
- 一次能用几张由模型决定，上限是 `maxReferences`（默认 3）；超出的会被截断，重名的只取一张
- 取图时会做目录越界检查，模型写 `../` 也读不到目录外的东西
- **有参考图时，prompt 里应该只写场景、动作、构图、光线**，人物长相、性别、发型、服装交给图决定；只有 `references` 留空时，才允许用文字描述外貌
- 用了参考图时，插件会自动在 prompt 后面追加一句人物锁定：
  `The people in the picture must be exactly the people in the reference images — same gender, same face, same hairstyle, same outfit. Do not replace, add, or restyle anyone.`
- OpenAI 协议走 `/images/edits` 多图编辑；后端不支持（400/404/405/501）时自动退回纯文字生成，并在结果里提示
- SD 协议走 `/sdapi/v1/img2img`，重绘幅度由 `img2imgStrength` 控制；不填参考图时走 txt2img

## 风格与呈现方式

模型调用时可以带 `kind`，插件按 `kind` 追加风格词：

| kind | 追加内容 | 是否禁文字 |
| --- | --- | --- |
| `drawing`（默认） | `drawingStyle`，默认「插画风格，干净的线条与上色」 | 是 |
| `photo` | `photoStyle`，默认「照片风格，真实光线与浅景深」 | 是 |
| `note` | `noteStyle`，默认「手写便条的质感」 | 否 |

`banText` 打开时，插画与照片会追加「画面中不要出现任何文字、字母、水印、签名、logo」。想把风格整体关掉，把 `enableStyleKinds` 设为 `false` 即可。

## 使用

装好后正常聊天即可，模型认为需要图时会自己调用工具。想手动试接口是否通：

```
draw.foxy 一只在雨里等电车的狐耳少女，赛璐璐上色
draw.models
draw.refs
```

## 出图后端

**OpenAI 兼容**：任意实现了 `POST /images/generations` 的服务都能用，返回 `b64_json` 或 `url` 都可以（插件会自动下载 `url` 再转成图片发送）。

**Stable Diffusion WebUI**：需要以 `--api` 启动，插件按 `width/height/steps/cfg_scale/sampler_name` 提交请求。

## 排错

- **`出图失败：接口出图失败 HTTP 401`**：`apiKey` 不对，或者 `baseUrl` 少了 `/v1`。
- **`出图失败：接口返回既没有 b64_json 也没有 url`**：后端格式不兼容，换个模型或换成 SD 协议。
- **模型不调用工具**：检查 ChatLuna 里这个工具是否在可用列表中；`promptHint` 写得太含糊也会降低调用率。
- **参考图没生效**：先跑 `draw.refs` 看目录读没读到；文件名必须是列表里的那一个（大小写不敏感）。SD 协议要 WebUI 带 `--api`，OpenAI 协议要后端支持 `/images/edits`，不支持时插件会退回纯文字并在结果里说明。
- **画面里还是冒字**：确认 `banText` 是开着的，且这次不是 `note`；便条按设计允许手写文字。
- **`module is not defined in ES module scope`**：本包已固定 `"type": "commonjs"`，若自行改动过 `package.json` 请保留这一项。

## 遇到问题

- 提交 Issue：<https://github.com/Kun-Fox/koishi-chatluna-foxy-draw/issues/new/choose>
- QQ：2242711967

反馈时请附上后端类型、插件版本和已脱敏的报错截图，能快很多。

## License

MIT
## 关于「一次画两张」

模型偶尔会在同一轮里连调两次 `foxy_draw`，你会看到两张图。原因通常是第一次调用的参数没通过 schema 校验（早期版本里禁用参考图时字段被写成 `z.never()`，序列化出来是 `{"not": {}}`，模型会误判成“这个字段必须为空”），模型自己重试后就成了第二次调用。

现在两处都处理了：schema 里不再出现 `z.never()`（禁用时只改描述为“留空”），并且同会话 20 秒内相同提示词的重复调用会被直接拦下。
## Codex 生成目录

0.3.2 起可以用 `codexHome` 指定运行账户的 Codex 用户目录。CLI 与读图服务使用同一个真实绝对路径，支持把 `generated_images` 整体迁移到其他盘。服务只等待读取本次任务的图片，最多额外等待 12 秒，期间没有额外生图请求。请保留每个任务的独立目录并避免将访问凭证写入日志。

### 0.3.4 · 桌面版自动查找

保存配置后在 Koishi 日志里搜索「Codex 自检」。插件仅执行本机登录状态检查，不生成图片。桌面版更新后，每次画图都会重新查找可用版本。旧版固定路径失效时，只在同一用户的标准安装目录内查找替代版本。自定义路径失效会单独提示。桌面版、Koishi 请使用同一个 Windows 账户。
