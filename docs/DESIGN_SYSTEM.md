# Meridian — Design System

## 1. Identity

**Meridian** — a server operations console. The mark is three nested orbital arcs with a
single signal dot, drawn as inline SVG. Wordmark in Inter 600 with tight tracking.

The visual language fuses ServerCat's bold, data-first black canvas and ring gauges with
NeoServer's information-dense cards and operational breadth. It should feel like a
precision instrument: quiet surfaces, warm signal accent, typographic hierarchy, no
decorative chrome.

- **Signal orange** `#FF6B3D` for primary actions, active navigation, live data accents.
- **Mint** `#57D6B2` for healthy/online, **amber** `#F5B544` for strained,
  **coral red** `#FF5A5F` for critical/offline.
- **Ink** near-black with a slight warm cast; **paper** light theme with warm grey.
- **Data is monospace and tabular.** All metrics use JetBrains Mono with
  `font-variant-numeric: tabular-nums`. UI text uses Inter Variable.
- Hairlines, not heavy borders/shadows. Elevation is a subtle lighter surface.
- Radii: 14 px cards, 10 px controls, 8 px small chips, 999 px pills.
- A faint 24 px grid or radial glow is allowed only in the dashboard hero, never behind
  data tables.

## 2. Tokens

```css
:root {
  --bg: #08090B;
  --bg-elev: #0D0F12;
  --surface: #111419;
  --surface-2: #161A20;
  --surface-3: #1D222A;
  --line: #242A33;
  --line-strong: #333B47;
  --text: #F3F1EC;
  --text-2: #B7BBC3;
  --muted: #7E8590;
  --faint: #555C67;
  --accent: #FF6B3D;
  --accent-2: #FF8A63;
  --accent-ink: #1A0C06;
  --mint: #57D6B2;
  --amber: #F5B544;
  --red: #FF5A5F;
  --blue: #72A7FF;
  --violet: #B58CFF;
  --ring-track: #232830;
  --shadow: 0 20px 60px rgb(0 0 0 / .45);
  --radius: 14px;
  --radius-sm: 10px;
  --font-ui: "Inter Variable", Inter, system-ui, -apple-system, sans-serif;
  --font-mono: "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, monospace;
  --ease: cubic-bezier(.2,.8,.2,1);
  --fast: 140ms;
  --med: 220ms;
}
[data-theme="light"] {
  --bg: #F4F1EA;
  --bg-elev: #EDE9E1;
  --surface: #FFFFFF;
  --surface-2: #F8F5EF;
  --surface-3: #EFEAE1;
  --line: #E2DCD1;
  --line-strong: #CFC6B8;
  --text: #17191D;
  --text-2: #4B5058;
  --muted: #777D86;
  --faint: #A2A7AE;
  --accent: #E8552A;
  --accent-2: #C9441D;
  --accent-ink: #FFF7F2;
  --mint: #169C79;
  --amber: #B87508;
  --red: #D93A3F;
  --blue: #2F6FD0;
  --violet: #7B52C9;
  --ring-track: #E8E2D8;
  --shadow: 0 18px 50px rgb(35 28 18 / .12);
}
```

Density: comfortable (default) row 44 px, card padding 20 px; compact row 34 px, padding
14 px. User-selectable.

Type scale:

| Role | Size / weight / tracking |
| --- | --- |
| Display metric | 44–64 px, 500, -0.04em, mono |
| Page title | 26 px, 600, -0.02em |
| Section title | 15 px, 600 |
| Body | 13.5 px, 450, line-height 1.5 |
| Small | 12 px, 450 |
| Micro-label | 10.5 px, 600, uppercase, 0.1em, muted |
| Data table | 12.5 px mono |
| Terminal | 14 px mono, user-adjustable |

Spacing scale: 4, 8, 12, 16, 20, 24, 32, 40, 56. Page gutter 28 px (desktop), 18 px
(narrow). Sidebar 236 px, collapsed 68 px. Titlebar 38 px.

## 3. Shell

- **Titlebar** (38 px): the app draws no window buttons of its own. macOS keeps its real
  traffic lights, inset at the left (the bar reserves 80 px, released in full screen);
  Windows shows its real caption buttons as an overlay at the right, coloured to the
  theme; Linux keeps the desktop's own window frame above the bar, so button side, order
  and look follow the host theme. Center = draggable region; right = global status chip
  (fleet online / monitoring paused), command palette button `⌘K`, notifications bell,
  theme toggle. `-webkit-app-region: drag`; interactive elements `no-drag`.
- **Sidebar**: brand mark + wordmark; nav groups:
  - FLEET: Overview, Servers, Alerts
  - OPERATE: Terminal, Files, Containers, Processes, Scripts, Tunnels
  - TOOLS: Assistant, Keys
  - bottom: Settings, connection/monitoring status, collapse control.
  Active item: accent left bar + tinted background + white text. Badges for alert count
  and active sessions. Hover reveals keyboard hint.
- **Content**: page header (eyebrow micro-label, title, subtitle, actions) + scroll area.
  Page transitions: 8 px slide + fade, 180 ms; no layout shift.
