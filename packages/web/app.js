import { decodeDownlink, encodeUplink } from "./lib/frames.js";
import { followCaptions, taskCardText } from "./lib/panels.js";

const element = (id) => document.getElementById(id);
const ui = {
  orb: element("orb"),
  status: element("voice-state"),
  connection: element("connection"),
  notice: element("notice"),
  start: element("start"),
  mute: element("mute"),
  stop: element("stop"),
  hangup: element("hangup"),
  demo: element("demo"),
  form: element("text-form"),
  input: element("text"),
  send: element("send"),
  tasks: element("tasks"),
  taskList: element("task-list"),
  emptyTasks: element("empty-tasks"),
  user: element("user-captions"),
  assistant: element("assistant-captions"),
};
const demoMode = new URLSearchParams(location.search).get("demo") === "1";
const fragment = new URLSearchParams(location.hash.slice(1));
const invited = fragment.get("call") === "1";
if (invited) ui.start.textContent = "接通";
const tokenKey = invited ? "pa-voice.call.token" : "pa-voice.token";
const resumeKey = invited ? "pa-voice.call.resumeToken" : "pa-voice.resumeToken";
const captions = { user: new Map(), assistant: new Map() };
const captionScroll = { user: followCaptions(ui.user), assistant: followCaptions(ui.assistant) };
const tasks = new Map();
const taskLabels = {
  requested: "等待处理", running: "进行中", question: "需要你确认", ready: "有结果",
  speaking: "在播报", heard: "已播报", cancelling: "取消中", cancelled: "已取消",
  failed: "未办成", undelivered: "待送达",
};
const runningStates = new Set(["requested", "running", "question"]);
const connectionLabels = {
  idle: "待连接", connecting: "正在连接", live: "已连接", reconnecting: "正在重连", ended: "通话已结束",
};

let audio;
let microphone;
let capture;
let playback;
let demoSource;
let socket;
let retryTimer;
let backoff = 500;
let connection = "idle";
let serverFloor = "quiet";
let localSpeech = false;
let playing = false;
let ready = false;
let muted = false;
let inputRate = 16000;
let outputRate = 24000;
let epoch = 0;
let token = sessionStorage.getItem(tokenKey);
let resumeToken = sessionStorage.getItem(resumeKey);

const debug = {
  outputId: null,
  queueMs: 0,
  lastFlushAt: null,
  sentFrames: 0,
  receivedFrames: 0,
  playedMs: 0,
  ended: false,
  playedEpoch: null,
  playedOutputId: null,
};

Object.defineProperty(window, "__paVoice", {
  value: Object.freeze({
    snapshot: () => Object.freeze({ ...debug, epoch, socketState: socket?.readyState ?? WebSocket.CLOSED }),
  }),
});

if (fragment.has("token")) {
  token = fragment.get("token");
  if (invited) {
    sessionStorage.removeItem(resumeKey);
    resumeToken = null;
  }
  sessionStorage.setItem(tokenKey, token);
  fragment.delete("token");
  const rest = fragment.toString();
  history.replaceState(history.state, "", location.pathname + location.search + (rest ? "#" + rest : ""));
}

const narrow = matchMedia("(max-width: 740px)");
function fitTasks() { ui.tasks.open = !narrow.matches; }
narrow.addEventListener("change", fitTasks);
fitTasks();
ui.demo.hidden = !demoMode;

function notice(text = "", level = "info") {
  ui.notice.textContent = text;
  ui.notice.dataset.level = level;
}

function render() {
  let mode = "idle";
  let label = connection === "ended" ? "通话已结束" : "准备通话";
  if (connection === "connecting" || connection === "reconnecting") {
    mode = "reconnecting";
    label = connection === "connecting" ? "正在接通…" : "正在重连…";
  } else if (connection === "live") {
    const speaking = localSpeech || serverFloor === "user" || serverFloor === "both";
    const replying = playing || serverFloor === "assistant" || serverFloor === "both";
    if (speaking && !muted && replying) [mode, label] = ["both", "你和 PA 都在说"];
    else if (replying) [mode, label] = ["speaking", "PA 在说"];
    else if (speaking && !muted) [mode, label] = ["listening", "在听你说"];
    else if ([...tasks.values()].some(({ task }) => runningStates.has(task.state))) [mode, label] = ["thinking", "在想"];
    else if (muted) label = "麦克风已静音";
    else [mode, label] = ["listening", "在听"];
  }
  ui.orb.dataset.mode = mode;
  if (ui.status.textContent !== label) ui.status.textContent = label;
  if (ui.connection.textContent !== connectionLabels[connection]) ui.connection.textContent = connectionLabels[connection];
  ui.connection.dataset.state = connection;
  ui.start.disabled = Boolean(audio);
  ui.mute.disabled = !audio;
  ui.mute.textContent = muted ? "取消静音" : "静音";
  ui.mute.setAttribute("aria-pressed", String(muted));
  ui.stop.disabled = !ready;
  ui.hangup.disabled = !audio;
  ui.demo.disabled = !ready || muted || Boolean(demoSource);
  ui.input.disabled = !ready;
  ui.send.disabled = !ready;
  for (const { button } of tasks.values()) button.disabled = !ready;
}

