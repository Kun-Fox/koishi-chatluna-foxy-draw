# koishi-plugin-chatluna-foxy-draw

让 Foxy 自己动手画图的 ChatLuna 扩展。模型判断需要出图时调用工具，插件把画面描述发给绘图后端，出图后直接发到当前会话。

支持 OpenAI 兼容接口（`/images/generations`）与 Stable Diffusion WebUI（`/sdapi/v1/txt2img`）两套协议。

## 功能

- **自主出图**：注册 ChatLuna 工具 `foxy_draw`，由模型决定何时画、画什么，不需要用户打指令
- **双协议**：配置页下拉切换 OpenAI 兼容接口或 SD WebUI
- **模型列表读接口**：点「验证」按接口返回填充候选模型，不用手抄模型名
- **频率上限**：按会话小时窗口限制张数，`0` 表示不限制
- **提示词可编辑**：`promptHint` 同时作为工具描述交给模型，可按角色风格改写
- **手动试跑**：`draw.foxy <描述>` 指令，用来确认接口配置是否正确

## 安装

```bash
npm i koishi-plugin-chatluna-foxy-draw
```

Koishi 控制台里启用后填写接口配置即可。`koishi` 是 peer 依赖，由宿主 Koishi 提供。

## 配置

| 字段 | 说明 |
| --- | --- |
| `protocol` | `openai` 走 `/images/generations`；`sd` 走 `/sdapi/v1/txt2img` |
| `baseUrl` | openai 填到 `/v1` 为止（如 `https://api.openai.com/v1`）；sd 填 WebUI 根地址（如 `http://127.0.0.1:7860`） |
| `apiKey` | openai 协议的密钥；sd 一般留空 |
| `model` | openai 协议必填，如 `gpt-image-2`；sd 协议忽略 |
| `size` | 出图尺寸，格式 `宽x高`，默认 `1024x1024` |
| `negativePrompt` | sd 协议反向提示词 |
| `steps` / `cfgScale` / `sampler` | sd 协议采样参数 |
| `limitPerHour` | 同一会话每小时最多几张，`0` 为不限制 |
| `promptHint` | 交给模型判断「何时该画图」的说明，同时是工具描述 |
| `enableCommand` | 是否注册 `draw.foxy` 指令 |
| `adminUserIds` | 指令白名单；留空不限制 |

## 使用

装好后正常聊天即可，模型认为需要图时会自己调用工具。想手动试接口是否通：

```
draw.foxy 一只在雨里等电车的狐耳少女，赛璐璐上色
draw.models
```

## 出图后端

**OpenAI 兼容**：任意实现了 `POST /images/generations` 的服务都能用，返回 `b64_json` 或 `url` 都可以（插件会自动下载 `url` 再转成图片发送）。

**Stable Diffusion WebUI**：需要以 `--api` 启动，插件按 `width/height/steps/cfg_scale/sampler_name` 提交请求。

## 排错

- **`出图失败：接口出图失败 HTTP 401`**：`apiKey` 不对，或者 `baseUrl` 少了 `/v1`。
- **`出图失败：接口返回既没有 b64_json 也没有 url`**：后端格式不兼容，换个模型或换成 SD 协议。
- **模型不调用工具**：检查 ChatLuna 里这个工具是否在可用列表中；`promptHint` 写得太含糊也会降低调用率。
- **`module is not defined in ES module scope`**：本包已固定 `"type": "commonjs"`，若自行改动过 `package.json` 请保留这一项。

## 遇到问题

- 提交 Issue：<https://github.com/Kun-Fox/koishi-chatluna-foxy-draw/issues/new/choose>
- QQ：2242711967

反馈时请附上 DSH 版本、插件版本和报错截图，能快很多。

## License

MIT
