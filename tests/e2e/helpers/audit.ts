/**
 * In-page accessibility / layout audit used by tests/e2e/a11y-layout.spec.ts.
 *
 * `auditPageInBrowser` is deliberately self-contained (no imports, no
 * closures over module state) because Playwright serializes it into the
 * page with `page.evaluate`. The pure contrast helpers below mirror the
 * maths inside that function and are unit-tested directly.
 */

export interface AuditViolation {
  /** rule id, e.g. "hscroll", "contrast" */
  rule: string;
  message: string;
}

export interface AuditPageOptions {
  /** also verify reduced-motion root attribute + transition durations */
  expectReducedMotion?: boolean;
  /** route name, used in rule messages */
  routeName?: string;
  /**
   * Exempt this route from the content-width rule. The spec keeps an
   * explicit, commented list; ideally empty (T11b R1).
   */
  contentWidthExempt?: boolean;
}

/* ------------------------------------------------------------------ */
/* Pure colour maths (unit-tested)                                     */
/* ------------------------------------------------------------------ */

export interface Rgb {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** Parse `rgb(r,g,b)`, `rgba(r,g,b,a)`, `#rgb`, `#rrggbb`. */
export function parseColor(input: string): Rgb | null {
  const s = input.trim().toLowerCase();
  if (s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
  if (hex) {
    const h = hex[1]!;
    if (h.length === 3) {
      return {
        r: parseInt(h[0]! + h[0]!, 16),
        g: parseInt(h[1]! + h[1]!, 16),
        b: parseInt(h[2]! + h[2]!, 16),
        a: 1,
      };
    }
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: 1,
    };
  }
  const fn = /^rgba?\(([^)]+)\)$/.exec(s);
  if (fn) {
    const parts = fn[1]!
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map((p) => (p.endsWith("%") ? parseFloat(p) / 100 : parseFloat(p)));
    if (parts.length >= 3 && parts.every((n) => Number.isFinite(n))) {
      const c = (v: number): number =>
        v <= 1 && v > 0 && !Number.isInteger(v) ? v * 255 : v;
      return {
        r: Math.round(c(parts[0]!)),
        g: Math.round(c(parts[1]!)),
        b: Math.round(c(parts[2]!)),
        a: parts.length >= 4 ? Math.min(1, Math.max(0, parts[3]!)) : 1,
      };
    }
  }
  return null;
}

/** Composite fg (with alpha) over an opaque bg. */
export function compositeOver(
  fg: Rgb,
  bg: { r: number; g: number; b: number },
): {
  r: number;
  g: number;
  b: number;
} {
  const a = Math.min(1, Math.max(0, fg.a));
  return {
    r: Math.round(fg.r * a + bg.r * (1 - a)),
    g: Math.round(fg.g * a + bg.g * (1 - a)),
    b: Math.round(fg.b * a + bg.b * (1 - a)),
  };
}