function send(message) {
  if (!ready || socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(message));
  return true;
}

function syncCapture() {
  capture?.port.postMessage({ type: "enable", enabled: ready && !muted });
}

function addCaption(caption) {
  const log = ui[caption.role];
  const lines = captions[caption.role];
  captionScroll[caption.role](() => {
    let line = lines.get(caption.id);
    if (!line) {
      log.querySelector(".placeholder")?.remove();
      line = document.createElement("p");
      lines.set(caption.id, line);
      log.append(line);
    }
    if (line.textContent !== caption.text) line.textContent = caption.text;
    line.classList.toggle("interrupted", Boolean(caption.interrupted));
    if (caption.interrupted) line.title = "这句话被打断了";
    else line.removeAttribute("title");
  });
}

function clearCaptions() {
  for (const [role, lines] of Object.entries(captions)) {
    lines.clear();
    const empty = document.createElement("p");
    empty.className = "placeholder";
    empty.textContent = role === "user" ? "你的话会出现在这里" : "等 PA 开口";
    ui[role].replaceChildren(empty);
  }
}

function updateTaskCount() {
  ui.emptyTasks.hidden = tasks.size > 0;
  for (const id of ["task-count", "desktop-task-count"]) element(id).textContent = tasks.size || "";
}

function addTask(task) {
  let card = tasks.get(task.id);
  if (!card) {
    const root = document.createElement("article");
    root.className = "task-card";
    const heading = document.createElement("header");
    const title = document.createElement("h3");
    const status = document.createElement("span");
    status.className = "task-status";
    heading.append(title, status);
    const progress = document.createElement("p");
    const result = document.createElement("p");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "取消";
    button.addEventListener("click", () => {
      if (send({ type: "task.cancel", taskId: task.id })) button.disabled = true;
    });
    root.append(heading, progress, result, button);
    ui.taskList.prepend(root);
    card = { title, status, progress, result, button, task };
    tasks.set(task.id, card);
  }
  card.task = task;
  const { request, progress } = taskCardText(task);
  card.title.textContent = request;
  card.title.title = request;
  card.status.textContent = taskLabels[task.state] ?? "";
  card.progress.textContent = progress;
  card.progress.hidden = !progress;
  card.result.textContent = task.result ?? "";
  card.result.hidden = !task.result;
  card.button.hidden = !runningStates.has(task.state);
  card.button.disabled = !ready;
  card.button.setAttribute("aria-label", `取消任务：${request}`);
  updateTaskCount();
}

function flush(nextEpoch) {
  if (nextEpoch < epoch) return;
  epoch = nextEpoch;
  debug.lastFlushAt = performance.now();
  debug.outputId = null;
  debug.queueMs = 0;
  playing = false;
  playback?.port.postMessage({ type: "flush", epoch });
  render();
}

