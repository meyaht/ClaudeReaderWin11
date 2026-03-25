"""
ClaudeReader — Streamlit UI for TTS readback of Claude Code output.

Run:  streamlit run app.py
Then pipe Claude output into reader_cli.py in a second terminal, or
paste text directly into the manual input box here.

Source modes:
  Firefox    — Tampermonkey userscript on claude.ai POSTs responses to localhost:8055
  VSCode     — Claude Code stop hook writes to pending_speech.txt (existing behaviour)
  Claude App — Watches the Claude Desktop App window via UIAutomation (requires: pip install uiautomation)
"""

import json
import queue
import threading
import time
import re
import concurrent.futures
from pathlib import Path

CHAT_LOG  = Path(__file__).parent / "chat_log.json"
SKIP_FILE = Path(__file__).parent / "skip.flag"

# Module-level skip event
_skip_event = threading.Event()

# Module-level HTTP queue and mode ref (survive Streamlit reruns)
_http_queue          = queue.Queue()   # text POSTed from Firefox userscript
_input_q             = queue.Queue()   # transcribed PTT text waiting to be injected
_mode_ref            = ["Firefox"]     # updated by UI toggle
_http_server_started = False           # process-level guard
_global_tts_q_ref    = [None]          # set by _ensure_threads, used by HTTP bridge
_global_paused_ref   = [False]         # mirrors shared["paused"] for the bridge thread


def _load_chat() -> list:
    try:
        return json.loads(CHAT_LOG.read_text()) if CHAT_LOG.exists() else []
    except Exception:
        return []


def _append_claude(text: str):
    try:
        log = _load_chat()
        log.append({"role": "claude", "text": text, "time": time.strftime("%H:%M:%S")})
        CHAT_LOG.write_text(json.dumps(log[-200:], indent=2))
    except Exception:
        pass


def _skip_watcher():
    """Watch for skip.flag and signal the TTS worker to stop."""
    while True:
        if SKIP_FILE.exists():
            try:
                SKIP_FILE.unlink()
            except Exception:
                pass
            _skip_event.set()
        time.sleep(0.1)


threading.Thread(target=_skip_watcher, daemon=True).start()


import streamlit as st

import win32com.client
from pynput import keyboard


@st.cache_data(ttl=3600)
def _get_edge_voices() -> list[str]:
    try:
        import asyncio, edge_tts
        async def _fetch():
            mgr = await edge_tts.list_voices()
            return [v["ShortName"] for v in mgr if v["Locale"].startswith("en-")]
        return sorted(asyncio.run(_fetch()))
    except Exception:
        return []

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------

CONFIG_FILE = Path(__file__).parent / "config.json"
LOG_FILE    = Path(__file__).parent / "spoken.log"

# ---------------------------------------------------------------------------
# Session state initialisation
# ---------------------------------------------------------------------------

if "tts_queue"    not in st.session_state: st.session_state.tts_queue    = queue.Queue()
if "log"          not in st.session_state: st.session_state.log          = []
if "paused"       not in st.session_state: st.session_state.paused       = False
if "capturing"    not in st.session_state: st.session_state.capturing    = False
if "captured_key" not in st.session_state: st.session_state.captured_key = None
if "threads_up"   not in st.session_state: st.session_state.threads_up   = False
if "hotkey"       not in st.session_state: st.session_state.hotkey       = None
if "hotkey2"      not in st.session_state: st.session_state.hotkey2      = None
if "capturing2"   not in st.session_state: st.session_state.capturing2   = False
if "rate"         not in st.session_state: st.session_state.rate         = 165
if "voice"        not in st.session_state: st.session_state.voice        = None
if "source_mode"  not in st.session_state: st.session_state.source_mode  = "Firefox"


def _load_config():
    if CONFIG_FILE.exists():
        try:
            cfg = json.loads(CONFIG_FILE.read_text())
            st.session_state.hotkey      = cfg.get("hotkey")
            st.session_state.hotkey2     = cfg.get("hotkey2")
            st.session_state.rate        = cfg.get("rate", 165)
            st.session_state.voice       = cfg.get("voice")
            st.session_state.source_mode = cfg.get("source_mode", "Firefox")
        except Exception:
            pass


