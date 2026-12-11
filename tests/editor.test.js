import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import * as library from "../web/library.js";

// Exercise the actual extension handlers without touching a user's ComfyUI graph.
function harness(states, options = {}) {
    class Element {
        constructor(tag) {
            this.tag = tag; this.tagName = tag.toUpperCase();
            this.children = []; this.listeners = {}; this.value = "";
            this.dataset = {}; this.style = { removeProperty() {} };
            this.className = "";
        }
        append(...items) { this.children.push(...items); }
        replaceChildren(...items) { this.children = items; }
        setAttribute(key, value) { this[key] = value; }
        addEventListener(name, callback) {
            (this.listeners[name] ||= []).push(callback);
        }
        dispatch(name, event = {}) {
            for (const callback of this.listeners[name] || []) callback(event);
        }
        querySelectorAll() { return this.children.flatMap(child => [child, ...child.querySelectorAll()]); }
        click() { if (!this.disabled) this.dispatch("click", {}); }
    }
    let extension;
    let accepted = false;
    const confirmations = [];
    const app = { registerExtension(value) { extension = value; }, canvas: {} };
    const document = { createElement: tag => new Element(tag) };
    const comfyAPI = options.withComfyWidgets ? {
        widgets: {
            ComfyWidgets: {
                STRING: options.stringWidget || ((node, inputName, inputData) => {
                    const el = document.createElement("textarea");
                    el.className = "comfy-multiline-input";
                    const widget = node.addDOMWidget(inputName, "customtext", el, { serialize: true });
                    widget.inputEl = el;
                    return { widget };
                }),
            },
        },
    } : undefined;
    const source = readFileSync(new URL("../web/prompt_selector.js", import.meta.url), "utf8")
        .replace(/^import[\s\S]*?from "\.\/library\.js";\s*/, "")
        .replaceAll("import.meta.url", JSON.stringify(import.meta.url));
    const sandbox = { ...library, app, console, URL,
        crypto: { getRandomValues(values) { return values.fill(1); } },
        document,
        window: { confirm(text) { confirmations.push(text); return accepted; } },
        queueMicrotask() {},
        comfyAPI,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(source, sandbox);
    let changeCount = 0;
    const graph = { _nodes: [], beforeChange() { changeCount += 1; }, afterChange() {} };
    const nodes = states.map(state => {
        const node = { comfyClass: "PromptSelector", graph, properties: {}, size: [450, 745],
            widgets: [{ name: "library_json", value: JSON.stringify(state) }],
            setSize() {}, setDirtyCanvas() {},
            addDOMWidget(name, type, root, opts) {
                this.root = root;
                const w = { name, type, element: root, options: opts };
                this.widgets.push(w);
                return w;
            },
        };
        graph._nodes.push(node);
        extension.nodeCreated(node);
        return node;
    });
    const button = (node, label) => node.root.querySelectorAll().find(item => item.tag === "button" && item.textContent === label);
    const editorOf = (node) => node.root.querySelectorAll().find(item => item.tag === "textarea");
    return { nodes, button, editorOf, confirmations, document, accept(value) { accepted = value; },
        get changeCount() { return changeCount; },
        read(node) { return JSON.parse(node.widgets[0].value); } };
}

function populated() {
    let state = library.emptyState();
    for (const id of ["a", "b", "c"]) {
        state.draft = { name: id, text: "prompt " + id, tags: "tag" };
        state = library.addDraft(state, id);
    }
    return state;
}

test("delete-all is adjacent to delete, disabled when empty, and cancel preserves all data", () => {
    const state = populated();
    state.draft.text = "unsaved";
    const h = harness([state, library.emptyState()]);
    const [node, empty] = h.nodes;
    const actions = node.root.children.find(item => item.className === "ps-actions");
    const index = actions.children.indexOf(h.button(node, "삭제"));
    assert.equal(actions.children[index + 1], h.button(node, "전체 삭제"));
    assert.equal(h.button(empty, "전체 삭제").disabled, true);
    h.button(node, "전체 삭제").click();
    assert.deepEqual(h.read(node), state);
    assert.equal(h.confirmations.length, 1);
    assert.match(h.confirmations[0], /3개/);
});

test("delete-all removes filtered and unselected entries, clears local draft and syncs peers", () => {
    const state = populated();
    state.selected_id = null;
    state.deleted = { ...state.entries[0], id: "old" };
    const peer = structuredClone(state);
    peer.draft.text = "peer unsaved work";
    const h = harness([state, peer]);
    const [node, other] = h.nodes;
    const search = node.root.querySelectorAll().find(item => item.type === "search");
    search.value = "no results";
    search.dispatch("input");
    assert.equal(h.button(node, "전체 삭제").disabled, false);
    h.accept(true);
    h.button(node, "전체 삭제").click();
    assert.deepEqual(h.read(node), library.emptyState());
    assert.deepEqual(h.read(other).entries, []);
    assert.equal(h.read(other).selected_id, null);
    assert.equal(h.read(other).deleted, null);
    assert.equal(h.read(other).draft.text, "peer unsaved work");
    assert.equal(h.button(node, "전체 삭제").disabled, true);
    assert.equal(h.button(node, "삭제 복구").disabled, true);
    h.button(node, "전체 삭제").click();
    assert.equal(h.confirmations.length, 1);
});

test("prompt editor uses ComfyWidgets.STRING hook for autocomplete without polluting node.widgets", () => {
    const calls = [];
    let removedCount = 0;
    const h = harness([library.emptyState()], {
        withComfyWidgets: true,
        stringWidget(node, inputName, inputData) {
            calls.push({ comfyClass: node.comfyClass, inputName, multiline: inputData[1]?.multiline });
            const el = h_createTextarea();
            const widget = node.addDOMWidget(inputName, "customtext", el, { serialize: true });
            widget.inputEl = el;
            widget.onRemove = () => { removedCount += 1; };
            // Simulate an autocomplete auto-formatter mutating value on blur without dispatching input.
            el.addEventListener("blur", () => {
                el.value = el.value.replace(/\s*,\s*/g, ", ").trim();
            });
            return { widget };
        },
    });
    function h_createTextarea() {
        return {
            tag: "textarea", tagName: "TEXTAREA", children: [], listeners: {}, value: "",
            dataset: {}, style: { removeProperty() {} }, className: "",
            append(...items) { this.children.push(...items); },
            replaceChildren(...items) { this.children = items; },
            setAttribute(key, value) { this[key] = value; },
            addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); },
            dispatch(name, event = {}) { for (const cb of this.listeners[name] || []) cb(event); },
            querySelectorAll() { return []; },
        };
    }
    const [node] = h.nodes;
    const editor = h.editorOf(node);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { comfyClass: "PromptSelector", inputName: "prompt", multiline: true });
    assert.match(editor.className, /\bcomfy-multiline-input\b/);
    assert.deepEqual(node.widgets.map(w => w.name), ["library_json", "prompt_selector_editor"]);

    // Blur auto-format syncs back into library_json even when no input event is dispatched.
    editor.value = "1girl,   solo,  smile";
    editor.dispatch("blur");
    assert.equal(editor.value, "1girl, solo, smile");
    assert.equal(h.read(node).draft.text, "1girl, solo, smile");

    // Repeated no-op keyup/blur events must not emit spurious undo transactions.
    const changesAfterFormat = h.changeCount;
    editor.dispatch("keyup");
    editor.dispatch("blur");
    assert.equal(h.changeCount, changesAfterFormat);

    // Silent mutation before Ctrl+S is still synced before saving.
    const nameInput = node.root.querySelectorAll().find(item => item.tag === "input" && item.placeholder === "예: 고정 카메라");
    nameInput.value = "자동완성 테스트";
    nameInput.dispatch("input");
    editor.value = "1girl, solo, masterpiece";
    let stoppedSave = false;
    let preventedSave = false;
    node.root.dispatch("keydown", {
        target: editor, ctrlKey: true, key: "s",
        preventDefault() { preventedSave = true; },
        stopPropagation() { stoppedSave = true; },
    });
    assert.equal(preventedSave, true);
    assert.equal(stoppedSave, true);
    assert.equal(h.read(node).entries.length, 1);
    assert.equal(h.read(node).entries[0].text, "1girl, solo, masterpiece");

    // Alt+Shift+F inside editor is allowed to bubble to ComfyUI extension keybindings.
    let stoppedAlt = false;
    node.root.dispatch("keydown", {
        target: editor, altKey: true, shiftKey: true, key: "F",
        preventDefault() {},
        stopPropagation() { stoppedAlt = true; },
    });
    assert.equal(stoppedAlt, false);

    // Non-Alt keys still stop propagation to protect canvas delete/copy shortcuts.
    let stoppedDelete = false;
    node.root.dispatch("keydown", {
        target: editor, key: "Delete",
        preventDefault() {},
        stopPropagation() { stoppedDelete = true; },
    });
    assert.equal(stoppedDelete, true);

    // Cleanup runs once when node is removed.
    node.onRemoved();
    node.onRemoved();
    assert.equal(removedCount, 1);
});

test("prompt editor falls back cleanly when ComfyWidgets is absent or throws", () => {
    const h = harness([library.emptyState()]);
    const editor = h.editorOf(h.nodes[0]);
    assert.match(editor.className, /\bcomfy-multiline-input\b/);
    editor.value = "fallback prompt";
    editor.dispatch("change");
    assert.equal(h.read(h.nodes[0]).draft.text, "fallback prompt");

    let cleanedUp = 0;
    const hThrow = harness([library.emptyState()], {
        withComfyWidgets: true,
        stringWidget(node, inputName) {
            const widget = node.addDOMWidget(inputName, "customtext", { tagName: "DIV" }, {});
            widget.onRemove = () => { cleanedUp += 1; };
            throw new Error("boom");
        },
    });
    const fallbackEditor = hThrow.editorOf(hThrow.nodes[0]);
    assert.match(fallbackEditor.className, /\bcomfy-multiline-input\b/);
    assert.equal(cleanedUp, 1);
});