function receive(data) {
  if (typeof data !== "string") {
    const frame = decodeDownlink(data);
    if (!frame) return;
    debug.receivedFrames++;
    if (ready && frame.epoch === epoch) playback.port.postMessage({ type: "audio", ...frame }, [frame.pcm.buffer]);
    return;
  }
  let message;
  try {
    message = JSON.parse(data);
  } catch {
    return;
  }
  switch (message?.type) {
    case "hello.ok":
      ready = true;
      backoff = 500;
      resumeToken = message.resumeToken;
      sessionStorage.setItem(resumeKey, resumeToken);
      if (invited) {
        token = null;
        sessionStorage.removeItem(tokenKey);
      }
      epoch = message.epoch;
      inputRate = message.inputRate;
      outputRate = message.outputRate;
      playback.port.postMessage({ type: "configure", epoch, outputRate });
      capture.port.postMessage({ type: "configure", inputRate });
      if (muted) send({ type: "mute", muted: true });
      syncCapture();
      tasks.clear();
      ui.taskList.replaceChildren();
      updateTaskCount();
      clearCaptions();
      for (const task of message.tasks) addTask(task);
      for (const caption of message.captions) addCaption(caption);
      connection = "live";
      notice();
      break;
    case "state":
      if (message.connection === "ended") {
        endCall(false, true, true);
        return;
      }
      connection = message.connection;
      serverFloor = message.floor;
      break;
    case "caption": addCaption(message); break;
    case "task": addTask(message.task); break;
    case "notice": notice(message.text, message.level); break;
    case "flush": flush(message.epoch); return;
    case "duck":
    case "output.start":
    case "output.end":
      playback?.port.postMessage(message);
      if (message.type === "output.start" && message.epoch === epoch) {
        debug.playedMs = 0;
        debug.ended = false;
        debug.playedEpoch = message.epoch;
        debug.playedOutputId = message.outputId;
      }
      break;
  }
  render();
}

function connect() {
  const url = new URL("/ws", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(url);
  socket = ws;
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    if (socket !== ws) return;
    ws.send(JSON.stringify({
      type: "hello", v: 1, token: (invited ? resumeToken || token : token) || undefined, client: "web",
      resumeToken: resumeToken || undefined, inputRate, outputRate,
    }));
  };
  ws.onmessage = ({ data }) => {
    if (socket === ws) receive(data);
  };
  ws.onclose = ({ code }) => {
    if (socket !== ws) return;
    socket = undefined;
    ready = false;
    localSpeech = false;
    serverFloor = "quiet";
    syncCapture();
    if (code === 4401 || code === 4400) {
      if (code === 4401) {
        token = null;
        sessionStorage.removeItem(tokenKey);
      }
      endCall(false, code === 4401 && invited);
      notice(code === 4401
        ? invited ? "通话链接已失效，请从 PA 重新打开语音。" : "访问口令有误，请重新开始通话并输入口令。"
        : "握手失败，请刷新页面后再试。", "error");
      return;
    }
    flush(epoch);
    connection = "reconnecting";
    notice("正在恢复通话…");
    render();
    retryTimer = setTimeout(connect, backoff);
    backoff = Math.min(5000, backoff * 2);
  };
}

function micError(error) {
  if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError" || error.name === "SecurityError") {
    return "麦克风权限未开启。请在浏览器的网站设置中允许访问麦克风。";
  }
  if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") {
    return "找不到麦克风。请连接麦克风后再试。";
  }
  if (error.name === "NotReadableError" || error.name === "TrackStartError") {
    return "无法使用麦克风。请检查系统权限，或关闭正在占用麦克风的应用。";
  }
  return "音频启动失败。请刷新页面后再试。";
}

async function start() {
  if (audio) return;
  notice();
  if (invited && !token && !resumeToken) {
    notice("通话链接已失效，请从 PA 重新打开语音。", "error");
    return;
  }
  if (!isSecureContext || (!demoMode && !navigator.mediaDevices?.getUserMedia)) {
    notice("麦克风需要安全连接。电脑可用 ssh -L 转发后打开 http://localhost，手机请用 HTTPS 地址。", "error");
    return;
  }
  const AudioContextImpl = window.AudioContext ?? window.webkitAudioContext;
  if (!AudioContextImpl || !window.AudioWorkletNode) {
    notice("这个浏览器无法处理实时音频，请用新版 Chrome 或 Safari。", "error");
    return;
  }
  let context;
  try {
    context = new AudioContextImpl({ latencyHint: "interactive" });
    audio = context;
    const resumed = context.resume();
    connection = "connecting";
    render();
    if (!invited && token === null) {
      token = prompt("请输入 PA 语音的访问口令。未设置口令时可以留空。");
      if (token === null) {
        await resumed;
        endCall(false, false);
        return;
      }
      token = token.trim();
      sessionStorage.setItem(tokenKey, token);
    }
    await Promise.all([
      resumed,
      context.audioWorklet.addModule("/capture-worklet.js"),
      context.audioWorklet.addModule("/playback-worklet.js"),
    ]);
    if (audio !== context) return;
    if (!demoMode) {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      if (audio !== context) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      microphone = stream;
    }
    capture = new AudioWorkletNode(context, "voice-capture", {
      channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1],
    });
    playback = new AudioWorkletNode(context, "voice-playback", { numberOfInputs: 0, outputChannelCount: [1] });
    capture.connect(context.destination);
    playback.connect(context.destination);
    if (microphone) context.createMediaStreamSource(microphone).connect(capture);
    capture.port.onmessage = ({ data }) => {
      if (audio !== context || muted || !ready || socket?.readyState !== WebSocket.OPEN) return;
      if (data.speaking !== null && localSpeech !== data.speaking) {
        localSpeech = data.speaking;
        send({ type: "local-speech", speaking: localSpeech });
        render();
      }
      if (socket.bufferedAmount < 64 * 1024) {
        socket.send(encodeUplink(new Uint8Array(data.pcm)));
        debug.sentFrames++;
      }
    };
    playback.port.onmessage = ({ data }) => {
      if (audio !== context) return;
      if (data.type === "playback") {
        debug.playedMs = data.playedMs;
        debug.ended = data.ended;
        debug.playedEpoch = data.epoch;
        debug.playedOutputId = data.outputId;
        send(data);
      } else if (data.epoch === epoch) {
        debug.queueMs = data.queueMs;
        debug.outputId = data.outputId;
        if (playing !== data.playing) {
          playing = data.playing;
          render();
        }
      }
    };
    connect();
  } catch (error) {
    if (audio !== context) return;
    endCall(false, false);
    notice(micError(error), "error");
  }
}

