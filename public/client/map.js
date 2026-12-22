'use strict';

// The map view: layout, drawing and input on a canvas.

function toggleGraphSettings(open) {
  $('graph-settings').hidden = !open;
  $('graph-settings-toggle').setAttribute('aria-expanded', String(open));
  if (open) $('graph-settings').querySelector('select')?.focus();
}

function setGraphPref(key, value) {
  graphPrefs = { ...graphPrefs, [key]: value };
  rememberPrefs({ graphPrefs }, true);
  if (['nodeScale', 'repulsion', 'linkForce', 'haloScale'].includes(key)) {
    for (const n of graphNodes) n.r = radius(n);
    resolveNebulaOverlaps(28, Math.max(30, 26 * (graphPrefs.haloScale ?? 1)));
    heatGraph();
  }
  requestGraph();
}

function renderGraphSettings() {
  const slider = (key, label, min, max, step) => {
    const output = el('output', { text: graphPrefs[key], for: 'graph-' + key });
    const control = input(key, graphPrefs[key], { id: 'graph-' + key, type: 'range', min, max, step,
      oninput: event => {
        output.value = event.target.value;
        setGraphPref(key, event.target.valueAsNumber);
      } });
    return el('label', { className: 'field' }, [t(label), control, output]);
  };
  $('graph-settings').replaceChildren(el('h3', { id: 'graph-settings-title', text: t('graph.settingsTitle') }),
    field(t('graph.orbStyle'), select('orbStyle', [['glass', t('graph.orbLiquidGlass')], ['minimal', t('graph.orbMinimal')], ['rings', t('graph.orbRings')]],
      graphPrefs.orbStyle, { onchange: event => setGraphPref('orbStyle', event.target.value) })),
    slider('nodeScale', 'graph.nodeSize', .6, 1.8, .1),
    slider('repulsion', 'graph.repulsion', 40, 260, 5),
    slider('linkForce', 'graph.linkPull', .2, 2, .1),
    slider('labelDensity', 'graph.labelDensity', 0, 2, 1),
    slider('haloScale', 'graph.haloSize', .4, 2.2, .1),
    ...[['showHalos','graph.domainHalos'], ['showArrows','graph.edgeArrows']].map(([key,label]) =>
      check(key, t(label), graphPrefs[key], { change: event => setGraphPref(key, event.target.checked) })),
    el('div', { className: 'actions' }, [
      button(t('graph.relayout'), () => { layoutSeed += .8; rebuildGraph(); }),
      button(t('graph.resetDefaults'), () => {
        graphPrefs = { ...graphDefaults };
        rememberPrefs({ graphPrefs }, true);
        layoutSeed = 0;
        renderGraphSettings();
        rebuildGraph();
      }),
    ]));
}

function renderAtlas() {
  const { nodes, edges } = graphData();
  const domains = unique(all(nodes).map(domainOf)).sort();
  $('atlas-stats').replaceChildren(...[[all(nodes).length, t('atlas.statsSlips')], [all(edges).length, t('atlas.statsLinks')], [domains.length, t('atlas.statsDomains')]].map(([value, label]) =>
    el('div', {}, [el('dt', { text: label }), el('dd', { text: fmt.format(value) })])));
  const focusDomain = graphFilter.domain;
  const featured = unique([...domains.slice(0, 4), focusDomain]);
  $('graph-filters').replaceChildren(
    ...[['', t('atlas.allDomains')], ...featured.map((name) => [name, name])].map(([value, name]) => el('button', {
      type: 'button', className: 'chip', 'aria-pressed': String(focusDomain === value),
      onclick: (event) => {
        graphFilter.domain = value;
        updateGraphFilters();
        [...$('graph-filters').querySelectorAll('button')].find((item) => item.textContent === event.target.textContent)?.focus();
      },
    }, [name])),
    ...(domains.length > featured.length ? [select('graph-domain', [['', t('atlas.moreDomains')], ...domains.filter((name) => !featured.includes(name)).map((name) => [name, name])], '', {
      className: 'filter-select', 'aria-label': localText("More graph domains", "Diğer harita alanları"), onchange: (event) => {
        graphFilter.domain = event.target.value;
        updateGraphFilters();
      },
    })] : []),
    select('graph-kind', [['', t('atlas.allKinds')], ...kinds], graphFilter.kind, {
      className: 'filter-select', 'aria-label': localText("Graph kind", "Kayıt türü"), onchange: (event) => {
        graphFilter.kind = event.target.value;
        updateGraphFilters();
        $('graph-filters').querySelector('[name="graph-kind"]')?.focus();
      },
    }),
  );
  $('graph-note').textContent = [focusDomain, graphFilter.kind].filter(Boolean).join(' / ') || t('atlas.allDomains');
}

function updateGraphFilters() {
  renderAtlas();
  rebuildGraph();
}

function graphSlice() {
  const raw = graphData();
  const nodes = all(raw.nodes).filter((node) => (!graphFilter.domain || domainOf(node) === graphFilter.domain) &&
    (!graphFilter.kind || node.kind === graphFilter.kind));
  const byKey = new Map(nodes.map((node) => [keyOf(node), node]));
  const byId = new Map();
  for (const node of nodes) {
    const id = String(node.id);
    byId.set(id, byId.has(id) ? null : node);
  }
  const match = (id, vault) => vault ? byKey.get(vault + ':' + id) : byId.get(String(id));
  const edges = all(raw.edges).flatMap((edge) => {
    const from = match(edge.fromId, edge.fromVault || edge.vault);
    const to = match(edge.toId, edge.toVault || edge.vault);
    return from && to && from !== to ? [{ ...edge, fromKey: keyOf(from), toKey: keyOf(to) }] : [];
  });
  return { nodes, edges };
}

