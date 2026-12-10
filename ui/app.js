/* ==========================================================================
   agent-mesh v5.1 — Three-Body Dynamic Biosphere Constellation + Proof Receipt
   Pure SVG/CSS transforms (0 WebGL, 0% idle CPU), TradeAgent Globe aesthetics:
   - Dynamic planet radii scaled by session volume, 100% inner containment
   - Inner capsules (top 3 freshest) + inner recency/size-weighted pearls (0 stray dots)
   - Transparent disk-verified Transfer Proof Drawer + live L3 turn spot-check
   ========================================================================== */

(() => {
  const $ = (id) => document.getElementById(id);

  const THEME_KEY = "agent-mesh-theme-v4";
  const SUN_ICON = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path></svg>`;
  const MOON_ICON = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"></path></svg>`;

  const PKEYS = ["codex", "antigravity", "claude"];
  const PINFO = {
    codex: { label: "Codex", color: "#fbbf24", grad: "url(#gradCodex)" },
    antigravity: { label: "Antigravity", color: "#34d399", grad: "url(#gradAntigravity)" },
    claude: { label: "Claude Code", color: "#a78bfa", grad: "url(#gradClaude)" },
  };

  const state = {
    projectRoot: "",
    safeDemo: false,
    data: null,
    entities: null,
    sessions: [],
    lanes: [],
    view: window.innerWidth < 780 ? "list" : "canvas",
    focusPlanet: "", // "", "codex", "antigravity", "claude"
    platformFilter: "all",
    searchText: "",
    chatOpen: false,
    detailItem: null,
    proofReceipt: null,
    proofOpenResult: null,
    orchestrate: null,
    turns: [],
    busy: false,
    orbHoverTimer: null,
    previewCache: new Map(),
    geo: null,
    dragging: null,
  };

  /* -------------------- Utilities -------------------- */

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function cleanText(raw, maxLen = 120) {
    const cleaned = String(raw ?? "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/^#+\s+/gm, "")
      .replace(/\s+/g, " ")
      .trim();
    return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
  }

  function renderRichMarkdown(text) {
    return String(text ?? "")
      .split(/\n{2,}/)
      .map((para) => {
        let html = esc(para);
        html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
        html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
        html = html.replace(/\n/g, "<br />");
        return `<p>${html}</p>`;
      })
      .join("");
  }

  function relativeTime(iso) {
    if (!iso) return "";
    const diffMs = Date.now() - new Date(iso).getTime();
    if (!Number.isFinite(diffMs) || diffMs < 0) return "刚刚";
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return "刚刚";
    if (mins < 60) return `${mins} 分钟前`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours} 小时前`;
    return `${Math.floor(hours / 24)} 天前`;
  }

  function folderName(fullPath) {
    if (!fullPath) return "默认工作区";
    const parts = String(fullPath).replace(/\/+$/, "").split("/");
    return parts[parts.length - 1] || fullPath;
  }

  function providerLabel(p) {
    return PINFO[p]?.label || p || "平台";
  }

  function sessionTitle(s) {
    const raw = s.threadTitle || folderName(s.projectRoot) || s.sessionId.slice(0, 8);
    const cleaned = String(raw)
      .replace(/<\/?(?:command-message|command-name|command-args|system-reminder)[^>]*>/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    return cleaned || folderName(s.projectRoot) || s.sessionId.slice(0, 8);
  }

  function matchesSearch(s, q) {
    if (!q) return true;
    const hay = `${sessionTitle(s)} ${s.projectRoot || ""} ${s.preview || ""} ${s.platform}`.toLowerCase();
    return hay.includes(q);
  }

  function showToast(msg, durationMs = 4800) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), durationMs);
  }

  async function copyText(text, label = "已复制到剪贴板") {
    try {
      await navigator.clipboard.writeText(text);
      showToast(label);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast(label);
    }
  }

  async function api(path, opts = {}) {
    const init = {
      method: opts.method || "GET",
      headers: { "Content-Type": "application/json" },
    };
    if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
    const res = await fetch(path, init);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.authRequired) {
      $("authGate").classList.remove("hidden");
      throw new Error("请先验证访问令牌");
    }
    if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
    return data;
  }

  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }

  /* -------------------- Theme -------------------- */

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem(THEME_KEY, theme);
    const btn = $("themeToggle");
    if (btn) {
      btn.innerHTML = theme === "dark" ? SUN_ICON : MOON_ICON;
      btn.title = theme === "dark" ? "切换到暖纸浅色主题" : "切换到深空星图主题";
    }
  }

  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    applyTheme(saved === "light" ? "light" : "dark");
    $("themeToggle").addEventListener("click", () => {
      applyTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark");
    });
  }

  /* -------------------- Layer & Focus Transitions -------------------- */

  function setChatOpen(open) {
    state.chatOpen = Boolean(open);
    $("workspaceSurface").setAttribute("data-chat", String(state.chatOpen));
    $("surfaceCommand").hidden = !state.chatOpen;
    $("surfaceOrb").hidden = state.chatOpen;
    $("surfaceOrb").setAttribute("aria-expanded", String(state.chatOpen));
    if (state.chatOpen) {
      requestAnimationFrame(() => {
        $("chatInput").focus({ preventScroll: true });
        const sc = $("dialogueScroll");
        if (sc) sc.scrollTop = sc.scrollHeight;
      });
    }
  }

  function setDetailOpen(item) {
    state.detailItem = item || null;
    const isOpen = Boolean(state.detailItem);
    $("workspaceSurface").setAttribute("data-detail", String(isOpen));
    $("surfaceDetail").classList.toggle("hidden", !isOpen);
    if (isOpen) {
      setChatOpen(false);
      renderDetailPanel();
      requestAnimationFrame(() => $("surfaceDetail").focus({ preventScroll: true }));
    }
    placeOrb();
  }

  function setNavOpen(open) {
    $("edgeNav").setAttribute("data-open", String(Boolean(open)));
    $("navToggleInline").setAttribute("aria-expanded", String(Boolean(open)));
  }

  function setFocusPlanet(planet) {
    state.focusPlanet = state.focusPlanet === planet ? "" : planet;
    $("workspaceSurface").setAttribute("data-focus-planet", state.focusPlanet);
    document.querySelectorAll("[data-focus-btn]").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-focus-btn") === state.focusPlanet);
    });
    renderConstellation();
    renderPlanetDrawer();
  }

  function setView(view) {
    state.view = view;
    $("workspaceSurface").setAttribute("data-view", view);
    document.querySelectorAll("[data-view-btn]").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-view-btn") === view);
    });
    if (view === "canvas") {
      renderConstellation();
      renderPlanetDrawer();
    } else {
      renderSessionList();
      placeOrb();
    }
  }

  /* -------------------- Dynamic Three-Body Biosphere Geometry -------------------- */

  function computeGeo() {
    const W = window.innerWidth;
    const H = window.innerHeight;
    const leftShift = state.focusPlanet && W > 920 ? 166 : 0;
    const rightShift = state.proofReceipt && W > 1060 ? 190 : 0;
    const cx = (W + leftShift - rightShift) / 2;
    const availW = Math.max(520, W - leftShift - rightShift);
    const usableH = Math.max(460, H - 124);

    // Count sessions per planet so each biosphere's radius scales dynamically with its volume
    const counts = { codex: 0, antigravity: 0, claude: 0 };
    for (const s of state.sessions) {
      for (const k of PKEYS) {
        if ((s.platforms || [s.platform]).includes(k)) counts[k] += 1;
      }
    }
    const maxCount = Math.max(1, counts.codex, counts.antigravity, counts.claude);
    const baseR = Math.max(108, Math.min(availW * 0.16, usableH * 0.235, 166));
    const radii = {};
    for (const k of PKEYS) {
      const weight = counts[k] > 0 ? Math.sqrt(counts[k] / maxCount) : 0;
      const scale = counts[k] > 0 ? 0.74 + 0.32 * weight : 0.72;
      radii[k] = Math.round(Math.max(104, Math.min(182, baseR * scale)));
    }

    const topMaxR = Math.max(radii.codex, radii.antigravity);
    const yTop = Math.round(Math.max(66 + topMaxR + 8, H * 0.30));
    const yBot = Math.round(Math.min(H - 54 - radii.claude - 8, H * 0.72));
    const minSpreadX = Math.round((radii.codex + radii.antigravity) / 2 + 78);
    const maxSpreadX = Math.max(minSpreadX, Math.round(availW / 2 - topMaxR - 20));
    const spreadX = Math.round(Math.max(minSpreadX, Math.min(availW * 0.265, maxSpreadX, 336)));

    const c = {
      codex: { x: Math.round(cx - spreadX), y: yTop },
      antigravity: { x: Math.round(cx + spreadX), y: yTop },
      claude: { x: Math.round(cx), y: yBot },
    };

    // Place Center Orb cleanly in the open gravitational barycenter with safe margin above Claude
    const gYMax = yBot - radii.claude - 52;
    const gYIdeal = Math.round(yTop + (yBot - yTop) * 0.34);
    const G = { x: Math.round(cx), y: Math.round(Math.max(yTop + 26, Math.min(gYIdeal, gYMax))) };

    const R = Math.round((radii.codex + radii.antigravity + radii.claude) / 3);
    state.geo = { W, H, R, radii, counts, c, G };
    return state.geo;
  }

  function placeOrb() {
    const orb = $("surfaceOrb");
    if (!orb) return;
    if (state.view === "canvas" && !state.detailItem && state.geo) {
      orb.style.left = `${state.geo.G.x}px`;
      orb.style.top = `${state.geo.G.y}px`;
    } else {
      orb.style.left = "";
      orb.style.top = "";
    }
  }

  function quadArcPath(x1, y1, x2, y2, bend = 0.2) {
    const mx = (x1 + x2) / 2;
    const my = (y1 + y2) / 2;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const qx = mx - dy * bend;
    const qy = my + dx * bend;
    return `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${qx.toFixed(1)} ${qy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
  }

  function triggerRipple(x, y, color) {
    const g = $("svgRipples");
    if (!g) return;
    const c = svgEl("circle", { cx: x, cy: y, r: 28, stroke: color, class: "ripple-circle" });
    g.appendChild(c);
    setTimeout(() => c.remove(), 760);
  }

  function renderConstellation() {
    if (state.view !== "canvas") return;
    const geo = computeGeo();
    const { radii, c, G } = geo;
    const svgOrbits = $("svgOrbits");
    const svgBridges = $("svgBridges");
    const pinLayer = $("pinLayer");
    svgOrbits.innerHTML = "";
    svgBridges.innerHTML = "";
    pinLayer.innerHTML = "";

    const q = state.searchText.trim().toLowerCase();

    // 1. Subtle ambient gravitational threads connecting planets to center barycenter
    PKEYS.forEach((k) => {
      svgOrbits.appendChild(
        svgEl("path", {
          d: quadArcPath(c[k].x, c[k].y, G.x, G.y, 0.1),
          stroke: PINFO[k].color,
          "stroke-width": 1,
          "stroke-dasharray": "3 7",
          opacity: 0.2,
          fill: "none",
        }),
      );
    });

    // 2. Three dynamically sized Biosphere Planets (soft nebula + crisp boundary + subtle inner contour)
    PKEYS.forEach((k) => {
      const p = c[k];
      const rk = radii[k];
      const col = PINFO[k].color;
      svgOrbits.appendChild(svgEl("circle", { cx: p.x, cy: p.y, r: Math.round(rk * 1.12), fill: PINFO[k].grad }));
      svgOrbits.appendChild(
        svgEl("circle", {
          cx: p.x,
          cy: p.y,
          r: rk,
          stroke: col,
          class: "biosphere-ring",
          id: `ring-out-${k}`,
          "data-planet": k,
        }),
      );
      svgOrbits.appendChild(
        svgEl("circle", {
          cx: p.x,
          cy: p.y,
          r: Math.round(rk * 0.72),
          stroke: col,
          class: "biosphere-ring inner",
          id: `ring-in-${k}`,
        }),
      );
    });

    // 3. Classify sessions: single-platform (100% INSIDE their biosphere) vs multi-platform bridges
    const bySingle = { codex: [], antigravity: [], claude: [] };
    const shared = [];
    for (const s of state.sessions) {
      const plats = PKEYS.filter((k) => (s.platforms || [s.platform]).includes(k));
      if (plats.length >= 2) shared.push({ session: s, plats });
      else if (bySingle[plats[0]]) bySingle[plats[0]].push(s);
    }
    // Sort each planet's sessions freshest first so inner hierarchy reflects real time
    for (const k of PKEYS) {
      bySingle[k].sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime());
    }

    // 4. Populate each Biosphere strictly INSIDE radius rk (zero stray balls outside!)
    PKEYS.forEach((k) => {
      const p = c[k];
      const rk = radii[k];
      const list = bySingle[k];
      const totalForPlanet = geo.counts[k];

      // 4a. Planet header pill anchored near top inner rim
      const headDy = list.length === 0 ? 0 : -Math.round(rk * 0.63);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `g-cluster biosphere-head ${k}`;
      btn.id = `cluster-${k}`;
      btn.style.left = `${p.x}px`;
      btn.style.top = `${p.y + headDy}px`;
      btn.title = `点击展开 ${PINFO[k].label} 全部 ${totalForPlanet} 个会话`;
      btn.innerHTML = `<span class="pdot ${k}" style="margin:0"></span><span>${PINFO[k].label}</span><span class="c-badge">${totalForPlanet}</span>`;
      btn.addEventListener("click", () => setFocusPlanet(k));
      pinLayer.appendChild(btn);

      // 4b. Top 3 freshest single-platform sessions as crisp inner capsules stacked along central chords
      const maxCapsules = rk < 126 ? 2 : 3;
      const activePins = list.slice(0, maxCapsules);
      const innerPearls = list.slice(maxCapsules);

      const capsuleOffsets =
        activePins.length === 1
          ? [4]
          : activePins.length === 2
            ? [-18, 20]
            : [-36, 0, 36];

      activePins.forEach((s, idx) => {
        const dy = capsuleOffsets[idx];
        const safeR = Math.max(40, rk - 14);
        const halfChord = Math.sqrt(Math.max(900, safeR * safeR - (Math.abs(dy) + 15) ** 2));
        const maxWidth = Math.max(92, Math.floor(Math.min(204, halfChord * 2 - 6)));
        const pinEl = createPinElement(s, [k], p.x, p.y + dy, q, false, {
          inner: true,
          maxWidth,
          rank: idx,
          planet: k,
        });
        pinLayer.appendChild(pinEl);
      });

      // 4c. Older sessions (#4..#N) placed strictly INSIDE the lower inner arc as recency/size-weighted pearls!
      if (innerPearls.length > 0) {
        const row1 = innerPearls.slice(0, 7);
        const row2 = innerPearls.slice(7, 16);
        const placePearlRow = (items, rFrac, anglePad, startIdx) => {
          const rArc = Math.min(rk - 16, rk * rFrac);
          const a0 = Math.PI * (0.75 - anglePad);
          const a1 = Math.PI * (0.25 + anglePad);
          items.forEach((s, i) => {
            const frac = items.length === 1 ? 0.5 : i / (items.length - 1);
            const ang = a0 + (a1 - a0) * frac;
            const globalIdx = startIdx + i;
            const recencyFrac = innerPearls.length <= 1 ? 1 : 1 - globalIdx / (innerPearls.length - 1);
            const sizeBoost = s.sizeKb ? Math.min(3, Math.log10(Math.max(10, s.sizeKb))) : 0;
            const diameter = Math.round(7.5 + recencyFrac * 4.5 + sizeBoost);
            const maxSafeR = Math.max(24, rk - diameter / 2 - 9);
            const rFinal = Math.min(rArc, maxSafeR);
            const x = p.x + Math.cos(ang) * rFinal;
            const y = p.y + Math.sin(ang) * rFinal;
            pinLayer.appendChild(createStarElement(s, k, x, y, q, diameter));
          });
        };
        placePearlRow(row1, 0.67, 0.0, 0);
        if (row2.length > 0) {
          placePearlRow(row2, 0.83, 0.04, row1.length);
        }
      }
    });

    // 5. Multi-platform shared sessions sit on luminous gravitational bridges between planets
    const bridgeCounters = new Map();
    shared.slice(0, 6).forEach(({ session: s, plats }) => {
      const bKey = plats.join("+");
      const slot = bridgeCounters.get(bKey) || 0;
      bridgeCounters.set(bKey, slot + 1);
      let bx = G.x;
      let by = G.y;
      if (plats.length === 2) {
        const [a, b] = plats;
        bx = (c[a].x + c[b].x) / 2;
        by = (c[a].y + c[b].y) / 2 - 14 - slot * 34;
      } else {
        const offsets = [
          [0, -64],
          [-118, 48],
          [118, 48],
        ];
        const [ox, oy] = offsets[slot % offsets.length];
        bx = G.x + ox;
        by = G.y + oy;
      }
      plats.forEach((pk) => {
        svgBridges.appendChild(
          svgEl("path", {
            d: quadArcPath(c[pk].x, c[pk].y, bx, by, 0.14),
            stroke: PINFO[pk].color,
            class: "bridge-arc",
          }),
        );
      });
      pinLayer.appendChild(createPinElement(s, plats, bx, by, q, true));
    });

    placeOrb();
    renderLaneBar();
  }

  function createPinElement(s, plats, x, y, q, isShared = false, opts = {}) {
    const el = document.createElement("div");
    const isHit = matchesSearch(s, q);
    el.className = `g-pin${isShared ? " shared" : ""}${opts.inner ? " inner-capsule" : ""}${q ? (isHit ? " matched" : " dimmed") : ""}`;
    el.dataset.sid = s.sessionId;
    if (opts.planet) el.dataset.planet = opts.planet;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    if (opts.maxWidth) el.style.maxWidth = `${opts.maxWidth}px`;
    if (opts.inner && opts.rank === 0) {
      el.style.borderColor = `${PINFO[plats[0]]?.color || "var(--accent)"}66`;
    }
    const title = sessionTitle(s);
    el.title = `${title} · 更新于 ${relativeTime(s.updatedAt)} · 拖到另一星球秒切，点一下预览/核验`;
    el.innerHTML = `<span class="pin-dots">${plats.map((p) => `<i style="background:${PINFO[p].color}"></i>`).join("")}</span><span class="pin-title">${esc(title)}</span>`;
    attachDraggable(el, s, () => ({ x: parseFloat(el.style.left), y: parseFloat(el.style.top) }));
    return el;
  }

  function createStarElement(s, platform, x, y, q, diameter = 10) {
    const el = document.createElement("button");
    const isHit = matchesSearch(s, q);
    el.type = "button";
    el.className = `star-node inner-pearl ${platform}${q ? (isHit ? " matched" : " dimmed") : ""}`;
    el.dataset.sid = s.sessionId;
    el.dataset.planet = platform;
    el.dataset.diameter = String(diameter);
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.style.width = `${diameter}px`;
    el.style.height = `${diameter}px`;
    el.setAttribute("aria-label", `${sessionTitle(s)} (${PINFO[platform].label})`);

    const tip = $("starTooltip");
    el.addEventListener("pointerenter", () => {
      if (state.dragging) return;
      const sizeStr = s.sizeKb ? ` · ${s.sizeKb >= 1024 ? `${(s.sizeKb / 1024).toFixed(1)} MB` : `${s.sizeKb} KB`}` : "";
      tip.innerHTML = `<strong>${esc(sessionTitle(s))}</strong><small>${esc(folderName(s.projectRoot))}${esc(sizeStr)} · ${esc(relativeTime(s.updatedAt))} · 可直接拖到另一星球</small>`;
      tip.style.left = `${x}px`;
      tip.style.top = `${y}px`;
      tip.classList.remove("hidden");
    });
    el.addEventListener("pointerleave", () => tip.classList.add("hidden"));

    attachDraggable(el, s, () => ({ x, y }));
    return el;
  }

  /* -------------------- Drill-Down Planet Focus Drawer -------------------- */

  function renderPlanetDrawer() {
    const drawer = $("planetDrawer");
    const k = state.focusPlanet;
    if (!k || state.view !== "canvas") {
      drawer.classList.add("hidden");
      return;
    }
    const q = state.searchText.trim().toLowerCase();
    const list = state.sessions.filter(
      (s) => (s.platforms || [s.platform]).includes(k) && matchesSearch(s, q),
    );
    $("drawerDot").className = `pdot ${k}`;
    $("drawerTitle").textContent = `${PINFO[k].label} 全部会话`;
    $("drawerCount").textContent = String(list.length);
    const listEl = $("drawerList");
    listEl.innerHTML = "";

    if (list.length === 0) {
      listEl.innerHTML = `<p class="planet-drawer-hint" style="padding:16px 4px">当前筛选下没有匹配的会话。</p>`;
    } else {
      list.forEach((s) => {
        const item = document.createElement("div");
        item.className = "drawer-item";
        item.dataset.sid = s.sessionId;
        const sizeStr = s.sizeKb ? (s.sizeKb >= 1024 ? `${(s.sizeKb / 1024).toFixed(1)} MB` : `${s.sizeKb} KB`) : "";
        item.innerHTML = `
          <div class="drawer-item-title">${esc(sessionTitle(s))}</div>
          <div class="drawer-item-meta">
            <span>${esc(folderName(s.projectRoot))}${sizeStr ? ` · ${sizeStr}` : ""}</span>
            <span>${esc(relativeTime(s.updatedAt))}</span>
          </div>
        `;
        attachDraggable(item, s, () => {
          const r = item.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }, true);
        listEl.appendChild(item);
      });
    }
    drawer.classList.remove("hidden");
  }

  /* -------------------- Magnetic Drag & Live Curved SVG Tether -------------------- */

  function detectDropTarget(x, y) {
    const geo = state.geo;
    if (!geo) return null;
    if (Math.hypot(x - geo.G.x, y - geo.G.y) <= 56) return "core";
    let best = null;
    let bestDist = Infinity;
    for (const k of PKEYS) {
      const rk = geo.radii?.[k] || geo.R;
      const d = Math.hypot(x - geo.c[k].x, y - geo.c[k].y);
      if (d <= rk * 1.06 && d < bestDist) {
        best = k;
        bestDist = d;
      }
    }
    return best;
  }

  function updateDragVisuals(sourcePlatform, px, py, target) {
    const geo = state.geo;
    if (!geo) return;
    const svgTether = $("svgTether");
    const origin = geo.c[sourcePlatform] || geo.G;
    const strokeCol = target && target !== "core" ? PINFO[target].color : PINFO[sourcePlatform]?.color || "#38bdf8";

    svgTether.innerHTML = "";
    svgTether.appendChild(
      svgEl("path", {
        d: quadArcPath(origin.x, origin.y, px, py, 0.18),
        stroke: strokeCol,
        class: "tether-arc",
      }),
    );

    PKEYS.forEach((k) => {
      const hot = target === k;
      $(`ring-in-${k}`)?.classList.toggle("hot", hot);
      $(`ring-out-${k}`)?.classList.toggle("hot", hot);
      $(`cluster-${k}`)?.classList.toggle("hot", hot);
    });
    $("surfaceOrb")?.classList.toggle("hot", target === "core");

    const badge = $("dropBadge");
    if (target === "core") {
      badge.textContent = "释放 → 进入三端协同模式（自动分流）";
      badge.style.left = `${geo.G.x}px`;
      badge.style.top = `${geo.G.y - 54}px`;
      badge.classList.remove("hidden");
    } else if (target && target !== sourcePlatform) {
      badge.textContent = `释放 → 增量提炼摘要并用 ${PINFO[target].label} 打开`;
      badge.style.left = `${geo.c[target].x}px`;
      badge.style.top = `${geo.c[target].y - 38}px`;
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
  }

  function clearDragVisuals() {
    $("svgTether").innerHTML = "";
    $("dropBadge").classList.add("hidden");
    PKEYS.forEach((k) => {
      $(`ring-in-${k}`)?.classList.remove("hot");
      $(`ring-out-${k}`)?.classList.remove("hot");
      $(`cluster-${k}`)?.classList.remove("hot");
    });
    $("surfaceOrb")?.classList.remove("hot");
  }

  function attachDraggable(el, session, getOriginPos, isFromDrawer = false) {
    let startX = 0;
    let startY = 0;
    let moved = false;
    let ghost = null;
    let origLeft = 0;
    let origTop = 0;

    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      el.setPointerCapture(e.pointerId);
      $("starTooltip").classList.add("hidden");
      startX = e.clientX;
      startY = e.clientY;
      moved = false;
      const pos = getOriginPos();
      origLeft = pos.x;
      origTop = pos.y;
      state.dragging = { session };
    });

    el.addEventListener("pointermove", (e) => {
      if (!state.dragging || state.dragging.session.sessionId !== session.sessionId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!moved && Math.hypot(dx, dy) > 6) {
        moved = true;
        if (isFromDrawer || el.classList.contains("star-node")) {
          ghost = document.createElement("div");
          ghost.className = "g-pin dragging";
          ghost.style.position = "fixed";
          ghost.innerHTML = `<span class="pin-dots"><i style="background:${PINFO[session.platform]?.color || "#38bdf8"}"></i></span><span class="pin-title">${esc(sessionTitle(session))}</span>`;
          document.body.appendChild(ghost);
        } else {
          el.classList.add("dragging");
        }
      }
      if (!moved) return;

      const curX = ghost ? e.clientX : origLeft + dx;
      const curY = ghost ? e.clientY : origTop + dy;
      if (ghost) {
        ghost.style.left = `${curX}px`;
        ghost.style.top = `${curY}px`;
      } else {
        el.style.left = `${curX}px`;
        el.style.top = `${curY}px`;
      }
      const target = detectDropTarget(curX, curY);
      updateDragVisuals(session.platform, curX, curY, target);
    });

    el.addEventListener("pointerup", async (e) => {
      if (!state.dragging || state.dragging.session.sessionId !== session.sessionId) return;
      state.dragging = null;
      clearDragVisuals();
      if (ghost) {
        ghost.remove();
        ghost = null;
      }
      el.classList.remove("dragging");

      if (!moved) {
        setDetailOpen({ type: "session", id: session.sessionId });
        return;
      }

      const dropX = isFromDrawer || el.classList.contains("star-node") ? e.clientX : origLeft + (e.clientX - startX);
      const dropY = isFromDrawer || el.classList.contains("star-node") ? e.clientY : origTop + (e.clientY - startY);
      const target = detectDropTarget(dropX, dropY);

      if (target === "core") {
        triggerRipple(state.geo.G.x, state.geo.G.y, "#38bdf8");
        startOrchestrate(session);
        renderConstellation();
        return;
      }

      if (target && target !== session.platform) {
        triggerRipple(state.geo.c[target].x, state.geo.c[target].y, PINFO[target].color);
        await triggerOpenSession(session.sessionId, target);
        return;
      }

      renderConstellation();
    });
  }

  /* -------------------- Transparent Proof Receipt Drawer ("真的转移过去了吗？") -------------------- */

  function setProofOpen(receipt, openResult = null) {
    state.proofReceipt = receipt || null;
    state.proofOpenResult = openResult || null;
    const drawer = $("proofDrawer");
    if (!drawer) return;
    if (!state.proofReceipt) {
      drawer.classList.add("hidden");
      if (state.view === "canvas") renderConstellation();
      return;
    }
    renderProofDrawer(state.proofReceipt, state.proofOpenResult);
    drawer.classList.remove("hidden");
    if (state.view === "canvas") renderConstellation();
  }

  function renderProofDrawer(receipt, openResult) {
    const body = $("proofBody");
    const titleEl = $("proofTitle");
    if (!body || !receipt) return;

    const modeLabel =
      receipt.mode === "native_hydrated"
        ? (receipt.verified ? "原生文件已校验" : "原生文件未完全通过")
        : receipt.mode === "api_seeded"
          ? "API 已返回会话 · 内容待核验"
          : receipt.mode === "local_handoff" ? "本地交接 · 目标待核验" : "预览 · 目标原生历史未写入";
    if (titleEl) {
      titleEl.textContent = `${providerLabel(receipt.sourcePlatform)} → ${providerLabel(receipt.targetPlatform)} 核验凭证`;
    }

    const sizeStr = receipt.artifactBytes
      ? receipt.artifactBytes >= 1024
        ? `${(receipt.artifactBytes / 1024).toFixed(1)} KB`
        : `${receipt.artifactBytes} B`
      : "未落盘";

    const samplesHtml =
      receipt.l1Samples && receipt.l1Samples.length > 0
        ? receipt.l1Samples
            .map((s) => {
              const role = s.role === "user" ? "你" : providerLabel(receipt.sourcePlatform);
              return `<div class="proof-sample"><b>#T${esc(s.index)} ${esc(role)}</b>${esc(s.snippet)}</div>`;
            })
            .join("")
        : `<div class="proof-sample">该会话暂无可抽样对话轮次。</div>`;

    const filesHtml =
      receipt.preservedFiles && receipt.preservedFiles.length > 0
        ? `<div class="file-chips">${receipt.preservedFiles.map((f) => `<span class="file-chip">${esc(f)}</span>`).join("")}</div>`
        : `<span style="color:var(--muted);font-size:11.5px">当前会话无未提交改动文件记录。</span>`;

    const sampleTurn = receipt.l3SampleTurnIndex || 1;
    const cmdText = openResult?.cliLaunchCommand || openResult?.resumePrompt || "";

    body.innerHTML = `
      <div class="proof-kpi-grid">
        <div class="proof-kpi">
          <strong>${receipt.nativeFormatValid ? `${esc(receipt.l1ExactMatchPct)}%` : "待核验"}</strong>
          <span>L1 全文与顺序一致 (${esc(receipt.l1WrittenTurns)}/${esc(receipt.l1RequestedTurns)} 条)${receipt.l1TruncatedCount ? ` · 已截断 ${esc(receipt.l1TruncatedCount)} 条` : ""}</span>
        </div>
        <div class="proof-kpi">
          <strong>${esc(receipt.fileRetentionPct)}%</strong>
          <span>交接中提及的文件路径 (${esc(receipt.preservedFilesCount)}/${esc(receipt.sourceFilesCount)})</span>
        </div>
        <div class="proof-kpi">
          <strong>省 ${esc(receipt.compressionPct)}%</strong>
          <span>注入 ${esc(receipt.totalInjectedTokens)} tok</span>
        </div>
      </div>

      <div class="proof-card">
        <div class="proof-card-head">
          <span>1. 磁盘与原生协议核验</span>
          <span class="compression-tag">${esc(modeLabel)}</span>
        </div>
        <div>${esc(receipt.nativeFormatNote)}</div>
        ${
          receipt.artifactPath
            ? `<div class="proof-path">${esc(receipt.artifactPath)}</div>
               <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:11.5px;color:var(--muted)">
                 <span>实测 ${esc(sizeStr)}${receipt.artifactSha256Short ? ` · SHA-256 ${esc(receipt.artifactSha256Short)}` : ""}</span>
                 <button type="button" class="subtle-btn" style="padding:3px 9px;font-size:11.5px" data-copy-raw="${esc(receipt.artifactPath)}">复制落盘路径</button>
               </div>`
            : ""
        }
        ${
          cmdText
            ? `<button type="button" class="subtle-btn" style="padding:5px 10px;font-size:12px;width:fit-content" data-copy-raw="${esc(cmdText)}">复制官方恢复命令</button>`
            : ""
        }
      </div>

      <div class="proof-card">
        <div class="proof-card-head">
          <span>2. 最近对话 L1 原样实录对照</span>
          <span style="font-size:11px;color:var(--muted)">共 ${esc(receipt.totalTurns)} 轮</span>
        </div>
        <div class="proof-sample-list">${samplesHtml}</div>
      </div>

      <div class="proof-card">
        <div class="proof-card-head">
          <span>3. L3 归档现场抽查</span>
          <span style="font-size:11px;color:var(--muted)">远期压缩 ${esc(receipt.l2DistantTurns)} 轮</span>
        </div>
        ${filesHtml}
        <button type="button" class="primary-btn" style="padding:6px 11px;font-size:12px;width:fit-content"
          data-recall-turn="${esc(sampleTurn)}"
          data-recall-packet="${esc(receipt.packetId)}"
          data-recall-session="${esc(receipt.sourceSessionId || "")}"
          data-recall-root="${esc(receipt.projectRoot || state.projectRoot)}">
          🔍 现场抽查第 #T${esc(sampleTurn)} 轮早期原文
        </button>
        <div id="proofRecallBox" class="proof-recall-box hidden"></div>
      </div>

      ${receipt.honestCaveat ? `<div class="proof-caveat"><strong>透明边界提示：</strong>${esc(receipt.honestCaveat)}</div>` : ""}
    `;
  }

  /* -------------------- 1-Click Open & Orchestrate -------------------- */

  async function triggerOpenSession(sessionId, target, triggerBtn, editedMarkdown) {
    const origText = triggerBtn?.textContent;
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = "核验打开中…";
    }
    try {
      const res = await api("/api/sessions/open", {
        method: "POST",
        body: { sessionId, target, editedMarkdown },
      });
      const r = res.result || {};
      showToast(r.actionSummary || `已用 ${providerLabel(target)} 打开`, 5400);

      const area = $("detailResultArea");
      if (area && (r.cliLaunchCommand || r.resumePrompt)) {
        const text = r.cliLaunchCommand || r.resumePrompt;
        area.innerHTML = `<div class="prompt-box">
          <code>${esc(text)}</code>
          <button type="button" class="subtle-btn" data-copy-raw="${esc(text)}">复制命令/口令</button>
        </div>`;
      }
      if (r.receipt) {
        setDetailOpen(null);
        setProofOpen(r.receipt, r);
      }
      await refreshData();
    } catch (err) {
      showToast(`打开失败：${err.message}`, 4500);
      renderConstellation();
    } finally {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = origText;
      }
    }
  }

  function startOrchestrate(s) {
    state.orchestrate = { sessionId: s.sessionId, title: sessionTitle(s) };
    state.turns.push({
      role: "assistant",
      content: `**三端协同已激活** ·「${state.orchestrate.title}」\n\n直接告诉我任务目标，我会先写共享「接口契约」，再按特长与剩余额度拆给 **Claude Code（后端） / Codex（前端） / Antigravity（设计验收）** 并各自开独立 Git 分支，互不覆盖。`,
      choices: [{ label: "退出协同模式", action: "exit_orch" }],
    });
    renderDialogue();
    setChatOpen(true);
  }

  function renderLaneBar() {
    const bar = $("laneBar");
    if (!bar) return;
    const statusMap = { pending: "待办", in_progress: "进行中", review: "待审", done: "完成", blocked: "受阻", failed: "失败" };
    bar.innerHTML = state.lanes
      .slice(0, 6)
      .map(
        (l) =>
          `<span class="lane-chip"><b>${esc(providerLabel(l.owner))}</b>${esc(l.title.replace("[协同] ", ""))} · ${esc(statusMap[l.status] || l.status)}${l.branch ? ` · ${esc(l.branch)}` : ""}</span>`,
      )
      .join("");
  }

  /* -------------------- List Fallback View -------------------- */

  function renderCounts() {
    const all = state.sessions.length;
    const codex = state.sessions.filter((s) => (s.platforms || [s.platform]).includes("codex")).length;
    const agy = state.sessions.filter((s) => (s.platforms || [s.platform]).includes("antigravity")).length;
    const claude = state.sessions.filter((s) => (s.platforms || [s.platform]).includes("claude")).length;

    $("liveCountPill").textContent = `${all} 会话`;
    $("pillCountAll").textContent = String(all);
    $("pillCountCodex").textContent = String(codex);
    $("pillCountAgy").textContent = String(agy);
    $("pillCountClaude").textContent = String(claude);
    $("navCountAll").textContent = String(all);
    $("navCountCodex").textContent = String(codex);
    $("navCountAgy").textContent = String(agy);
    $("navCountClaude").textContent = String(claude);
  }

  function renderSessionList() {
    const container = $("sessionList");
    const q = state.searchText.trim().toLowerCase();
    const filtered = state.sessions.filter((s) => {
      if (state.platformFilter !== "all" && !(s.platforms || [s.platform]).includes(state.platformFilter)) return false;
      return matchesSearch(s, q);
    });

    document.querySelectorAll("[data-platform-filter]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-platform-filter") === state.platformFilter);
    });

    if (filtered.length === 0) {
      container.innerHTML = `<p style="color:var(--muted);text-align:center;padding:36px 0">没有匹配的会话。</p>`;
      return;
    }

    container.innerHTML = filtered
      .map((s) => {
        const sid = s.sessionId;
        const title = sessionTitle(s);
        const badgeCls = s.platform === "codex" ? "codex" : s.platform === "antigravity" ? "antigravity" : "";
        const openBtn = (target, label) => {
          const isNative = s.platform === target;
          return `<button type="button" class="open-target-btn ${isNative ? "is-native" : ""}" data-open-session="${esc(sid)}" data-target="${target}">${esc(label)}打开</button>`;
        };
        return `<article class="session-row">
          <button type="button" class="session-row-main" data-preview-session="${esc(sid)}">
            <div class="session-row-meta">
              <span class="tile-badge ${badgeCls}">${esc(providerLabel(s.platform))}</span>
              <span>${esc(folderName(s.projectRoot))}</span>
              <span>· ${esc(relativeTime(s.updatedAt))}</span>
            </div>
            <h2 class="session-row-title">${esc(title)}</h2>
            <p class="session-row-preview">${esc(cleanText(s.preview || s.projectRoot, 110))}</p>
          </button>
          <div class="open-btn-group">
            ${openBtn("codex", "Codex")}
            ${openBtn("antigravity", "Antigravity")}
            ${openBtn("claude", "Claude Code")}
          </div>
        </article>`;
      })
      .join("");
  }

  /* -------------------- Floating Summary / Entity Workbench -------------------- */

  async function renderDetailPanel() {
    const panel = $("detailPanel");
    const item = state.detailItem;
    if (!item) return;

    if (item.type === "session") {
      const s = state.sessions.find((x) => x.sessionId === item.id);
      if (!s) return setDetailOpen(null);
      const sid = s.sessionId;
      const title = sessionTitle(s);
      const rec = s.recommendation;
      const previewTarget = item.targetPlatform || rec?.target || (s.platform === "codex" ? "antigravity" : "codex");
      const cacheKey = `${sid}:${previewTarget}`;
      const cached = state.previewCache.get(cacheKey);

      panel.innerHTML = `
        <div class="detail-topbar">
          <button type="button" class="surface-back" data-action="close-detail">← 返回星图</button>
          <span class="tile-badge ${s.platform === "codex" ? "codex" : s.platform === "antigravity" ? "antigravity" : ""}">${esc(providerLabel(s.platform))} 会话</span>
        </div>
        <h2 class="detail-title">${esc(title)}</h2>
        <p class="detail-meta">目录：${esc(s.projectRoot || state.projectRoot)} · 更新于 ${esc(relativeTime(s.updatedAt))}</p>

        <div class="summary-box">
          <div class="summary-box-head">
            <strong>⚡ 智能路由建议：${rec ? `推荐转给 ${esc(providerLabel(rec.target))}（${esc(rec.reason)}）` : "已就绪"}</strong>
            <span id="detailCompression" class="compression-tag">${cached ? esc(cached.badge) : "正在 0 Token 编译摘要…"}</span>
          </div>
          <div id="detailFiles" class="file-chips">${(cached?.files || []).map((f) => `<span class="file-chip">${esc(f)}</span>`).join("")}</div>
        </div>

        <textarea id="portablePacketEditor" class="entity-editor" aria-label="可微调的交接摘要">${esc(cached ? cached.markdown : "正在编译高信息密度摘要包…")}</textarea>
        <div id="detailResultArea"></div>

        <div class="detail-actions">
          ${
            rec
              ? `<button type="button" class="primary-btn" data-detail-open="${esc(sid)}" data-target="${esc(rec.target)}">⚡ 智能推荐：用 ${esc(providerLabel(rec.target))} 打开</button>`
              : ""
          }
          ${(["codex", "antigravity", "claude"])
            .filter((p) => !rec || p !== rec.target)
            .map(
              (p) =>
                `<button type="button" class="subtle-btn" data-detail-open="${esc(sid)}" data-target="${p}">用 ${esc(providerLabel(p))} 打开</button>`,
            )
            .join("")}
          <button type="button" class="subtle-btn" id="openProofPreviewBtn" data-open-proof="${esc(cacheKey)}">🔍 透明核验还原度</button>
        </div>
      `;

      if (!cached) {
        try {
          const res = await api("/api/handoff/compile", {
            method: "POST",
            body: { sessionId: sid, targetPlatform: previewTarget, tokenBudget: 1000 },
          });
          const p = res.packet;
          const t = res.tiered;
          const badge = t
            ? `L1 原样还原 ${t.l1VerbatimCount} 轮 · L2 远期摘要 ${t.l2DistantCount} 轮 · 省 ${t.compressionPct}% · L3 全量归档`
            : `${p.isDeltaMode ? "增量 · " : ""}${p.packetTokens} tok · 省 ${p.compressionPct}%`;
          state.previewCache.set(cacheKey, { badge, markdown: p.markdown, files: p.modifiedFiles || [], receipt: res.receipt });
          if (state.detailItem?.id === sid) {
            if ($("detailCompression")) $("detailCompression").textContent = badge;
            if ($("portablePacketEditor")) $("portablePacketEditor").value = p.markdown;
            if ($("detailFiles")) $("detailFiles").innerHTML = (p.modifiedFiles || []).map((f) => `<span class="file-chip">${esc(f)}</span>`).join("");
          }
        } catch (err) {
          if ($("detailCompression")) $("detailCompression").textContent = `预览失败：${err.message}`;
        }
      }
      return;
    }

    if (item.type === "handoff-doc") {
      const doc = state.entities?.handoffDoc || {};
      panel.innerHTML = `
        <div class="detail-topbar">
          <button type="button" class="surface-back" data-action="close-detail">← 返回星图</button>
          <span class="tile-badge antigravity">HANDOFF_LATEST.md · ${doc.capsuleTokens ?? 0} tok</span>
        </div>
        <h2 class="detail-title">项目活体交接单</h2>
        <p class="detail-meta">${esc(doc.path || "")}</p>
        <textarea id="handoffDocEditor" class="entity-editor">${esc(doc.content || "")}</textarea>
        <div class="detail-actions">
          <button type="button" class="primary-btn" data-action="save-handoff-doc">保存到磁盘</button>
          <button type="button" class="subtle-btn" data-action="copy-handoff-doc">复制全文</button>
        </div>
      `;
      return;
    }

    if (item.type === "switchboard") {
      const agents = state.data?.agents || [];
      const doctor = state.data?.doctor?.mcpRegistrations || [];
      const docMap = new Map(doctor.map((d) => [d.client, d]));
      panel.innerHTML = `
        <div class="detail-topbar">
          <button type="button" class="surface-back" data-action="close-detail">← 返回星图</button>
          <span class="tile-badge">三端接入与额度</span>
        </div>
        <h2 class="detail-title">Codex · Antigravity · Claude Code 接入状态</h2>
        <div class="switch-detail-list">
          ${agents
            .filter((a) => PKEYS.includes(a.id))
            .map((ag) => {
              const doc = docMap.get(ag.id);
              const pct = ag.windowPrediction?.usagePct ?? 0;
              return `<div class="switch-detail-item">
                <div class="switch-detail-info">
                  <strong>${esc(providerLabel(ag.id))} · ${doc?.configured ? "MCP 已接入" : "待接入"}</strong>
                  <small>${esc(doc?.configPath || "")} · 5 小时窗口已用 ${pct}%</small>
                </div>
              </div>`;
            })
            .join("")}
        </div>
        <div class="detail-actions">
          <button type="button" class="primary-btn" data-action="install-mcp">${state.safeDemo ? "预演三端接入" : "一键补全三端 MCP 接入"}</button>
        </div>
      `;
    }
  }

  /* -------------------- Centered Q&A & Orchestration -------------------- */

  function renderDialogue() {
    const scroll = $("dialogueScroll");
    scroll.innerHTML = state.turns
      .map((turn, idx) => {
        const isLast = idx === state.turns.length - 1;
        if (turn.role === "user") return `<div class="turn-group"><div class="user-turn">${esc(turn.content)}</div></div>`;
        const choicesHtml =
          isLast && turn.choices?.length
            ? `<div class="paper-choices">${turn.choices
                .map((c, cIdx) => `<button type="button" data-choice-turn="${idx}" data-choice-idx="${cIdx}">${esc(c.label)}</button>`)
                .join("")}</div>`
            : "";
        return `<div class="turn-group"><div class="assistant-turn">${renderRichMarkdown(turn.content)}</div>${choicesHtml}</div>`;
      })
      .join("");
    scroll.scrollTop = scroll.scrollHeight;
  }

  async function askQuestion(rawText) {
    const query = String(rawText ?? "").trim();
    if (state.busy) return;
    if (!query) {
      const top = state.sessions[0];
      const rec = top?.recommendation;
      state.turns.push({
        role: "assistant",
        content: `直接说你要做什么，我会自动判断是**交给最合适的一个平台**，还是**自动拆成多端并行协同**（全程 ≤ 3 次点击）。`,
        choices: [
          ...(top && rec
            ? [
                {
                  label: `⚡ 智能接力「${sessionTitle(top).slice(0, 12)}」→ ${providerLabel(rec.target)}`,
                  action: "exec_open",
                  sessionId: top.sessionId,
                  target: rec.target,
                },
              ]
            : []),
          { label: "⚡ 复杂任务：后端 + 前端自动分工", prompt: "帮我做一个订单模块：后端接口逻辑 + 前端交互页面 + 测试验收" },
          { label: "查三端剩余额度", prompt: "看看现在哪个平台额度还够用" },
        ],
      });
      renderDialogue();
      return;
    }

    state.turns.push({ role: "user", content: query });
    renderDialogue();
    state.busy = true;
    $("chatSubmitBtn").disabled = true;
    try {
      if (state.orchestrate) {
        const res = await api("/api/orchestrate", {
          method: "POST",
          body: { sessionId: state.orchestrate.sessionId, query },
        });
        const r = res.result;
        const lines = r.lanes.map(
          (l) => `- **${providerLabel(l.platform)}** · ${l.label}${l.branch ? `（分支 \`${l.branch}\`）` : ""}：${l.note || l.reason}`,
        );
        state.turns.push({
          role: "assistant",
          content: `${r.dryRun ? "（演示模式，仅预演未实际拉起）" : "已自动分流并开工"}：\n\n${lines.join("\n")}\n\n共享接口契约已写入黑板，各泳道开工前会先对齐契约。`,
          choices: [
            { label: "收起看星图", action: "dismiss_chat" },
            { label: "退出协同模式", action: "exit_orch" },
          ],
        });
        renderDialogue();
        await refreshData();
        return;
      }

      // Pure quota/search questions go to /api/ask; task/handoff/routing naturally flow through /api/smart-route
      const isPureStatus = /^(?:看看|查|检查).{0,8}(?:额度|余量|接入|健康|mcp)/i.test(query);
      if (isPureStatus) {
        const res = await api("/api/ask", {
          method: "POST",
          body: { query, projectRoot: state.projectRoot || undefined },
        });
        state.turns.push({ role: "assistant", content: res.answer || "已处理。", choices: res.choices || [] });
        renderDialogue();
        return;
      }

      const routed = await api("/api/smart-route", {
        method: "POST",
        body: { query, projectRoot: state.projectRoot || undefined },
      });
      if (Array.isArray(routed.highlightPlatforms)) {
        PKEYS.forEach((k) => {
          const hot = routed.highlightPlatforms.includes(k);
          $(`ring-in-${k}`)?.classList.toggle("hot", hot);
          $(`cluster-${k}`)?.classList.toggle("hot", hot);
        });
      }
      state.turns.push({
        role: "assistant",
        content: routed.answer || "已为你规划好智能路由。",
        choices: routed.choices || [],
      });
      renderDialogue();
    } catch (err) {
      state.turns.push({ role: "assistant", content: `暂时无法完成：${err.message}` });
      renderDialogue();
    } finally {
      state.busy = false;
      $("chatSubmitBtn").disabled = false;
    }
  }

  /* -------------------- Data & Events -------------------- */

  async function refreshData(bypassCache = false) {
    const [st, sess, ent, ln] = await Promise.all([
      api("/api/state"),
      api(`/api/sessions/all?limit=30${bypassCache ? "&fresh=1" : ""}`),
      api("/api/entities"),
      api("/api/lanes").catch(() => ({ lanes: [] })),
    ]);
    state.data = st;
    state.entities = ent;
    state.projectRoot = st.projectRoot;
    state.safeDemo = Boolean(st.safeDemo);
    state.sessions = sess.sessions || [];
    state.lanes = ln.lanes || [];
    $("demoPill").classList.toggle("hidden", !state.safeDemo);
    renderCounts();
    if (state.view === "canvas") {
      renderConstellation();
      renderPlanetDrawer();
    } else {
      renderSessionList();
    }
  }

  function bindEvents() {
    $("authForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      $("authError").classList.add("hidden");
      try {
        await api("/api/auth/login", { method: "POST", body: { token: $("authTokenInput").value } });
        $("authGate").classList.add("hidden");
        await bootstrap();
      } catch (err) {
        $("authError").textContent = err.message;
        $("authError").classList.remove("hidden");
      }
    });

    $("sessionSearchInput").addEventListener("input", (e) => {
      state.searchText = e.target.value;
      if (state.view === "canvas") {
        renderConstellation();
        renderPlanetDrawer();
      } else {
        renderSessionList();
      }
    });

    $("refreshSessionsBtn").addEventListener("click", async () => {
      await refreshData(true);
      showToast(`已刷新：共 ${state.sessions.length} 个三平台会话`);
    });

    $("closeDrawerBtn").addEventListener("click", () => setFocusPlanet(""));
    $("closeProofBtn")?.addEventListener("click", () => setProofOpen(null));

    $("chatForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const val = $("chatInput").value.trim();
      if (!val) return;
      $("chatInput").value = "";
      askQuestion(val);
    });

    $("surfaceDismiss").addEventListener("click", () => setChatOpen(false));
    $("peekWallBtn").addEventListener("click", () => setChatOpen(false));

    const orb = $("surfaceOrb");
    orb.addEventListener("click", () => {
      clearTimeout(state.orbHoverTimer);
      setChatOpen(true);
    });
    orb.addEventListener("pointerenter", (e) => {
      if (e.pointerType === "mouse" && !state.dragging) {
        state.orbHoverTimer = setTimeout(() => setChatOpen(true), 480);
      }
    });
    orb.addEventListener("pointerleave", () => clearTimeout(state.orbHoverTimer));

    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if ($("edgeNav").getAttribute("data-open") === "true") setNavOpen(false);
      else if (state.chatOpen) setChatOpen(false);
      else if (state.detailItem) setDetailOpen(null);
      else if (state.proofReceipt) setProofOpen(null);
      else if (state.focusPlanet) setFocusPlanet("");
    });

    $("edgeStrip").addEventListener("pointerenter", (e) => {
      if (e.pointerType === "mouse") setNavOpen(true);
    });
    $("edgeNav").addEventListener("pointerleave", (e) => {
      if (e.pointerType === "mouse") setNavOpen(false);
    });
    $("navToggleInline").addEventListener("click", () => {
      setNavOpen($("edgeNav").getAttribute("data-open") !== "true");
    });
    $("navCloseBtn").addEventListener("click", () => setNavOpen(false));
    $("navOpenChatBtn").addEventListener("click", () => {
      setNavOpen(false);
      setChatOpen(true);
    });
    $("openHandoffDocBtn").addEventListener("click", () => {
      setNavOpen(false);
      setDetailOpen({ type: "handoff-doc", id: "latest" });
    });
    $("openSwitchboardBtn").addEventListener("click", () => {
      setNavOpen(false);
      setDetailOpen({ type: "switchboard", id: "clients" });
    });

    document.addEventListener("click", async (e) => {
      const vb = e.target.closest("[data-view-btn]");
      if (vb) {
        setView(vb.getAttribute("data-view-btn"));
        return;
      }

      const fb = e.target.closest("[data-focus-btn]");
      if (fb) {
        const target = fb.getAttribute("data-focus-btn");
        setNavOpen(false);
        if (state.view !== "canvas") setView("canvas");
        state.focusPlanet = "";
        if (target) setFocusPlanet(target);
        else {
          $("workspaceSurface").setAttribute("data-focus-planet", "");
          renderConstellation();
          renderPlanetDrawer();
        }
        return;
      }

      const pf = e.target.closest("[data-platform-filter]");
      if (pf) {
        state.platformFilter = pf.getAttribute("data-platform-filter");
        renderSessionList();
        return;
      }

      const openBtn = e.target.closest("[data-open-session]");
      if (openBtn) {
        await triggerOpenSession(openBtn.getAttribute("data-open-session"), openBtn.getAttribute("data-target"), openBtn);
        return;
      }

      const detailOpenBtn = e.target.closest("[data-detail-open]");
      if (detailOpenBtn) {
        await triggerOpenSession(
          detailOpenBtn.getAttribute("data-detail-open"),
          detailOpenBtn.getAttribute("data-target"),
          detailOpenBtn,
          $("portablePacketEditor")?.value,
        );
        return;
      }

      const previewBtn = e.target.closest("[data-preview-session]");
      if (previewBtn) {
        setDetailOpen({ type: "session", id: previewBtn.getAttribute("data-preview-session") });
        return;
      }

      const copyRaw = e.target.closest("[data-copy-raw]");
      if (copyRaw) {
        copyText(copyRaw.getAttribute("data-copy-raw"));
        return;
      }

      const proofPreviewBtn = e.target.closest("[data-open-proof]");
      if (proofPreviewBtn) {
        const cached = state.previewCache.get(proofPreviewBtn.getAttribute("data-open-proof"));
        if (cached?.receipt) {
          setDetailOpen(null);
          setProofOpen(cached.receipt, null);
        } else {
          showToast("正在生成透明核验数据，请稍候 1 秒再点");
        }
        return;
      }

      const recallBtn = e.target.closest("[data-recall-turn]");
      if (recallBtn) {
        const turnIdx = Number(recallBtn.getAttribute("data-recall-turn") || "1");
        const packetId = recallBtn.getAttribute("data-recall-packet") || "";
        const sessionId = recallBtn.getAttribute("data-recall-session") || "";
        const projectRoot = recallBtn.getAttribute("data-recall-root") || state.projectRoot;
        const box = $("proofRecallBox");
        recallBtn.disabled = true;
        recallBtn.textContent = "正在回查归档原文…";
        try {
          const res = await api("/api/handoff/recall", {
            method: "POST",
            body: { packetId, sessionId, projectRoot, turnIndices: [turnIdx] },
          });
          const turn = res.recalled?.turns?.[0];
          if (box) {
            box.classList.remove("hidden");
            if (turn) {
              box.textContent = `[实测回查成功 · #T${turn.index} (${turn.role})]\n${turn.text.slice(0, 600)}${turn.text.length > 600 ? "\n…（完整原文已验证可读）" : ""}`;
            } else {
              box.textContent = "该轮次不在当前归档中（可能为全量 L1 会话，无需回查）。";
            }
          }
          recallBtn.textContent = `✓ 已现场取回 #T${turnIdx} 原文`;
        } catch (err) {
          if (box) {
            box.classList.remove("hidden");
            box.textContent = `回查失败：${err.message}`;
          }
          recallBtn.textContent = `重试抽查 #T${turnIdx}`;
        } finally {
          recallBtn.disabled = false;
        }
        return;
      }

      const choiceBtn = e.target.closest("[data-choice-turn]");
      if (choiceBtn) {
        const c = state.turns[Number(choiceBtn.getAttribute("data-choice-turn"))]?.choices?.[Number(choiceBtn.getAttribute("data-choice-idx"))];
        if (!c) return;
        if (c.action === "dismiss_chat") {
          setChatOpen(false);
        } else if (c.action === "exec_open" && c.sessionId && c.target) {
          setChatOpen(false);
          if (state.geo?.c?.[c.target]) triggerRipple(state.geo.c[c.target].x, state.geo.c[c.target].y, PINFO[c.target].color);
          await triggerOpenSession(c.sessionId, c.target);
        } else if (c.action === "exec_orchestrate" && c.sessionId && c.query) {
          const res = await api("/api/orchestrate", {
            method: "POST",
            body: { sessionId: c.sessionId, query: c.query },
          });
          const r = res.result;
          const lines = r.lanes.map(
            (l) => `- **${providerLabel(l.platform)}** · ${l.label}${l.branch ? `（分支 \`${l.branch}\`）` : ""}：${l.note || l.reason}`,
          );
          state.turns.push({
            role: "assistant",
            content: `${r.dryRun ? "（演示模式，仅预演未实际拉起）" : "已一步拉起多端并行协同"}：\n\n${lines.join("\n")}\n\n画布下方已挂出实时泳道条。`,
            choices: [{ label: "收起看星图", action: "dismiss_chat" }],
          });
          renderDialogue();
          await refreshData();
        } else if (c.action === "exit_orch") {
          state.orchestrate = null;
          state.turns.push({ role: "assistant", content: "已退出协同模式，回到智能路由。" });
          renderDialogue();
        } else if (c.prompt) {
          askQuestion(c.prompt);
        }
        return;
      }

      const actBtn = e.target.closest("[data-action]");
      if (!actBtn) return;
      const act = actBtn.getAttribute("data-action");
      if (act === "close-detail") setDetailOpen(null);
      else if (act === "save-handoff-doc") {
        await api("/api/entities/handoff", {
          method: "POST",
          body: { projectRoot: state.projectRoot, action: "save_note", content: $("handoffDocEditor")?.value || "" },
        });
        showToast("已保存到 HANDOFF_LATEST.md");
        await refreshData();
      } else if (act === "copy-handoff-doc") {
        copyText($("handoffDocEditor")?.value || "", "已复制交接单全文");
      } else if (act === "install-mcp") {
        await api("/api/install", { method: "POST", body: { dryRun: state.safeDemo } });
        showToast(state.safeDemo ? "已完成安全预演" : "三端 MCP 接入已检查补全");
        await refreshData();
        renderDetailPanel();
      }
    });

    window.addEventListener("resize", () => {
      if (state.view === "canvas") {
        renderConstellation();
        renderPlanetDrawer();
      }
    });
  }

  async function bootstrap() {
    setView(state.view);
    await refreshData();
    if (state.turns.length === 0) await askQuestion("");
    setChatOpen(false);
  }

  async function init() {
    initTheme();
    bindEvents();
    try {
      const auth = await api("/api/auth/status");
      state.safeDemo = Boolean(auth.safeDemo);
      if (auth.authRequired && !auth.authenticated) {
        $("authGate").classList.remove("hidden");
        return;
      }
      await bootstrap();
    } catch (err) {
      showToast(`初始化失败：${err.message}`);
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
