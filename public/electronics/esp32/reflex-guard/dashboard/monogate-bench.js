/*
 * monogate-bench.js -- the ESP32 course dashboard's bench, inside the browser.
 *
 * live-board.html and visualizer.html were written against dashboard.py, a
 * local Python server that held the serial port and answered a few HTTP
 * requests (/history, /capture/start, ...). This script answers the same
 * requests inside the page, so the same dashboards run from a website with
 * nothing to install:
 *
 *   - Web Serial (Chrome or Edge on a computer) reads the board's JSON lines;
 *   - each line is normalized exactly as dashboard.py's normalize_frame does;
 *   - a capture is saved to the Downloads folder instead of captures/ on disk;
 *   - tabs of the same site share one board over a BroadcastChannel, because
 *     only one tab can hold a serial port open.
 *
 * Nothing is sent anywhere: frames stay in this browser.
 *
 * dashboard.py does not serve this file, so under the Python server the
 * <script> tag that loads it gets a 404 and the pages keep using the server.
 */
(function () {
  "use strict";

  const BAUD = 115200;
  const HISTORY_KEEP = 240; // dashboard.py keeps 240 frames while not capturing...
  const HISTORY_TAIL = 180; // ...and /history returns the newest 180.
  const OWNER_TIMEOUT_MS = 3000; // a sharing tab silent this long is treated as closed
  const CHANNEL_NAME = "monogate-bench-v1";
  const EXAMPLE_FILE = "example-trace.jsonl";
  const SKELETON_FILE = "replay-skeleton.html";
  const LIVE_BOARD_FILE = "live-board.html";
  const VISUALIZER_FILE = "visualizer.html";

  // USB-serial chips found on ESP32 boards. The port picker lists only these
  // unless the student asks to see every port.
  const USB_SERIAL_CHIPS = [
    { usbVendorId: 0x10c4, name: "CP210x USB serial" },
    { usbVendorId: 0x1a86, name: "CH340 USB serial" },
    { usbVendorId: 0x303a, name: "Espressif USB" },
    { usbVendorId: 0x0403, name: "FTDI USB serial" },
  ];
  const PORT_FILTERS = USB_SERIAL_CHIPS.map(({ usbVendorId }) => ({ usbVendorId }));

  const secure = typeof window.isSecureContext === "boolean" ? window.isSecureContext : true;
  const serial = secure && typeof navigator !== "undefined" && "serial" in navigator ? navigator.serial : null;
  const UNSUPPORTED = !secure
    ? "This page must be opened over https (or from 127.0.0.1) to use USB serial."
    : "This browser cannot open USB serial ports. Use Chrome or Edge on a Windows, Mac, Linux or ChromeOS computer.";

  const tabId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL_NAME) : null;

  const state = {
    role: "none", // "owner": this tab holds the port; "mirror": another tab does
    connected: false,
    connecting: false,
    port_label: "",
    error: "",
    frames: 0,
    latest: null,
    history: [],
    capture_active: false,
    capture_buffer: [],
    last_capture: null, // { path, file, frames, at }
    started_at: Date.now(),
    updated_at: null,
  };
  let lastCaptureFrames = null;
  let port = null;
  let reader = null;
  let keepReading = false;
  let readLoopDone = null;
  let userClosed = false;
  let ownerTab = null;
  let ownerSeenAt = 0;
  const pendingCaptureRequests = new Map();
  const listeners = new Set();

  // ── normalization: a line-for-line port of dashboard.py ──────────────────

  const isDict = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  // dict.get(key, default): a present key wins even when its value is null.
  const get = (obj, key, fallback = null) => (isDict(obj) && has(obj, key) ? obj[key] : fallback);

  // normalized_number: numbers, booleans and decimal strings; anything else is
  // null. (Number() alone would also take "0x10", which Python's float() refuses.)
  const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
  function normalizedNumber(value) {
    if (typeof value === "number") return value;
    if (typeof value === "boolean") return value ? 1 : 0;
    if (typeof value === "string" && DECIMAL.test(value.trim())) return Number(value.trim());
    return null;
  }

  function normalizeFrame(frame, sourceMode = "live_board") {
    const rawFrame = isDict(frame.raw) ? frame.raw : frame;
    const outputs = isDict(frame.outputs) ? frame.outputs : {};
    const guard = isDict(frame.guard) ? frame.guard : {};
    const latency = isDict(frame.latency) ? frame.latency : {};
    const inputs = isDict(frame.inputs) ? frame.inputs : {};
    const decision = isDict(frame.decision) ? frame.decision : {};

    const requested = get(outputs, "requested_output", get(guard, "requested_output", get(frame, "requested_output")));
    const safe = get(outputs, "safe_output", get(guard, "safe_output", get(frame, "safe_output")));
    let buttonPressed = get(frame, "button_pressed");
    if (typeof buttonPressed !== "boolean") buttonPressed = get(inputs, "button_pressed");
    const hardwareObserved = get(frame, "hardware_observed");

    // Same keys, same order as dashboard.py, so a saved capture reads the same.
    return {
      schema_version: get(frame, "schema_version"),
      kernel_id: get(frame, "kernel_id") || get(frame, "kernel_sha256"),
      source: get(frame, "source"),
      board_id: get(frame, "board_id"),
      board_revision: get(frame, "board_revision"),
      esp32_chip_mac: get(frame, "esp32_chip_mac"),
      source_mode: sourceMode,
      mode: get(frame, "mode"),
      sample_index: get(frame, "sample_index"),
      timestamp_ms: get(frame, "timestamp_ms"),
      dashboard_received_at: get(frame, "dashboard_received_at"),
      dashboard_received_local: get(frame, "dashboard_received_local"),
      dashboard_received_epoch_ms: get(frame, "dashboard_received_epoch_ms"),
      pot_raw: normalizedNumber(get(frame, "pot_raw")),
      requested_output: normalizedNumber(requested),
      safe_output: normalizedNumber(safe),
      led: normalizedNumber(get(outputs, "led", get(frame, "led"))),
      buzzer: normalizedNumber(get(outputs, "buzzer", get(frame, "buzzer"))),
      button_pressed: typeof buttonPressed === "boolean" ? buttonPressed : false,
      button_action: get(frame, "button_action"),
      commanded_norm: normalizedNumber(get(frame, "commanded_norm")),
      observed_norm: normalizedNumber(get(frame, "observed_norm")),
      response_error: normalizedNumber(get(frame, "response_error")),
      decision_state: get(decision, "decision_state"),
      alert: normalizedNumber(get(outputs, "alert")),
      mute: get(inputs, "mute"),
      stepper: normalizedNumber(get(outputs, "stepper", get(frame, "stepper"))),
      guard_action: get(guard, "guard_action", get(frame, "guard_action")),
      safety_margin: normalizedNumber(get(guard, "safety_margin", get(frame, "safety_margin"))),
      headroom: normalizedNumber(get(guard, "headroom", get(frame, "headroom"))),
      bottleneck: get(guard, "bottleneck", get(frame, "bottleneck")),
      latency,
      // WHERE the data came from (a real board or not) -- see dashboard.py.
      hardware_observed: typeof hardwareObserved === "boolean" ? hardwareObserved : sourceMode === "live_board",
      // WHAT these values are: the dashboard's projection, never a control output.
      dashboard_projection_only: true,
      raw: rawFrame,
    };
  }

  const COMPACT_KEYS = [
    "schema_version", "kernel_id", "source", "board_id", "board_revision", "esp32_chip_mac",
    "source_mode", "mode", "sample_index", "timestamp_ms", "dashboard_received_at",
    "dashboard_received_local", "dashboard_received_epoch_ms", "pot_raw", "requested_output",
    "safe_output", "led", "buzzer", "button_pressed", "button_action", "commanded_norm",
    "observed_norm", "response_error", "decision_state", "alert", "mute", "stepper",
    "guard_action", "safety_margin", "headroom", "bottleneck", "hardware_observed",
    "dashboard_projection_only",
  ];

  function compactFrame(frame) {
    const out = {};
    for (const key of COMPACT_KEYS) out[key] = get(frame, key);
    return out;
  }

  function parseJsonl(text, sourceMode) {
    const frames = [];
    for (const rawLine of String(text).split("\n")) {
      const line = rawLine.trim();
      if (!line.startsWith("{")) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (isDict(parsed)) frames.push(normalizeFrame(parsed, sourceMode));
    }
    return frames;
  }

  // ── time stamps, in dashboard.py's isoformat(timespec="milliseconds") form ─

  const pad = (value, width = 2) => String(Math.abs(Math.trunc(value))).padStart(width, "0");

  function isoUtc(ms) {
    return new Date(ms).toISOString().replace("Z", "+00:00");
  }

  function isoLocal(ms) {
    const d = new Date(ms);
    const offset = -d.getTimezoneOffset();
    const sign = offset >= 0 ? "+" : "-";
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}${sign}${pad(Math.abs(offset) / 60)}:${pad(Math.abs(offset) % 60)}`;
  }

  function captureFileName(ms = Date.now()) {
    const d = new Date(ms);
    return `reflexcourse_${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z.jsonl`;
  }

  // ── frames ───────────────────────────────────────────────────────────────

  function notify() {
    for (const listener of listeners) {
      try {
        listener(state);
      } catch (error) {
        console.error(error);
      }
    }
  }

  function acceptFrame(frame) {
    state.latest = frame;
    state.frames += 1;
    state.updated_at = Date.now();
    state.history.push(frame);
    if (state.history.length > HISTORY_KEEP) state.history.splice(0, state.history.length - HISTORY_KEEP);
    if (state.capture_active) state.capture_buffer.push(frame);
    notify();
  }

  // One serial line -> one frame, with dashboard.py's filters: keep ASCII only,
  // keep lines that start with "{", keep JSON objects. Boot messages and other
  // text the board prints are skipped.
  function handleLine(text) {
    const line = text.replace(/[^\x00-\x7f]/g, "").trim();
    if (!line.startsWith("{")) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (_) {
      return;
    }
    if (!isDict(parsed)) return;
    const frame = normalizeFrame(parsed, "live_board");
    const now = Date.now();
    frame.dashboard_received_at = isoUtc(now);
    frame.dashboard_received_local = isoLocal(now);
    frame.dashboard_received_epoch_ms = now;
    acceptFrame(frame);
    post({ type: "frame", frame, port_label: state.port_label });
  }

  // ── sharing one board between tabs ───────────────────────────────────────

  function post(message) {
    if (!channel) return;
    try {
      channel.postMessage({ ...message, from: tabId });
    } catch (error) {
      console.error(error);
    }
  }

  function postStatus(extra = {}) {
    post({ type: "status", connected: state.connected, port_label: state.port_label, ...extra });
  }

  function ownerGone() {
    if (state.role !== "mirror") return;
    state.role = "none";
    state.connected = false;
    ownerTab = null;
    notify();
    // The tab that held the board closed: pick it up here, after a short random
    // wait so two waiting tabs do not both reach for it at once.
    if (!userClosed) setTimeout(() => void autoConnect({ askFirst: true }), 200 + Math.random() * 600);
  }

  function onChannelMessage(event) {
    const msg = event.data || {};
    if (msg.from === tabId) return;
    switch (msg.type) {
      case "hello":
        if (state.role === "owner") postStatus({ history: state.history.slice(-HISTORY_TAIL) });
        break;
      case "status":
        if (state.role === "owner") return;
        ownerTab = msg.from;
        ownerSeenAt = Date.now();
        state.role = msg.connected ? "mirror" : "none";
        state.connected = Boolean(msg.connected);
        state.port_label = msg.port_label || "";
        if (Array.isArray(msg.history) && state.history.length === 0) state.history = msg.history.slice();
        notify();
        break;
      case "frame":
        if (state.role === "owner" || !isDict(msg.frame)) return;
        ownerTab = msg.from;
        ownerSeenAt = Date.now();
        if (state.role !== "mirror") {
          state.role = "mirror";
          state.connected = true;
          state.error = "";
        }
        state.port_label = msg.port_label || state.port_label;
        acceptFrame(msg.frame);
        break;
      case "bye":
        if (msg.from === ownerTab) ownerGone();
        break;
      case "capture?":
        if (lastCaptureFrames && state.last_capture) {
          post({ type: "capture", to: msg.from, request: msg.request, last_capture: state.last_capture, frames: lastCaptureFrames });
        }
        break;
      case "capture":
        if (msg.to === tabId && pendingCaptureRequests.has(msg.request)) {
          pendingCaptureRequests.get(msg.request).push({ last_capture: msg.last_capture, frames: msg.frames });
        }
        break;
      default:
        break;
    }
  }

  if (channel) channel.addEventListener("message", onChannelMessage);

  setInterval(() => {
    if (state.role === "owner") postStatus();
    else if (state.role === "mirror" && Date.now() - ownerSeenAt > OWNER_TIMEOUT_MS) ownerGone();
  }, 1000);

  window.addEventListener("pagehide", () => {
    if (state.role === "owner") post({ type: "bye" });
  });

  // ── Web Serial ───────────────────────────────────────────────────────────

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function portLabel(candidate) {
    let info = {};
    try {
      info = candidate.getInfo() || {};
    } catch (_) {
      info = {};
    }
    const chip = USB_SERIAL_CHIPS.find((entry) => entry.usbVendorId === info.usbVendorId);
    if (chip) return chip.name;
    if (typeof info.usbVendorId === "number") return `USB serial ${info.usbVendorId.toString(16).padStart(4, "0")}`;
    return "serial port";
  }

  function pickPort(ports) {
    const known = ports.find((candidate) => {
      try {
        const info = candidate.getInfo() || {};
        return USB_SERIAL_CHIPS.some((entry) => entry.usbVendorId === info.usbVendorId);
      } catch (_) {
        return false;
      }
    });
    return known || ports[0] || null;
  }

  function openErrorText(error) {
    const name = error && error.name ? error.name : "";
    if (name === "InvalidStateError") return "That port is already open in this tab.";
    return "Could not open the port. Another program is probably using it: close Arduino IDE's Serial Monitor (and any other dashboard window), then click Connect ESP32 again.";
  }

  async function readLoop(candidate) {
    const decoder = new TextDecoder();
    let buffer = "";
    let lost = "";
    while (candidate.readable && keepReading) {
      reader = candidate.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            handleLine(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf("\n");
          }
          // 16 KB with no line break is not this course's stream; drop it.
          if (buffer.length > 16384) buffer = "";
        }
      } catch (error) {
        // Framing, parity, overrun and break errors leave the port usable:
        // candidate.readable is a fresh stream and the loop goes on. An unplug
        // ends it (candidate.readable becomes null).
        lost = error && error.name ? error.name : String(error);
      } finally {
        try {
          reader.releaseLock();
        } catch (_) {
          /* already released */
        }
        reader = null;
      }
    }
    try {
      await candidate.close();
    } catch (_) {
      /* already closed or unplugged */
    }
    if (port === candidate) port = null;
    if (state.role === "owner") {
      state.role = "none";
      state.connected = false;
      ownerTab = null;
      state.error = userClosed
        ? "Disconnected. Click Connect ESP32 to start again."
        : `The board stopped talking${lost ? ` (${lost})` : ""}. If it was unplugged, plug it back in: the dashboard reconnects by itself.`;
      postStatus();
      notify();
    }
  }

  async function openPort(candidate, { quiet = false } = {}) {
    if (state.role === "owner" && state.connected) return true;
    state.connecting = true;
    if (!quiet) state.error = "";
    notify();
    try {
      await candidate.open({ baudRate: BAUD });
    } catch (error) {
      state.connecting = false;
      if (!quiet) state.error = openErrorText(error);
      notify();
      return false;
    }
    port = candidate;
    keepReading = true;
    state.role = "owner";
    state.connected = true;
    state.connecting = false;
    state.port_label = portLabel(candidate);
    state.error = "";
    ownerTab = tabId;
    postStatus();
    notify();
    readLoopDone = readLoop(candidate);
    return true;
  }

  // Opens a port this site was already allowed to use, without asking again.
  async function autoConnect({ askFirst = true } = {}) {
    if (!serial || userClosed || state.connected || state.connecting) return false;
    if (window.__MONOGATE_REPLAY_EXPORT__) return false;
    if (askFirst && channel) {
      post({ type: "hello" });
      await sleep(400);
      if (state.connected || state.connecting) return false;
    }
    let ports = [];
    try {
      ports = await serial.getPorts();
    } catch (_) {
      return false;
    }
    const chosen = pickPort(ports);
    if (!chosen) return false;
    return openPort(chosen, { quiet: true });
  }

  // Asks the student to pick the board. Must run inside a click.
  async function connect({ allPorts = false } = {}) {
    userClosed = false;
    if (!serial) {
      state.error = UNSUPPORTED;
      notify();
      return false;
    }
    if (state.connected) return true;
    let chosen;
    try {
      chosen = await serial.requestPort(allPorts ? {} : { filters: PORT_FILTERS });
    } catch (_) {
      state.error = allPorts
        ? "No port chosen."
        : "No port chosen. If the board is plugged in but not in the list, use \"Board not listed?\" to see every port.";
      notify();
      return false;
    }
    return openPort(chosen);
  }

  async function disconnect() {
    if (state.role !== "owner") return;
    userClosed = true;
    keepReading = false;
    try {
      if (reader) await reader.cancel();
    } catch (_) {
      /* the loop ends either way */
    }
    if (readLoopDone) await readLoopDone;
  }

  // ESP32 dev boards wire the USB chip's RTS to EN (reset) and DTR to GPIO0
  // (boot mode). RTS on with DTR off holds the chip in reset; releasing both
  // lets it boot the sketch -- the same pulse esptool uses for a hard reset.
  async function restartBoard() {
    if (!port || state.role !== "owner") return false;
    try {
      await port.setSignals({ dataTerminalReady: false, requestToSend: true });
      await sleep(120);
      await port.setSignals({ dataTerminalReady: false, requestToSend: false });
      return true;
    } catch (error) {
      state.error = `Could not restart the board: ${error && error.message ? error.message : error}`;
      notify();
      return false;
    }
  }

  if (serial) {
    serial.addEventListener("connect", (event) => {
      if (!userClosed && !state.connected && !state.connecting) {
        const candidate = event.target;
        setTimeout(() => void openPort(candidate, { quiet: true }), 600);
      }
    });
    serial.addEventListener("disconnect", (event) => {
      if (event.target === port && reader) {
        reader.cancel().catch(() => {});
      }
    });
  }

  // ── captures ─────────────────────────────────────────────────────────────

  function downloadText(name, text, type) {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function startCapture() {
    state.capture_active = true;
    state.capture_buffer = [];
    notify();
    return { capture_active: true };
  }

  function stopCapture() {
    state.capture_active = false;
    const frames = state.capture_buffer;
    state.capture_buffer = [];
    if (!frames.length) {
      notify();
      return { ok: false, error: "no frames captured" };
    }
    const file = captureFileName();
    downloadText(file, frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n", "application/x-ndjson");
    const path = `your Downloads folder (${file})`;
    state.last_capture = { path, file, frames: frames.length, at: Date.now() };
    lastCaptureFrames = frames;
    notify();
    return { ok: true, path, file, frames: frames.length, frames_data: frames.map(compactFrame) };
  }

  // The newest capture saved in this tab or, failing that, in another open tab.
  function latestCapture() {
    if (lastCaptureFrames && state.last_capture) {
      return Promise.resolve({ ...state.last_capture, frames: lastCaptureFrames });
    }
    if (!channel) return Promise.resolve(null);
    return new Promise((resolve) => {
      const request = Math.random().toString(36).slice(2);
      const replies = [];
      pendingCaptureRequests.set(request, replies);
      post({ type: "capture?", request });
      setTimeout(() => {
        pendingCaptureRequests.delete(request);
        replies.sort((a, b) => (b.last_capture.at || 0) - (a.last_capture.at || 0));
        resolve(replies.length ? { ...replies[0].last_capture, frames: replies[0].frames } : null);
      }, 500);
    });
  }

  const nativeFetch = window.fetch.bind(window);
  const sibling = (name) => new URL(name, document.baseURI).href;

  async function exampleFrames() {
    const res = await nativeFetch(sibling(EXAMPLE_FILE), { cache: "no-cache" });
    if (!res.ok) throw new Error(`example trace not found (HTTP ${res.status})`);
    return parseJsonl(await res.text(), "example_trace");
  }

  // ── dashboard.py's endpoints, answered in the page ───────────────────────

  const headers = { "content-type": "application/json", "cache-control": "no-store" };
  const jsonResponse = (status, body) => new Response(JSON.stringify(body), { status, headers });
  // dashboard.py's send_json adds "ok"; /state and /history are sent without it.
  const okResponse = (status, body) => jsonResponse(status, { ok: status < 400, ...body });
  const portName = () => (state.connected ? state.port_label || "serial port" : "no board");

  function stateBody() {
    return {
      connected: state.connected,
      port: portName(),
      baud: BAUD,
      error: state.error,
      scanning: state.connecting,
      detected_port: state.connected ? state.port_label : null,
      detected_label: state.connected ? state.port_label : "",
      available_ports: [],
      latest: state.latest,
      frames: state.frames,
      started_at: state.started_at / 1000,
      updated_at: state.updated_at === null ? null : state.updated_at / 1000,
      capture_active: state.capture_active,
      capture_frames: state.capture_active ? state.capture_buffer.length : 0,
      last_capture: state.last_capture,
      history_frames: state.history.length,
      capture_buffer_frames: state.capture_buffer.length,
      role: state.role,
    };
  }

  function historyBody() {
    const rows = state.capture_active ? state.capture_buffer : state.history.slice(-HISTORY_TAIL);
    return {
      connected: state.connected,
      port: portName(),
      baud: BAUD,
      error: state.error,
      frames: state.frames,
      capture_active: state.capture_active,
      capture_frames: state.capture_active ? state.capture_buffer.length : 0,
      last_capture: state.last_capture,
      history_window: state.capture_active ? "capture_full" : "live_tail_180",
      history: rows.map(compactFrame),
    };
  }

  async function passThrough(name) {
    const res = await nativeFetch(sibling(name), { cache: "no-cache" });
    return res.ok ? res : okResponse(404, { error: `${name} not found` });
  }

  async function handle(method, path) {
    if (method === "GET") {
      switch (path) {
        case "/state":
          return jsonResponse(200, stateBody());
        case "/history":
          return jsonResponse(200, historyBody());
        case "/ports": {
          const ports = serial ? await serial.getPorts().catch(() => []) : [];
          return okResponse(200, { ports: ports.map((candidate) => ({ device: portLabel(candidate), label: portLabel(candidate) })) });
        }
        case "/captures/latest": {
          const capture = await latestCapture();
          if (!capture) return okResponse(404, { error: "no captures found" });
          return okResponse(200, { path: capture.path, frames: capture.frames.map((frame) => normalizeFrame(frame, "replay_capture")) });
        }
        case "/example":
          try {
            return okResponse(200, { path: EXAMPLE_FILE, frames: await exampleFrames() });
          } catch (error) {
            return okResponse(404, { error: String(error && error.message ? error.message : error) });
          }
        case "/capture/buffer":
          return okResponse(200, { frames: state.capture_buffer, count: state.capture_buffer.length, capture_active: state.capture_active });
        case "/replay-skeleton":
          return passThrough(SKELETON_FILE);
        case "/visualizer":
          return passThrough(VISUALIZER_FILE);
        case "/live-board":
          return passThrough(LIVE_BOARD_FILE);
        default:
          break;
      }
    } else if (method === "POST") {
      switch (path) {
        case "/capture/start":
          return okResponse(200, startCapture());
        case "/capture/stop": {
          const result = stopCapture();
          if (!result.ok) return okResponse(400, { error: result.error });
          const { ok: _ok, ...body } = result;
          return okResponse(200, body);
        }
        case "/scan": {
          if (state.connected) {
            return okResponse(200, { connected: true, port: portName(), baud: BAUD, label: portName(), message: "ESP32 already connected." });
          }
          const opened = await connect();
          return okResponse(opened ? 200 : 404, {
            connected: opened,
            port: portName(),
            baud: BAUD,
            message: opened ? "ESP32 connected." : state.error,
          });
        }
        default:
          break;
      }
    }
    return okResponse(404, { error: "not found" });
  }

  const ENDPOINTS = new Set([
    "/state", "/history", "/ports", "/captures/latest", "/example", "/capture/buffer",
    "/replay-skeleton", "/visualizer", "/live-board", "/capture/start", "/capture/stop", "/scan",
  ]);

  // Requests for dashboard.py's endpoints are answered here; every other
  // request goes to the network as usual.
  window.fetch = function benchFetch(input, init) {
    let url;
    try {
      url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url, document.baseURI);
    } catch (_) {
      return nativeFetch(input, init);
    }
    if (url.origin !== window.location.origin || !ENDPOINTS.has(url.pathname)) return nativeFetch(input, init);
    const method = String((init && init.method) || (input instanceof Request ? input.method : "GET")).toUpperCase();
    return handle(method, url.pathname);
  };

  // ── buttons a page marks for the bench ───────────────────────────────────
  //   data-bench-only     shown only when this script runs (removes "is-hidden")
  //   data-bench-connect  Connect / Disconnect toggle

  function connectButtonText() {
    if (!serial) return "Connect ESP32";
    if (state.connecting) return "Connecting...";
    if (state.role === "owner") return "Disconnect ESP32";
    if (state.role === "mirror") return "ESP32 (other tab)";
    return "Connect ESP32";
  }

  function updateConnectButtons() {
    const text = connectButtonText();
    for (const button of document.querySelectorAll("[data-bench-connect]")) {
      if (button.textContent !== text) button.textContent = text;
      button.disabled = state.connecting || state.role === "mirror";
      button.setAttribute("aria-pressed", String(state.role === "owner"));
      button.title = !serial
        ? UNSUPPORTED
        : state.role === "mirror"
          ? "Another tab of this dashboard holds the board; this tab shows the same data."
          : state.role === "owner"
            ? "Release the port (do this before uploading a sketch from Arduino IDE)."
            : "Pick the ESP32's USB port.";
    }
  }

  function wirePage() {
    for (const element of document.querySelectorAll("[data-bench-only]")) element.classList.remove("is-hidden");
    for (const button of document.querySelectorAll("[data-bench-connect]")) {
      button.addEventListener("click", () => {
        if (!serial) {
          window.alert(UNSUPPORTED);
          return;
        }
        if (state.role === "owner") void disconnect();
        else void connect();
      });
    }
    let lastText = "";
    listeners.add(() => {
      const text = `${connectButtonText()}|${state.connecting}|${state.role}`;
      if (text !== lastText) {
        lastText = text;
        updateConnectButtons();
      }
    });
    updateConnectButtons();
    void autoConnect({ askFirst: true });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wirePage);
  else wirePage();

  window.MonogateBench = Object.freeze({
    supported: Boolean(serial),
    unsupportedReason: serial ? "" : UNSUPPORTED,
    baud: BAUD,
    liveBoardUrl: LIVE_BOARD_FILE,
    visualizerUrl: VISUALIZER_FILE,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    connect,
    disconnect,
    restartBoard,
    startCapture,
    stopCapture,
    latestCapture,
    exampleFrames,
    normalizeFrame,
    compactFrame,
    parseJsonl,
    captureFileName,
    handle,
  });
})();
