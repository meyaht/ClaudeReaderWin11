// ==UserScript==
// @name         ClaudeReader Bridge
// @namespace    https://github.com/local/claudereader
// @version      2.1
// @description  Sends completed Claude.ai responses to ClaudeReader (edge-tts Ava Neural backend)
// @author       local
// @match        https://claude.ai/*
// @grant        GM_xmlhttpRequest
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

// ============================================================
// INSTALL:
//   1. Install Tampermonkey for Firefox: https://www.tampermonkey.net/
//   2. Tampermonkey dashboard -> "Create new script" -> paste this file -> Save
//   3. Start ClaudeReader:  streamlit run app.py
//   4. Set the ClaudeReader source toggle to "Firefox"
//   5. Open claude.ai — responses are automatically sent to ClaudeReader for TTS
//
// HOTKEYS (while claude.ai tab is focused):
//   Alt+S — skip current speech / clear queue
// ============================================================

(function () {
    'use strict';

    const SPEAK_ENDPOINT = 'http://localhost:8055/speak';
    const SKIP_ENDPOINT  = 'http://localhost:8055/skip';
    const INPUT_ENDPOINT = 'http://localhost:8055/input';
    const DEBOUNCE_MS    = 2200;   // wait after last DOM change before sending
    const MIN_WORDS      = 4;      // skip tiny fragments
    const INPUT_POLL_MS  = 400;    // how often to check for PTT transcription

    const _sent   = new WeakSet();   // elements already sent
    const _timers = new WeakMap();   // debounce timers per element

    // ============================================================
    // GM_xmlhttpRequest wrappers — bypasses Firefox mixed-content blocking
    // ============================================================
    function gmPost(url, body) {
        GM_xmlhttpRequest({
            method:  'POST',
            url:     url,
            headers: { 'Content-Type': 'application/json' },
            data:    JSON.stringify(body),
            onerror: () => {},
            ontimeout: () => {},
        });
    }

    function gmGet(url, onSuccess) {
        GM_xmlhttpRequest({
            method:  'GET',
            url:     url,
            headers: { 'Content-Type': 'application/json' },
            onload:  (resp) => {
                try {
                    const data = JSON.parse(resp.responseText);
                    onSuccess(data);
                } catch (_) {}
            },
            onerror:   () => {},
            ontimeout: () => {},
        });
    }

    // ============================================================
    // TEXT EXTRACTION — strip code blocks, buttons, icons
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

    function worthSending(text) {
        return text.length > 0 && text.split(/\s+/).length >= MIN_WORDS;
    }

    // ============================================================
    // POST helpers
    // ============================================================
    function postSpeak(text) {
        gmPost(SPEAK_ENDPOINT, { text });
    }

    function postSkip() {
        gmPost(SKIP_ENDPOINT, {});
    }

    // ============================================================
    // DOM SELECTOR — find the assistant message content wrapper
    // ============================================================
    const ASSISTANT_SELECTORS = [
        '[data-testid="chat-message"]:not([data-role="human"]) .prose',
        '[data-role="assistant"]',
        '[data-is-streaming]',
        '.font-claude-message',
        '.whitespace-pre-wrap',
    ];

    // Never read thinking/summary bubbles
    const EXCLUDE_SELECTORS = [
        '[data-testid="thinking-block"]',
        '[data-testid="thinking-summary"]',
        '.thinking-block',
        '.thinking-summary',
        'details',
        'summary',
    ];

    function isThinkingElement(el) {
        let node = el;
        while (node && node !== document.body) {
            for (const sel of EXCLUDE_SELECTORS) {
                try { if (node.matches(sel)) return true; } catch (_) {}
            }
            node = node.parentElement;
        }
        return false;
    }

    function findAssistantContainer(node) {
        let el = (node.nodeType === Node.TEXT_NODE) ? node.parentElement : node;
        while (el && el !== document.body) {
            if (
                el.getAttribute('data-role') === 'human' ||
                el.getAttribute('data-testid') === 'user-message'
            ) return null;

            for (const sel of ASSISTANT_SELECTORS) {
                try {
                    if (el.matches(sel)) {
                        if (isThinkingElement(el)) return null;
                        return el;
                    }
                } catch (_) {}
            }
            el = el.parentElement;
        }
        return null;
    }

    // ============================================================
    // DEBOUNCED SEND — wait for streaming to settle
    // ============================================================
    function scheduleSend(msgEl) {
        if (_timers.has(msgEl)) clearTimeout(_timers.get(msgEl));

        const timer = setTimeout(() => {
            _timers.delete(msgEl);
            if (_sent.has(msgEl)) return;

            const text = extractText(msgEl);
            if (!worthSending(text)) return;

            _sent.add(msgEl);
            console.log('[ClaudeReader] Sending to TTS:', text.slice(0, 80));
            postSpeak(text);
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
                if (el) scheduleSend(el);
            }
            if (mut.type === 'characterData' || mut.type === 'childList') {
                const el = findAssistantContainer(mut.target);
                if (el) scheduleSend(el);
            }
        }
    });

    function startObserving() {
        observer.observe(document.body, {
            childList:     true,
            subtree:       true,
            characterData: true,
        });
        console.log('[ClaudeReader] Bridge v2.1 active — sending to localhost:8055');
    }

    if (document.body) {
        startObserving();
    } else {
        document.addEventListener('DOMContentLoaded', startObserving);
    }

    // ============================================================
    // SPA NAVIGATION — new conversation clears pending sends
    // ============================================================
    let _lastUrl = location.href;
    new MutationObserver(() => {
        if (location.href !== _lastUrl) {
            _lastUrl = location.href;
            postSkip();
        }
    }).observe(document.body, { childList: true, subtree: true });

    // ============================================================
    // PTT INPUT — poll for transcribed text and inject into editor
    // ============================================================
    function findEditor() {
        return (
            document.querySelector('div[contenteditable="true"].ProseMirror') ||
            document.querySelector('[data-testid="chat-input"] div[contenteditable="true"]') ||
            document.querySelector('div[contenteditable="true"][role="textbox"]') ||
            document.querySelector('div[contenteditable="true"]')
        );
    }

    async function injectAndSubmit(text) {
        const editor = findEditor();
        if (!editor) {
            console.warn('[ClaudeReader] PTT: could not find chat input editor');
            return;
        }

        editor.focus();
        await new Promise(r => setTimeout(r, 80));

        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, text);

        await new Promise(r => setTimeout(r, 120));

        editor.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
            bubbles: true, cancelable: true,
        }));
        editor.dispatchEvent(new KeyboardEvent('keyup', {
            key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
            bubbles: true, cancelable: true,
        }));

        console.log(`[ClaudeReader] PTT injected: ${text.slice(0, 60)}`);
    }

    function pollForInput() {
        gmGet(INPUT_ENDPOINT, (data) => {
            if (data && data.text) {
                injectAndSubmit(data.text);
            }
        });
    }

    setInterval(pollForInput, INPUT_POLL_MS);

    // ============================================================
    // KEYBOARD — Alt+S skips current speech
    // ============================================================
    document.addEventListener('keydown', e => {
        if (e.altKey && e.key === 's') {
            postSkip();
        }
    });

})();