- **Right drawer** 420 px for details/inspect/logs; backdrop blur; Esc closes.
- **Command palette**: centered 620 px, glass surface, fuzzy search, grouped results
  (Navigate, Servers, Actions, Snippets), arrow-key navigation, Enter executes.

## 4. Components

### Buttons
- Primary: accent fill, dark ink text, 34 px, radius 10, subtle inner highlight.
- Secondary: surface-2 fill, 1 px line, text.
- Ghost: transparent, hover surface-2.
- Danger: red text/fill only for destructive confirm.
- Icon button 32×32, radius 8; tooltip on hover.
- Focus ring: 2 px accent at 40% + 1 px offset.

### Cards
- `background: var(--surface)`, 1 px `--line`, radius 14, padding 18–22.
- Hover (interactive): translateY(-1px), border `--line-strong`, 180 ms.
- Header row: title 14/600 + optional micro-label; actions right.
- No nested card-on-card unless it is a sub-panel (`--surface-2`).

### Status
- Dot 7 px + halo; colors nominal mint, strained amber, critical red, offline faint,
  connecting blue pulse.
- Status chip: pill, tinted 12% background, 11 px/600.
- Uptime and latency in mono.

### Rings / gauges
- SVG 120×120, track `--ring-track` 8 px, value arc 8 px round cap, 270° sweep with
  gap at bottom (or full 360 for memory). Animate stroke-dashoffset 700 ms `--ease`.
- Load ring = three concentric arcs (1/5/15), normalized by cores, opacity 1/.72/.48.
- Center: large value (mono 28 px) + micro-label.
- Color: <60% mint, 60–80% amber, >80% red (CPU/mem/disk). Load normalized >1.0 per
  core amber, >2.0 red.

### Segmented bar (NeoServer parity)
- 28 blocks, 4 px gap, height 7, radius 2. Filled blocks accent gradient by threshold;
  empty `--surface-3`. Smooth width transitions. Used in dense server cards and
  per-core strips.

### Charts
- Custom SVG, responsive viewBox, 1 px grid lines at 25/50/75%, no axis clutter.
- Area gradient from accent 22% to transparent; line 1.5 px. Comparison series mint/amber.
- Hover crosshair + tooltip (time, value, breakdown). Keyboard accessible summary.
- Range tabs: 15M / 1H / 6H / 24H. Empty state: "Collecting samples…" with shimmer.
- CPU stacked breakdown colors: user mint, system blue, iowait amber, nice violet,
  irq/softirq faint, idle transparent.

### Tables
- Sticky header, 34–44 px rows, hairline separators, hover `--surface-2`, selected
  accent tint. Right-align numeric columns, mono. Sort indicators. Column resize optional.
- Empty state: centered icon, one-line explanation, primary action.
- Loading: skeleton rows, not spinners, for tables.

### Forms
- Label 12/500 text-2; helper 11 muted; error 11 red with icon.
- Input 36 px, `--surface-2`, 1 px line, radius 10; focus accent border + 3 px glow.
- Password field with reveal toggle; saved-secret placeholder "•••••••• saved".
- Switch 36×20, accent when on, 160 ms.
- Select custom popover (not native) with search for long lists.
- Sectioned forms with sticky footer (Cancel / Save). Destructive zone at bottom.

### Modals / sheets
- Modal 480–560 px, surface, radius 16, shadow, 200 ms scale .98→1 + fade.
- Confirm dialog: title, consequence text, destructive button right.
- Side sheet 520 px for add/edit server; full-height; sticky footer.
- Toasts bottom-right, 360 px, surface-2, accent bar, auto-dismiss 4 s, stack 3,
  `aria-live="polite"`.

### Terminal
- Full-bleed black panel; tab strip 36 px with status dot, server name, close.
- Session sidebar 220 px: grouped by server, active accent, new session.
- Toolbar: reconnect, split H/V, search, copy, clear, font size, broadcast, overflow.
- Quick keys bar: 30 px buttons, mono labels, subtle surface; sends bytes to active pane.
- Status bar: `SSH · 24 ms · 120×32 · UTF-8`, green dot.
- Pane divider 1 px line; drag to resize; active pane 1 px accent top border.

### Server card (dashboard)
Two densities:
- **Pulse (default)**: 300×190. Header: status dot, name, group chip, overflow. Hero:
  CPU ring 74 px + memory donut 56 px + load mini-rings. Metrics grid: net ↓/↑,
  disk %, containers, uptime. Footer sparkline of CPU (60 px) + last seen. Hover reveals
  terminal/files quick buttons.
- **Dense row**: 64 px row with name, status, CPU/mem/disk segmented bars, net, load,
  uptime, actions.
- Clicking name/card opens detail; terminal icon opens a new session; overflow has
  edit, refresh, copy SSH, WOL, delete.

### Overview page
1. Header: "Fleet overview", date/time, Refresh all, Add server.
2. Hero strip: 4 KPI tiles (Online, Avg CPU, Alerts, Containers) + fleet pulse chart
   (aggregate CPU/mem) + monitoring status.