function canvasExport() {
  const { nodes, edges } = graphSlice();
  const groups = new Map();
  for (const node of nodes) {
    const domain = domainOf(node);
    if (!groups.has(domain)) groups.set(domain, []);
    groups.get(domain).push(node);
  }
  const output = { nodes: [], edges: [] };
  const ids = new Map();
  let y = 0;
  for (const [domain, domainNodes] of groups) {
    const index = output.nodes.length;
    const height = Math.ceil(domainNodes.length / 3) * 175 + 70;
    const color = String((index % 6) + 1);
    output.nodes.push({ id: 'group-' + index, type: 'group', x: 0, y, width: 1080, height, color, label: domain });
    domainNodes.forEach((node, column) => {
      const id = 'slip-' + keyOf(node);
      ids.set(keyOf(node), id);
      output.nodes.push({ id, type: 'text', x: 26 + (column % 3) * 344, y: y + 38 + Math.floor(column / 3) * 175,
        width: 320, height: 146, color, text: '### ' + titleOf(node) + '\n' + keyOf(node) + ' / rev ' + revOf(node) +
          '\n\n' + (node.text || state.detailsByKey?.[keyOf(node)]?.slip?.text || '') });
    });
    y += height + 30;
  }
  output.edges = edges.map((edge, index) => ({ id: 'edge-' + index, fromNode: ids.get(edge.fromKey), toNode: ids.get(edge.toKey),
    toEnd: 'arrow', label: edge.label || edge.edgeKind, color: edge.edgeKind === 'contradicts' ? '2' : edge.edgeKind === 'supersedes' ? '1' : '4' }));
  download('slipdex-lineage.canvas', JSON.stringify(output, null, 2), 'application/json');
}

class SecondOrderDynamics {
  constructor(value) {
    this.value = this.target = value;
    this.velocity = 0;
  }

  step(delta) {
    if (motionReduced()) return this.snap(this.target);
    const frequency = 28;
    const displacement = this.value - this.target;
    const change = this.velocity + frequency * displacement;
    const decay = Math.exp(-frequency * delta);
    this.value = this.target + (displacement + change * delta) * decay;
    this.velocity = (this.velocity - frequency * change * delta) * decay;
    if (Math.abs(this.target - this.value) < 0.0008) this.snap(this.target);
    return this.value;
  }

  snap(value) {
    this.value = this.target = value;
    this.velocity = 0;
    return value;
  }
}

const canvas = $('lineage');
const ctx = canvas.getContext('2d');
const view = { width: 0, height: 0, dpr: 1 };
const zoom = new SecondOrderDynamics(1);
const pan = { x: 0, y: 0 };
const panX = new SecondOrderDynamics(0);
const panY = new SecondOrderDynamics(0);
const camera = { scale: 1, x: 0, y: 0 };
let zoomAnchor = null;
let graphColors = null;
let graphNodes = [];
let graphLinks = [];
let graphGroups = [];
let spotlight = new Set();
let matches = new Set();
let graphQuery = '';
let cooling = 0;
let animatingLight = false;
let layoutSeed = 0;
let packedNodes = new Set();
let mini = null;
let hover = null;
let hoverGroup = null;
let graphSelection = null;
let dragging = null;
let graphFrame = 0;
let lastFrame = 0;
let simulating = false;

function radius(node) {
  const weight = Math.sqrt(node.neighbors.size) * 1.15 + (node.slip.pinned ? 1.1 : 0) + (node.verified ? 0.9 : 0);
  return Math.min(11.5, 4.8 + weight) * graphPrefs.nodeScale;
}

function heatGraph() {
  cooling = 1;
  simulating = graphNodes.length > 0;
  requestGraph();
}

function focusGraph() {
  const current = hover || graphSelection;
  spotlight = new Set();
  if (current) {
    spotlight.add(current);
    for (const first of current.neighbors) {
      spotlight.add(first);
      for (const second of first.neighbors) spotlight.add(second);
    }
  }
  matches = new Set(graphQuery ? graphNodes.filter(node => node.search.includes(graphQuery)) : []);
  animatingLight = true;
  requestGraph();
}

function resizeGraph() {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const width = rect.width;
  const height = rect.height;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (width === view.width && height === view.height && dpr === view.dpr) return;
  Object.assign(view, { width, height, dpr });
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  rebuildGraph();
}

function computeGroupHalos() {
  const hScale = graphPrefs.haloScale ?? 1;
  for (const g of graphGroups) {
    const items = g.nodes;
    if (!items || !items.length) { g.halo = null; continue; }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const n of items) {
      const extent = n.r + (n.verified ? 4.5 : 0);
      if (n.x - extent < minX) minX = n.x - extent;
      if (n.x + extent > maxX) maxX = n.x + extent;
      if (n.y - extent < minY) minY = n.y - extent;
      if (n.y + extent > maxY) maxY = n.y + extent;
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    let maxDist = 0;
    for (const n of items) {
      const edgeDist = Math.hypot(n.x - cx, n.y - cy) + n.r + (n.verified ? 4.5 : 0);
      if (edgeDist > maxDist) maxDist = edgeDist;
    }
    const innerR = Math.max(18 * hScale, maxDist + 10 * hScale);
    const outerR = innerR + 22 * hScale;
    g.halo = { cx, cy, innerR, outerR };
  }
}

