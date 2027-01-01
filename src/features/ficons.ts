// Extra Phosphor icons used by src/features/* (bundled directly, independent of ui/icons.ts NAMES).
import star from "@phosphor-icons/core/regular/star.svg?raw";
import starFill from "@phosphor-icons/core/fill/star-fill.svg?raw";
import listChecks from "@phosphor-icons/core/regular/list-checks.svg?raw";
import lightning from "@phosphor-icons/core/regular/lightning.svg?raw";
import history from "@phosphor-icons/core/regular/clock-counter-clockwise.svg?raw";
import template from "@phosphor-icons/core/regular/file-dashed.svg?raw";
import focus from "@phosphor-icons/core/regular/corners-out.svg?raw";
import unfocus from "@phosphor-icons/core/regular/arrows-in.svg?raw";
import tray from "@phosphor-icons/core/regular/tray.svg?raw";
import calCheck from "@phosphor-icons/core/regular/calendar-check.svg?raw";
import calPlus from "@phosphor-icons/core/regular/calendar-plus.svg?raw";
import caretLeft from "@phosphor-icons/core/regular/caret-left.svg?raw";
import caretRight from "@phosphor-icons/core/regular/caret-right.svg?raw";
import circle from "@phosphor-icons/core/regular/circle.svg?raw";
import checkCircle from "@phosphor-icons/core/fill/check-circle-fill.svg?raw";
import send from "@phosphor-icons/core/regular/paper-plane-right.svg?raw";
import swap from "@phosphor-icons/core/regular/swap.svg?raw";
import { icon } from "../ui/icons";

const SVG: Record<string, string> = {
  star,
  starFill,
  listChecks,
  lightning,
  history,
  template,
  focus,
  unfocus,
  tray,
  calCheck,
  calPlus,
  caretLeft,
  caretRight,
  circle,
  checkCircle,
  send,
  swap,
};

/** Like icon(), with the extra feature icons; falls back to the shell icon set. */
export function ficon(name: string, size = 16): string {
  const svg = SVG[name];
  if (!svg) return icon(name, size);
  return svg.replace("<svg ", `<svg width="${size}" height="${size}" class="ic" aria-hidden="true" `);
}
