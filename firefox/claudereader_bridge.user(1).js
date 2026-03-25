// ==UserScript==
// @name         ClaudeReader Bridge
// @namespace    https://github.com/local/claudereader
// @version      2.2
// @description  Sends completed Claude.ai responses to ClaudeReader (edge-tts Ava Neural backend)
// @author       local
// @match        https://claude.ai/*
// @grant        GM_xmlhttpRequest
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const SPEAK_ENDPOINT = 'http://localhost:8055/speak';
    const SKIP_ENDPOINT  = 'http://localhost:8055/skip';
    const INPUT_ENDPOINT = 'http://localhost:8055/input';
    const DEBOUNCE_MS    = 2500;
    const MIN_WORDS      = 4;
    const INPUT_POLL_MS  = 400;

    const _sent   = new WeakSet();
    const _timers = new WeakMap();

    function gmPost(url, body) {
        GM_xmlhttpRequest({
            method:  'POST',
            url:     url,
            headers: { 'Content-Type': 'application/json' },
            data:    JSON.stringify(body),
            onerror:   () => {},
            ontimeout: () => {},
        });
    }

    function gmGet(url, onSuccess) {
        GM_xmlhttpRequest({
            method:  'GET',
            url:     url,
            onload:  (resp) => {
                try { onSuccess(JSON.parse(resp.responseText)); } catch (_) {}
            },
            onerror:   () => {},
            ontimeout: () => {},
        });
    }

    // Strip: code blocks, ALL buttons (thinking toggle is a button), icons, thinking spans
    function extractText(el) {
        const clone = el.cloneNode(true);
        clone.querySelectorAll(
            'pre, code, button, svg, ' +
            '[aria-hidden="true"], ' +
            '[data-testid="copy-button"], ' +
            '[data-testid="thumb-up-button"], ' +
            '[data-testid="thumb-down-button"], ' +
            'span.truncate.text-sm.font-base, ' +
            'style, script'
        ).forEach(n => n.remove());
        let text = clone.innerText || clone.textContent || '';
        text = text.replace(/```[\s\S]*?```/g, ' ');
        text = text.replace(/\s+/g, ' ').trim();
        return text;
    }

    function worthSending(text) {
        return text.length > 0 && text.split(/\s+/).length >= MIN_WORDS;
    }

    function postSpeak(text) { gmPost(SPEAK_ENDPOINT, { text }); }
    function postSkip()      { gmPost(SKIP_ENDPOINT, {}); }

    // Walk up DOM to find data-is-streaming — only fire after it is "false"
    function isStreamingDone(el) {
        let node = el;
        while (node && node !== document.body) {
            if (node.hasAttribute && node.hasAttribute('data-is-streaming')) {
                const val = node.getAttribute('data-is-streaming');
                console.log('[ClaudeReader] data-is-streaming =', val);
                return val === 'false';
            }
            node = node.parentElement;
        }
        console.log('[ClaudeReader] no data-is-streaming ancestor found — assuming done');
        return true;
    }

    // Only match div.font-claude-response — the actual prose container
    function findAssistantContainer(node) {
        let el = (node.nodeType === Node.TEXT_NODE) ? node.parentElement : node;
        while (el && el !== document.body) {
            if (el.getAttribute('data-role') === 'human' ||
                el.getAttribute('data-testid') === 'user-message') return null;
            if (el.matches && el.matches('div.font-claude-response')) return el;
            el = el.parentElement;
        }
        return null;
    }

    function scheduleSend(msgEl) {
        if (_timers.has(msgEl)) clearTimeout(_timers.get(msgEl));
        const timer = setTimeout(() => {
            _timers.delete(msgEl);
            if (_sent.has(msgEl)) return;
            if (!isStreamingDone(msgEl)) {
                console.log('[ClaudeReader] still streaming — rescheduling');
                scheduleSend(msgEl);
                return;
            }
            const text = extractText(msgEl);
            console.log('[ClaudeReader] extracted:', text.slice(0, 120));
            if (!worthSending(text)) return;
            _sent.add(msgEl);
            console.log('[ClaudeReader] SENDING to TTS:', text.slice(0, 80));
            postSpeak(text);
        }, DEBOUNCE_MS);
        _timers.set(msgEl, timer);
    }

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
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        console.log('[ClaudeReader] Bridge v2.2 active — localhost:8055');
    }

    if (document.body) startObserving();
    else document.addEventListener('DOMContentLoaded', startObserving);

    let _lastUrl = location.href;
    new MutationObserver(() => {
        if (location.href !== _lastUrl) { _lastUrl = location.href; postSkip(); }
    }).observe(document.body, { childList: true, subtree: true });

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
        if (!editor) return;
        editor.focus();
        await new Promise(r => setTimeout(r, 80));
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, text);
        await new Promise(r => setTimeout(r, 120));
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        editor.dispatchEvent(new KeyboardEvent('keyup',  { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        console.log('[ClaudeReader] PTT injected:', text.slice(0, 60));
    }

    setInterval(() => gmGet(INPUT_ENDPOINT, d => { if (d && d.text) injectAndSubmit(d.text); }), INPUT_POLL_MS);

    document.addEventListener('keydown', e => { if (e.altKey && e.key === 's') postSkip(); });

})();
