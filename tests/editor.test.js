import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import * as library from "../web/library.js";

// Exercise the actual extension handlers without touching a user's ComfyUI graph.
function harness(states) {
    class Element {
        constructor(tag) {
            this.tag = tag; this.children = []; this.listeners = {}; this.value = "";
            this.dataset = {}; this.style = { removeProperty() {} };
        }
        append(...items) { this.children.push(...items); }
        replaceChildren(...items) { this.children = items; }
        setAttribute(key, value) { this[key] = value; }
        addEventListener(name, callback) { this.listeners[name] = callback; }
        querySelectorAll() { return this.children.flatMap(child => [child, ...child.querySelectorAll()]); }
        click() { if (!this.disabled) this.listeners.click?.({}); }
    }
    let extension;
    let accepted = false;
    const confirmations = [];
    const app = { registerExtension(value) { extension = value; }, canvas: {} };
    const source = readFileSync(new URL("../web/prompt_selector.js", import.meta.url), "utf8")
        .replace(/^import[\s\S]*?from "\.\/library\.js";\s*/, "")
        .replaceAll("import.meta.url", JSON.stringify(import.meta.url));
    vm.runInNewContext(source, { ...library, app, console, URL,
        crypto: { getRandomValues(values) { return values.fill(1); } },
        document: { createElement: tag => new Element(tag) },
        window: { confirm(text) { confirmations.push(text); return accepted; } },
        queueMicrotask() {},
    });
    const graph = { _nodes: [], beforeChange() {}, afterChange() {} };
    const nodes = states.map(state => {
        const node = { comfyClass: "PromptSelector", graph, properties: {}, size: [450, 745],
            widgets: [{ name: "library_json", value: JSON.stringify(state) }],
            setSize() {}, setDirtyCanvas() {},
            addDOMWidget(name, type, root, options) { this.root = root; return { options }; },
        };
        graph._nodes.push(node);
        extension.nodeCreated(node);
        return node;
    });
    const button = (node, label) => node.root.querySelectorAll().find(item => item.tag === "button" && item.textContent === label);
    return { nodes, button, confirmations, accept(value) { accepted = value; },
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
    search.listeners.input();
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