function resolveNebulaOverlaps(maxPasses = 16, minGap = 30) {
  const pinnedGroup = dragging?.group || dragging?.node?.group || null;
  let maxMoved = 0;
  for (let pass = 0; pass < maxPasses; pass++) {
    computeGroupHalos();
    let movedThisPass = 0;
    for (let i = 0; i < graphGroups.length; i++) {
      const a = graphGroups[i];
      if (!a.halo) continue;
      for (let j = i + 1; j < graphGroups.length; j++) {
        const b = graphGroups[j];
        if (!b.halo) continue;
        const dx = b.halo.cx - a.halo.cx || 0.01;
        const dy = b.halo.cy - a.halo.cy || 0.01;
        const d = Math.hypot(dx, dy) || 0.01;
        const minDist = a.halo.innerR + b.halo.innerR + minGap;
        if (d >= minDist) continue;
        const overlap = minDist - d + 0.5;
        const nx = dx / d;
        const ny = dy / d;
        const aShare = pinnedGroup === a ? 0 : (pinnedGroup === b ? 1 : 0.5);
        const bShare = 1 - aShare;
        if (aShare > 0) {
          const sx = -nx * overlap * aShare;
          const sy = -ny * overlap * aShare;
          a.x += sx;
          a.y += sy;
          for (const n of a.nodes) { n.x += sx; n.y += sy; }
          movedThisPass = Math.max(movedThisPass, Math.hypot(sx, sy));
        }
        if (bShare > 0) {
          const sx = nx * overlap * bShare;
          const sy = ny * overlap * bShare;
          b.x += sx;
          b.y += sy;
          for (const n of b.nodes) { n.x += sx; n.y += sy; }
          movedThisPass = Math.max(movedThisPass, Math.hypot(sx, sy));
        }
      }
    }
    maxMoved = Math.max(maxMoved, movedThisPass);
    if (movedThisPass < 0.25) break;
  }
  computeGroupHalos();
  return maxMoved;
}

function graphWorldBounds() {
  if (!graphNodes.length) return { minX: 0, maxX: view.width || 1, minY: 0, maxY: view.height || 1 };
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const g of graphGroups) {
    if (!g.halo) continue;
    const pad = graphPrefs.showHalos ? g.halo.outerR : g.halo.innerR;
    minX = Math.min(minX, g.halo.cx - pad);
    maxX = Math.max(maxX, g.halo.cx + pad);
    minY = Math.min(minY, g.halo.cy - pad - 18);
    maxY = Math.max(maxY, g.halo.cy + pad);
  }
  for (const n of graphNodes) {
    minX = Math.min(minX, n.x - n.r - 12);
    maxX = Math.max(maxX, n.x + n.r + 12);
    minY = Math.min(minY, n.y - n.r - 16);
    maxY = Math.max(maxY, n.y + n.r + 12);
  }
  if (!Number.isFinite(minX)) return { minX: 0, maxX: view.width || 1, minY: 0, maxY: view.height || 1 };
  return { minX, maxX, minY, maxY };
}