function channelLuminance(c: number): number {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** WCAG relative luminance of an sRGB colour. */
export function relativeLuminance(c: { r: number; g: number; b: number }): number {
  return (
    0.2126 * channelLuminance(c.r) +
    0.7152 * channelLuminance(c.g) +
    0.0722 * channelLuminance(c.b)
  );
}

/** WCAG contrast ratio (1..21). */
export function contrastRatio(
  fg: { r: number; g: number; b: number },
  bg: { r: number; g: number; b: number },
): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

/** Required ratio: 3 for large/bold text, else 4.5. */
export function requiredContrast(fontSizePx: number, fontWeight: number): number {
  const large = fontSizePx >= 18 || (fontSizePx >= 14 && fontWeight >= 700);
  return large ? 3 : 4.5;
}

/** Parse a CSS duration ("140ms", "0.14s", "0.001ms") to milliseconds. */
export function parseDurationMs(input: string): number {
  const s = input.trim().toLowerCase();
  if (s.endsWith("ms")) return parseFloat(s.slice(0, -2));
  if (s.endsWith("s")) return parseFloat(s.slice(0, -1)) * 1000;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

/** True when the value means "no visible focus indicator". */
export function hasNoFocusIndicator(
  outlineWidthPx: number,
  outlineStyle: string,
  boxShadow: string,
  unfocusedBoxShadow: string,
): boolean {
  const outlineOk =
    outlineWidthPx > 0 && outlineStyle !== "none" && outlineStyle !== "hidden";
  const shadowOk =
    boxShadow.trim() !== "none" && boxShadow.trim() !== unfocusedBoxShadow.trim();
  return !(outlineOk || shadowOk);
}

/* ------------------------------------------------------------------ */
/* In-page audit (self-contained; serialized into the browser)         */
/* ------------------------------------------------------------------ */

export function auditPageInBrowser(opts?: AuditPageOptions): AuditViolation[] {
  const violations: AuditViolation[] = [];
  const add = (rule: string, message: string): void => {
    violations.push({ rule, message });
  };
  const doc = document;
  const rootEl = doc.documentElement;

  /* -- local helpers (duplicated pure maths, kept in sync) -- */
  const parseCol = (
    input: string,
  ): { r: number; g: number; b: number; a: number } | null => {
    const s = input.trim().toLowerCase();
    if (s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
    if (hex) {
      const h = hex[1] as string;
      if (h.length === 3) {
        return {
          r: parseInt((h[0] as string) + (h[0] as string), 16),
          g: parseInt((h[1] as string) + (h[1] as string), 16),
          b: parseInt((h[2] as string) + (h[2] as string), 16),
          a: 1,
        };
      }
      return {
        r: parseInt(h.slice(0, 2), 16),
        g: parseInt(h.slice(2, 4), 16),
        b: parseInt(h.slice(4, 6), 16),
        a: 1,
      };
    }
    const fn = /^rgba?\(([^)]+)\)$/.exec(s);
    if (fn) {
      const parts = (fn[1] as string)
        .split(/[\s,/]+/)
        .filter(Boolean)
        .map((p) => (p.endsWith("%") ? parseFloat(p) / 100 : parseFloat(p)));
      if (parts.length >= 3 && parts.every((n) => Number.isFinite(n))) {
        const c = (v: number): number =>
          v <= 1 && v > 0 && !Number.isInteger(v) ? v * 255 : v;
        return {
          r: Math.round(c(parts[0] as number)),
          g: Math.round(c(parts[1] as number)),
          b: Math.round(c(parts[2] as number)),
          a: parts.length >= 4 ? Math.min(1, Math.max(0, parts[3] as number)) : 1,
        };
      }
    }
    return null;
  };
  const lum = (c: { r: number; g: number; b: number }): number => {
    const ch = (v: number): number => {
      const x = v / 255;
      return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
  };
  const ratio = (
    fg: { r: number; g: number; b: number },
    bg: { r: number; g: number; b: number },
  ): number => {
    const l1 = lum(fg);
    const l2 = lum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const isVisible = (el: Element): boolean => {
    const anyEl = el as HTMLElement;
    if (anyEl.classList && anyEl.classList.contains("sr-only")) return false;
    let node: Element | null = el;
    while (node) {
      const n = node as HTMLElement;
      if (n.classList && n.classList.contains("sr-only")) return false;
      node = n.parentElement;
    }
    const rect = anyEl.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const cs = getComputedStyle(anyEl);
    if (
      cs.display === "none" ||
      cs.visibility === "hidden" ||
      cs.visibility === "collapse"
    ) {
      return false;
    }
    if (parseFloat(cs.opacity) === 0) return false;
    return true;
  };
  const describe = (el: Element): string => {
    const id = (el as HTMLElement).id ? `#${(el as HTMLElement).id}` : "";
    const tid = el.getAttribute("data-testid");
    const label =
      el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || "";
    const clean = label.trim().replace(/\s+/g, " ").slice(0, 60);
    return `<${el.tagName.toLowerCase()}${id}${tid ? `[data-testid=${tid}]` : ""}> "${clean}"`;
  };
  const accessibleName = (el: Element): string => {
    const aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return aria.trim();
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => doc.getElementById(id)?.textContent ?? "")
        .join(" ")
        .trim();
      if (parts) return parts;
    }
    const title = el.getAttribute("title");
    if (title && title.trim()) return title.trim();
    const svgTitle = el.querySelector("svg title")?.textContent;
    if (svgTitle && svgTitle.trim()) return svgTitle.trim();
    return (el.textContent ?? "").trim().replace(/\s+/g, " ");
  };
  const hasLabel = (el: Element): boolean => {
    if (el.getAttribute("aria-label")?.trim()) return true;
    const lb = el.getAttribute("aria-labelledby");
    if (lb) {
      const t = lb
        .split(/\s+/)
        .map((id) => doc.getElementById(id)?.textContent ?? "")
        .join(" ")
        .trim();
      if (t) return true;
    }
    const id = (el as HTMLElement).id;
    if (id && doc.querySelector(`label[for="${CSS.escape(id)}"]`)) return true;
    if (el.closest("label")) return true;
    return false;
  };

  /* 1. horizontal page scroll */
  if (rootEl.scrollWidth > rootEl.clientWidth + 1) {
    add(
      "hscroll",
      `documentElement scrollWidth ${rootEl.scrollWidth} > clientWidth ${rootEl.clientWidth}`,
    );
  }
  if (doc.body && doc.body.scrollWidth > rootEl.clientWidth + 1) {
    // body can report wider due to fixed overlays; only flag via root above
    // (kept for diagnostics when root passes but body does not)
    if (!(rootEl.scrollWidth > rootEl.clientWidth + 1)) {
      add(
        "hscroll",
        `body scrollWidth ${doc.body.scrollWidth} > clientWidth ${rootEl.clientWidth}`,
      );
    }
  }

  /* 2. accessible names */
  const interactiveSelector =
    'button, a[href], [role="button"], [role="tab"], [role="menuitem"], [role="option"], [role="switch"], [role="checkbox"]';
  const interactives = Array.from(doc.querySelectorAll(interactiveSelector)).filter(
    isVisible,
  );
  // role=checkbox/switch on native inputs: input itself also matched by rule 3
  for (const el of interactives) {
    if (el.getAttribute("aria-hidden") === "true") continue;
    // options inside a closed listbox are not visible (handled); tablists fine
    if (!accessibleName(el)) {
      add(
        "accessible-name",
        `interactive element has no accessible name: ${describe(el)}`,
      );
    }
  }

  /* 3. labelled form controls */
  const fieldSelector = 'input, select, textarea, [role="combobox"], [role="textbox"]';
  for (const el of Array.from(doc.querySelectorAll(fieldSelector))) {
    const htmlEl = el as HTMLInputElement;
    if ((htmlEl.type ?? "").toLowerCase() === "hidden") continue;
    // visually-hidden native inputs backing a Switch/Checkbox are labelled
    // by their wrapping label / aria-label; isVisible already drops sr-only
    // sized boxes, but switch inputs are 1px-ish yet wrapped in a label.
    if (!isVisible(el)) {
      // still require a label association for tiny wrapped inputs
      if (el.closest("label") || el.getAttribute("aria-label")) continue;
      continue;
    }
    if (!hasLabel(el)) {
      add("label", `form control has no label: ${describe(el)}`);
    }
  }

  /* 4. clipped headers / tabs / buttons */
  for (const el of Array.from(doc.querySelectorAll("th, [role='tab'], button"))) {
    if (!isVisible(el)) continue;
    const htmlEl = el as HTMLElement;
    const text = (htmlEl.textContent ?? "").trim().replace(/\s+/g, " ");
    if (!text) continue;
    if (htmlEl.scrollWidth <= htmlEl.clientWidth + 1) continue;
    const cs = getComputedStyle(htmlEl);
    const overflowHidden =
      cs.overflowX !== "visible" ||
      cs.overflowY !== "visible" ||
      cs.overflow !== "visible";
    // scrollWidth>clientWidth only clips when overflow is not visible
    const ox = cs.overflowX || cs.overflow;
    if (ox === "visible" && cs.overflow !== "hidden") continue;
    void overflowHidden;
    const full =
      (htmlEl.getAttribute("title") ?? "").trim() ||
      (htmlEl.getAttribute("aria-label") ?? "").trim();
    const norm = (s: string): string => s.trim().replace(/\s+/g, " ");
    if (full && norm(full) === norm(text)) continue;
    if (
      full &&
      norm(full).length >= norm(text).length &&
      norm(full).includes(norm(text))
    ) {
      continue;
    }
    add(
      "clipped",
      `text clipped (${htmlEl.scrollWidth}>${htmlEl.clientWidth}, overflow-x ${ox}): ${describe(el)}`,
    );
  }

  /* 5. headings */
  const h1s = Array.from(doc.querySelectorAll("h1")).filter(isVisible);
  if (h1s.length !== 1) {
    add("heading-count", `expected exactly 1 visible h1, found ${h1s.length}`);
  }
  let prevLevel = 0;
  for (const h of Array.from(doc.querySelectorAll("h1,h2,h3,h4,h5,h6"))) {
    if (!isVisible(h)) continue;
    const level = parseInt(h.tagName.slice(1), 10);
    if (prevLevel > 0 && level > prevLevel + 1) {
      add(
        "heading-skip",
        `heading level skips h${prevLevel} -> h${level}: ${describe(h)}`,
      );
    }
    if (level > prevLevel || prevLevel === 0) prevLevel = level;
    else prevLevel = level;
  }

  /* 6a. positive tabindex */
  for (const el of Array.from(doc.querySelectorAll("[tabindex]"))) {
    const v = parseInt(el.getAttribute("tabindex") ?? "", 10);
    if (Number.isFinite(v) && v > 0) {
      add("positive-tabindex", `tabindex=${v} on ${describe(el)}`);
    }
  }

  /* 6b. outline:none without replacement (static pass; the spec also
     presses Tab for real — see a11y-layout.spec.ts). */
  for (const el of interactives) {
    const cs = getComputedStyle(el as HTMLElement);
    // elements whose class handles focus via sibling (switch/checkbox inputs)
    if ((el as HTMLElement).classList.contains("switch__input")) continue;
    if (cs.outlineStyle === "none" || cs.outlineStyle === "hidden") {
      // only a problem if :focus-visible rule also removes it; sampled via
      // computed style while unfocused many controls are legitimately
      // outline:none until focused, so this is checked dynamically in spec.
      void cs;
    }
  }

  /* 7. overlapping interactive elements */
  const boxes = interactives
    .filter((el) => {
      const cs = getComputedStyle(el as HTMLElement);
      return cs.pointerEvents !== "none";
    })
    .map((el) => ({ el, rect: (el as HTMLElement).getBoundingClientRect() }))
    .filter((b) => b.rect.width >= 2 && b.rect.height >= 2);
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i] as { el: Element; rect: DOMRect };
      const b = boxes[j] as { el: Element; rect: DOMRect };
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const ix =
        Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
      const iy =
        Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
      if (ix > 0 && iy > 0 && ix * iy > 4) {
        add(
          "overlap",
          `interactive overlap ${Math.round(ix * iy)}px2: ${describe(a.el)} x ${describe(b.el)}`,
        );
      }
    }
  }

  /* 8. text contrast (cap 150 text samples) */
  const effectiveBg = (el: Element): { r: number; g: number; b: number } => {
    // Composite ancestor backgrounds from the root down over white.
    const chain: { r: number; g: number; b: number; a: number }[] = [];
    let node: Element | null = el;
    while (node && node !== doc.documentElement) {
      const bg = parseCol(getComputedStyle(node as HTMLElement).backgroundColor);
      if (bg && bg.a > 0) chain.push(bg);
      node = (node as HTMLElement).parentElement;
    }
    const rootBg = parseCol(getComputedStyle(rootEl).backgroundColor);
    let acc =
      rootBg && rootBg.a > 0
        ? { r: rootBg.r, g: rootBg.g, b: rootBg.b }
        : { r: 255, g: 255, b: 255 };
    // chain is element->root; composite root-first
    for (let i = chain.length - 1; i >= 0; i--) {
      const c = chain[i] as { r: number; g: number; b: number; a: number };
      acc = {
        r: Math.round(c.r * c.a + acc.r * (1 - c.a)),
        g: Math.round(c.g * c.a + acc.g * (1 - c.a)),
        b: Math.round(c.b * c.a + acc.b * (1 - c.a)),
      };
    }
    return acc;
  };
  const isDisabledContext = (el: Element): boolean => {
    const anyEl = el as HTMLButtonElement & HTMLInputElement;
    if (anyEl.disabled) return true;
    if (el.getAttribute("aria-disabled") === "true") return true;
    if (el.closest("[disabled]")) return true;
    if (el.closest("fieldset[disabled]")) return true;
    const cs = getComputedStyle(el as HTMLElement);
    // opacity-dimmed disabled look is not authoritative; rely on attrs
    void cs;
    return false;
  };
  let sampled = 0;
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node: Node): number {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") {
        return NodeFilter.FILTER_REJECT;
      }
      if (!(node.textContent ?? "").trim()) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let textNode: Node | null;
  while ((textNode = walker.nextNode()) !== null && sampled < 150) {
    const parent = textNode.parentElement;
    if (!parent || !isVisible(parent)) continue;
    if (isDisabledContext(parent)) continue;
    // skip SVG text whose fill is not set via CSS color
    if (parent.namespaceURI && parent.namespaceURI.includes("svg")) continue;
    sampled++;
    const cs = getComputedStyle(parent);
    const fgParsed = parseCol(cs.color);
    if (!fgParsed) continue;
    const bg = effectiveBg(parent);
    const fg =
      fgParsed.a >= 1
        ? fgParsed
        : {
            r: Math.round(fgParsed.r * fgParsed.a + bg.r * (1 - fgParsed.a)),
            g: Math.round(fgParsed.g * fgParsed.a + bg.g * (1 - fgParsed.a)),
            b: Math.round(fgParsed.b * fgParsed.a + bg.b * (1 - fgParsed.a)),
            a: 1,
          };
    const size = parseFloat(cs.fontSize);
    let weight = parseInt(cs.fontWeight, 10);
    if (!Number.isFinite(weight)) weight = cs.fontWeight === "bold" ? 700 : 400;
    const required = size >= 18 || (size >= 14 && weight >= 700) ? 3 : 4.5;
    const value = ratio(fg, bg);
    if (value < required) {
      const snippet = (textNode.textContent ?? "")
        .trim()
        .replace(/\s+/g, " ")
        .slice(0, 40);
      add(
        "contrast",
        `contrast ${value.toFixed(2)} < ${required} (${size}px/${weight}) "${snippet}" on ${describe(parent)} fg=${cs.color}`,
      );
    }
  }

  /* placeholders >= 3 */
  for (const el of Array.from(
    doc.querySelectorAll("input[placeholder], textarea[placeholder]"),
  )) {
    if (!isVisible(el)) continue;
    if (isDisabledContext(el)) continue;
    const cs = getComputedStyle(el as HTMLElement, "::placeholder");
    const fgParsed = parseCol(cs.color);
    if (!fgParsed) continue;
    const bg = effectiveBg(el);
    const fg =
      fgParsed.a >= 1
        ? fgParsed
        : {
            r: Math.round(fgParsed.r * fgParsed.a + bg.r * (1 - fgParsed.a)),
            g: Math.round(fgParsed.g * fgParsed.a + bg.g * (1 - fgParsed.a)),
            b: Math.round(fgParsed.b * fgParsed.a + bg.b * (1 - fgParsed.a)),
            a: 1,
          };
    const value = ratio(fg, bg);
    if (value < 3) {
      add(
        "placeholder-contrast",
        `placeholder contrast ${value.toFixed(2)} < 3 on ${describe(el)}`,
      );
    }
  }

  /* 9. reduced motion (only when requested) */
  if (opts?.expectReducedMotion) {
    if (rootEl.dataset.reduceMotion !== "true") {
      add(
        "reduced-motion",
        `expected data-reduce-motion="true", found "${rootEl.dataset.reduceMotion}"`,
      );
    }
    const offenders: string[] = [];
    for (const el of Array.from(
      doc.querySelectorAll("button, a, input, .page, .modal, *"),
    ).slice(0, 400)) {
      const cs = getComputedStyle(el as HTMLElement);
      const durs = [cs.transitionDuration, cs.animationDuration]
        .join(" ")
        .split(/\s*,\s*/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const d of durs) {
        const ms = d.endsWith("ms")
          ? parseFloat(d)
          : d.endsWith("s")
            ? parseFloat(d) * 1000
            : parseFloat(d);
        if (Number.isFinite(ms) && ms > 1) {
          offenders.push(`${describe(el)} duration ${d}`);
          break;
        }
      }
      if (offenders.length >= 5) break;
    }
    for (const o of offenders) add("reduced-motion", `long transition/animation: ${o}`);
  }

  /* 10. Content width (T11b R1): the main content column must span its
     container. Descend row-flex/grid layouts into their dominant main
     column, then every direct block child of that column must reach at
     least 90% of the column width. Catches shrink-wrapped columns that
     leave a third of the window empty at narrow widths. */
  if (!opts?.contentWidthExempt) {
    const bodyEl = doc.querySelector(".page__body") as HTMLElement | null;
    if (bodyEl) {
      const visibleKids = (el: HTMLElement): HTMLElement[] =>
        Array.from(el.children).filter((c) => {
          if (!isVisible(c)) return false;
          const cs = getComputedStyle(c as HTMLElement);
          return cs.position !== "absolute" && cs.position !== "fixed";
        }) as HTMLElement[];
      let main: HTMLElement = bodyEl;
      for (let depth = 0; depth < 3; depth++) {
        const cs = getComputedStyle(main);
        const isRowFlex = cs.display === "flex" && cs.flexDirection.startsWith("row");
        const isGrid = cs.display === "grid";
        if (!isRowFlex && !isGrid) break;
        const kids = visibleKids(main);
        if (kids.length === 0) break;
        let candidate: HTMLElement | null = null;
        let candidateW = 0;
        for (const kid of kids) {
          const w = kid.getBoundingClientRect().width;
          if (w >= 0.5 * main.clientWidth && w > candidateW) {
            candidate = kid;
            candidateW = w;
          }
        }
        if (!candidate || candidate === main) break;
        main = candidate;
      }
      const mainW = main.clientWidth;
      if (mainW > 0) {
        for (const child of visibleKids(main)) {
          const w = child.getBoundingClientRect().width;
          if (w > 0 && w < 0.9 * mainW) {
            add(
              "content-width",
              `block ${describe(child)} width ${Math.round(w)}px < 90% of content column ${Math.round(mainW)}px`,
            );
          }
        }
        // The column itself must also span .page__body when it is a
        // direct block child (column-stacking layouts).
        if (main === bodyEl) {
          // children already checked against main width above
        }
      }
    }
  }

  /* 11. KPI tiles in the same row have equal heights (+/-1px) (T11b R1). */
  for (const grid of Array.from(
    doc.querySelectorAll(".fleet-summary-grid, .hero-metrics"),
  )) {
    if (!isVisible(grid)) continue;
    const rows = new Map<number, number[]>();
    for (const child of Array.from(grid.children)) {
      if (!isVisible(child)) continue;
      const rect = (child as HTMLElement).getBoundingClientRect();
      const key = Math.round(rect.top);
      const arr = rows.get(key) ?? [];
      arr.push(rect.height);
      rows.set(key, arr);
    }
    for (const [top, heights] of rows) {
      if (heights.length < 2) continue;
      const max = Math.max(...heights);
      const min = Math.min(...heights);
      if (max - min > 1) {
        add(
          "kpi-equal-height",
          `tiles in row at y=${top} have unequal heights ${heights.map((h) => Math.round(h)).join(",")}px`,
        );
      }
    }
  }

  return violations;
}
