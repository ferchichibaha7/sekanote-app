import { esc, h, icon } from "./icons";

let host: HTMLElement | null = null;

export interface ToastOpts {
  kind?: "info" | "success" | "error" | "warn";
  detail?: string;
  action?: { label: string; run: () => void };
  ms?: number;
}

export function toast(msg: string, opts: ToastOpts = {}) {
  if (!host) {
    host = h(`<div class="toasts"></div>`);
    document.body.appendChild(host);
  }
  const kind = opts.kind ?? "info";
  const ic = { info: "sparkles", success: "check", error: "alert", warn: "alert" }[kind];
  const el = h(`<div class="toast ${kind}">
    <span class="tico">${icon(ic, 16)}</span>
    <div class="tmsg">${esc(msg)}${opts.detail ? `<small>${esc(opts.detail)}</small>` : ""}</div>
  </div>`);
  if (opts.action) {
    const b = h(`<button class="tact">${esc(opts.action.label)}</button>`);
    b.onclick = () => {
      opts.action!.run();
      close();
    };
    el.appendChild(b);
  }
  const close = () => {
    el.classList.add("out");
    setTimeout(() => el.remove(), 220);
  };
  el.addEventListener("click", (e) => {
    if (!(e.target as HTMLElement).closest(".tact")) close();
  });
  host.appendChild(el);
  while (host.children.length > 4) host.firstElementChild?.remove();
  setTimeout(close, opts.ms ?? (kind === "error" ? 6000 : 3200));
}
