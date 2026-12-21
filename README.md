<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-voice

**PA 实时全双工语音，支持流式对话、打断和任务协作。**

**简体中文** · [English](README.en.md)

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Prototype-D97706?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[文档总览](https://github.com/Tobi1chi/DSH-OpenPA) · [发行组装](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/SERVER.md) · [模块文档](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-voice.md)

</div>

在 Pipeline 模式下，接通时从主 PA 创建独立的语音分支。通话中可以直接调用子助理。挂断后，同一个语音分支总结已确认的交流，通过 Agent Message 向主 PA 静默追加一份摘要。设计与方案比较见 [DESIGN.md](DESIGN.md)。

## 主 PA 来电与语音消息

在 pa-app 的 `.env` 设置 `PA_VOICE_PROVIDER=pipeline` 并配置 ASR 和 TTS，或选择托管模式 `elevenlabs`。来电需要已配对且在线的 pa-mobile。通过远程隧道接听时可直接获取凭据。使用公网地址时，`PA_VOICE_PUBLIC_URL` 应是 HTTPS 站点首页，将网页及 `/ws` 转发到语音监听端口，默认 `127.0.0.1:8787`。

- 主 PA 调用 `voice_call` 时，用 `reason` 作为来电缘由。在线手机收到来电，接听后打开语音通话页。浏览器需要用户点击「接通」才能启用麦克风。来电邀请有效期为一分钟。邀请未送达时，拨号工具返回失败。
- 主 PA 在 `im_send` 填 `voice` 时，用它生成一条 24 kHz PCM WAV，`text` 保留可读正文。pa-mobile 可录制语音消息，并可播放收到的语音附件。语音合成失败时仍送达文字。
- 语音消息的合成和转写用可替换的 TTS / ASR 组件，在 `<dataDir>/config.json` 的 `voiceNotes.tts`、`voiceNotes.asr` 里按 `type` 选（见 [docs/elevenlabs-diy-guide.md](docs/elevenlabs-diy-guide.md) 第六节）。旧写法 `voiceNotes.apiKey`、`voiceId`、`modelId` 仍然有效，也可沿用文件中已有的 ElevenLabs 密钥和音色，或从 `ELEVENLABS_API_KEY` 读取密钥。没指定转写组件时用 ElevenLabs Scribe，并固定识别中文。

## 工作区结构

| 包名 | 路径 | 说明 |
| --- | --- | --- |
| `@pa-voice/core` | `packages/core` | 状态机、播放纪元、委派簿、插入策略与 SQLite 转写存档 |
| `@pa-voice/providers` | `packages/providers` | 假厂商 `fake` 与豆包 `seeduplex` 协议骨架 |
| `@pa-voice/transport-ws` | `packages/transport-ws` | WebSocket 音频传输与静态网页服务 |
| `web` | `packages/web` | 无框架 AudioWorklet 网页客户端（含 `?demo=1` 演示模式） |
| `@pa-voice/dsh` | `packages/dsh` | DSH `0.2.2-rc.5` Cordis 插件与 `paAgentmsg` / 主会话 Delegator |

## 当前状态与诚实边界

- **整条链路仅在假厂商（`fake`）下跑通**：网页、音频传输、打断、委派、结果插入、取消、重连、存档及 DSH 插件均已连通。
- **真实厂商仅有豆包 Seeduplex 3.0 骨架**：按官方文档编写并用伪造事件测试，**尚未连接过任何真实付费接口，也未登录任何厂商账号**。Qwen（`Qwen3.8-Omni-Flash-Realtime`）与 `GPT-Live-1.1` 适配器尚未编写，目前仅在 [DESIGN.md](DESIGN.md) 中保留协议映射表。
- **还不能直接用于真实语音对话**：需先确定厂商、完成开通并执行真机试用。
- **自托管说明**：调研中的全双工开源模型（如 Moshi、PersonaPlex、FLM-Audio、MiniCPM-o 4.5、Fun-Audio-Chat）普遍需要 ≥20 GB 显存或 NVIDIA，且缺少委派机制，暂不适合 RX 7800 XT（16 GB AMD）主机。

## 本地试跑（假厂商，不产生费用）

```bash
npm install --ignore-scripts && npm run demo
```

打开打印出的地址，在 `#token` 前加上 `/?demo=1`（用内置测试音代替麦克风），点击「开始」。假厂商听不懂人话，请通过打字验证交互：

| 输入文本 | 预期行为 |
| --- | --- |
| `帮我查周四的航班` | 马上回答“好，我去看看”，右侧出现任务卡，约两秒多后播报结果 |
| （接着输入）`你好` | 任务仍在后台运行，可照常对话 |
| `改成周五` | 修改同一个委派任务，旧结果作废 |
| `算了` / 点击卡片「取消」 | 取消任务，结果不再播报 |
| 点击「停」或按 `Esc` | 立即停止播报，后台任务继续 |
| 刷新页面再点「开始」 | 续接同一通电话，未播报的结果补说一次 |

- `npm run demo -- --shape=tool` 可切换为「轮流说 + 函数调用」形态的假厂商。
- 可用环境变量 `PORT`、`PA_DATA_DIR` 指定端口与数据目录。

## 接入 DSH

将 [packages/dsh/cordis.patch.yml](packages/dsh/cordis.patch.yml) 加入 DSH profile。主要配置项如下：

| 配置项 | 默认值 | 含义 |
| --- | --- | --- |
| `provider` | `fake` | `fake` 或 `seeduplex` |
| `host` / `port` | `127.0.0.1` / `8787` | 网页与音频服务监听地址 |
| `dataDir` | `$PA_DATA_DIR`（其次 `$DSH_HOME`，再其次 `~/.dsh`）下的 `pa-voice` | 存档、token 与地址文件 |
| `mainSessionId` | `pa-main` | 主 PA 会话 ID |
| `personaFile` | 无 | 人设文本文件路径，应与主 PA 共用同一份 |
| `situation` / `capabilities` | 无 | 当前状况与主 PA 能力描述（辅助语音模型判断是否委派） |
| `requireToken` | `true` | 网页接入是否要求 token |
| `timing` | 见 [packages/core/src/config.ts](packages/core/src/config.ts) | 等待空档插话、迟到判定等时间阈值 |

厂商密钥需自行写入 `<dataDir>/config.json`（权限 `0600`），不写入仓库配置和日志：

```json
{ "seeduplex": { "apiKey": "…" } }
```

- 启动后带 token 的访问地址保存在 `<dataDir>/url.txt`。
- 浏览器需安全上下文才开放麦克风：Mac 上可通过 `ssh -L 8787:127.0.0.1:8787 <主机>` 后访问 `http://localhost:8787`；手机端需要 HTTPS（见下方「需要你决定」）。
- 装有 `pa-agentmsg` 时委派走 `userMessage`、结果走 `deliver`；未安装时直接进入 DSH 主会话。

## 核心机制

- **打断**：真全双工厂商先压低音量（duck），说“嗯”“对对对”等附和词不停播，确认抢话才停；轮流型厂商一开口即停。先清空本地播放与音频纪元，再通知厂商，旧帧不会再冒出。
- **委派**：同时支持不限数量的任务，每件事一张任务卡；改口、取消与反问均关联同一任务。
- **结果插入时机**：等待用户说完、PA 说完并静默片刻后再播报；一次只说一件，间隔过久先自然过渡；播报不到六成即被打断会排回队尾重说一次，已播过六成视为听到；重复结果不再播报。
- **主动说话**：提醒与外部消息也可在通话中插播；用户真正听到后才返回 `delivered: true`，未通话时交由 `pa-agentmsg` 走其他通道。
- **断线与换端**：网页断开 30 秒内可续接；厂商断开自动退避重连；PA 重启后未说的结果补说一次、不重做任务。携带续接凭据的另一端可接管同一通电话（网页本身的「转到手机」按钮尚未制作）。
- **存档与回传**。默认只保存文字、任务和送达状态。摘要依据用户最终转写、文字输入和播放通道完整确认的回复生成。通话原文留在语音侧，摘要失败时也不回传原文。打断或超时估算只留在通话侧。WebRTC 回执来自桥接端播放队列，无法据此确认手机扬声器或用户实际听到的内容。

## 测试结果

| 测试项 | 结果 | 说明 |
| --- | --- | --- |
| 本机仓库测试（macOS） | **86 / 86**，`tsc` 通过 | 原文见 [reports/test-local.txt](reports/test-local.txt) |
| 远端仓库测试（`/data/pa-work/pa-voice/repo`，Node 25.8.1） | **86 / 86**，`tsc` 通过 | — |
| 隐藏验收（本机，Codex 未看过） | **82 / 82** | 最终代码跑 2 轮一致，逐条见 [reports/test-hidden.txt](reports/test-hidden.txt) |
| 内置浏览器 + 假厂商 | 跑通 | 见下表与说明 |

- Codex 沙箱禁止监听本机端口，其自行运行有 7 项未跑；上表数字均在沙箱外重跑得到。
- 隐藏验收曾修正两条测试自身的问题（发送帧数超过传输上限、静音前未给发送留时间），被测行为标准未放宽。

| 验收维度 | 隐藏验收编号 | 浏览器实测情况 |
| --- | --- | --- |
| 打断后立即停播 | `01 04 N2 N3 N5 T2` | 14 ms 内字幕截断到听到的地方（假厂商抢话到字幕更新，不含真实识别延迟） |
| 委派期间继续对话 | `09 I1` | ✓ |
| 迟到结果插入 | `10 11 12 N6 I3` | ✓ |
| 取消 | `16 17 18 19 M6` | ✓ |
| 断线恢复 | `15 24–29 I7` | 厂商断开自动恢复；刷新页面可续上 |
| 并发多任务 | `13 44 M7` | 三个并发、取消一个，另两个各播报一次 |
| 重复结果不重复说 | `14 21 30 I1 I5` | ✓ |
| 附和不打断 | `03 N1 N4` | ✓ |
| 联调真实 `pa-agentmsg` 核心 | `I1–I7` | 尚未联调 |

## 已知不足与未验证项

### 已知不足

1. 真厂商目前仅有豆包 Seeduplex 骨架；Qwen、GPT-Live 适配器尚未编写，仅有协议映射表。
2. 主 PA 在**同一轮**内同时回复两个语音请求时，`pa-agentmsg` 仅能给回复标注最后一条的 `inReplyTo`：两段内容都会说出，但前一张任务卡会停留在「进行中」（读代码得出，接口建议见文末）。
3. 主 PA 单轮分多段说话时每段都会念出；已在委派提示中要求“直接给结果”，真实模型是否遵守未验证。
4. 未装 `pa-agentmsg` 时，取消任务仅停止播报结果，不会中止主 PA 该轮运行；未说出的结果只能放回主会话，无法推送到手机。
5. 照念型厂商（豆包）会按原文朗读注入结果（已先转口语），不会自行转述。
6. 仅支持单用户、同时一通电话。
7. 网页端暂无「转到手机」按钮，也不支持 PA 主动来电呼入。

### 尚未验证

- 任何真实语音模型：中文表现、端到端延迟、打断手感、函数调用期间能否继续闲聊、通话中能否默默插入上下文（豆包文档未写明）。
- 豆包 3.0 是否已对个人账号全面开放（2026-06 报道为邀测，文档更新至 2026-11-12），以及控制台实际计费标准是否适用 3.0。
- 真实麦克风与外放场景下的回声消除（当前使用测试音替代）；真实手机浏览器（仅按手机视口尺寸验证，未上真机）。
- 完整 DSH 进程内加载（仅用真实 Cordis 上下文测试）；DSH 主会话版委派仅对假 agent 测试。
- 长通话（10 分钟以上）与弱网环境。

## 待用户确认与真机试用预估

### 需要你做

1. 确定下表中的待定事项。
2. 同意试用后：开通所选厂商，将密钥自行写入 `config.json`。
3. 分别用耳机和外放实测一次，反馈打断与插话体验。

### 需要你决定

| 问题 | 建议选项 |
| --- | --- |
| 先用哪家 | **豆包 Seeduplex**（真全双工、中文优、国内直连，已有骨架）。若未开放或费用过高，改用 **Qwen-Omni-Flash**（便宜、账号现成，但非真全双工，需补写适配器） |
| 是否同意下方试用花费 | 同意，上限 **20 元** |
| 客户端形态 | 先用网页；体验稳定后再考虑 Mac 菜单栏或 iOS App（仅替换传输层） |
| 手机连接方式 | Tailscale Serve 提供 HTTPS |
| 人设来源 | 从 `pa-mem` 导出同一份人设文本，通过 `personaFile` 指向 |
| 转写保存策略 | 长期保存（仅纯文本） |
| 是否用 GPT-Live 作标杆 | 暂不：官方不支持中国大陆与香港 |

### 真机试用用量与费用预估（等待确认，尚未运行）

| 步骤 | 预估用量 | 预估费用 |
| --- | --- | --- |
| 豆包：连通性、音色、函数调用、打断、静默注入上下文 | 5 次 × 2 分钟 | 约 3 元 |
| 豆包：完整试用一次（委派两件事、打断、重连） | 20 分钟 | 约 6 元 |
| （可选）Qwen：同等 30 分钟试用 | 免费额度内；按单价约 1–3 元 | 0–3 元 |
| （可选）GPT-Live：30 分钟 | $0.05 / 分钟 | 约 $1.5 |

> 豆包估算依据音频输入 80 元/百万 token、音频输出 300 元/百万 token，并按 PA 说话占四成时间估算，未计入历史缓存优惠；实际单价以控制台为准。主 PA 自身模型调用费用另计（约十余轮对话）。

## 对外部接口的修改建议

<details>
<summary>对 pa-agentmsg 与聊天通道的接口建议（来自测试与源码走读）</summary>

**第 5 节（`pa-agentmsg`）**——前三条对方已实现，建议同步写入 `parallel-build.md`：

1. `UserDelivery.inReplyTo`、`UserMessage.cancels`。
2. `UserRecipient` 允许多个，带 `id`、`priority`；`deliver` 允许等待数十秒。
3. 主 PA 回复的 `urgent: true` 表示“现在就给”，而非“打断正在说的话”；建议另增 `interrupt?: boolean`，或明确通道可自行编排播报时机（`pa-voice` 已按此处理）。
4. **新增**：同一轮回复多条主人消息时，在 `inReplyTo` 之外增加 `answers?: string[]`，以便通道逐一完结对应任务卡。
5. **新增**：标出一轮中的最后一段（`final?: boolean`），便于通道仅将最后一段作为结果播报。

**第 6 节（聊天通道）**：`pa-voice` 本身不是聊天通道；希望飞书等通道的消息中可附带指向 `paVoice.url` 的「接着语音聊」链接按钮。

</details>

## 文档与许可

- 设计与方案调研：[DESIGN.md](DESIGN.md)
- 许可证：MIT（见 [LICENSE](LICENSE)）