function rebuildGraph() {
  if (!view.width) return;
  const { nodes, edges } = graphSlice();
  const domains = new Map();
  for (const slip of nodes) {
    const domain = domainOf(slip);
    if (!domains.has(domain)) domains.set(domain, []);
    domains.get(domain).push(slip);
  }
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const entries = [...domains].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const centerX = view.width * 0.5;
  const centerY = view.height * 0.5;
  const hScale = graphPrefs.haloScale ?? 1;
  const baseSpread = Math.max(Math.min(view.width, view.height) * 0.34, Math.sqrt(entries.length) * 66);
  graphGroups = entries.map(([domain, members], index) => {
    const angle = index * goldenAngle + 0.32 + layoutSeed;
    const estR = Math.max(24 * hScale, Math.sqrt(members.length) * 20 + 18 * hScale);
    const distance = index === 0 ? 0 : (0.45 + 0.65 * Math.sqrt(index / Math.max(1, entries.length - 1))) * baseSpread;
    const x = centerX + Math.cos(angle) * distance * 1.15;
    const y = centerY + Math.sin(angle) * distance * 0.88;
    return { domain, members, index, x, y, estR, nodes: [], halo: null };
  });
  // Pre-relax domain centers so multi-domain graphs begin with zero nebula overlap
  for (let iter = 0; iter < 36; iter++) {
    let moved = false;
    for (let i = 0; i < graphGroups.length; i++) {
      const a = graphGroups[i];
      for (let j = i + 1; j < graphGroups.length; j++) {
        const b = graphGroups[j];
        const dx = b.x - a.x || 0.01;
        const dy = b.y - a.y || 0.01;
        const d = Math.hypot(dx, dy);
        const minDist = a.estR + b.estR + 34;
        if (d < minDist) {
          const push = (minDist - d) * 0.52;
          const nx = dx / d;
          const ny = dy / d;
          a.x -= nx * push;
          a.y -= ny * push;
          b.x += nx * push;
          b.y += ny * push;
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
  graphNodes = graphGroups.flatMap(group => group.members.slice().sort((a, b) => keyOf(a).localeCompare(keyOf(b))).map((slip, i) => {
    const key = keyOf(slip);
    const angle = goldenAngle * i + group.index + layoutSeed;
    const distance = Math.sqrt(i + 0.45) * 18;
    const node = { key, slip, group, x: group.x + Math.cos(angle) * distance, y: group.y + Math.sin(angle) * distance,
      vx: 0, vy: 0, neighbors: new Set(), light: 1, fixed: false,
      verified: flag(slip, 'humanVerified', 'human_verified') || flag(slip, 'legacyLocked', 'legacy_locked'),
      search: fold([titleOf(slip), slip.text, group.domain, slip.kind, ...tagsOf(slip.tags), key].join(' ')) };
    group.nodes.push(node);
    return node;
  }));
  const byKey = new Map(graphNodes.map(node => [node.key, node]));
  graphLinks = edges.map(edge => {
    const from = byKey.get(edge.fromKey);
    const to = byKey.get(edge.toKey);
    from.neighbors.add(to);
    to.neighbors.add(from);
    return { edge, from, to, light: 0 };
  });
  for (const node of graphNodes) node.r = radius(node);
  hover = null;
  hoverGroup = null;
  dragging = null;
  graphSelection = byKey.get(graphSelection?.key) || null;
  updatePackedNodes();
  computeGroupHalos();
  // Run settle ticks + hard nebula packing so initial frame opens with zero overlapping nebulas
  cooling = 1;
  for (let step = 0; step < 48; step++) integrateGraph(1 / 60);
  resolveNebulaOverlaps(60, Math.max(32, 28 * hScale));
  fitGraph(true);
  renderReadout();
  heatGraph();
}

function updatePackedNodes() {
  const keys = packedKeys();
  const counts = new Map();
  for (const { slip } of graphNodes) counts.set(slip.id, (counts.get(slip.id) || 0) + 1);
  packedNodes = new Set(graphNodes.filter(n => keys.has(n.key) || (counts.get(n.slip.id) === 1 && keys.has(String(n.slip.id)))));
}

function integrateGraph(dt) {
  const grid = new Map();
  const cell = Math.max(64, Math.sqrt(graphPrefs.repulsion) * 6);
  for (const n of graphNodes) {
    n.vx += (n.group.x - n.x) * 0.048;
    n.vy += (n.group.y - n.y) * 0.048;
    const gx = Math.floor(n.x / cell);
    const gy = Math.floor(n.y / cell);
    for (let x = gx - 1; x <= gx + 1; x++) {
      for (let y = gy - 1; y <= gy + 1; y++) {
        const bucket = grid.get(x + ':' + y);
        if (!bucket) continue;
        for (const other of bucket) {
          if (n.group !== other.group) continue;
          const dx = n.x - other.x || 0.01;
          const dy = n.y - other.y || 0.01;
          const d = Math.max(1, Math.hypot(dx, dy));
          if (d >= cell) continue;
          const overlap = Math.max(0, n.r + other.r + 13 - d);
          const push = (graphPrefs.repulsion * 7.2 / (d*d + 20) * (1 - d/cell) + overlap * 0.24) / d;
          n.vx += dx * push;
          n.vy += dy * push;
          other.vx -= dx * push;
          other.vy -= dy * push;
        }
      }
    }
    const key = gx + ':' + gy;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(n);
  }
  for (const { from, to } of graphLinks) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const d = Math.max(1, Math.hypot(dx, dy));
    const sameGroup = from.group === to.group;
    const rest = sameGroup ? 42 : 160;
    const strength = sameGroup ? 0.014 : 0.0005;
    const pull = (d - rest) * graphPrefs.linkForce * strength / (d * Math.sqrt(Math.max(from.neighbors.size, to.neighbors.size)));
    from.vx += dx * pull;
    from.vy += dy * pull;
    to.vx -= dx * pull;
    to.vy -= dy * pull;
  }
  let energy = 0;
  for (const n of graphNodes) {
    if (n.fixed) { n.vx = n.vy = 0; continue; }
    n.vx *= 0.74 * cooling;
    n.vy *= 0.74 * cooling;
    energy = Math.max(energy, n.vx * n.vx + n.vy * n.vy);
    n.x += n.vx;
    n.y += n.vy;
  }
  // Hard-constraint multi-pass nebula solver: guarantees 0 overlapping nebula rings
  const sepGap = Math.max(30, 26 * (graphPrefs.haloScale ?? 1));
  const sepMoved = resolveNebulaOverlaps(14, sepGap);
  energy = Math.max(energy, sepMoved * sepMoved);
  cooling *= Math.exp(-3.1 * dt);
  simulating = !motionReduced() && energy >= 0.04;
}

function requestGraph() {
  if (!ctx || active !== 'constellation' || document.hidden || graphFrame) return;
  graphFrame = requestAnimationFrame(drawGraph);
}

function colorSet() {
  const computed = getComputedStyle(document.documentElement);
  return Object.fromEntries(['ink', 'secondary', 'muted', 'green', 'gold', 'accent', 'blue', 'violet', 'teal', 'rose', 'specular', 'line', 'paper', 'rail'].map((key) =>
    [key, computed.getPropertyValue('--' + key).trim()]));
}

function ellipse(x, y, rx, ry, fill, stroke, alpha = 1, width = 1) {
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function clipLabel(value, maxChars) {
  const str = String(value ?? '').trim();
  return str.length <= maxChars ? str : str.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '\u2026';
}

function drawEdge(link, focused) {
  const { edge, from, to } = link;
  const kind = edge.edgeKind;
  const intra = from.group === to.group;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return;
  const bend = clamp(dist * (kind === 'contradicts' ? 0.34 : (intra ? 0.20 : 0.14)), 10, 46);
  const offsetX = -dy / dist * bend;
  const offsetY = dx / dist * bend;
  const ax = from.x + dx * 0.28 + offsetX;
  const ay = from.y + dy * 0.28 + offsetY;
  const bx = to.x - dx * 0.27 + offsetX;
  const by = to.y - dy * 0.27 + offsetY;
  const angle = Math.atan2(to.y - by, to.x - bx);
  const endX = to.x - Math.cos(angle) * (to.r + 3);
  const endY = to.y - Math.sin(angle) * (to.r + 3);

  const spotlight = link.light > 0.5;
  const color = kind === 'contradicts'
    ? graphColors.gold
    : kind === 'supersedes'
      ? graphColors.accent
      : kind === 'blocks' && spotlight
        ? graphColors.violet
        : spotlight
          ? graphColors.blue
          : graphColors.muted;
  const rest = document.documentElement.dataset.theme === 'dark' ? 0.17 : 0.15;
  const alpha = link.light * 0.88 + (1 - link.light) * rest * (focused ? 0.18 : 1);
  const lineWidth = 0.78 + link.light * 0.82;
  const arrowSize = 4.6;

  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.setLineDash(kind === 'contradicts' ? [4, 3] : []);
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.bezierCurveTo(ax, ay, bx, by, endX, endY);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  if (!graphPrefs.showArrows || !spotlight) { ctx.globalAlpha = 1; return; }
  ctx.moveTo(endX, endY);
  ctx.lineTo(endX - arrowSize * Math.cos(angle - 0.49), endY - arrowSize * Math.sin(angle - 0.49));
  ctx.lineTo(endX - arrowSize * Math.cos(angle + 0.49), endY - arrowSize * Math.sin(angle + 0.49));
  ctx.fill();
  ctx.globalAlpha = 1;
}

function groupColor(index) {
  return graphColors[['accent', 'green', 'blue', 'gold', 'violet', 'teal', 'rose'][index % 7]];
}

function drawGraph(time) {
  graphFrame = 0;
  if (document.hidden || !view.width || active !== 'constellation') {
    lastFrame = 0;
    return;
  }
  const dt = lastFrame ? clamp((time - lastFrame) / 1000, 0.001, 0.045) : 1 / 60;
  lastFrame = time;
  const scale = zoom.step(dt);
  if (zoomAnchor) {
    pan.x = zoomAnchor.x - zoomAnchor.worldX * scale - view.width * (1 - scale) / 2;
    pan.y = zoomAnchor.y - zoomAnchor.worldY * scale - view.height * (1 - scale) / 2;
    if (zoom.value === zoom.target) zoomAnchor = null;
  }
  if (zoomAnchor || zoom.value !== zoom.target) {
    panX.snap(pan.x);
    panY.snap(pan.y);
  }
  panX.target = pan.x;
  panY.target = pan.y;
  camera.scale = scale;
  camera.x = panX.step(dt) + view.width * (1 - scale) / 2;
  camera.y = panY.step(dt) + view.height * (1 - scale) / 2;
  if (simulating) integrateGraph(dt);
  ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
  ctx.clearRect(0, 0, view.width, view.height);
  graphColors ||= colorSet();
  animatingLight = false;
  if (!graphNodes.length) {
    ctx.fillStyle = graphColors.secondary;
    ctx.font = '500 14px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(mode === 'opening' ? localText("Opening lineage map", "Harita açılıyor") : localText("No slips in this view", "Bu görünümde kayıt yok"), view.width / 2, view.height / 2);
    ctx.textAlign = 'left';
  } else {
    drawMapContents();
    drawMinimap();
  }
  $('zoom-level').textContent = Math.round(scale * 100) + '%';
  if (simulating || animatingLight || zoom.value !== zoom.target || panX.value !== panX.target || panY.value !== panY.target) requestGraph();
  else lastFrame = 0;
}

function drawMapContents() {
  const current = hover || graphSelection;
  const focused = Boolean(current || graphQuery);
  const visible = n => spotlight.has(n) || matches.has(n);
  const ease = (value, target) => {
    if (motionReduced() || Math.abs(target - value) < 0.015) return target;
    animatingLight = true;
    return value + (target - value) * 0.32;
  };
  ctx.save();
  ctx.translate(camera.x, camera.y);
  ctx.scale(camera.scale, camera.scale);
  const isDark = document.documentElement.dataset.theme === 'dark';
  computeGroupHalos();
  for (const g of graphGroups) {
    if (!g.halo || !graphPrefs.showHalos) continue;
    const { cx, cy, innerR, outerR } = g.halo;
    const color = groupColor(g.index);
    const activeNebula = dragging?.group === g || (!hover && hoverGroup === g);
    const halo = ctx.createRadialGradient(cx, cy, 0, cx, cy, outerR);
    halo.addColorStop(0, color);
    halo.addColorStop(clamp(innerR / outerR, 0.28, 0.84), color);
    halo.addColorStop(1, 'transparent');
    const mist = isDark
      ? (activeNebula ? 0.16 : focused ? 0.042 : 0.105)
      : (activeNebula ? 0.11 : focused ? 0.028 : 0.068);
    ellipse(cx, cy, outerR, outerR, halo, null, mist);
    const rimAlpha = isDark
      ? (activeNebula ? 0.36 : focused ? 0.055 : 0.15)
      : (activeNebula ? 0.28 : focused ? 0.045 : 0.12);
    ellipse(cx, cy, innerR, innerR, null, color, rimAlpha, activeNebula ? 1.15 : 0.75);
  }
  for (const link of graphLinks) {
    link.light = ease(link.light, focused && ((spotlight.has(link.from) && spotlight.has(link.to)) || matches.has(link.from) || matches.has(link.to)) ? 1 : 0);
    drawEdge(link, focused);
  }
  const labels = [];
  const domainLabels = new Map();
  for (const n of graphNodes) {
    const { x, y, r } = n;
    n.light = ease(n.light, !focused || visible(n) ? 1 : 0.18);
    const a = n.light;
    const color = groupColor(n.group.index);
    const bright = n === current || matches.has(n) || packedNodes.has(n);
    if (bright) {
      const bloom = ctx.createRadialGradient(x, y, r * 0.4, x, y, r * 2.5);
      bloom.addColorStop(0, color);
      bloom.addColorStop(1, 'transparent');
      ellipse(x, y, r * 2.5, r * 2.5, bloom, null, a * (isDark ? 0.36 : 0.22));
    }
    if (n.verified || bright) {
      ctx.save();
      ctx.globalAlpha = a * (bright ? 0.72 : 0.48);
      ctx.strokeStyle = bright ? color : graphColors.green;
      ctx.lineWidth = bright ? 1.15 : 0.9;
      if (n.verified && !bright) ctx.setLineDash([2.5, 2.5]);
      ctx.beginPath();
      ctx.arc(x, y, r + 3.4, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    if (graphPrefs.orbStyle === 'glass') {
      ellipse(x, y, r, r, graphColors.paper, null, a * (isDark ? 0.42 : 0.74));
      const lens = ctx.createRadialGradient(x, y, r * 0.12, x, y, r);
      lens.addColorStop(0, 'transparent');
      lens.addColorStop(0.68, color);
      lens.addColorStop(1, color);
      ellipse(x, y, r, r, lens, null, a * (isDark ? 0.34 : 0.22));
      ellipse(x, y, r, r, null, color, a * (isDark ? 0.84 : 0.7), 1.1);
      ctx.strokeStyle = graphColors.specular;
      ctx.lineWidth = 0.75;
      ctx.globalAlpha = a * (isDark ? 0.4 : 0.7);
      ctx.beginPath();
      ctx.arc(x, y, Math.max(1.5, r - 1), Math.PI * 1.16, Math.PI * 1.84);
      ctx.stroke();
      ctx.globalAlpha = 1;
      const coreR = clamp(r * 0.34, 2, 3.6);
      ellipse(x, y, coreR, coreR, color, null, a * 0.96);
    } else if (graphPrefs.orbStyle === 'rings') {
      ellipse(x, y, r, r, graphColors.paper, color, a * 0.9, 1.25);
      ellipse(x, y, r * 0.62, r * 0.62, null, color, a * 0.45, 0.75);
      ellipse(x, y, Math.max(1.8, r * 0.26), Math.max(1.8, r * 0.26), color, null, a * 0.95);
    } else {
      ellipse(x, y, r * 0.76, r * 0.76, color, graphColors.paper, a * 0.96, 1.1);
    }
    if (!focused && graphPrefs.labelDensity > 0) {
      const leader = domainLabels.get(n.group);
      if (!leader || n.y < leader.y) domainLabels.set(n.group, n);
    }
    if (n === current || matches.has(n) || (!focused && (graphPrefs.labelDensity === 2 ||
        (graphPrefs.labelDensity === 1 && (camera.scale > 1.45 || (n.neighbors.size >= 7 && n.slip.pinned)))))) labels.push(n);
  }
  const occupied = [];
  const toolsLeft = (view.width - 52 - camera.x) / camera.scale;
  const toolsBottom = (175 - camera.y) / camera.scale;
  const behindTools = (x, y, width) => x + width > toolsLeft && y < toolsBottom;
  ctx.font = '600 ' + (10/camera.scale) + 'px ui-monospace, monospace';
  ctx.textBaseline = 'middle';
  for (const [group, top] of domainLabels) {
    const label = group.domain;
    const w = ctx.measureText(label).width;
    const anchorX = group.halo && graphPrefs.showHalos ? group.halo.cx : top.x;
    const anchorY = group.halo && graphPrefs.showHalos
      ? Math.min(top.y - top.r - 11 / camera.scale, group.halo.cy - group.halo.innerR - 7 / camera.scale)
      : top.y - top.r - 12 / camera.scale;
    const x = anchorX - w / 2;
    const y = anchorY;
    if (behindTools(x,y,w) || occupied.some(box => Math.abs(box.y-y)<15/camera.scale && x < box.x+box.w+4 && x+w+4 > box.x)) continue;
    occupied.push({ x, y, w });
    ctx.fillStyle = groupColor(group.index);
    ctx.fillText(label,x,y);
  }
  ctx.font = '500 ' + (11/camera.scale) + 'px system-ui';
  ctx.textBaseline = 'middle';
  for (const n of labels.sort((a,b) => Number(b === current)-Number(a === current) || b.neighbors.size-a.neighbors.size)) {
    const label = clipLabel(titleOf(n.slip), n === current ? 44 : 24);
    const w = ctx.measureText(label).width;
    const x = clamp(n.x+n.r+5, (4-camera.x)/camera.scale, (view.width-camera.x-4)/camera.scale-w);
    const y = n.y;
    if (behindTools(x,y,w) || occupied.some(box => Math.abs(box.y-y)<16/camera.scale && x < box.x+box.w+3 && x+w+3 > box.x)) continue;
    occupied.push({x,y,w});
    ctx.lineWidth = 3/camera.scale;
    ctx.strokeStyle = graphColors.paper;
    ctx.strokeText(label,x,y);
    ctx.fillStyle = graphColors.ink;
    ctx.fillText(label,x,y);
  }
  ctx.restore();
}

function drawMinimap() {
  if (view.width < 500) {
    mini = null;
    return;
  }
  const width = Math.min(116, view.width * 0.28);
  const height = width * 0.62;
  const x = view.width - width - 12;
  const y = view.height - height - 12;
  const bounds = graphWorldBounds();
  const bw = Math.max(1, bounds.maxX - bounds.minX);
  const bh = Math.max(1, bounds.maxY - bounds.minY);
  const fit = Math.min((width - 12) / bw, (height - 11) / bh);
  const ox = x + (width - bw * fit) / 2 - bounds.minX * fit;
  const oy = y + (height - bh * fit) / 2 - bounds.minY * fit;
  mini = { x, y, width, height, fit, ox, oy };
  ctx.fillStyle = graphColors.paper;
  ctx.strokeStyle = graphColors.line;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, 4);
  ctx.fill();
  ctx.stroke();
  ctx.save();
  ctx.beginPath();
  ctx.rect(x + 2, y + 2, width - 4, height - 4);
  ctx.clip();
  for (const node of graphNodes) {
    ellipse(ox + node.x * fit, oy + node.y * fit, 1.35, 1.35, groupColor(node.group.index), null, 0.75);
  }
  ctx.strokeStyle = graphColors.accent;
  ctx.strokeRect(ox - camera.x / camera.scale * fit, oy - camera.y / camera.scale * fit, view.width * fit / camera.scale, view.height * fit / camera.scale);
  ctx.restore();
}

function point(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

function world(point) {
  return { x: (point.x - camera.x) / camera.scale, y: (point.y - camera.y) / camera.scale };
}

function nodeAt(p) {
  const position = world(p);
  return graphNodes.findLast((node) => Math.hypot(node.x - position.x, node.y - position.y) <= node.r + Math.max(3, 9 / camera.scale)) || null;
}

function groupAt(p) {
  if (!graphPrefs.showHalos) return null;
  const position = world(p);
  let best = null;
  for (const g of graphGroups) {
    if (!g.halo) continue;
    const dist = Math.hypot(position.x - g.halo.cx, position.y - g.halo.cy);
    if (dist <= g.halo.innerR + 6 && (!best || g.halo.innerR < best.halo.innerR)) best = g;
  }
  return best;
}

function renderReadout() {
  const node = hover || graphSelection;
  focusGraph();
  const display = $('graph-readout');
  display.hidden = !node;
  if (!node) {
    display.replaceChildren();
    return;
  }
  const slip = node.slip;
  display.replaceChildren(
    mono(vaultOf(slip) + ' #' + slip.id + ' / rev ' + revOf(slip)),
    el('strong', { text: titleOf(slip) }), mono(slip.kind + ' / ' + domainOf(slip)),
    ...(graphSelection === node ? [action(t('graph.openSlip'), () => showSlip(slip))] : []),
  );
}

function zoomAt(factor, at = { x: view.width / 2, y: view.height / 2 }) {
  const start = world(at);
  zoomAnchor = { ...at, worldX: start.x, worldY: start.y };
  zoom.target = clamp(zoom.target * factor, 0.28, 4.5);
  requestGraph();
}

function fitGraph(instant = false) {
  computeGroupHalos();
  const bounds = graphWorldBounds();
  const bw = Math.max(1, bounds.maxX - bounds.minX);
  const bh = Math.max(1, bounds.maxY - bounds.minY);
  const availW = Math.max(120, view.width - 72);
  const availH = Math.max(120, view.height - 40);
  const targetScale = clamp(Math.min(availW / bw, availH / bh), 0.3, 1.08);
  const midX = (bounds.minX + bounds.maxX) * 0.5;
  const midY = (bounds.minY + bounds.maxY) * 0.5;
  const targetPanX = (view.width * 0.5 - midX) * targetScale;
  const targetPanY = (view.height * 0.5 - midY) * targetScale;
  pan.x = targetPanX;
  pan.y = targetPanY;
  zoomAnchor = null;
  if (instant) {
    zoom.snap(targetScale);
    panX.snap(targetPanX);
    panY.snap(targetPanY);
  } else {
    zoom.target = targetScale;
  }
  requestGraph();
}

function bindGraph() {
  if (!ctx) return;
  new ResizeObserver(resizeGraph).observe(canvas);
  document.addEventListener('visibilitychange', requestGraph);
  document.fonts?.ready.then(requestGraph);
  $('zoom-in').addEventListener('click', () => zoomAt(1.25));
  $('zoom-out').addEventListener('click', () => zoomAt(0.8));
  $('zoom-reset').addEventListener('click', () => fitGraph(false));
  canvas.addEventListener('wheel', (event) => {
    const intentionalZoom = event.ctrlKey || event.metaKey || document.activeElement === canvas || zoom.value !== 1 || hover !== null;
    if (!intentionalZoom && window.innerWidth <= 899) return;
    event.preventDefault();
    zoomAt(Math.exp(clamp(-event.deltaY * 0.0019, -0.35, 0.35)), point(event));
  }, { passive: false });
  canvas.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    const p = point(event);
    if (mini && p.x >= mini.x && p.x < mini.x + mini.width && p.y >= mini.y && p.y < mini.y + mini.height) {
      if (zoom.value < 1.12) zoom.snap(1.6);
      zoomAnchor = null;
      pan.x = (view.width / 2 - (p.x - mini.ox) / mini.fit) * zoom.value;
      pan.y = (view.height / 2 - (p.y - mini.oy) / mini.fit) * zoom.value;
      requestGraph();
      return;
    }
    canvas.setPointerCapture(event.pointerId);
    const hitNode = nodeAt(p);
    const hitGroup = hitNode ? null : groupAt(p);
    dragging = {
      id: event.pointerId,
      p,
      node: hitNode,
      group: hitGroup,
      startWorld: world(p),
      gx: hitGroup ? hitGroup.x : 0,
      gy: hitGroup ? hitGroup.y : 0,
      groupNodes: hitGroup ? hitGroup.nodes.map((n) => ({ node: n, x: n.x, y: n.y })) : null,
      x: pan.x,
      y: pan.y,
      moved: false,
    };
    zoomAnchor = null;
    zoom.snap(zoom.value);
    canvas.dataset.dragging = 'true';
  });
  canvas.addEventListener('pointermove', (event) => {
    const p = point(event);
    if (dragging?.id === event.pointerId) {
      const dx = p.x - dragging.p.x;
      const dy = p.y - dragging.p.y;
      if (!dragging.moved && Math.hypot(dx, dy) < 4) return;
      dragging.moved = true;
      if (dragging.node) {
        const position = world(p);
        Object.assign(dragging.node, position, { fixed: true });
        resolveNebulaOverlaps(10, Math.max(30, 26 * (graphPrefs.haloScale ?? 1)));
        heatGraph();
      } else if (dragging.group) {
        const curWorld = world(p);
        const wdx = curWorld.x - dragging.startWorld.x;
        const wdy = curWorld.y - dragging.startWorld.y;
        dragging.group.x = dragging.gx + wdx;
        dragging.group.y = dragging.gy + wdy;
        for (const item of dragging.groupNodes) {
          item.node.x = item.x + wdx;
          item.node.y = item.y + wdy;
          item.node.fixed = true;
        }
        resolveNebulaOverlaps(12, Math.max(30, 26 * (graphPrefs.haloScale ?? 1)));
        heatGraph();
      } else {
        pan.x = dragging.x + dx;
        pan.y = dragging.y + dy;
      }
      requestGraph();
      return;
    }
    const next = nodeAt(p);
    const nextGroup = next ? null : groupAt(p);
    if (next === hover && nextGroup === hoverGroup) return;
    hover = next;
    hoverGroup = nextGroup;
    canvas.dataset.hover = String(Boolean(hover));
    renderReadout();
    requestGraph();
  });
  const endPan = (event) => {
    if (dragging?.id !== event.pointerId) return;
    if (!dragging.moved && event.type === 'pointerup') graphSelection = dragging.node;
    if (dragging.node && dragging.moved) { dragging.node.fixed = false; heatGraph(); }
    if (dragging.group && dragging.moved) {
      for (const item of dragging.groupNodes) item.node.fixed = false;
      heatGraph();
    }
    dragging = null;
    delete canvas.dataset.dragging;
    renderReadout();
    requestGraph();
  };
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(name, endPan);
  canvas.addEventListener('pointerleave', () => {
    hover = null;
    hoverGroup = null;
    delete canvas.dataset.hover;
    renderReadout();
    requestGraph();
  });
  canvas.addEventListener('keydown', (event) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key) && graphNodes.length) {
      const direction = ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : -1;
      const current = graphNodes.indexOf(graphSelection);
      graphSelection = graphNodes[(current < 0 ? 0 : current + direction + graphNodes.length) % graphNodes.length];
      hover = null;
      renderReadout();
      requestGraph();
    } else if (event.key === 'Enter' && graphSelection) {
      showSlip(graphSelection.slip).catch((error) => notify(error.message));
    } else if (event.key === '+' || event.key === '=') zoomAt(1.25);
    else if (event.key === '-') zoomAt(0.8);
    else if (event.key === '0') fitGraph();
    else return;
    event.preventDefault();
  });
}

function normalizeGraph(graph) {
  const raw = graph || emptyGraph();
  const nodes = all(raw.nodes).map((node) => ({
    ...node, id: node.slipId ?? (typeof node.id === 'string' && node.id.startsWith(vaultOf(node) + ':') ?
      node.id.slice(vaultOf(node).length + 1) : node.id),
  }));
  const splitKey = (key) => {
    const i = String(key || '').lastIndexOf(':');
    return i < 0 ? [undefined, key] : [key.slice(0, i), key.slice(i + 1)];
  };
  const edges = all(raw.edges).map((edge) => {
    const [fromVault, from] = splitKey(edge.source);
    const [toVault, to] = splitKey(edge.target);
    return { ...edge, fromVault: fromVault || edge.fromVault, toVault: toVault || edge.toVault, fromId: edge.fromId ?? from, toId: edge.toId ?? to,
      edgeId: edge.edgeId ?? edge.id, edgeKind: edge.edgeKind ?? edge.kind };
  });
  return { ...raw, nodes, edges };
}
