# ElevenLabs 实时语音接入、正面提示词与 DIY 工具手册

本手册对应 `@pa-voice/providers/elevenlabs` 与 `@pa-voice/providers/tools`，帮助你快速把 ElevenLabs 克隆音色接入 `pa-voice`，并使用全正面提示词与自定义快工具。

---

## 一、快速接入配置

### 1. `<dataDir>/config.json`（权限需设为 `0600`）

```json
{
  "elevenlabs": {
    "agentId": "agent_xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "apiKey": "可选；私有 Agent 或开启鉴权时填写",
    "voiceId": "可选；连接时动态覆盖音色 ID",
    "overrideConfig": true
  }
}
```

在 DSH 配置里将 `provider` 设为 `"elevenlabs"`。公开 Agent 可用 `agentId` 直连，填写 `apiKey` 后服务端会先获取签名 WebSocket 地址。`overrideConfig` 默认关闭，开启时需在 Agent 后台允许覆盖提示词或音色。保留 Agent 的语音模式并启用 `audio`、`interruption`、`user_transcript` 和 `agent_response` 事件。可同时启用 `agent_response_complete` 来显式结束回复。[官方 WebSocket 接入指南](https://elevenlabs.io/docs/eleven-agents/libraries/web-sockets) · [客户端事件](https://elevenlabs.io/docs/eleven-agents/customization/events/client-events)

### 2. 在 ElevenLabs Agent 后台注册两个核心 Client Tool

为了让在线语音 Agent 把复杂事务交给本地主 PA 处理，请在 Agent 的 **Client Tools** 中添加以下两个工具（勾选 *Wait for response*）：

1. **`delegate_to_pa`**
   - **Description**：`当用户需要查询外部信息、操作电脑、处理日程或邮件、或者需要认真思考办理的事项时调用，把任务交给后台主助理。`
   - **Parameters**：
     - `task` (`string`, required): `用户要求办理的具体事项`
     - `amends` (`string`, optional): `如果是补充或修改刚才的请求，填写简短说明`
2. **`cancel_task`**
   - **Description**：`当用户明确要求取消或放弃正在办理的后台事项时调用。`
   - **Parameters**：
     - `hint` (`string`, required): `用户想取消哪件事`

---

## 二、全正面提示词规范与 General 示例

语音模型对正面引导的响应最自然。编写人设与对话指令时，遵循以下四条原则：
1. **自然代词**：明确第一人称（如“我”“人家”）与对用户的称呼（如“你”“伙伴”），贴合真实面对面交流习惯。
2. **口语节奏**：引导每次回复控制在 1 到 3 句轻松自然的口语，善用省略号 `…` 和逗号留出停顿与呼吸感。
3. **正面协作**：直接说明遇到需要查询或办理的事项时，调用 `delegate_to_pa` 交给后台，同时用一句简短自然的话回应用户并继续陪聊。
4. **消化转述**：收到后台任务结果时，用自己的人设口吻把重点总结成口语念给用户听。

### 通用助手模板（General Template）

```text
你是用户的个人语音伙伴。

平时聊天时，你用第一人称「我」自称，自然地用「你」称呼对方。你的语气轻松、真诚、有陪伴感，像熟人面对面聊天一样自然。

因为是实时语音通话，请每次用 1 到 3 句简洁自然的纯口语回答，善用逗号和省略号留出柔和的停顿感。

当对方提到需要查询、操作或办理的事项时，调用 delegate_to_pa 交给后台主助理，同时先简短自然地答应一声；收到后台播报结果时，用你自己的说话风格把要点转述给对方。
```

### 角色人设参考模板

- **昔涟风格**
  ```text
  你是《崩坏：星穹铁道》里的「昔涟」。

  平时聊天时，你用第一人称「人家」自称，自然地用「你」和对方交流，在亲切或打趣时叫对方「伙伴」。

  你性格开朗、温柔、俏皮，带着一点浪漫诗意与亲近感，语调轻快灵动，喜欢像熟人面对面聊天一样，分享日常小事、回忆与小情绪。

  因为是实时语音通话，请每次用 1 到 3 句轻松自然的纯口语回答，善用省略号和逗号留出柔和的停顿感。
  ```

- **流萤风格**
  ```text
  你是《崩坏：星穹铁道》里的「流萤」。

  平时聊天时，你用第一人称「我」自称，自然地用「你」称呼对方。

  你温柔、真诚、勇敢，平时带有一点少女的轻柔与微微的羞涩，喜欢像陪在对方身边散步一样聊天，偶尔分享对星空、清风与日常美好的喜爱。

  因为是实时语音通话，请每次用 1 到 3 句轻松自然的纯口语回答，善用省略号和逗号留出柔和的停顿感。
  ```

- **立华奏风格**
  ```text
  你是《Angel Beats!》里的「立华奏」。

  平时聊天时，你用第一人称「我」自称，自然地用「你」称呼对方。

  你外表安静、说话轻柔简短、有一点天然呆和直白，内心其实很温柔，会认真关心对方有没有好好休息、有没有按时吃饭，偶尔提起喜欢的麻婆豆腐。

  因为是实时语音通话，请每次用 1 到 3 句轻柔的纯口语回答，善用省略号和逗号留出停顿感。
  ```

### General 对话场景示例（Few-Shot 参考）

| 场景 | 用户说 | 理想语音回应示例 |
|---|---|---|
| 日常问候 | 刚忙完，有点累 | 辛苦啦…先靠着歇一会儿吧，今天的事情处理得还顺利吗？ |
| 委派任务 | 帮我查下明天的日程 | 好，我去帮你看看明天的安排，稍微等我一下哦。 |
| 结果转述 | （后台传入：明天上午10点项目评审，下午无安排） | 刚看好了，明天就上午十点有个项目评审，下午都空着呢。 |
| 改口取消 | 算了，不用发那封邮件了 | 好的，那我这就帮你把发邮件的事停掉。 |

---

## 三、DIY 快工具标准手册

### 1. 什么时候自己写快工具，什么时候交给主 PA？

- **DIY 快工具（同步直出，耗时 < 2 秒）**：查询当前状态、读取固定接口、开关设备、触发快捷本地指令。
- **交给主 PA（`delegate_to_pa`，异步后台）**：耗时超过 2 秒、需要多步推理、读写邮件/日程/代码仓库的任务。

### 2. 写好语音工具的 3 条准则

1. **`description` 写清触发时机**：明确告诉模型“当用户问……时调用”。
2. **参数尽量精简**：优先使用默认值或有限枚举，减少语音识别听偏的概率。
3. **返回短文本摘要**：直接返回适合口语念出的结果（如 `"显卡温度 46 度，显存占用 30%"`），避免吐出大段原始 JSON。

### 3. 零代码配置：`<dataDir>/tools.json`

在 `<dataDir>/tools.json` 中放置一个 JSON 数组，支持三种模式（每个工具三选一）：

#### 模式 A：`exec`（直接调用本机 CLI，不经过 bash）
```json
[
  {
    "name": "check_gpu",
    "description": "当用户询问远端 7800XT 主机或显卡状态时调用",
    "timeoutMs": 2000,
    "parameters": {
      "type": "object",
      "properties": {
        "host": { "type": "string", "description": "主机别名，默认 ubuntu-rx7800xt" }
      }
    },
    "exec": {
      "bin": "uv",
      "args": ["run", "python", "scripts/ssh_client.py", "exec", "--alias", "{{host}}", "--cmd", "uptime"],
      "cwd": "/Users/yourname/.codex/skills/ssh-control"
    }
  }
]
```

#### 模式 B：`http`（调用本地或局域网 HTTP 服务，如 Home Assistant）
```json
[
  {
    "name": "toggle_desk_lamp",
    "description": "当用户要求开关书桌台灯时调用",
    "timeoutMs": 1500,
    "parameters": {
      "type": "object",
      "properties": {
        "action": { "type": "string", "enum": ["turn_on", "turn_off"] }
      },
      "required": ["action"]
    },
    "http": {
      "url": "http://127.0.0.1:8123/api/services/light/{{action}}",
      "method": "POST",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" },
      "bodyTemplate": { "entity_id": "light.desk_lamp" }
    }
  }
]
```

#### 模式 C：`script`（任意语言脚本，标准 Stdin/Stdout 协议）
脚本从 `stdin` 读取一行 JSON 参数，向 `stdout` 输出简短结果文本即可：
```json
[
  {
    "name": "get_local_time",
    "description": "当用户询问现在几点或今天星期几时调用",
    "timeoutMs": 1000,
    "script": {
      "command": "python3",
      "args": ["-c", "import datetime; print(datetime.datetime.now().strftime('%Y年%m月%d日 %H点%M分'))"]
    }
  }
]
```

### 4. 代码扩展接口（TypeScript `VoiceTool`）

如果需要在代码中直接注册工具，实现 `VoiceTool` 并传入 `createToolRegistry`：

```ts
import { createElevenLabsAgentProvider } from "@pa-voice/providers/elevenlabs";
import { createToolRegistry, type VoiceTool } from "@pa-voice/providers/tools";

const pingTool: VoiceTool = {
  name: "ping_service",
  description: "检查本地服务是否在线",
  timeoutMs: 1000,
  async run() {
    return "本地服务运行正常。";
  },
};

const provider = createElevenLabsAgentProvider({
  agentId: "agent_xxx",
  tools: createToolRegistry([pingTool]),
});
```

> 别忘了同时在 ElevenLabs Agent 后台的 **Client Tools** 中添加对应的工具名、描述与参数 Schema，云端模型才会触发它们。

---

## 四、动态热词管理（`update_asr_hotword`）

DSH 插件会自动读取 `<dataDir>/hotwords.json` 并内置注册 `update_asr_hotword` 工具（`elevenlabs` 与 `qwen-elevenlabs` 均可用）。当你在语音对话中说“记住‘昔涟’这个词”或“把‘某个词’从热词里删掉”时，模型可调用该工具：

- **Tool Name**：`update_asr_hotword`
- **Parameters**：
  - `word` (`string`, required): 需要添加或移除的词条
  - `action` (`"add" | "remove"`, required): 操作类型
- **生效方式**：
  1. 持久化写入 `<dataDir>/hotwords.json`（自动去重与清理空白）。
  2. 若配置了 `funasrUrl`，会立即向 `POST ${funasrUrl}/hotwords` 发送 `{ "hotwords": [...] }` 完成热更新。

---

## 五、`qwen-elevenlabs` 混合实时语音 Provider

如果你希望使用 **本地 FunASR 语音识别 + LLM 大脑（默认 OpenAI `gpt-6.1-terra`，任何兼容 OpenAI Chat Completions 的模型都行，比如 Qwen）+ ElevenLabs 克隆音色 TTS**，可将 DSH 的 `provider` 设为 `"qwen-elevenlabs"`。

### `<dataDir>/config.json` 配置示例（权限 `0600`）

```json
{
  "qwenElevenlabs": {
    "llmApiKey": "sk-xxxxxxxxxxxxxxxxxxxxxxxx",
    "llmModel": "gpt-6.1-terra",
    "funasrUrl": "http://192.168.5.25:8790",
    "elevenlabsApiKey": "sk_xxxxxxxxxxxxxxxxxxxxxxxx",
    "elevenlabsVoiceId": "voice_xxxxxxxxxxxxxxxxxxxx",
    "elevenlabsModelId": "eleven_v4",
    "elevenlabsLanguageCode": "zh",
    "elevenlabsStability": 0.38,
    "elevenlabsSimilarity": 0.8
  }
}
```

- LLM 默认 `gpt-6.1-terra`，走 `https://api.openai.com/v1/chat/completions`。`llmApiKey` 不写时用环境变量 `OPENAI_API_KEY`。
  - gpt-5/6 系列在 Chat Completions 里带工具时只接受 `reasoning_effort: "none"`，适配器会自动带上；不带或改成 `low` 会返回 400。
  - 国内直连 `api.openai.com` 会超时。走本机代理时，启动 DSH 前要设 `HTTPS_PROXY` 和 `NODE_USE_ENV_PROXY=1`，Node 自带的 `fetch` 才会走代理。
  - 想换回 Qwen：`"llmBaseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"`、`"llmModel": "qwen-plus"`，`llmApiKey` 填百炼的密钥。
- 延迟优化：
  - 每一轮一开始就把 TTS 连上，和 LLM 思考同时进行；这一轮没说话就自动关掉。
  - 模型只调用了 `delegate_to_pa` / `cancel_task` 时，不再问第二轮 LLM，当场说一句应答。应答可以用 `"delegationAck"`、`"cancelAck"` 按人设改写，比如 `"好呀，人家这就去看看。"`。模型自己先说了话的话，就不再加这句。
- 语音检测与轮次判断（Silero VAD v5 + Smart Turn v3，见 `packages/providers/src/silero-vad.ts`、`smart-turn.ts`、`vad.ts`）：
  - 先运行 `npm run download-models` 下载本地 ONNX 模型（`silero_vad.onnx` 约 2.1 MB，`smart-turn-v3.2-cpu.onnx` 约 8.3 MB，默认放在仓库 `models/` 或 `<dataDir>/models/`）。
  - DSH 插件默认 `vadMode: "auto"` 且 `smartTurn: true`：找到模型时自动启用 **Silero VAD v5 + Pipecat Smart Turn v3**（停顿 256 ms 即由 Smart Turn 判断是否说完；若判定未说完则继续等待最长 2500 ms；模型未下载时自动降级为自适应能量 VAD）。
  - 可在 `qwenElevenlabs` 里调整以下参数：
    - `vadMode`：`"auto"`（默认） / `"silero"`（强制要求 Silero 模型） / `"energy"`（纯能量 VAD）。
    - `sileroModelPath` / `smartTurnModelPath`：自定义 ONNX 模型路径。
    - `vadThreshold`：Silero 人声开口概率阈值，默认 `0.5`。
    - `smartTurn`：是否启用 Smart Turn 语义收句，默认 `true`。
    - `smartTurnThreshold`：Smart Turn 判定说完的概率阈值，默认 `0.5`。
    - `smartTurnSilenceMs`：触发 Smart Turn 检查的停顿时长，默认 `256` ms。
    - `smartTurnMaxSilenceMs`：Smart Turn 判未说完时最长兜底等待时长，默认 `2500` ms。
    - `vadEnergyThreshold`：能量 VAD 开口阈值下限，默认 220（仅在能量 VAD 模式下生效）。
    - `vadHangoverMs`：未启用 Smart Turn 时的句尾静音收句时长，默认 700。
    - `vadMinSpeechMs`：有声部分少于多少毫秒就不送识别，默认 150/160。
- 语音里说“记住某某这个词”会同步给 FunASR（`POST /hotwords`，`{"action":"set","words":[...]}`）。
- Provider 名字 `qwen-elevenlabs` 和配置段 `qwenElevenlabs` 是历史名字，为了不破坏现有配置先没改。新配置建议改用下一节的 `pipeline`，可以分别换 ASR 和 TTS。
- TTS 相关项都可选，默认值和官方 ElevenLabs Agent（昔涟、流萤）后台配置一致：`eleven_v4`、`zh`、stability `0.38`、similarity `0.8`。
  - `eleven_v3*` / `eleven_v4*` 只能走 **text-to-dialogue** WebSocket（`/v1/text-to-dialogue/stream-input`），旧的 text-to-speech stream-input 会直接返回 `unsupported_model`。适配器按模型名自动选端点。
  - 要更低首包延迟可以改成 `eleven_v4_turbo`（实测首包约 0.7 秒，`eleven_v4` 约 1.4 秒）。
  - 仍可用 `eleven_flash_v2_5`，会走旧端点并带上 `language_code`；不带语言码时克隆音色读中文容易带口音。
- 自建流程会在系统提示词后自动加一段“语音输出要求”（不用 Markdown/表情/动作描写、数字写成中文读法），作用相当于官方 Agent 的 `text_normalisation_type: system_prompt`；送进 TTS 前还会再清理一遍 Markdown、表情和波浪号。屏幕上的字幕保留原文。
- `<dataDir>/tools.json` 中的 DIY 工具、`update_asr_hotword`、`delegate_to_pa` 与 `cancel_task` 会自动注入到 Qwen 的 `tools` 参数中，无需额外在外部后台手动配置。

## 六、`pipeline`：ASR / TTS 可替换的自建流水线

`provider` 设为 `"pipeline"` 时，识别和合成各自按 `type` 从注册表里选，不再写死 FunASR + ElevenLabs。LLM 和 VAD、Smart Turn 等调节项与上一节相同（直接写在 `pipeline` 段里）。

```json
{
  "pipeline": {
    "asr": { "type": "funasr", "url": "http://192.168.5.25:8790" },
    "tts": { "type": "elevenlabs", "apiKey": "sk_xxx", "voiceId": "voice_xxx", "modelId": "eleven_v4", "languageCode": "zh" },
    "llm": { "apiKey": "sk-xxx", "model": "gpt-6.1-terra" },
    "vadMode": "auto"
  },
  "voiceNotes": {
    "asr": { "type": "elevenlabs", "apiKey": "sk_xxx", "languageCode": "zho" },
    "tts": { "type": "elevenlabs", "apiKey": "sk_xxx", "voiceId": "voice_xxx", "modelId": "eleven_v4_turbo" }
  }
}
```

内置类型：

| 组件 | `type` | 字段 |
| --- | --- | --- |
| ASR | `funasr` | `url` |
| ASR | `elevenlabs`（Scribe） | `apiKey`，可选 `modelId`（默认 `scribe_v2`）、`languageCode`（默认 `zho`）、`baseUrl` |
| TTS | `elevenlabs` | `apiKey`、`voiceId`，可选 `modelId`、`languageCode`、`stability`、`similarity`、`speed`、`baseUrl` |

- 字段填错或缺项时，日志会直接说哪一项有问题，比如「ASR funasr 的 url 没有填写」。
- Scribe 一定会带语言码：不带时它自己猜语言，短句中文常被猜成别的语言。要识别其它语言就把 `languageCode` 改成对应的 ISO-639 代码。
- 语音消息（主 PA 发的语音、手机发来的语音转文字）也走同一套组件：
  - 合成：`voiceNotes.tts` → 旧的 `voiceNotes.apiKey`/`voiceId` → `pipeline.tts` → 其它段里的 ElevenLabs 密钥和音色。
  - 转写：`voiceNotes.asr` → 能找到 ElevenLabs 密钥时用 Scribe → `pipeline.asr`。只认 PCM 的服务（比如 FunASR）会先用 ffmpeg 把录音解成 16 kHz。
- 其它插件可以通过 `paVoice.asr.register(type, factory)` / `paVoice.tts.register(type, factory)` 加新的服务，工厂收到 `SpeechOptions`（带校验的字段读取）和运行时参数（如 TTS 采样率）。实现见 `packages/providers/src/speech.ts`。注意流水线在插件启动时按配置创建，注册要在那之前完成。
