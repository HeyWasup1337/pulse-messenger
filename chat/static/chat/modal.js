// Dialogs built on <dialog> (native focus trap, Esc to close) and a reusable people picker.
import { tr } from "./i18n.js";
import { h, svg, ICON, api, avatar } from "./util.js";

export function openModal({ title, body, actions = [], onClose, wide = false }) {
  const dlg = h("dialog", { class: `modal${wide ? " wide" : ""}`, "aria-label": title });
  const close = () => {
    if (!dlg.open || dlg.classList.contains("closing")) return;
    dlg.classList.add("closing");
    // No more clicks or Enter presses while the closing animation runs.
    for (const b of dlg.querySelectorAll("button, input, select, textarea")) b.disabled = true;
    setTimeout(() => { dlg.close(); dlg.remove(); onClose?.(); }, 150);
  };
  const footer = actions.length
    ? h("footer", { class: "modal-actions" }, actions.map((a) => {
      const b = h("button", { class: `btn ${a.kind || "btn-ghost"}`, type: "button" }, a.label);
      b.addEventListener("click", async () => {
        if (b.disabled) return;
        b.disabled = true;
        try { if ((await a.onClick?.(close)) !== false && a.closes !== false) close(); }
        finally { b.disabled = false; }
      });
      a.ref?.(b);
      return b;
    }))
    : null;
  dlg.append(
    h("header", { class: "modal-head" },
      h("h2", {}, title),
      h("button", { class: "icon-btn", type: "button", "aria-label": tr("Close"), onclick: close }, svg(ICON.close))),
    h("div", { class: "modal-body" }, body),
    footer || "");
  dlg.addEventListener("cancel", (e) => { e.preventDefault(); close(); });
  dlg.addEventListener("click", (e) => { if (e.target === dlg) close(); }); // backdrop
  document.body.append(dlg);
  dlg.showModal();
  return { close, el: dlg };
}

export function confirmModal({ title, text, confirm = tr("Yes"), danger = false }) {
  return new Promise((resolve) => {
    let answered = false;
    openModal({
      title,
      body: h("p", { class: "muted" }, text),
      actions: [
        { label: tr("Cancel"), onClick: () => { answered = true; resolve(false); } },
        { label: confirm, kind: danger ? "btn-danger" : "btn-primary", onClick: () => { answered = true; resolve(true); } },
      ],
      onClose: () => { if (!answered) resolve(false); },
    });
  });
}

// Search + multi-select of users. `exclude` = ids that can't be picked (already members).
export function peoplePicker({ exclude = new Set(), onChange }) {
  const selected = new Map();
  const chips = h("div", { class: "chips" });
  const input = h("input", { type: "search", placeholder: tr("Search by name or username"), autocomplete: "off", spellcheck: "false" });
  const results = h("ul", { class: "list picker-results" });
  let seq = 0, timer = null;

  function renderChips() {
    chips.replaceChildren(...[...selected.values()].map((u) =>
      h("button", { class: "chip", type: "button", onclick: () => toggle(u) }, avatar(u, { size: "xs" }), u.name, svg(ICON.close))));
    chips.hidden = !selected.size;
    for (const li of results.children) li.classList?.toggle("picked", selected.has(Number(li.dataset.user)));
    onChange?.([...selected.keys()]);
  }
  function toggle(u) {
    if (selected.has(u.id)) selected.delete(u.id); else selected.set(u.id, u);
    renderChips();
  }
  async function search() {
    const q = input.value.trim();
    const my = ++seq;
    if (!q) { results.replaceChildren(h("li", { class: "picker-hint muted" }, tr("Start typing a name"))); return; }
    try {
      const { users } = await api(`/api/users?q=${encodeURIComponent(q)}`);
      if (my !== seq) return;
      const rows = users.filter((u) => !exclude.has(u.id)).map((u) =>
        h("li", { class: `item pick${selected.has(u.id) ? " picked" : ""}`, dataset: { user: u.id }, onclick: () => toggle(u) },
          avatar(u, { online: u.online }),
          h("div", { class: "item-main" }, h("div", { class: "item-name" }, u.name), h("div", { class: "item-preview" }, "@" + u.username)),
          h("span", { class: "check" }, svg(ICON.check))));
      results.replaceChildren(...(rows.length ? rows : [h("li", { class: "picker-hint muted" }, tr("No one found"))]));
    } catch { /* ignore */ }
  }
  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(search, 180); });
  renderChips();
  search();
  return { node: h("div", { class: "picker" }, chips, h("div", { class: "search in-modal" }, svg(ICON.search), input), results), input };
}