3. Filter bar: search, group chips, status chips, density toggle.
4. Server grid.
5. Right rail (optional at >1400): Active alerts, recent script runs, quick actions.
Empty: illustrated orbital mark, "Add your first server", secondary "Import config".

### Server detail
- Back link, title + host + OS chip + status, actions (Terminal, Files, Refresh, Edit,
  overflow).
- Hero: 4 metric cards (CPU ring + cores, Memory donut + used/total, Disk bar + mounts,
  Network ↓/↑ + totals). Load rings + uptime + temperature in a secondary strip.
- Tabs: Overview, Performance, Processes, Containers, Storage, Network.
- Overview: CPU breakdown chart + per-core strip; memory chart; network chart; disk IO;
  GPU cards if present; recent alerts.
- Performance: full charts with range selector, CPU stacked area, per-core heat grid,
  load, swap, IOPS, TCP counters.
- Storage: disk cards with usage gauge + IO table; disk selection menu.
- Network: interface cards, rates, totals, TCP retransmission gauge, protocol counters.
- Right inspector optional: server facts (SSH user/port, auth, group, tags, jump/proxy,
  last sample, source custom/builtin).

### Other pages
- **Servers**: toolbar (search, group filter, sort, density), table/card toggle, batch
  add, add server. Table columns: name/status, host, group, auth, metrics, containers,
  last seen, actions. Row click → detail.
- **Terminal**: as above; if no sessions, show server picker with search and recents.
- **Files**: left = server + path breadcrumb + search; center = file table; right =
  preview/editor (or drawer); bottom = transfer queue (collapsible). Drag-drop overlay.
- **Containers**: tabs Containers / Images / Volumes / Networks / System / Templates.
  Filter bar. Container table with state chip, image, ports, CPU/mem mini-bars, uptime,
  actions. Detail drawer with Overview / Logs / Inspect / Stats.
- **Processes**: server selector, top-style summary strip (tasks, load, uptime, CPU
  bars), search, sortable table, signal action. GPU processes section.
- **Scripts**: left list with tags/search; right editor (CodeMirror shell) + Run panel;
  results drawer with per-server tabs, live output, exit codes; history tab.
- **Tunnels**: list cards/table with status, local→remote, server, traffic, start/stop;
  new tunnel sheet; warning for 0.0.0.0.
- **Alerts**: rule list + alert feed. Rule editor with metric/operator/threshold/duration/
  scope/severity/cooldown. Feed with acknowledge/resolve; empty state.
- **Assistant**: left conversations (collapsible), center chat, right target servers /
  tools. Provider badge, model chip, plan-mode toggle. Tool approval cards with command
  preview and Run/Deny. Streaming caret. Markdown/code with copy.
- **Keys**: key cards with algorithm, fingerprint, random art, public key copy, install,
  delete; generate/import sheets.
- **Settings**: sub-nav Appearance / Monitoring / Terminal / Security / Notifications /
  Network / Data / Logs / About. Consistent section cards.

## 5. Motion

- Page enter: opacity 0→1, translateY 6→0, 180 ms `--ease`.
- Card hover: 1 px lift, 160 ms.
- Drawer: translateX 24→0 + fade, 220 ms; backdrop 160 ms.
- Modal: scale .98→1 + fade, 180 ms.
- Ring/chart values animate on first mount and data change (400–700 ms), never on every
  refresh tick for sparklines (avoid jitter).
- Status dot pulse only for connecting; not for healthy (reduce noise).
- Respect `prefers-reduced-motion` and the in-app Reduce motion setting (durations → 0).
- No parallax, no bounce, no animated gradients.

## 6. Responsive behavior

| Width | Behavior |
| --- | --- |
| ≥1440 | sidebar 236, 3–4 card columns, right rails visible |
| 1200–1439 | sidebar 236, 3 columns, rails hidden |
| 1000–1199 | sidebar 68 (icons + tooltips), 2 columns, detail hero 2×2 |
| 800–999 | sidebar 68, 1–2 columns, tables hide secondary columns |
| <800 | sidebar overlay, single column, titlebar simplified, terminal sidebar drawer |

Never horizontal-scroll the page; tables scroll within their container. Terminal and
file tables may scroll horizontally internally.

## 7. Accessibility

- All interactive elements reachable by Tab; visible focus ring.
- Icon-only buttons have `aria-label` + tooltip.
- Charts have text summaries and accessible data tables toggle.
- Color is never the only signal: status uses dot + label; alerts use icon + text.
- Contrast ≥4.5:1 for body, ≥3:1 for large text/UI. Muted text on dark ≥4.5.
- Modals trap focus, Esc closes, restore focus.
- Toasts `aria-live`; errors associated with fields via `aria-describedby`.
- Terminal has an accessible label and screen-reader mode toggle.

## 8. Copy tone

Direct, calm, operational. "Server unreachable — check the host and port." Not "Oops!".
Use sentence case. Buttons are verbs: "Add server", "Run script", "Reconnect". Empty
states explain the next action. Destructive confirms name the object and consequence.
