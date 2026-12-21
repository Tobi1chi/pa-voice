# pa-voice 设计

> 2026-11-29。外部资料访问日期都是 2026-11-29。
> 标记：【官方】厂商文档写明；【二手】媒体或论文；【待验证】没有实跑过；【待定】要用户定。
> 没有调用任何收费接口，没有登录任何账号。

## 0. 一页结论

- **“gpt-live”就是 OpenAI 的 GPT-Live**（ChatGPT 2026-07-08 上线，API 2026-09-10 上线，当前型号 `gpt-live-1.1`）。它是真全双工：边听边说，自己决定何时开口、停、附和。要动脑的事交给后面的模型，官方把这叫 delegation。其中 **client delegation** 模式的后端由我们自己跑，和“语音委派给 PA”一模一样。
- **pa-voice 的做法**：语音模型只管听、说、打断和闲聊；要查、要办、要想的都交给主 PA；结果由 pa-voice 挑时机让语音模型用自己的话说出来。语音模型没有自己的工具和记忆，所以不会长出第二个人格。
- **推荐组合**（待定，见 §9）
  - 日常用：**豆包实时语音 3.0（Seeduplex）**，真全双工，中文强，国内直连。
  - 先跑通：**百炼 Qwen3.8-Omni-Flash-Realtime**，不是真全双工，但很便宜，有免费额度，账号已有。
  - 体验标杆：**GPT-Live-1.1 client delegation**，架构最贴，但官方不支持中国大陆和香港，音色表里没有中文音色。
- 客户端第一版用网页（Mac 和手机都能开），音频走 WebSocket；以后换 WebRTC 或 App 只换 `AudioTransport`。

## 1. 方案对比

### 1.1 GPT-Live 是怎么工作的【官方】

