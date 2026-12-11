import { app } from "../../scripts/app.js";
import { emptyState, parseState, selectedEntry, isDirty, draftOf, uniqueName,
    saveDraft, addDraft, sortEntries, mergeLibrary, filterEntries, applySharedLibrary, joinLibraries } from "./library.js";

const controllers = new WeakMap();
const newId = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, "0")).join("");
const pendingGraphs = new WeakSet();

function graphEditors(graph) {
    return (graph?._nodes || []).filter((node) => node.comfyClass === "PromptSelector")
        .map((node) => controllers.get(node)).filter((controller) => controller?.read());
}

function scheduleJoin(graph) {
    if (!graph || pendingGraphs.has(graph)) return;
    pendingGraphs.add(graph);
    queueMicrotask(() => {
        pendingGraphs.delete(graph);
        const editors = graphEditors(graph);
        const states = joinLibraries(editors.map((editor) => editor.read()), newId);
        editors.forEach((editor, index) => editor.write(states[index]));
    });
}

function element(tag, className, text) {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text) item.textContent = text;
    return item;
}

function addClass(item, className) {
    if (item.classList?.add) item.classList.add(className);
    else if (!String(item.className || "").split(/\s+/).includes(className)) {
        item.className = `${item.className || ""} ${className}`.trim();
    }
}

// Create the prompt textarea through ComfyWidgets.STRING on a detached proxy host so
// autocomplete extensions (e.g. Autocomplete-Plus, pysssss) attach without altering node.widgets.
function createPromptEditor(node, placeholder) {
    const comfyWidgets = globalThis.comfyAPI?.widgets?.ComfyWidgets;
    if (typeof comfyWidgets?.STRING === "function") {
        let capturedWidget = null;
        try {
            const host = new Proxy(node, {
                get(target, prop, receiver) {
                    if (prop === "addDOMWidget") {
                        return (name, type, item, options = {}) => {
                            capturedWidget = {
                                name, type, element: item, value: "",
                                options: { ...options, serialize: false },
                                draw() {},
                                computeSize: () => [0, 0],
                            };
                            return capturedWidget;
                        };
                    }
                    if (prop === "addWidget") {
                        return (type, name, value, callback, options = {}) => {
                            capturedWidget = {
                                type, name, value, callback,
                                options: { ...options, serialize: false },
                                draw() {},
                                computeSize: () => [0, 0],
                            };
                            return capturedWidget;
                        };
                    }
                    const value = Reflect.get(target, prop, target);
                    return typeof value === "function" ? value.bind(target) : value;
                },
            });
            const result = comfyWidgets.STRING.call(
                comfyWidgets,
                host,
                "prompt",
                ["STRING", { default: "", multiline: true, dynamicPrompts: false, placeholder }],
                app,
            );
            const widget = result?.widget ?? capturedWidget;
            const inputEl = [widget?.element, widget?.inputEl].find(
                (item) => String(item?.tagName || item?.tag || "").toUpperCase() === "TEXTAREA",
            );
            if (inputEl) {
                addClass(inputEl, "comfy-multiline-input");
                inputEl.placeholder = placeholder;
                inputEl.spellcheck = false;
                return { editor: inputEl, widget };
            }
            capturedWidget?.onRemove?.();
        } catch (error) {
            try { capturedWidget?.onRemove?.(); } catch {}
            console.warn("[PromptSelector] Falling back to standard textarea:", error);
        }
    }
    const editor = element("textarea", "comfy-multiline-input");
    editor.placeholder = placeholder;
    editor.spellcheck = false;
    return { editor, widget: null };
}

