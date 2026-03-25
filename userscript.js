// ==UserScript==
// @name         ClaudeReader Bridge
// @namespace    https://github.com/local/claudereader
// @version      1.0
// @description  Sends completed Claude.ai responses to the local ClaudeReader TTS app
// @author       local
// @match        https://claude.ai/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

// Installation:
//   1. Install Tampermonkey for Firefox: https://www.tampermonkey.net/
//   2. In Tampermonkey, click "Create new script" and paste this entire file
//   3. Save (Ctrl+S) — it activates immediately on claude.ai tabs
//   4. Make sure ClaudeReader is running (streamlit run app.py)
//   5. Set the ClaudeReader source toggle to "Firefox"

(function () {
    'use strict';

    const ENDPOINT = 'http://localhost:8055/speak';
    const DEBOUNCE_MS = 1500;   // wait this long after last DOM change before sending
    const MIN_WORDS = 3;        // ignore very short fragments

    // Track elements we've already sent to avoid duplicates
    const _sent = new WeakSet();
    // Debounce timers per message element
    const _timers = new WeakMap();

    // ---------------------------------------------------------------------------
    // Text extraction — strips code fences and markdown noise
    // ---------------------------------------------------------------------------

    function extractProse(el) {
        // Clone so we can remove unwanted nodes without affecting the page
        const clone = el.cloneNode(true);

        // Remove <pre> / <code> blocks (code fences)
        clone.querySelectorAll('pre, code').forEach(n => n.remove());

        // Remove button labels, tooltips, aria-hidden spans
        clone.querySelectorAll('button, [aria-hidden="true"], svg').forEach(n => n.remove());

        let text = clone.innerText || clone.textContent || '';

        // Strip any residual triple-backtick fenced regions
        text = text.replace(/```[\s\S]*?```/g, '');

        // Collapse whitespace
        text = text.replace(/\s+/g, ' ').trim();

        return text;
    }

    function worthSending(text) {
        return text.length > 0 && text.split(/\s+/).length >= MIN_WORDS;
    }

    // ---------------------------------------------------------------------------
    // POST to ClaudeReader
    // ---------------------------------------------------------------------------

    function sendText(text) {
        fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text }),
        }).catch(() => {
            // ClaudeReader not running — silently ignore
        });
    }

    // ---------------------------------------------------------------------------
    // Schedule a send for a message element (debounced)
    // ---------------------------------------------------------------------------

    function scheduleSend(msgEl) {
        // Clear any pending timer for this element
        if (_timers.has(msgEl)) {
            clearTimeout(_timers.get(msgEl));
        }

        const timer = setTimeout(() => {
            _timers.delete(msgEl);

            // Only send if we haven't already sent this element
            if (_sent.has(msgEl)) return;

            const text = extractProse(msgEl);
            if (!worthSending(text)) return;

            _sent.add(msgEl);
            sendText(text);
        }, DEBOUNCE_MS);

        _timers.set(msgEl, timer);
    }

    // ---------------------------------------------------------------------------
    // Find the assistant message container for a mutated node
    // ---------------------------------------------------------------------------

    // Claude.ai assistant turns typically have data-is-streaming or a role attribute.
    // We walk up from the mutated node to find the nearest assistant message wrapper.
    function findAssistantMessage(node) {
        // Try common selectors for the assistant message container.
        // These may need updating if Claude.ai changes its DOM structure.
        const selectors = [
            '[data-is-streaming]',
            '[data-testid="assistant-message"]',
            '.font-claude-message',
            // Fallback: any element with role="presentation" inside the chat that
            // contains significant text — we limit depth to avoid false positives
        ];

        let el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        while (el && el !== document.body) {
            for (const sel of selectors) {
                if (el.matches && el.matches(sel)) return el;
            }
            el = el.parentElement;
        }
        return null;
    }

    // ---------------------------------------------------------------------------
    // MutationObserver — watch the whole document for streaming content changes
    // ---------------------------------------------------------------------------

    const observer = new MutationObserver((mutations) => {
        for (const mut of mutations) {
            // Watch for added nodes (new message blocks appearing)
            for (const node of mut.addedNodes) {
                const msgEl = findAssistantMessage(node);
                if (msgEl) scheduleSend(msgEl);
            }

            // Watch for character data changes inside existing assistant messages
            // (streaming text arriving character by character)
            if (mut.type === 'characterData' || mut.type === 'childList') {
                const msgEl = findAssistantMessage(mut.target);
                if (msgEl) scheduleSend(msgEl);
            }
        }
    });

    // Start observing once the page body is ready
    function startObserving() {
        observer.observe(document.body, {
            childList:     true,
            subtree:       true,
            characterData: true,
        });
    }

    if (document.body) {
        startObserving();
    } else {
        document.addEventListener('DOMContentLoaded', startObserving);
    }

    // ---------------------------------------------------------------------------
    // Handle SPA navigation (claude.ai is a single-page app — URL changes without
    // a full page reload, so we need to pick up new conversations)
    // ---------------------------------------------------------------------------

    let _lastUrl = location.href;
    new MutationObserver(() => {
        if (location.href !== _lastUrl) {
            _lastUrl = location.href;
            // URL changed — new conversation started, nothing special needed
            // since the main observer already covers newly added nodes
        }
    }).observe(document.body, { childList: true, subtree: true });

})();
