// ==UserScript==
// @name         Claude Auto TTS (No Backend)
// @namespace    https://github.com/local/claudettsreader
// @version      2.1
// @description  Automatically reads new Claude responses aloud using browser TTS. Fully hands-free, no Python/Streamlit needed.
// @author       local
// @match        https://claude.ai/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

// ============================================================
// HOW IT WORKS:
//   - Watches the DOM for new assistant message containers
//   - Waits for streaming to finish (no DOM changes for DEBOUNCE_MS)
//   - Reads the full response using browser's built-in speechSynthesis
//   - No backend, no Python, no Streamlit required
//
// INSTALL:
//   1. Install Tampermonkey for Firefox: https://www.tampermonkey.net/
//   2. In Tampermonkey dashboard -> "Create new script"
//   3. Paste this entire file, save (Ctrl+S)
//   4. Reload claude.ai -> it's active immediately
//
// VOICE DIAGNOSTICS:
//   Open the Firefox browser console on claude.ai (F12 -> Console).
//   You'll see "[ClaudeTTS] Available voices:" listing every voice
//   Firefox can see on your system. Use a name from that list as
//   PREFERRED_VOICE_NAME if Ava isn't available.
// ============================================================

(function () {
    'use strict';

    // --- CONFIG ---
    const DEBOUNCE_MS  = 2200;   // ms of silence after last DOM change before reading
    const MIN_WORDS    = 4;      // skip tiny fragments
    const SPEECH_RATE  = 1.0;    // 0.5 (slow) to 2.0 (fast)
    const SPEECH_PITCH = 1.0;    // 0.5 to 2.0

    // Preferred voice — matched by substring (case-insensitive).
    // 'Ava' targets 'Microsoft Ava Online (Natural) - English (United States)'
    // if it exists on your system. If not available, the fallback below is used.
    // Check the console log on first load to see exactly what voices are available.
    const PREFERRED_VOICE_NAME = 'Ava';

    // Voices to never use — matched by substring (case-insensitive).
    const BLOCKED_VOICES = ['david', 'haruka', 'hedda', 'hortense', 'zira'];

    // --- STATE ---
    const _spoken = new WeakSet();
    const _timers = new WeakMap();
    let   _voice  = null;

    // ============================================================
    // VOICE SETUP
    // ============================================================
    function resolveVoice() {
        const voices = speechSynthesis.getVoices();
        if (!voices.length) return;

        // Log all available voices so user can see what's on their system
        console.log('[ClaudeTTS] Available voices:');
        voices.forEach(v => console.log(`  [${v.lang}] ${v.name}${v.localService ? '' : ' (online)'}`));

        const isBlocked = (v) =>
            BLOCKED_VOICES.some(b => v.name.toLowerCase().includes(b));

        // Try preferred name first
        if (PREFERRED_VOICE_NAME) {
            _voice = voices.find(v =>
                v.name.toLowerCase().includes(PREFERRED_VOICE_NAME.toLowerCase()) &&
                !isBlocked(v)
            ) || null;
        }

        // Fallback 1: any English online (natural/neural) voice, not blocked
        if (!_voice) {
            _voice = voices.find(v =>
                v.lang.startsWith('en') &&
                !v.localService &&
                !isBlocked(v)
            ) || null;
        }

        // Fallback 2: any English voice, not blocked
        if (!_voice) {
            _voice = voices.find(v =>
                v.lang.startsWith('en') &&
                !isBlocked(v)
            ) || null;
        }

        // Last resort: anything not blocked
        if (!_voice) {
            _voice = voices.find(v => !isBlocked(v)) || voices[0] || null;
        }

        if (_voice) {
            console.log(`[ClaudeTTS] Using voice: ${_voice.name} (${_voice.lang})`);
        } else {
            console.warn('[ClaudeTTS] No suitable voice found — using browser default');
        }
    }

    // Voices load asynchronously in Firefox
    speechSynthesis.addEventListener('voiceschanged', resolveVoice);
    resolveVoice();

    // ============================================================
    // TEXT EXTRACTION
    // ============================================================
    function extractText(el) {
        const clone = el.cloneNode(true);
        clone.querySelectorAll(
            'pre, code, button, svg, [aria-hidden="true"], ' +
            '[data-testid="copy-button"], [data-testid="thumb-up-button"], ' +
            '[data-testid="thumb-down-button"], style, script'
        ).forEach(n => n.remove());

        let text = clone.innerText || clone.textContent || '';
        text = text.replace(/```[\s\S]*?```/g, ' ');
        text = text.replace(/\s+/g, ' ').trim();
        return text;
    }

    function worthReading(text) {
        return text.length > 0 && text.split(/\s+/).length >= MIN_WORDS;
    }

    // ============================================================
    // SPEECH
    // ============================================================
    function speak(text) {
        speechSynthesis.cancel();

        // Split into sentences to avoid Firefox/Chrome long-utterance cutoff bug
        const sentences = text.match(/[^.!?]+[.!?]*/g) || [text];
        sentences.forEach(sentence => {
            const utt = new SpeechSynthesisUtterance(sentence.trim());
            if (_voice) utt.voice = _voice;
            utt.rate  = SPEECH_RATE;
            utt.pitch = SPEECH_PITCH;
            speechSynthesis.speak(utt);
        });
    }

    // ============================================================
    // DOM SELECTOR
    // ============================================================
    const ASSISTANT_CONTENT_SELECTORS = [
        '[data-testid="chat-message"]:not([data-role="human"]) .prose',
        '[data-role="assistant"]',
        '[data-is-streaming]',
        '.font-claude-message',
        '.whitespace-pre-wrap',
    ];

    function findAssistantContainer(node) {
        let el = (node.nodeType === Node.TEXT_NODE) ? node.parentElement : node;
        while (el && el !== document.body) {
            if (
                el.getAttribute('data-role') === 'human' ||
                el.getAttribute('data-testid') === 'user-message'
            ) return null;

            for (const sel of ASSISTANT_CONTENT_SELECTORS) {
                try { if (el.matches(sel)) return el; } catch (_) {}
            }
            el = el.parentElement;
        }
        return null;
    }

    // ============================================================
    // DEBOUNCED SPEECH
    // ============================================================
    function scheduleSpeech(msgEl) {
        if (_timers.has(msgEl)) clearTimeout(_timers.get(msgEl));

        const timer = setTimeout(() => {
            _timers.delete(msgEl);
            if (_spoken.has(msgEl)) return;
            const text = extractText(msgEl);
            if (!worthReading(text)) return;
            _spoken.add(msgEl);
            speak(text);
        }, DEBOUNCE_MS);

        _timers.set(msgEl, timer);
    }

    // ============================================================
    // MUTATION OBSERVER
    // ============================================================
    const observer = new MutationObserver(mutations => {
        for (const mut of mutations) {
            for (const node of mut.addedNodes) {
                const el = findAssistantContainer(node);
                if (el) scheduleSpeech(el);
            }
            if (mut.type === 'characterData' || mut.type === 'childList') {
                const el = findAssistantContainer(mut.target);
                if (el) scheduleSpeech(el);
            }
        }
    });

    function startObserving() {
        observer.observe(document.body, {
            childList:     true,
            subtree:       true,
            characterData: true,
        });
        console.log('[ClaudeTTS] Observer started');
    }

    if (document.body) {
        startObserving();
    } else {
        document.addEventListener('DOMContentLoaded', startObserving);
    }

    // ============================================================
    // SPA NAVIGATION
    // ============================================================
    let _lastUrl = location.href;
    new MutationObserver(() => {
        if (location.href !== _lastUrl) {
            _lastUrl = location.href;
            speechSynthesis.cancel();
        }
    }).observe(document.body, { childList: true, subtree: true });

    // ============================================================
    // KEYBOARD SHORTCUT — Alt+S to stop reading
    // ============================================================
    document.addEventListener('keydown', e => {
        if (e.altKey && e.key === 's') {
            speechSynthesis.cancel();
        }
    });

    console.log('[ClaudeTTS] Loaded. Alt+S to stop speech at any time.');

})();