function endCall(notifyPeer, clearResume, preserveNotice = false) {
  clearTimeout(retryTimer);
  if (notifyPeer) send({ type: "hangup" });
  if (clearResume) {
    sessionStorage.removeItem(resumeKey);
    resumeToken = null;
  }
  const ws = socket;
  socket = undefined;
  ws?.close();
  for (const track of microphone?.getTracks() ?? []) track.stop();
  microphone = undefined;
  const context = audio;
  audio = undefined;
  capture = undefined;
  playback = undefined;
  demoSource = undefined;
  if (context && context.state !== "closed") void context.close();
  ready = false;
  muted = false;
  localSpeech = false;
  playing = false;
  serverFloor = "quiet";
  backoff = 500;
  debug.queueMs = 0;
  debug.outputId = null;
  connection = "ended";
  if (!preserveNotice) notice();
  render();
}

function toggleMute() {
  if (!audio) return;
  muted = !muted;
  if (muted && localSpeech) {
    localSpeech = false;
    send({ type: "local-speech", speaking: false });
  }
  if (muted) demoSource?.stop();
  send({ type: "mute", muted });
  syncCapture();
  render();
}

function fakeSpeech() {
  if (!demoMode || !ready || muted || demoSource || !audio) return;
  const context = audio;
  const buffer = context.createBuffer(1, context.sampleRate, context.sampleRate);
  const samples = buffer.getChannelData(0);
  let noise = 0;
  for (let i = 0; i < samples.length; i++) {
    const t = i / samples.length;
    const envelope = Math.min(t * 45, 1, (1 - t) * 32) * (0.52 + 0.48 * Math.sin(2 * Math.PI * 4.3 * t) ** 2);
    noise = 0.76 * noise + 0.24 * (Math.random() * 2 - 1);
    const voiced = Math.sin(2 * Math.PI * (158 * t + 11 * Math.sin(t * 5))) +
      0.35 * Math.sin(2 * Math.PI * 463 * t);
    samples[i] = envelope * (0.28 * noise + 0.11 * voiced);
  }
  const source = context.createBufferSource();
  source.buffer = buffer;
  demoSource = source;
  source.connect(capture);
  source.onended = () => {
    source.disconnect();
    if (demoSource === source) {
      demoSource = undefined;
      render();
    }
  };
  source.start();
  render();
}

ui.start.addEventListener("click", start);
ui.mute.addEventListener("click", toggleMute);
ui.stop.addEventListener("click", () => send({ type: "interrupt" }));
ui.hangup.addEventListener("click", () => endCall(true, true));
ui.demo.addEventListener("click", fakeSpeech);
ui.form.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = ui.input.value.trim();
  if (text && send({ type: "text", id: crypto.randomUUID(), text })) ui.input.value = "";
});
window.addEventListener("keydown", (event) => {
  if (event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === "Escape" && ready) {
    event.preventDefault();
    send({ type: "interrupt" });
    return;
  }
  if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")) return;
  if (event.code === "Space" && audio) {
    event.preventDefault();
    toggleMute();
  } else if (event.key.toLowerCase() === "t" && demoMode) {
    event.preventDefault();
    fakeSpeech();
  }
});

render();