def _save_config():
    cfg = {
        "hotkey":       st.session_state.hotkey,
        "hotkey2":      st.session_state.hotkey2,
        "rate":         st.session_state.rate,
        "volume":       0.95,
        "paused":       st.session_state.paused,
        "voice":        st.session_state.voice,
        "source_mode":  st.session_state.source_mode,
    }
    CONFIG_FILE.write_text(json.dumps(cfg, indent=2))


# ---------------------------------------------------------------------------
# HTTP server for Firefox mode
# ---------------------------------------------------------------------------

def _ensure_http_server():
    global _http_server_started
    if _http_server_started:
        return
    _http_server_started = True

    from http.server import BaseHTTPRequestHandler, HTTPServer
    import json as _json

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass  # silence access log

        def _cors(self):
            self.send_header("Access-Control-Allow-Origin", "https://claude.ai")
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

        def do_OPTIONS(self):
            self.send_response(204)
            self._cors()
            self.end_headers()

        def do_GET(self):
            # PTT userscript polls this to retrieve transcribed text for injection
            path = self.path.rstrip("/")
            if path == "/input":
                try:
                    text = _input_q.get_nowait()
                except Exception:
                    text = ""
                body = _json.dumps({"text": text}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self._cors()
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.end_headers()

        def do_POST(self):
            path   = self.path.rstrip("/")
            length = int(self.headers.get("Content-Length", 0))
            body   = self.rfile.read(length)

            if path == "/skip":
                while not _http_queue.empty():
                    try: _http_queue.get_nowait()
                    except Exception: break
                tts_q = _global_tts_q_ref[0]
                if tts_q:
                    while not tts_q.empty():
                        try: tts_q.get_nowait(); tts_q.task_done()
                        except Exception: break
                _skip_event.set()
            elif path == "/input":
                # PTT posts transcribed text here for injection into Claude.ai
                try:
                    text = _json.loads(body).get("text", "").strip()
                    if text:
                        _input_q.put(text)
                except Exception:
                    pass
            else:
                try:
                    text = _json.loads(body).get("text", "").strip()
                    if text:
                        _http_queue.put(text)
                except Exception:
                    pass

            self.send_response(204)
            self._cors()
            self.end_headers()

    def _serve():
        server = HTTPServer(("127.0.0.1", 8055), _Handler)
        server.serve_forever()

    threading.Thread(target=_serve, daemon=True).start()


# ---------------------------------------------------------------------------
# Claude Desktop App mode — UIAutomation watcher
# ---------------------------------------------------------------------------

_PROSE_SKIP_RE = [
    re.compile(r"^\s*```"),
    re.compile(r"^\s*\$\s+\S"),
    re.compile(r"^\s*(>>>|\.\.\.)\s"),
    re.compile(r"^\s*[{}\[\]]\s*$"),
    re.compile(r'^\s*"[a-z_]+":\s'),
    re.compile(r"^\s*(import |from \w+ import|def |class )\S"),
    re.compile(r"^\s*#\s"),
    re.compile(r"^[\s\-=_*#]{5,}$"),
    re.compile(r"^\s*\d+\u2192"),
    re.compile(r"^\s*Co-Authored-By:"),
    re.compile(r"^\s*\S+\.\S+\s*=\s"),
    re.compile(r"^\s*[a-z_]+\s*=\s*[{\[\(\"']"),
    re.compile(r"^\s*return\s"),
    re.compile(r"^\s*\w+:\s*$"),
]


def _filter_prose_text(text: str) -> str:
    """Strip code blocks and non-prose lines; return joined prose."""
    in_code = False
    buf = []
    for raw in text.splitlines():
        line = raw.rstrip()
        if re.match(r"^\s*```", line):
            in_code = not in_code
            continue
        if in_code:
            continue
        s = line.strip()
        if not s:
            continue
        if any(p.search(s) for p in _PROSE_SKIP_RE):
            continue
        if len(s.split()) < 2:
            continue
        buf.append(s)
    return " ".join(buf).strip()


def _get_claude_desktop_text() -> str:
    """
    Extract visible text from the Claude Desktop App window via UIAutomation.
    Returns empty string if the window is not found or uiautomation is unavailable.
    """
    try:
        import uiautomation as auto  # pip install uiautomation
        # Claude Desktop is Electron; its top-level class is Chrome_WidgetWin_1
        win = None
        for child in auto.GetRootControl().GetChildren():
            cls  = getattr(child, "ClassName", "") or ""
            name = getattr(child, "Name", "") or ""
            if "Chrome_WidgetWin_1" in cls and "Claude" in name:
                win = child
                break
        if win is None:
            # Fallback: search by title only
            candidate = auto.WindowControl(searchDepth=1, Name="Claude")
            if candidate.Exists(0, 0):
                win = candidate
        if win is None:
            return ""
        # Fastest path: TextPattern on the Document (web content root)
        try:
            doc = win.DocumentControl(searchDepth=12)
            if doc.Exists(0, 0):
                tp = doc.GetTextPattern()
                if tp:
                    return tp.DocumentRange.GetText(-1)
        except Exception:
            pass
        # Fallback: walk the accessibility tree and collect text nodes
        texts: list[str] = []
        def _walk(ctrl, depth: int = 0):
            if depth > 20:
                return
            name = (getattr(ctrl, "Name", "") or "").strip()
            if name and ctrl.ControlTypeName in (
                "TextControl", "StaticTextControl", "DocumentControl", "EditControl"
            ):
                texts.append(name)
            for ch in ctrl.GetChildren():
                _walk(ch, depth + 1)
        _walk(win)
        return "\n".join(texts)
    except Exception:
        return ""


def _claude_app_watcher(tts_q_ref, paused_ref, mode_ref):
    """
    Background thread: polls the Claude Desktop App window via UIAutomation.
    After text has been stable for DEBOUNCE_S seconds, filters prose and
    pushes it directly to the TTS queue (same pattern as the HTTP bridge).
    """
    POLL_S     = 1.0   # seconds between window polls
    DEBOUNCE_S = 2.5   # seconds of stability before speaking

    last_raw     = ""
    stable_raw   = ""
    last_change  = 0.0

    while True:
        time.sleep(POLL_S)

        if mode_ref[0] != "Claude App":
            last_raw = stable_raw = ""
            last_change = 0.0
            continue

        current = _get_claude_desktop_text()

        if current != last_raw:
            last_raw    = current
            last_change = time.time()
            continue  # still changing — reset debounce

        if not current or (time.time() - last_change) < DEBOUNCE_S:
            continue  # nothing yet, or hasn't settled

        if current == stable_raw:
            continue  # no change since last speech

        # Text has stabilised — find the new portion
        if stable_raw and len(current) > len(stable_raw) and current.startswith(stable_raw[:200]):
            new_chunk = current[len(stable_raw):]
        else:
            new_chunk = current  # navigation / first run — use all

        stable_raw = current

        prose = _filter_prose_text(new_chunk.strip())
        if prose and tts_q_ref[0] is not None and not paused_ref[0]:
            tts_q_ref[0].put((prose, False))


# ---------------------------------------------------------------------------
# TTS
# ---------------------------------------------------------------------------

def _speak_edge_fallback(text: str, voice: str, rate_wpm: int):
    import asyncio, edge_tts, tempfile, os
    import pygame

    rate_pct = int((rate_wpm - 150) / 150 * 100)
    rate_str = f"+{rate_pct}%" if rate_pct >= 0 else f"{rate_pct}%"

    async def _run():
        communicate = edge_tts.Communicate(text, voice, rate=rate_str)
        with tempfile.NamedTemporaryFile(delete=False, suffix=".mp3") as f:
            tmp = f.name
        await communicate.save(tmp)
        return tmp

    # Use a dedicated event loop — avoids "loop already running" conflict with Streamlit
    loop = asyncio.new_event_loop()
    try:
        tmp = loop.run_until_complete(_run())
    finally:
        loop.close()
    try:
        if not pygame.mixer.get_init():
            pygame.mixer.init()
        pygame.mixer.music.load(tmp)
        pygame.mixer.music.play()
        while pygame.mixer.music.get_busy():
            if _skip_event.is_set():
                pygame.mixer.music.stop()
                break
            pygame.time.wait(50)
        pygame.mixer.music.unload()
    finally:
        try:
            os.unlink(tmp)
        except Exception:
            pass


def _tts_worker(q: queue.Queue, rate_ref: list, voice_ref: list):
    while True:
        item = q.get()
        if item is None:
            break
        text, is_paused = item

        if _skip_event.is_set():
            q.task_done()
            continue

        if is_paused:
            q.task_done()
            continue
        try:
            voice = voice_ref[0] or "en-US-AvaNeural"
            _speak_edge_fallback(text, voice, rate_ref[0])
        except Exception:
            pass
        _skip_event.clear()
        q.task_done()


# ---------------------------------------------------------------------------
# Hotkey listener
# ---------------------------------------------------------------------------

def _hotkey_worker(state: dict):
    def on_press(key):
        if state["capturing"]:
            try:
                key_name = key.char if hasattr(key, "char") and key.char else str(key)
            except Exception:
                key_name = str(key)
            state["captured_key"] = key_name
            state["capturing"] = False
            return

        if state["hotkey"]:
            try:
                pressed = key.char if hasattr(key, "char") and key.char else str(key)
            except Exception:
                pressed = str(key)
            if pressed == state["hotkey"]:
                state["paused"] = not state["paused"]

    with keyboard.Listener(on_press=on_press) as listener:
        listener.join()


# ---------------------------------------------------------------------------
# Start background threads once per session
# ---------------------------------------------------------------------------

def _ensure_threads():
    if st.session_state.threads_up:
        return

    _load_config()
    _ensure_http_server()

    # Sync mode_ref with loaded config
    _mode_ref[0] = st.session_state.source_mode

    # Expose TTS queue and paused state to HTTP handler / bridge thread
    _global_tts_q_ref[0]  = st.session_state.tts_queue
    _global_paused_ref[0] = st.session_state.paused

    shared = {
        "paused":       st.session_state.paused,
        "capturing":    False,
        "captured_key": None,
        "hotkey":       st.session_state.hotkey,
    }
    st.session_state._shared = shared

    rate_ref = [st.session_state.rate]
    st.session_state._rate_ref = rate_ref

    voice_ref = [st.session_state.voice or "en-US-AvaNeural"]
    st.session_state._voice_ref = voice_ref

    threading.Thread(
        target=_tts_worker,
        args=(st.session_state.tts_queue, rate_ref, voice_ref),
        daemon=True,
    ).start()

    threading.Thread(
        target=_hotkey_worker,
        args=(shared,),
        daemon=True,
    ).start()

    # Bridge: forward HTTP-posted text directly to TTS worker (no 3s rerun delay)
    def _http_bridge(http_q, tts_q, paused_ref):
        while True:
            text = http_q.get()
            if not paused_ref[0]:
                tts_q.put((text, False))

    threading.Thread(
        target=_http_bridge,
        args=(_http_queue, st.session_state.tts_queue, _global_paused_ref),
        daemon=True,
    ).start()

    # Claude Desktop App watcher (UIAutomation polling)
    threading.Thread(
        target=_claude_app_watcher,
        args=(_global_tts_q_ref, _global_paused_ref, _mode_ref),
        daemon=True,
    ).start()

    st.session_state.threads_up = True


# ---------------------------------------------------------------------------
# Speak helper
# ---------------------------------------------------------------------------

def speak(text: str):
    text = text.strip()
    if not text:
        return
    shared = st.session_state.get("_shared", {})
    paused = shared.get("paused", st.session_state.paused)
    st.session_state.tts_queue.put((text, paused))
    st.session_state.log.insert(0, f"{time.strftime('%H:%M:%S')}  {text[:120]}")
    st.session_state.log = st.session_state.log[:50]
    _append_claude(text)


# ---------------------------------------------------------------------------
# Page
# ---------------------------------------------------------------------------

st.set_page_config(page_title="ClaudeReader", page_icon=None, layout="wide")

st.markdown("""
<style>
.block-container {
    padding-top: 0.75rem !important;
    padding-bottom: 0.5rem !important;
    padding-left: 1rem !important;
    padding-right: 1rem !important;
    max-width: 100% !important;
}
.stButton > button {
    height: 3.2rem !important;
    font-size: 1.15rem !important;
    font-weight: 700 !important;
    border-radius: 8px !important;
}
h1 { margin-bottom: 0 !important; font-size: 1.6rem !important; }
h2 { margin-top: 0.4rem !important; margin-bottom: 0.2rem !important; font-size: 1.1rem !important; }
h3 { margin-top: 0.3rem !important; margin-bottom: 0.1rem !important; font-size: 1rem !important; }
hr { margin: 0.4rem 0 !important; }
.stSlider { padding-top: 0.2rem !important; padding-bottom: 0.2rem !important; }
.stSelectbox { margin-bottom: 0.2rem !important; }
.stAlert { padding: 0.4rem 0.75rem !important; font-size: 0.9rem !important; }
header[data-testid="stHeader"] { display: none !important; }
footer { display: none !important; }
#MainMenu { display: none !important; }
</style>
""", unsafe_allow_html=True)

_ensure_threads()

# Sync shared state back into session_state
shared = st.session_state.get("_shared", {})
if shared.get("captured_key") and st.session_state.capturing:
    st.session_state.hotkey    = shared["captured_key"]
    shared["hotkey"]           = shared["captured_key"]
    shared["captured_key"]     = None
    st.session_state.capturing = False
    _save_config()
elif shared.get("captured_key") and st.session_state.capturing2:
    st.session_state.hotkey2     = shared["captured_key"]
    shared["captured_key"]       = None
    st.session_state.capturing2  = False
    _save_config()

if shared:
    st.session_state.paused = shared.get("paused", st.session_state.paused)

st.markdown("# ClaudeReader")
st.caption("TTS readback for Claude Code — prose only, code skipped.")

col1, col2 = st.columns([1, 1])

# ---- Left column ----------------------------------------------------------
with col1:
    st.subheader("Controls")

    # Source mode toggle
    _MODES = ["Firefox", "VSCode", "Claude App"]
    new_mode = st.radio(
        "Source",
        _MODES,
        index=_MODES.index(st.session_state.source_mode) if st.session_state.source_mode in _MODES else 0,
        horizontal=True,
    )
    if new_mode != st.session_state.source_mode:
        st.session_state.source_mode = new_mode
        _mode_ref[0] = new_mode
        _save_config()
        st.rerun()

    # Pause / Skip
    pause_label = "Resume" if st.session_state.paused else "Pause"
    btn_col1, btn_col2 = st.columns(2)
    with btn_col1:
        if st.button(pause_label, use_container_width=True):
            st.session_state.paused = not st.session_state.paused
            if shared:
                shared["paused"] = st.session_state.paused
            _global_paused_ref[0] = st.session_state.paused
            _save_config()
            st.rerun()
    with btn_col2:
        if st.button("Skip", use_container_width=True):
            while not st.session_state.tts_queue.empty():
                try:
                    st.session_state.tts_queue.get_nowait()
                    st.session_state.tts_queue.task_done()
                except Exception:
                    break
            _skip_event.set()
            st.rerun()

    st.divider()

    # Hotkey (Bluetooth)
    st.subheader("Hotkey (Bluetooth call button)")
    current_hk = st.session_state.hotkey or "None assigned"
    st.write(f"Current hotkey: `{current_hk}`")

    if st.session_state.capturing:
        st.info("Press your headset call button now...")
        time.sleep(0.5)
        if shared.get("captured_key"):
            st.session_state.hotkey    = shared["captured_key"]
            shared["hotkey"]           = shared["captured_key"]
            shared["captured_key"]     = None
            st.session_state.capturing = False
            shared["capturing"]        = False
            _save_config()
        st.rerun()
    else:
        hk_c1, hk_c2 = st.columns(2)
        with hk_c1:
            if st.button("Assign Hotkey", use_container_width=True):
                st.session_state.capturing = True
                if shared:
                    shared["capturing"] = True
                st.rerun()
        with hk_c2:
            if st.button("Clear Hotkey", use_container_width=True):
                st.session_state.hotkey = None
                if shared:
                    shared["hotkey"] = None
                _save_config()
                st.rerun()

    st.divider()

    # Fallback hotkey (keyboard)
    st.subheader("Fallback Hotkey (keyboard)")
    current_hk2 = st.session_state.hotkey2 or "None assigned"
    st.write(f"Current fallback hotkey: `{current_hk2}`")

    if st.session_state.capturing2:
        st.info("Press the fallback key now...")
        time.sleep(0.5)
        if shared.get("captured_key"):
            st.session_state.hotkey2     = shared["captured_key"]
            shared["captured_key"]       = None
            st.session_state.capturing2  = False
            shared["capturing"]          = False
            _save_config()
        st.rerun()
    else:
        fk_c1, fk_c2 = st.columns(2)
        with fk_c1:
            if st.button("Assign Fallback Hotkey", use_container_width=True):
                st.session_state.capturing2 = True
                if shared:
                    shared["capturing"] = True
                st.rerun()
        with fk_c2:
            if st.button("Clear Fallback Hotkey", use_container_width=True):
                st.session_state.hotkey2 = None
                _save_config()
                st.rerun()

# ---- Right column ---------------------------------------------------------
with col2:
    st.subheader("Status")

    status_color = "red" if st.session_state.paused else "green"
    status_text  = "PAUSED" if st.session_state.paused else "ACTIVE"
    mode_color   = "#e67e00" if st.session_state.source_mode == "Firefox" else "#3498db"
    st.markdown(
        f"<span style='color:{status_color}; font-size:1.6em; font-weight:bold'>{status_text}</span>"
        f" &nbsp; <span style='color:{mode_color}; font-size:1em; font-weight:bold'>({st.session_state.source_mode})</span>",
        unsafe_allow_html=True,
    )

    q_size = st.session_state.tts_queue.qsize()
    st.write(f"Queue: {q_size} item(s) pending")

    st.divider()
    st.subheader("Recent Utterances")

    if st.session_state.log:
        for entry in st.session_state.log[:8]:
            st.text(entry)
    else:
        st.caption("Nothing spoken yet.")

    if st.button("Clear Log"):
        st.session_state.log = []
        st.rerun()

    st.divider()

    if st.session_state.source_mode == "Firefox":
        st.caption(
            "Firefox mode: install `userscript.js` via Tampermonkey,  \n"
            "then open claude.ai — responses are spoken automatically.  \n"
            "HTTP listener on `localhost:8055`."
        )
    else:
        st.caption(
            "VSCode mode: open a second terminal and run  \n"
            "`claude 2>&1 | python reader_cli.py`  \n"
            "or use the Claude Code stop hook."
        )

# ---- Settings expander (voice + speed + manual) ---------------------------
with st.expander("Settings (voice, speed, manual speak)"):
    edge_voices = [
        "en-US-AvaNeural",
        "en-US-JennyNeural",
        "en-US-GuyNeural",
        "en-US-AriaNeural",
        "en-GB-SoniaNeural",
        "en-GB-RyanNeural",
        "en-AU-NatashaNeural",
        "en-AU-WilliamNeural",
    ]
    current_voice = st.session_state.voice or "en-US-AvaNeural"
    if current_voice not in edge_voices:
        current_voice = "en-US-AvaNeural"

    set_col1, set_col2 = st.columns([1, 1])
    with set_col1:
        selected_voice = st.selectbox("Voice", edge_voices, index=edge_voices.index(current_voice))
        if selected_voice != st.session_state.voice:
            st.session_state.voice = selected_voice
            if st.session_state.get("_voice_ref"):
                st.session_state._voice_ref[0] = selected_voice
            _save_config()

        new_rate = st.slider("Words per minute", 120, 250, st.session_state.rate, 5)
        if new_rate != st.session_state.rate:
            st.session_state.rate = new_rate
            if st.session_state.get("_rate_ref"):
                st.session_state._rate_ref[0] = new_rate
            _save_config()

    with set_col2:
        manual_text = st.text_area("Paste text to speak:", height=80, key="manual_input")
        if st.button("Speak Now", use_container_width=True):
            if manual_text.strip():
                speak(manual_text)
                st.success("Queued.")

# ---------------------------------------------------------------------------
# Poll pending sources
# ---------------------------------------------------------------------------

PENDING = Path(__file__).parent / "pending_speech.txt"


def _drain_pending():
    """VSCode mode: read pending_speech.txt written by hook_speak.py."""
    if st.session_state.get("source_mode", "Firefox") != "VSCode":
        return
    if not PENDING.exists():
        return
    try:
        raw = PENDING.read_text(encoding="utf-8", errors="replace")
        PENDING.unlink()
    except Exception:
        return
    for entry in [e.strip() for e in raw.split("---ENTRY---") if e.strip()]:
        speak(entry)


def _drain_http_queue():
    """Firefox mode: drain text POSTed by the Tampermonkey userscript."""
    if st.session_state.get("source_mode", "Firefox") != "Firefox":
        return
    while not _http_queue.empty():
        try:
            speak(_http_queue.get_nowait())
        except Exception:
            break


_drain_pending()
_drain_http_queue()

# Auto-refresh every 3 seconds
time.sleep(3)
st.rerun()
