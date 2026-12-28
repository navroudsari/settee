// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * Explicit overlay/focus stack for Settee (ES5).
 * Keeps modal layer precedence and Back-key restoration deterministic:
 * the top layer owns key dispatch and closing it automatically returns focus
 * to the layer underneath (e.g. guide -> programme details dialog -> guide).
 */
(function () {
    'use strict';

    function create(onChange) {
        var stack = [];

        function notify() {
            if (onChange) { onChange(stack.length ? stack[stack.length - 1].name : 'list'); }
        }

        function indexOf(name) {
            for (var i = stack.length - 1; i >= 0; i--) {
                if (stack[i].name === name) { return i; }
            }
            return -1;
        }

        function push(name, handler) {
            var idx = indexOf(name);
            if (idx >= 0) { stack.splice(idx, 1); }
            stack.push({ name: name, handler: handler || null });
            notify();
        }

        function pop(name) {
            if (!stack.length) { return null; }
            var removed = null;
            if (name) {
                var idx = indexOf(name);
                if (idx < 0) { return null; }
                removed = stack.splice(idx, 1)[0];
            } else {
                removed = stack.pop();
            }
            notify();
            return removed ? removed.name : null;
        }

        function top() {
            return stack.length ? stack[stack.length - 1] : null;
        }

        function topName() {
            return stack.length ? stack[stack.length - 1].name : 'list';
        }

        function has(name) {
            return indexOf(name) >= 0;
        }

        function clear() {
            if (!stack.length) { return; }
            stack.length = 0;
            notify();
        }

        function dispatch(e) {
            var t = top();
            if (!t || !t.handler) { return false; }
            t.handler(e);
            return true;
        }

        function names() {
            var out = [];
            for (var i = 0; i < stack.length; i++) { out.push(stack[i].name); }
            return out;
        }

        return {
            push: push,
            pop: pop,
            top: top,
            topName: topName,
            has: has,
            clear: clear,
            dispatch: dispatch,
            names: names
        };
    }

    window.SetteeLayers = { create: create };
})();