function resizeHandle(node, target, property, minimum, label) {
    const handle = element("div", "ps-resizer");
    handle.tabIndex = 0;
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", "horizontal");
    handle.setAttribute("aria-label", label);
    handle.title = `${label} · 위아래로 드래그 / 방향키 · 더블클릭: 기본 높이`;
    let drag = null;

    function apply() {
        const height = node.properties?.[property];
        if (Number.isFinite(height) && height >= minimum) {
            target.style.height = `${height}px`;
            target.style.flex = `0 0 ${height}px`;
        } else {
            target.style.removeProperty("height");
            target.style.removeProperty("flex");
        }
    }

    function beginChange() {
        node.graph?.beforeChange?.();
        app.canvas?.emitBeforeChange?.();
    }

    function endChange() {
        node.graph?.afterChange?.();
        app.canvas?.emitAfterChange?.();
        node.setDirtyCanvas?.(true, true);
    }

    function setHeight(height) {
        node.properties ||= {};
        if (height === null) delete node.properties[property];
        else node.properties[property] = Math.max(minimum, Math.round(height));
        apply();
    }

    handle.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 || drag) return;
        event.preventDefault();
        event.stopPropagation();
        const bounds = target.getBoundingClientRect();
        beginChange();
        drag = { id: event.pointerId, y: event.clientY, height: target.offsetHeight,
            scale: bounds.height / target.offsetHeight, previous: node.properties?.[property] };
        handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener("pointermove", (event) => {
        if (!drag || drag.id !== event.pointerId) return;
        event.preventDefault();
        event.stopPropagation();
        setHeight(drag.height + (event.clientY - drag.y) / drag.scale);
    });
    function finish(event) {
        if (!drag || drag.id !== event.pointerId) return;
        event.stopPropagation();
        if (event.type === "pointercancel") setHeight(drag.previous ?? null);
        drag = null;
        if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
        endChange();
    }
    for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) handle.addEventListener(event, finish);
    handle.addEventListener("dblclick", (event) => {
        event.preventDefault();
        event.stopPropagation();
        beginChange();
        setHeight(null);
        endChange();
    });
    handle.addEventListener("keydown", (event) => {
        if (!["ArrowUp", "ArrowDown", "Home"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        beginChange();
        setHeight(event.key === "Home" ? null : target.offsetHeight + (event.key === "ArrowUp" ? -20 : 20));
        endChange();
    });
    return { handle, apply };
}

function installEditor(node) {
    const storage = node.widgets?.find((widget) => widget.name === "library_json");
    if (!storage || controllers.has(node)) return;
    // Keep the backend widget in its original slot for workflow/API serialization.
    storage.type = "hidden";
    storage.hidden = true;
    storage.computeSize = () => [0, -4];
    storage.draw = () => {};
    let state;
    let invalid = false;
    let favoritesOnly = false;
    const root = element("div", "prompt-selector");
    const heading = element("div", "ps-heading");
    const count = element("span", "ps-count");
    heading.append(element("strong", "", "Prompt Library"), count);
    const searchRow = element("div", "ps-row");
    const search = element("input");
    search.type = "search";
    search.placeholder = "이름 · 태그 · 내용 검색";
    search.setAttribute("aria-label", "프롬프트 검색");
    const favorites = element("button", "", "★");
    favorites.title = "즐겨찾기만 보기";
    favorites.setAttribute("aria-label", favorites.title);
    favorites.setAttribute("aria-pressed", "false");
    searchRow.append(search, favorites);
    const sortLabel = element("label", "", "목록 정렬");
    const sortOrder = element("select");
    sortOrder.setAttribute("aria-label", "목록 정렬");
    for (const [value, label] of [["insertion", "등록순"], ["asc", "이름 오름차순 (A → Z · 가 → 하)"],
        ["desc", "이름 내림차순 (Z → A · 하 → 가)"]]) {
        const option = element("option", "", label);
        option.value = value;
        sortOrder.append(option);
    }
    sortLabel.append(sortOrder);
    const list = element("select", "ps-list");
    list.size = 4;
    list.setAttribute("aria-label", "저장된 프롬프트");
    const nameLabel = element("label", "", "이름");
    const nameInput = element("input");
    nameInput.placeholder = "예: 고정 카메라";
    nameLabel.append(nameInput);
    const tagsLabel = element("label", "", "태그");
    const tagsInput = element("input");
    tagsInput.placeholder = "쉼표로 구분: 카메라, 인물, 배경";
    tagsLabel.append(tagsInput);
    const editorLabel = element("label", "ps-editor-label", "프롬프트 · 아래 내용이 그대로 출력됩니다");
    const { editor, widget: editorWidget } = createPromptEditor(node, "프롬프트를 입력하거나 목록에서 선택하세요.");
    editorLabel.append(editor);
    const actions = element("div", "ps-actions");
    const files = element("div", "ps-actions ps-footer");
    const status = element("div", "ps-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    const help = element("div", "ps-help", "같은 워크플로의 Prompt Selector끼리 저장 목록을 공유합니다. 선택과 미저장 편집은 각 노드에 유지됩니다. 보관하려면 워크플로도 저장하세요.");
    const fileInput = element("input");
    fileInput.type = "file";
    fileInput.accept = ".json,application/json";
    fileInput.hidden = true;
    const listResize = resizeHandle(node, list, "prompt_selector_list_height", 80, "목록 높이 조절");
    const editorResize = resizeHandle(node, editorLabel, "prompt_selector_editor_height", 125, "입력창 높이 조절");
    root.append(heading, searchRow, sortLabel, list, listResize.handle, nameLabel, tagsLabel,
        editorLabel, editorResize.handle, actions, files, status, help, fileInput);

    function message(text, error = false) {
        status.textContent = text;
        status.dataset.error = String(error);
    }

    function transaction(next, text) {
        // Validate before modifying the only persisted copy.
        const serialized = JSON.stringify(next);
        const checked = parseState(serialized);
        const libraryChanged = JSON.stringify([state.entries, state.deleted]) !== JSON.stringify([checked.entries, checked.deleted]);
        const deletionChanged = JSON.stringify(state.deleted) !== JSON.stringify(checked.deleted);
        node.graph?.beforeChange?.();
        app.canvas?.emitBeforeChange?.();
        try {
            write(checked);
            if (libraryChanged) {
                for (const peer of graphEditors(node.graph)) {
                    if (peer !== controllers.get(node)) {
                        const previous = peer.read();
                        const deleted = deletionChanged ? checked.deleted : previous.deleted;
                        peer.write(applySharedLibrary(previous, checked.entries, deleted));
                    }
                }
            }
        } finally {
            node.graph?.afterChange?.();
            app.canvas?.emitAfterChange?.();
            node.setDirtyCanvas?.(true, true);
        }
        render();
        if (text) message(text);
    }

    function syncEditorValue() {
        if (invalid || !state) return;
        if (editorWidget && editorWidget.value !== editor.value) editorWidget.value = editor.value;
        if (editor.value !== state.draft.text) {
            transaction({ ...state, draft: { ...state.draft, text: editor.value } });
        }
    }

    function button(parent, label, handler, className = "") {
        const item = element("button", className, label);
        item.type = "button";
        item.addEventListener("click", () => {
            if (invalid) return;
            try { syncEditorValue(); handler(); } catch (error) { message(error.message, true); }
        });
        parent.append(item);
        return item;
    }

    function discardAllowed() {
        return !isDirty(state) || window.confirm("목록에 저장하지 않은 편집 내용이 있습니다. 이 내용을 버리고 계속할까요?");
    }

    const save = button(actions, "저장", () => {
        transaction(addDraft(state, newId()), "새 항목으로 저장했습니다. 같은 이름에는 번호를 붙입니다.");
    }, "ps-primary");
    save.title = "현재 편집 내용을 새 항목으로 추가 (Ctrl/Cmd+S)";
    const update = button(actions, "수정", () => {
        if (!selectedEntry(state)) return;
        transaction(saveDraft(state, newId()), "선택한 프롬프트를 수정했습니다. 공유 목록에도 반영됩니다.");
    });
    update.title = "선택한 기존 항목을 현재 편집 내용으로 갱신";
    button(actions, "새 프롬프트", () => {
        if (!discardAllowed()) return;
        transaction({ ...state, selected_id: null, draft: emptyState().draft });
        nameInput.focus();
    });
    button(actions, "복제", () => {
        const copy = { ...state, selected_id: null,
            draft: { ...state.draft, name: uniqueName(state.entries, `${state.draft.name.trim() || "Untitled"} 복사`) } };
        transaction(saveDraft(copy, newId()), "복사본을 저장했습니다.");
    });
    const favorite = button(actions, "☆ 즐겨찾기", () => {
        const selected = selectedEntry(state);
        transaction({ ...state, entries: state.entries.map((entry) => entry.id === selected.id
            ? { ...entry, favorite: !entry.favorite } : entry) });
    });
    const remove = button(actions, "삭제", () => {
        const selected = selectedEntry(state);
        if (!window.confirm(`“${selected.name}”을 목록에서 삭제할까요?${isDirty(state) ? " 저장하지 않은 편집 내용도 버립니다." : ""}\n최근 삭제 항목은 복구할 수 있습니다.`)) return;
        transaction({ ...state, entries: state.entries.filter((entry) => entry.id !== selected.id),
            deleted: selected, selected_id: null, draft: emptyState().draft }, "삭제했습니다. ‘삭제 복구’로 마지막 항목을 되돌릴 수 있습니다.");
    }, "ps-danger");
    const removeAll = button(actions, "전체 삭제", () => {
        if (!state.entries.length) return;
        if (!window.confirm(`저장된 프롬프트 ${state.entries.length}개를 모두 삭제할까요?
검색·즐겨찾기 필터와 관계없이 같은 워크플로의 공유 목록 전체가 삭제됩니다.
현재 노드의 미저장 편집 내용도 비워집니다. ‘삭제 복구’로는 되돌릴 수 없으니 필요하면 먼저 JSON으로 내보내세요.`)) return;
        transaction(emptyState(), "저장된 프롬프트를 모두 삭제했습니다. 보관하려면 워크플로도 저장하세요.");
    }, "ps-danger");
    removeAll.title = "검색·즐겨찾기 필터와 관계없이 공유 목록의 모든 프롬프트 삭제";
    const restore = button(files, "삭제 복구", () => {
        const restored = { ...state.deleted, name: uniqueName(state.entries, state.deleted.name) };
        transaction({ ...state, entries: [...state.entries, restored], deleted: null }, "삭제한 항목을 목록에 복구했습니다.");
    });
    button(files, "JSON 내보내기", () => {
        const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const anchor = element("a");
        anchor.href = url;
        anchor.download = "prompt-selector-library.json";
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        message("목록과 현재 편집 내용을 JSON으로 내보냈습니다.");
    });
    button(files, "JSON 가져오기", () => fileInput.click());
    button(files, "텍스트 복사", () => {
        navigator.clipboard.writeText(state.draft.text).then(() => message("프롬프트를 복사했습니다."))
            .catch(() => message("복사가 차단되었습니다. 편집창에서 직접 선택해 복사하세요.", true));
    });

    function renderList() {
        const order = node.properties?.prompt_selector_sort;
        sortOrder.value = order === "asc" || order === "desc" ? order : "insertion";
        const entries = sortEntries(filterEntries(state, search.value, favoritesOnly), sortOrder.value);
        list.replaceChildren();
        for (const entry of entries) {
            const option = element("option", "", `${entry.favorite ? "★ " : ""}${entry.name}`);
            option.value = entry.id;
            option.title = entry.tags;
            list.append(option);
        }
        list.value = state.selected_id || "";
        count.textContent = `${entries.length} / ${state.entries.length}`;
    }

    function render() {
        renderList();
        // Do not reset selection/caret while typing (including Korean IME).
        if (nameInput.value !== state.draft.name) nameInput.value = state.draft.name;
        if (tagsInput.value !== state.draft.tags) tagsInput.value = state.draft.tags;
        if (editor.value !== state.draft.text) editor.value = state.draft.text;
        if (editorWidget && editorWidget.value !== editor.value) editorWidget.value = editor.value;
        const selected = selectedEntry(state);
        favorite.disabled = !selected;
        favorite.textContent = selected?.favorite ? "★ 즐겨찾기" : "☆ 즐겨찾기";
        favorite.setAttribute("aria-pressed", String(Boolean(selected?.favorite)));
        remove.disabled = !selected;
        removeAll.disabled = state.entries.length === 0;
        restore.disabled = !state.deleted;
        update.disabled = !selected;
        update.textContent = selected && isDirty(state) ? "수정 *" : "수정";
        message(isDirty(state) ? "편집 중 · 저장: 새 항목 추가 / 수정: 선택한 항목 갱신"
            : selected ? `선택됨: ${selected.name}` : "새 프롬프트를 작성하거나 저장된 항목을 선택하세요.");
    }

    function reload() {
        listResize.apply();
        editorResize.apply();
        try {
            state = parseState(storage.value);
            invalid = false;
            root.querySelectorAll("input, textarea, select, button").forEach((item) => { item.disabled = false; });
            render();
        } catch (error) {
            invalid = true;
            // Never silently replace a corrupt or newer library with an empty one.
            root.querySelectorAll("input, textarea, select, button").forEach((item) => { item.disabled = true; });
            message(`${error.message} 원본 워크플로의 데이터는 유지됩니다.`, true);
        }
    }

    function write(next) {
        const serialized = JSON.stringify(next);
        state = parseState(serialized);
        if (storage.value !== serialized) {
            storage.value = serialized;
            storage.callback?.(serialized);
            node.setDirtyCanvas?.(true, true);
        }
        render();
    }

    search.addEventListener("input", renderList);
    sortOrder.addEventListener("change", () => {
        node.graph?.beforeChange?.();
        app.canvas?.emitBeforeChange?.();
        try {
            node.properties ||= {};
            node.properties.prompt_selector_sort = sortOrder.value;
        } finally {
            node.graph?.afterChange?.();
            app.canvas?.emitAfterChange?.();
            node.setDirtyCanvas?.(true, true);
        }
        renderList();
    });
    favorites.addEventListener("click", () => {
        favoritesOnly = !favoritesOnly;
        favorites.setAttribute("aria-pressed", String(favoritesOnly));
        renderList();
    });
    list.addEventListener("change", () => {
        const next = state.entries.find((entry) => entry.id === list.value);
        if (!next || next.id === state.selected_id) return;
        if (!discardAllowed()) { renderList(); return; }
        transaction({ ...state, selected_id: next.id, draft: draftOf(next) });
    });
    for (const [input, field] of [[nameInput, "name"], [tagsInput, "tags"]]) {
        input.addEventListener("input", () => transaction({ ...state, draft: { ...state.draft, [field]: input.value } }));
    }
    for (const eventName of ["input", "change", "blur", "keyup"]) {
        editor.addEventListener(eventName, syncEditorValue);
    }
    fileInput.addEventListener("change", async () => {
        const file = fileInput.files?.[0];
        fileInput.value = "";
        if (!file) return;
        try {
            if (file.size > 5 * 1024 * 1024) throw new Error("가져오기 파일은 5 MB 이하로 나누어 주세요.");
            const incoming = parseState(await file.text());
            if (!node.graph || invalid) return;
            // Imported drafts are preserved as a new entry, never overwrite the current editor.
            if (isDirty(incoming)) {
                incoming.draft.name = uniqueName(incoming.entries, incoming.draft.name || "가져온 편집 내용");
                incoming.entries.push({ ...incoming.draft, id: newId(), favorite: false });
            }
            transaction(mergeLibrary(state, incoming, newId), `${incoming.entries.length}개를 추가했습니다. 기존 항목은 유지됩니다.`);
        } catch (error) { message(`가져오기 실패: ${error.message}`, true); }
    });
    root.addEventListener("keydown", (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
            event.preventDefault();
            event.stopPropagation();
            save.click();
            return;
        }
        // Allow Alt-based extension shortcuts (e.g. Alt+Shift+F prompt formatting) to reach ComfyUI.
        if (event.target === editor && event.altKey && !event.ctrlKey && !event.metaKey) {
            return;
        }
        // Keep text editing shortcuts away from canvas delete/copy/paste handlers.
        event.stopPropagation();
    });
    root.addEventListener("wheel", (event) => event.stopPropagation(), { passive: true });
    // Frontend 1.52.7 reuses stale Vue DOM on undo unless this UI-only render key changes.
    const widget = node.addDOMWidget("prompt_selector_editor", `PROMPT_SELECTOR_EDITOR_${newId()}`, root, {
        // Let ComfyUI hide the DOM editor at low zoom and draw its placeholder.
        serialize: false, hideOnZoom: true, getMinHeight: () => 650,
        afterResize: () => {
            // Refresh the DOM allocation even when the canvas has cached the old layout.
            if (node.graph) node.arrange?.();
        },
    });
    widget.serialize = false;
    widget.options.serialize = false;
    const previousConfigure = node.onConfigure;
    node.onConfigure = function (...args) {
        const result = previousConfigure?.apply(this, args);
        reload();
        return result;
    };
    const previousAdded = node.onAdded;
    node.onAdded = function (...args) {
        const result = previousAdded?.apply(this, args);
        scheduleJoin(this.graph);
        return result;
    };
    let editorWidgetRemoved = false;
    const previousRemoved = node.onRemoved;
    node.onRemoved = function (...args) {
        if (!editorWidgetRemoved) {
            editorWidgetRemoved = true;
            try { editorWidget?.onRemove?.(); } catch (error) {
                console.warn("[PromptSelector] Error removing prompt editor widget:", error);
            }
        }
        return previousRemoved?.apply(this, args);
    };
    node.setSize([Math.max(node.size[0], 450), Math.max(node.size[1], 745)]);
    controllers.set(node, { reload, read: () => invalid ? null : state, write });
    reload();
    scheduleJoin(node.graph);
}

app.registerExtension({
    name: "PromptSelector.Library",
    setup() {
        const link = element("link");
        link.rel = "stylesheet";
        link.href = new URL("./prompt_selector.css", import.meta.url).href;
        document.head.append(link);
    },
    nodeCreated(node) {
        if (node.comfyClass === "PromptSelector") installEditor(node);
    },
    loadedGraphNode(node) {
        controllers.get(node)?.reload();
        if (node.comfyClass === "PromptSelector") scheduleJoin(node.graph);
    },
});