- 没有“轮次”：客户端不能创建、取消、截断一次回复，模型自己收放（[LiveKit 说明](https://docs.livekit.io/agents/models/realtime/plugins/gpt-live)）。
- 委派有两种，建会话时选定，中途不能换（[Delegation](https://developers.openai.com/api/docs/guides/live-delegation)）：
  - `responses`：OpenAI 托管后端模型。
  - `client`：后端自己跑。收到 `session.delegation.created`，**里面只有编号，没有任务内容**，要自己用转写拼上下文。
- 结果怎么回去：`session.commentary.append`（用自己的话说出来）、`session.thinking.append`（默默知道）、`session.instructions.append`（改变行为，可打断正在说的话）。每条 ≤500 token。
- 官方原话要点：打断说话**不会**停掉后端工作；后端完成**不等于**用户听到；换会话后要防止旧会话的迟到结果覆盖新的。这三条直接写进了 §4、§5。
- WebSocket 音频没有时间字段，也没有“说完了”事件（[WebSockets](https://developers.openai.com/api/docs/guides/voice-websockets?api=live)），播放进度必须由客户端回报。
- 断线：`store:true` 可 fork 续接；否则新建会话，用最多 128 条 / 8192 token 的历史开场（[Sessions](https://developers.openai.com/api/docs/guides/live-conversations)）。

### 1.2 云端方案

| | GPT-Live-1.1 | OpenAI Realtime 2.x | Gemini 3.8 Live | 豆包 Seeduplex 3.0 | 百炼 Qwen3.8-Omni-Flash-Realtime |
|---|---|---|---|---|---|
| 双工 | 真全双工，模型管收放 | 轮流 + 打断（VAD） | 轮流 + 打断 | 真全双工 | 轮流 + 打断；文档称“双工交互”，但对话靠 `semantic_vad` 分轮 |
| 委派 / 异步工具 | 原生委派，不卡对话 | 函数调用；异步未查到 | `NON_BLOCKING` + `INTERRUPT / WHEN_IDLE / SILENT` | 函数调用；期间能否继续聊没写【待验证】 | 函数调用；期间能否继续聊没写【待验证】 |
| 中文 | 支持多语；音色表无中文，中文实测没找到 | 支持 | 支持 70 种语言 | 中文优先，8 种方言 | 113 种语种方言识别、36 种合成 |
| 延迟 | 打断后 0.135–0.322 s 回应（印度语评测）【二手】 | 没查到可比数字 | 没查到可比数字 | 没查到官方数字 | 没查到官方数字 |
| 价格 | $0.05/分钟，WebRTC 待机 $0.02/分钟 | 音频入 $32 / 出 $64 每百万 token | 音频入 $0.005 / 出 $0.018 每分钟；有免费层（数据会用于改进） | 音频入 80 / 出 300 元每百万 token（≈0.03 / 0.45 元每分钟）；是否适用 3.0 以控制台为准 | 音频入 6 / 出 12 元每百万 token（≈0.0025 / 0.009 元每分钟，历史重复计入）；新用户 100 万 token |
| 国内可达 | 支持地区列表没有中国大陆、香港 | 同左 | 可用地区列表没有中国大陆、香港 | 直连 | 直连（北京地域） |
| 会话上限 | 有时长上限，数字没查到 | — | 连接约 10 分钟，可续接 | 10 分钟无交互断开；保留最近 20 轮 | 单次 120 分钟 |
| 续接 | fork / 历史开场 | 历史开场 | session resumption | 带回 `session.id` | 历史开场 |
| 来源 | [型号](https://developers.openai.com/api/docs/models/gpt-live-1.1) [地区](https://developers.openai.com/api/docs/supported-countries) | [型号](https://developers.openai.com/api/docs/models/gpt-realtime-2) | [工具](https://ai.google.dev/gemini-api/docs/live-api/tools) [价格](https://ai.google.dev/gemini-api/docs/pricing) [地区](https://ai.google.dev/gemini-api/docs/available-regions) | [协议](https://docs.volcengine.com/docs/DoubaoVoice/endtoend-realtime-voice-full-duplex-version?lang=zh) [必读](https://docs.volcengine.com/docs/DoubaoVoice/access-mustread?lang=zh) [价格](https://www.volcengine.com/docs/6561/1359370) | [文档](https://help.aliyun.com/zh/model-studio/realtime) [价格](https://help.aliyun.com/zh/model-studio/model-pricing) |

延迟来源：[IndicFDB](https://arxiv.org/pdf/2609.31967)（二手，非中文）。Seeduplex 2026-06 报道为邀测（[同花顺](https://news.10jqka.com.cn/20260618/c677581210.shtml)），文档 2026-11-12 仍在更新，是否已全开放要看控制台【待验证】。

### 1.3 自托管

| 方案 | 双工 | 中文 | 硬件 | 许可 | 结论 |
|---|---|---|---|---|---|
| [Moshi](https://github.com/kyutai-labs/moshi) | 真全双工，实测约 200 ms | 无 | 24 GB 显存 | 代码 MIT/Apache，权重 CC-BY 4.0 | 不会中文 |
| [PersonaPlex](https://github.com/NVIDIA/personaplex) | 真全双工，基于 Moshi | 无 | 同级 | 代码 MIT，权重 NVIDIA Open Model | 不会中文 |
| [FLM-Audio](https://github.com/cofe-ai/flm-audio) | 真全双工 | 中英 | ≥20 GB **NVIDIA** | Apache-2.0 | 研究级 |
| [MiniCPM-o 4.5](https://github.com/OpenBMB/MiniCPM-o) | 全双工（时分），9B | 中英 | 未在 AMD 上核对 | 代码 Apache-2.0，权重另有说明 | 自托管首选观察对象 |
| [Fun-Audio-Chat](https://github.com/FunAudioLLM/Fun-Audio-Chat) | 有 Duplex 变体 | 中英 | 约 24 GB | Apache-2.0 | 观察 |
| [LiveKit agents](https://github.com/livekit/agents-js) / [Pipecat](https://github.com/pipecat-ai/pipecat) 管线 | 轮流 + 打断 | 看所选 ASR/TTS | CPU 即可 | Apache-2.0 / BSD-2 | 能换厂商，但延迟是三段相加；是传输和编排，不是语音模型 |

主机是 RX 7800 XT（16 GB，AMD）：上面的全双工模型都要 ≥20 GB 或 NVIDIA，**现在不适合自托管**。开源模型也都没有委派机制。

### 1.4 结论对接口的影响

1. 厂商分两类：模型自己管收放（GPT-Live、Seeduplex），和 VAD 分轮（Realtime、Gemini、Qwen）。核心不能假设有“轮次”。
2. 委派信号有两种形状：只有编号（GPT-Live），或函数调用带任务文字（其他）。两种都要支持。
3. 大多数厂商的函数调用可能卡住对话。统一做法：适配器收到调用**立刻回一个占位结果**（“已经交给后面去办，先别猜结果，可以继续聊”），真结果之后作为新内容注入。这样不依赖厂商的异步能力。
4. 停播不能指望厂商：一律先停本地播放，再告诉厂商。

## 2. 总体结构

```
浏览器 / 手机 / 以后的 App
   │  AudioTransport（麦克风上行、播放下行、播放进度、立即清空）
   ▼
VoiceSession（core 状态机）────────── 转写存档（node:sqlite）
   │                    │
   │ VoiceProvider      │ Delegator
   ▼                    ▼
实时语音模型          paAgentmsg / DSH 主会话 → 主 PA（唯一的大脑）
```

| 包 | 内容 |
|---|---|
| `packages/core` | 类型、状态机、播放纪元、委派簿、插入策略、存档；无厂商、无 DSH、无网络 |
| `packages/providers` | 假厂商 `fake`；豆包 `seeduplex` 骨架 |
| `packages/transport-ws` | WebSocket 音频传输 + 静态网页 |
| `packages/web` | 最简网页客户端（AudioWorklet，无框架、无构建） |
| `packages/dsh` | Cordis 薄插件：`paVoice` 服务、`paAgentmsg` 版与 DSH 主会话版 Delegator |

## 3. 三个端口

以 `packages/core/src/types.ts` 为准；这里列出全部方法和含义。音频一律单声道 s16le PCM，采样率由能力声明。

```ts
// ---------- VoiceProvider ----------
interface VoiceProvider {
  readonly id: string;
  readonly capabilities: VoiceCapabilities;
  connect(options: VoiceConnectOptions): Promise<VoiceProviderSession>;  // 每次连接 = 一个 session
}
interface VoiceCapabilities {
  duplex: "native" | "turn-based";
  delegation: "native" | "tool";
  bargeIn: "model" | "server-vad";          // 谁判断用户在抢话
  speak: "paraphrase" | "verbatim";         // speak 注入是转述还是照念
  silentContext: boolean;                   // 能否默默塞上下文
  resume: "session-id" | "seed";
  inputRate: 16000 | 24000; outputRate: 16000 | 24000;
}
interface VoiceConnectOptions {
  instructions: string;                     // 人设 + 委派规则
  history: Array<{ role: "user" | "assistant"; text: string }>;
  resumeId?: string;
  onEvent(e: VoiceProviderEvent): void;     // 同步回调，按到达顺序
  signal?: AbortSignal;
}
interface VoiceProviderSession {
  readonly resumeId?: string;
  sendAudio(pcm: Uint8Array): void;
  sendText(text: string): void;             // 用户打字
  inject(u: ContextUpdate): Promise<void>;  // 厂商接受即 resolve；不代表已说出
  interrupt(): void;                        // 停掉当前生成，幂等
  setMuted(muted: boolean): void;
  close(): Promise<void>;
}
interface ContextUpdate {
  id: string;                               // 幂等键
  mode: "speak" | "silent" | "instruct";
  text: string;
  delegationId?: string;                    // 厂商的委派编号，有就原样带回
}
type VoiceProviderEvent =
  | { type: "ready"; resumeId?: string }
  | { type: "user.speech.started"; atMs: number }
  | { type: "user.speech.stopped"; atMs: number }
  | { type: "user.transcript"; itemId: string; text: string; final: boolean; startMs?: number; endMs?: number } // text 是该 item 的全文，不是增量
  | { type: "assistant.output.started"; outputId: string; injectId?: string }   // injectId：这段话是由哪条 speak 引起的
  | { type: "assistant.audio"; outputId: string; pcm: Uint8Array }
  | { type: "assistant.transcript"; outputId: string; text: string }            // 累计全文
  | { type: "assistant.output.done"; outputId: string; interrupted: boolean }
  | { type: "delegation.requested"; delegationId: string; task?: string; amends?: string }
  | { type: "delegation.cancel"; delegationId?: string; hint?: string }
  | { type: "usage"; seconds?: number; inputTokens?: number; outputTokens?: number }
  | { type: "error"; code: string; message: string; fatal: boolean }
  | { type: "closed"; reason: "requested" | "lost" | "expired" | "error" };

// ---------- AudioTransport ----------
interface AudioTransport {
  readonly id: string;
  start(onPeer: (peer: AudioPeer, hello: PeerHello) => void): Promise<{ url: string }>;
  stop(): Promise<void>;
}
interface PeerHello { client: string; resumeToken?: string; inputRate: number; outputRate: number; }
interface AudioPeer {
  readonly id: string;
  sendAudio(f: { epoch: number; outputId: string; seq: number; pcm: Uint8Array }): void;
  flush(epoch: number): void;               // 立刻清空，丢掉 epoch 更小的帧
  duck(on: boolean): void;                  // 压低音量，不停播
  send(m: ServerMessage): void;             // 字幕、任务卡、状态
  onEvent(cb: (e: PeerEvent) => void): void;
  close(reason: string): void;
}
type PeerEvent =
  | { type: "audio"; pcm: Uint8Array }
  | { type: "playback"; epoch: number; outputId: string; playedMs: number; ended: boolean }
  | { type: "local-speech"; speaking: boolean }       // 客户端本地人声检测（回声消除之后）
  | { type: "text"; id: string; text: string }
  | { type: "interrupt" } | { type: "mute"; muted: boolean }
  | { type: "task.cancel"; taskId: string } | { type: "hangup" }
  | { type: "closed" };

// ---------- Delegator ----------
interface Delegator {
  readonly id: string;
  start(task: DelegationTask, sink: DelegationSink): Promise<{ accepted: boolean; detail?: string }>;  // 以 task.id + revision 幂等
  amend(task: DelegationTask, sink: DelegationSink): Promise<{ accepted: boolean; detail?: string }>;  // revision 已加一
  cancel(taskId: string, reason: string): Promise<{ status: "cancelled" | "requested" | "too-late" | "unknown" }>;
  recover(tasks: DelegationTask[], sink: DelegationSink): Promise<void>;      // 重连或重启后重新挂上
  archive?(entry: ConversationArchive): Promise<void>;                        // 通话结束，交回主 PA
  undelivered?(u: UndeliveredResult): Promise<void>;                          // 没来得及说的结果，让别的通道送
}
interface DelegationTask {
  id: string; conversationId: string; revision: number;
  request: string;                          // 厂商给的任务文字，或从转写拼出的用户原话
  context: Array<{ role: "user" | "assistant"; text: string; at: string }>;   // 最近若干轮，助手的话只含用户真听到的部分
  at: string;
}
interface DelegationSink { update(u: DelegationUpdate): void; }
interface DelegationUpdate {
  taskId: string; revision?: number;
  updateId: string;                         // 幂等键
  kind: "progress" | "question" | "result" | "failed" | "cancelled";
  text: string; urgent?: boolean; at: string;
}
```

主动说话（提醒、盯梢命中、迟到的别处结果）不属于任何委派，走同一个插入队列：

```ts
interface VoiceHost {
  readonly active: boolean;
  deliver(d: UserDelivery): Promise<{ delivered: boolean; channel?: string; reason?: string }>;
}
```

`deliver` **等用户真听到才算 `delivered: true`**；没有通话、挂断、超时都返回 `false`，让 pa-agentmsg 换别的通道。所以不会丢，也不会两边各说一遍。

## 4. 状态机

不是一条线，是四个并行的小状态机：

| 机器 | 状态 |
|---|---|
| 连接 | `idle → connecting → live ⇄ reconnecting → ended` |
| 话权 | `quiet / user / assistant / both`（由人声事件和播放进度共同决定） |
| 每个委派 | `requested → running → (question) → ready → speaking → heard`；旁支 `cancelling → cancelled`、`failed`、`undelivered` |
| 播放 | `epoch` 单调递增；只播当前纪元 |

### 4.1 打断与抢话

1. `user.speech.started` 到来，且正在播放：**同一个同步调用里** `epoch += 1` 并 `peer.flush(epoch)`，然后才 `provider.interrupt()`。在途旧帧到了客户端也因纪元小被丢。
2. 被打断的那段 `outputId` 之后再来的音频一律丢弃。
3. 记下打断时的 `playedMs`，存档里助手那句话只保留听到的部分（按时长比例截断，标 `interrupted`）。
4. `bargeIn: "model"`（真全双工）不一听到声音就停：客户端本地人声或厂商 `user.speech.started` 先触发 `duck`（压到两成音量）。下面任一条成立才算抢话、才停播：转写里出现不是附和的话（增量也算）、厂商自己把输出标成被打断、用户按停、一直说了 `bargeInMs`（1000）还没有任何转写。只说了“嗯”“对对对”就恢复音量，也不影响正在说的结果。`server-vad` 的厂商没有这一步，人声一到就停。
5. 用户按“停”按钮（`interrupt`）等同第 1 步。
6. **打断只停嘴，不停任务。**

### 4.2 委派中继续聊

- 收到 `delegation.requested` 立即建任务、写库、调 `Delegator.start`，不 await，语音继续。
- 没有任务文字时，用用户最近这次开口的转写作 `request`（太短、又是在回答反问时，往前多带一句），最近 12 轮作 `context`。闲聊不混进请求。转写可能晚到：短等 `transcriptGraceMs`（400 ms），再发出。
- 同一个 `delegationId` 重复到达：忽略。`amends` 指向已有任务：`revision + 1`，走 `amend`。旧 revision 的结果到了就丢。
- 任务数不限；界面显示任务卡。

### 4.3 结果什么时候说

| 情况 | 处理 |
|---|---|
| 进度 | 默默注入（`silent`），界面更新，不出声 |
| 普通结果 | 等空档：用户没在说、播放已结束，且静了 `gapMs`（700） |
| 用户一直在说 | 一直等，绝不插嘴 |
| 助手在长篇大论 | 等它这段说完 |
| `urgent` | 不等助手说完：在用户没说话时打断助手自己，马上说 |
| 反问（question） | 优先于普通结果 |
| 迟到（任务超过 `lateMs` 15 s，或中间聊过别的） | 注入文字带一句提示：先自然过渡（“对了，刚才让我查的…”） |
| 多个同时到 | 一次说一个：紧急 > 反问 > 先到先说；上一个说完再说下一个 |
| 已取消 / 旧 revision / 重复 | 不说，只留记录 |

“说完”以客户端回报的播放进度为准。`speak` 注入后：
- 播到 ≥60% 或播完 → `heard`。
- 不到 60% 被打断 → 默默告诉模型“刚才没说完”，排回队尾，最多重说一次；第二次再被打断就算用户不想听，标 `heard`，内容留在上下文里。
- `speakTimeoutMs`（8 s）内厂商没开口 → 重试一次注入（同一个幂等键），再不行标 `undelivered`。

**给模型的提示放在 `【…】` 里。** 注入文字里 `【…】` 是说给模型的（比如“【先自然过渡】”），不念出来：转述型厂商靠指令约束，照念型厂商由适配器剥掉。照念型厂商还会先把结果变成口语（去掉标题、列表、代码块，网址换成“链接我放在文字里了”），任务卡和存档里留原文。超过 1200 字的结果只说前面一段，其余默默给模型，用户想听再细说。

### 4.4 去重

- 每个 `updateId` 只处理一次；同一 `taskId + revision` 只认第一个 `result / failed`，之后内容不同的也只默默注入。
- 已说过的写库，重启、重连后不再说。
- 通话里口头说出的和 `deliver` 来的按 `key` 去重；已对上某个委派的 `deliver` 只走委派那一条。

### 4.5 取消

- 来源：用户口头（厂商 `delegation.cancel`）、界面按钮、`hangup` 不取消（后台继续，结果走别的通道）。
- `hint` 模糊时：只有一个在跑就取消它；有多个而对不上，就不动，让语音模型问一句。
- 先本地标 `cancelling`，从此压住它的结果；再调 `Delegator.cancel`。返回 `too-late` 就默默注入实情（“已经办完了：…”），不假装取消成功。

### 4.6 断线恢复

| 断的是 | 处理 |
|---|---|
| 客户端 ↔ PA | 保留厂商会话 `graceMs`（30 s），送静音保活；客户端带 `resumeToken` 回来：新纪元、重发任务卡和最近字幕。超时则结束通话 |
| PA ↔ 厂商 | 立即停播；退避重连（0.5、1、2、4、8 s）；用 `resumeId` 或最近历史开场；未说的结果留在队列，不丢不重；旧 session 的事件全部忽略 |
| 致命错误（鉴权、参数） | 不重连，告诉用户 |
| PA 进程重启 | 从库里恢复未完成任务，`Delegator.recover`；已说过的不再说 |

`speak` 已发出、没收到开口就断线：播放进度为 0 → 重说；播过一部分 → 按 60% 规则。

## 5. 同一个 PA

- **语音模型只是嘴和耳朵。** 它的指令由三段拼成：PA 人设（和主 PA 同一份）、当前上下文（最近几轮主会话、没结束的事）、委派规则。规则要点：事实、日程、记忆、要办的事一律交后面；没结果前不猜；不自称另一个助手；说“我去看看”，不说“我让助理去”。
- **委派是主人的消息。** `userMessage({ channel: "voice" })` 进同一个主 PA 会话（GT-24），带最近几轮语音转写，主 PA 知道刚才在聊什么。
- **没委派的闲聊也回到主 PA。** 支持 `appendContext` 的 paAgentmsg 按通话和记录编号去重。用户输入取最终转写或通话内文字。回复要求播放结束回执覆盖完整音频，Pipeline 使用实际送往语音合成的文本。WebRTC 桥接队列只确认输出进度。Pipeline 挂断后归档确认记录并关闭话题，原生语音供应商仍发布 `voice.ended` 状态。没有 paAgentmsg 的独立 DSH 宿主沿用原有挂断交接。
- **存档** `PA_DATA_DIR/pa-voice/voice.sqlite`：会话、逐句转写（助手句分“生成的”和“听到的”）、任务、更新、送达。默认不存音频。

### 5.1 paAgentmsg 版 Delegator

| 动作 | 用现有接口怎么做 |
|---|---|
| `start` | `userMessage({ id: "pa-voice:<taskId>:<rev>", channel: "voice", conversation, text, replyToKey? })` |
| 结果回来 | `UserRecipient.deliver`。优先按 `inReplyTo`（建议新增）对任务；没有就看 `topic`；再没有且只有一个在跑就算它的（`event:`、`dead:` 开头的通知除外）；否则当主动消息 |
| `cancel` | 发一条“刚才那件事不用了：…”，带 `cancels`，返回 `requested`，本地压住 |
| 紧急程度 | pa-agentmsg 给主 PA 的回复都标 `urgent`；在语音里按普通结果等空档，不打断自己。提醒类保留原来的紧急标记 |
| `recover` | 重新登记等待，不重发 |
| `confirmTurn` | `appendContext` 静默提交确认记录。重新接续通话时补交缺少回执的记录。 |

### 5.2 DSH 主会话版 Delegator（没装 paAgentmsg 时）

`followup` 进主会话，拿到自己那条消息所在的 turn，`turn/end` 时取该 turn 最后一条 assistant 文本作结果。主会话编号由配置 `mainSessionId` 给。

## 6. WebSocket 协议（transport-ws）

- 文本帧是 JSON 控制消息；二进制帧是音频：上行 `[0x01][pcm…]`；下行 `[0x02][epoch u32le][seq u32le][outputId 长度 u8][outputId utf8][pcm…]`。
- 首帧 `hello`，必须带 token（首次启动随机生成，存 `PA_DATA_DIR/pa-voice/token`，0600；也可配置关闭）。默认只听 `127.0.0.1`。
- 浏览器要安全上下文才给麦克风：Mac 用 `ssh -L` 转发后开 `http://localhost:<port>`；手机要 HTTPS（Tailscale Serve 之类）。

## 7. 网页客户端

一个页面：状态圆球（听 / 说 / 想 / 断线）、双方字幕（可同时滚动）、任务卡（可取消）、静音、停、挂断、打字。采集开 `echoCancellation`、`noiseSuppression`、`autoGainControl`，AudioWorklet 降采样；播放 AudioWorklet 按纪元丢帧、每 100 ms 回报进度。`?demo=1` 用内置测试音源代替麦克风。

GT-11 的“不自建网页聊天页”仍成立：这里只做语音，不做会话列表和审批。

## 8. 厂商适配

| 核心概念 | 豆包 Seeduplex（写骨架） | GPT-Live（映射，未写） | Qwen Realtime（映射，未写） |
|---|---|---|---|
| 连接 | `session.create` → `session.created` | `session.start` → `session.started` | `session.update` → `session.updated` |
| 上行 | `input_audio_buffer.append` 16k，20 ms 一包，按实时速度 | `session.input_audio.append` 24k | `input_audio_buffer.append` 16k |
| 抢话 | `…input_audio_transcription.started` | `session.input_transcript.delta` 时正在播 | `input_audio_buffer.speech_started` |
| 下行 | `response.output_audio.started/delta/done` | `session.output_audio.delta`，按间隔切段 | `response.audio.delta / done` |
| 委派 | 工具 `delegate_to_pa`：`response.function_call_arguments.done` | `session.delegation.created` | 工具调用 |
| 占位 | `conversation.item.create` role=tool，立刻回 | `session.thinking.append` | `function_call_output` + `response.create` |
| speak | `speech_text_buffer.replacement.append/commit`（照念） | `session.commentary.append` | item + `response.create` |
| silent | `conversation.item.create` 成对历史【待验证：能否在通话中塞】 | `session.thinking.append` | `conversation.item.create` |
| 打断 | `response.cancel` | 无；停本地播放 | `response.cancel` |
| 静音 | `input_audio_mute.commit` / `unmute` | `session.input_audio.mute` | 停送音频 |
| 续接 | 回传 `session.id` | `fork` 或 `session.input` | 历史开场 |

骨架选 Seeduplex，因为它是推荐的日常厂商，且形状（函数调用、照念）和假厂商默认形状（只给编号、转述）互补，两种都被测到。

## 9. 推荐与待定

| | 组合 | 理由 |
|---|---|---|
| 推荐 | Seeduplex + 网页 WebSocket + paAgentmsg | 国内真全双工，中文，直连 |
| 先跑通 | Qwen3.8-Omni-Flash-Realtime + 同上 | 便宜，账号现成，先验证整条链路和中文 |
| 备选 | GPT-Live-1.1 + WebRTC | 架构最贴；要海外网络和账号，官方不支持大陆 / 香港 |
| 以后 | MiniCPM-o 一类自托管 | 等硬件和委派能力 |

要用户定的见 README「需要你决定」。
