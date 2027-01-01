import { esc, h, icon } from "./icons";

export type MenuEntry =
  | { label: string; icon?: string; run: () => void; danger?: boolean; hint?: string }
  | { sep: true }
  | { header: string };

let current: HTMLElement | null = null;

export function closeMenu() {
  current?.remove();
  current = null;
}

export function showMenu(x: number, y: number, entries: MenuEntry[]) {
  closeMenu();
  const el = h(`<div class="menu" role="menu"></div>`);
  const items: HTMLButtonElement[] = [];
  for (const e of entries) {
    if ("sep" in e) el.appendChild(h(`<div class="menu-sep"></div>`));
    else if ("header" in e) el.appendChild(h(`<div class="menu-label">${esc(e.header)}</div>`));
    else {
      const b = h<HTMLButtonElement>(
        `<button class="menu-item ${e.danger ? "danger" : ""}"><span class="mi-ic">${e.icon ? icon(e.icon, 15) : ""}</span><span>${esc(e.label)}</span>${
          e.hint ? `<span class="mk">${esc(e.hint)}</span>` : ""
        }</button>`
      );
      b.onclick = () => {
        closeMenu();
        e.run();
      };
      items.push(b);
      el.appendChild(b);
    }
  }
  document.body.appendChild(el);
  current = el;
  const r = el.getBoundingClientRect();
  el.style.left = `${Math.min(x, window.innerWidth - r.width - 8)}px`;
  el.style.top = `${Math.min(y, window.innerHeight - r.height - 8)}px`;
  let sel = -1;
  const onKey = (ev: KeyboardEvent) => {
    if (!current) return document.removeEventListener("keydown", onKey, true);
    if (ev.key === "Escape") closeMenu();
    else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      sel = (sel + (ev.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items.forEach((b, i) => b.classList.toggle("sel", i === sel));
    } else if (ev.key === "Enter" && sel >= 0) items[sel].click();
    else return;
    ev.preventDefault();
    ev.stopPropagation();
  };
  document.addEventListener("keydown", onKey, true);
  setTimeout(() => {
    const off = (ev: MouseEvent) => {
      if (current && !current.contains(ev.target as Node)) {
        closeMenu();
      }
      if (!current) {
        document.removeEventListener("mousedown", off, true);
        document.removeEventListener("keydown", onKey, true);
      }
    };
    document.addEventListener("mousedown", off, true);
    window.addEventListener("blur", closeMenu, { once: true });
  });
}
