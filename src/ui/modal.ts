import { esc, h, icon } from "./icons";

export interface ModalHandle {
  el: HTMLElement;
  body: HTMLElement;
  foot: HTMLElement;
  close(): void;
}

let openCount = 0;
export function isModalOpen() {
  return openCount > 0;
}

/** Generic modal. Escape / click outside closes. */
export function modal(title: string, opts: { wide?: boolean; onClose?: () => void; center?: boolean } = {}): ModalHandle {
  const overlay = h(`<div class="overlay ${opts.center ? "center" : ""}"></div>`);
  const el = h(`<div class="modal ${opts.wide ? "wide" : ""}" role="dialog">
    <div class="modal-head"><h2>${esc(title)}</h2><button class="icon-btn" data-x>${icon("x")}</button></div>
    <div class="modal-body"></div>
    <div class="modal-foot"></div>
  </div>`);
  overlay.appendChild(el);
  document.body.appendChild(overlay);
  openCount++;
  const prevFocus = document.activeElement as HTMLElement | null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    openCount--;
    overlay.remove();
    document.removeEventListener("keydown", onKey, true);
    opts.onClose?.();
    prevFocus?.focus?.();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  document.addEventListener("keydown", onKey, true);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) close();
  });
  el.querySelector<HTMLElement>("[data-x]")!.onclick = close;
  return {
    el,
    body: el.querySelector(".modal-body")!,
    foot: el.querySelector(".modal-foot")!,
    close,
  };
}

export function confirmModal(
  title: string,
  message: string,
  opts: { ok?: string; danger?: boolean } = {}
): Promise<boolean> {
  return new Promise((resolve) => {
    let result = false;
    const m = modal(title, { center: true, onClose: () => resolve(result) });
    m.body.innerHTML = `<p>${message}</p>`;
    const cancel = h<HTMLButtonElement>(`<button class="btn ghost">Cancel</button>`);
    const ok = h<HTMLButtonElement>(`<button class="btn ${opts.danger ? "danger" : "primary"}">${esc(opts.ok ?? "OK")}</button>`);
    cancel.onclick = () => m.close();
    ok.onclick = () => {
      result = true;
      m.close();
    };
    m.foot.append(cancel, ok);
    setTimeout(() => ok.focus(), 20);
    m.el.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        ok.click();
      }
    });
  });
}

export function promptModal(
  title: string,
  opts: { label?: string; value?: string; placeholder?: string; ok?: string; selectStem?: boolean } = {}
): Promise<string | null> {
  return new Promise((resolve) => {
    let result: string | null = null;
    const m = modal(title, { center: true, onClose: () => resolve(result) });
    m.body.innerHTML = `${opts.label ? `<p>${esc(opts.label)}</p>` : ""}<input class="input" spellcheck="false" />`;
    const input = m.body.querySelector("input")!;
    input.value = opts.value ?? "";
    input.placeholder = opts.placeholder ?? "";
    const cancel = h<HTMLButtonElement>(`<button class="btn ghost">Cancel</button>`);
    const ok = h<HTMLButtonElement>(`<button class="btn primary">${esc(opts.ok ?? "OK")}</button>`);
    const submit = () => {
      const v = input.value.trim();
      if (!v) return;
      result = v;
      m.close();
    };
    cancel.onclick = () => m.close();
    ok.onclick = submit;
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      }
    });
    m.foot.append(cancel, ok);
    setTimeout(() => {
      input.focus();
      if (opts.selectStem) {
        const dot = input.value.lastIndexOf(".");
        input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
      } else input.select();
    }, 20);
  });
}
