// Pure helpers for screen sync (no Figma calls), covered by test/sync.test.js.

export function sanitizeFileName(name: string): string {
  return (
    name.trim().replace(/[\/\\:*?"<>|#%()\[\]]/g, "-").replace(/\s+/g, "_").replace(/^\.+/, "") ||
    "untitled"
  );
}

// A name gets an id suffix only when another item in the same folder shares it (case-insensitive).
export function nameResolver(items: { id: string; name: string }[]) {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const key = sanitizeFileName(item.name).toLowerCase();
    counts[key] = (counts[key] || 0) + 1;
  }
  return (id: string, name: string): string => {
    const base = sanitizeFileName(name);
    if ((counts[base.toLowerCase()] || 0) < 2) return base;
    return `${base}-${id.replace(/[^a-zA-Z0-9]+/g, "_")}`;
  };
}

export function isModalName(name: string): boolean {
  return /^\s*(modal|sheet|drawer)\s*\//i.test(name);
}

// x/y of a GROUP child are relative to the frame around the group, not to the group.
export function relativePosition(
  node: { x: number; y: number; width: number; height: number },
  parent: { type: string; x: number; y: number; width: number; height: number }
) {
  const x = parent.type === "GROUP" ? node.x - parent.x : node.x;
  const y = parent.type === "GROUP" ? node.y - parent.y : node.y;
  const right = Math.round(parent.width - (x + node.width));
  const bottom = Math.round(parent.height - (y + node.height));
  return {
    top: Math.round(y),
    left: Math.round(x),
    right: right >= 0 ? right : undefined,
    bottom: bottom >= 0 ? bottom : undefined,
  };
}

// FNV-1a. shortcut: 32-bit, move to a longer hash if two assets of one name ever collide.
export function hashContent(content: string | Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < content.length; i++) {
    hash ^= typeof content === "string" ? content.charCodeAt(i) : content[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

interface Box { x: number; y: number; width: number; height: number }
interface Layer {
  visible?: boolean;
  opacity?: number;
  fills?: unknown;
  absoluteBoundingBox?: Box | null;
  children?: readonly Layer[];
}

// A dark, see-through fill: what designers put behind a sheet or dialog. It is often not on the
// layer itself but on a full-size shape inside it (a "Shader" component, for example).
function isDim(layer: Layer, screen: Box, opacity = 1): boolean {
  const box = layer.absoluteBoundingBox;
  if (layer.visible === false || !box || box.width < screen.width * 0.95 || box.height < screen.height * 0.95) return false;
  const total = opacity * (layer.opacity ?? 1);
  const fills = Array.isArray(layer.fills) ? layer.fills : [];
  const own = fills.some((f: any) => {
    if (f.type !== "SOLID" || f.visible === false) return false;
    const alpha = (f.opacity ?? 1) * total;
    return alpha >= 0.2 && alpha <= 0.9 && f.color.r + f.color.g + f.color.b < 0.9;
  });
  return own || (layer.children || []).some((child) => isDim(child, screen, total));
}

// The panel of a frame drawn as "dimmed screen with a sheet or dialog on top", if it is one.
export function findSheet<T extends Layer>(frame: T): T | undefined {
  const screen = frame.absoluteBoundingBox;
  if (!screen) return undefined;
  const isPanel = (layer: Layer) => {
    const box = layer.absoluteBoundingBox;
    if (layer.visible === false || !box) return false;
    if (box.width < screen.width * 0.6 || box.height < screen.height * 0.15 || box.height > screen.height * 0.92) return false;
    const below = screen.y + screen.height - (box.y + box.height);
    const above = box.y - screen.y;
    return Math.abs(below) <= 40 || Math.abs(above - below) <= screen.height * 0.08;
  };
  const search = (layer: Layer, depth: number): Layer | undefined => {
    const children = (layer.children || []).filter((c) => c.visible !== false);
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      // The panel is drawn above the dim layer, or inside it.
      if (isDim(child, screen)) {
        const panel = [...children.slice(i + 1), ...(child.children || [])].find(isPanel);
        if (panel) return panel;
      }
      const nested = depth > 0 ? search(child, depth - 1) : undefined;
      if (nested) return nested;
    }
    return undefined;
  };
  return search(frame, 2) as T | undefined;
}

// What a frame is built from, ignoring text, colour and how often a row repeats.
export function layoutSignature(node: any, parentPath = ""): Set<string> {
  const own = node.component ? node.component.name : node.type === "TEXT" || !parentPath ? "" : node.name;
  const path = `${parentPath}/${node.type}:${own}`;
  const out = new Set<string>([path]);
  for (const child of node.children || []) layoutSignature(child, path).forEach((p) => out.add(p));
  return out;
}

// Frames are alike when they share a layer name the designer chose, or most of their layout.
// Similarity is measured against a group's first member only, so small differences do not chain.
export function groupAlike(items: { key: string; name: string; signature: Set<string> }[], threshold = 0.8): number[] {
  const groups: { key: string; names: Set<string>; signature: Set<string> }[] = [];
  return items.map((item) => {
    // "Frame 1000002928" is Figma's default name and says nothing about the screen.
    const name = /^(frame|group)\s*\d*$/i.test(item.name.trim()) ? "" : item.name.trim();
    const similar = (other: Set<string>) => {
      let shared = 0;
      item.signature.forEach((p) => other.has(p) && shared++);
      return shared / (item.signature.size + other.size - shared) >= threshold;
    };
    const sameKey = (g: { key: string }) => g.key === item.key;
    let found = name ? groups.findIndex((g) => sameKey(g) && g.names.has(name)) : -1;
    if (found < 0) found = groups.findIndex((g) => sameKey(g) && similar(g.signature));
    if (found < 0) found = groups.push({ key: item.key, names: new Set(), signature: item.signature }) - 1;
    if (name) groups[found].names.add(name);
    return found;
  });
}

// Per group a title all members share; per frame the biggest text that sets it apart from them,
// plus one no other frame in its section has. Frames still named alike are numbered.
export function describeFrames(frames: { section: string; group: number; texts: { text: string; size: number }[] }[]) {
  const short = (text: string) => {
    const line = text.replace(/\s+/g, " ").trim();
    return line.length > 40 ? `${line.slice(0, 39)}…` : line;
  };
  // Clock times, initials and symbols say nothing about a state.
  const says = (t: { text: string }) => !/^\d{1,2}:\d{2}$/.test(t.text) && /\p{L}{3}/u.test(t.text);
  const seen = new Map<string, number>();
  return frames.map((frame) => {
    const others = new Set(
      frames.filter((f) => f !== frame && f.section === frame.section).flatMap((f) => f.texts.map((t) => t.text))
    );
    const members = frames.filter((f) => f.group === frame.group);
    const shared = (text: string) => members.every((m) => m.texts.some((x) => x.text === text));
    const texts = frame.texts.filter(says);
    const title = texts.filter((t) => shared(t.text)).sort((a, b) => b.size - a.size)[0];
    const apart = texts.filter((t) => t.text !== title?.text);
    const heading = apart.filter((t) => !shared(t.text)).sort((a, b) => b.size - a.size)[0];
    const unique = apart.find((t) => !others.has(t.text) && t.text !== heading?.text);
    let hint = [heading, unique].filter(Boolean).map((t) => short(t!.text)).join(" · ");
    const key = `${frame.group}|${hint}`;
    const nth = (seen.get(key) || 0) + 1;
    seen.set(key, nth);
    if (nth > 1) hint = [hint, `variant ${nth}`].filter(Boolean).join(" · ");
    return { title: title ? short(title.text) : "", hint };
  });
}

export interface Flow { layer: string; trigger: string; action: string; to?: string }

// Every prototype interaction on the visible layers of a frame.
export function collectFlows(root: any): Flow[] {
  const flows = new Map<string, Flow>(); // repeated list rows would repeat the same line
  const walk = (node: any) => {
    if (node.visible === false) return;
    for (const reaction of node.reactions || []) {
      const add = (action: any) => {
        if (!action) return;
        if (action.type === "CONDITIONAL") {
          (action.conditionalBlocks || []).forEach((b: any) => (b.actions || []).forEach(add));
          return;
        }
        const flow: Flow = {
          layer: node.name,
          trigger: String(reaction.trigger?.type || "ON_CLICK").toLowerCase().replace(/_/g, " "),
          action: String((action.type === "NODE" && action.navigation) || action.type).toLowerCase().replace(/_/g, " "),
          to: action.destinationId || action.url || undefined,
        };
        flows.set(JSON.stringify(flow), flow);
      };
      (reaction.actions || [reaction.action]).forEach(add);
    }
    (node.children || []).forEach(walk);
  };
  walk(root);
  return [...flows.values()];
}

// Figma returns a 1x1 image, or an SVG with no shapes, when it renders nothing.
export function isEmptyExport(content: string | Uint8Array): boolean {
  if (typeof content === "string") return !/<(path|rect|circle|ellipse|line|polygon|polyline|image|text|use)\b/i.test(content);
  if (content.length === 0) return true;
  if (content[0] !== 0x89) return false; // only PNG stores its size at a fixed place
  const size = (at: number) => ((content[at] << 24) | (content[at + 1] << 16) | (content[at + 2] << 8) | content[at + 3]) >>> 0;
  return size(16) <= 1 && size(20) <= 1;
}

// A large layer whose pictures cover little of it is UI with an avatar or thumbnail in it, not a picture.
// shortcut: also splits an illustration made of many small photos; exempt it by name if that happens.
export function isUiAroundPicture(node: any): boolean {
  if (Math.max(node.width, node.height) <= 160) return false;
  let largest = 0;
  const walk = (layer: any) => {
    if (layer.visible === false) return;
    if (Array.isArray(layer.fills) && layer.fills.some((f: any) => f.type === "IMAGE" && f.visible !== false)) {
      largest = Math.max(largest, layer.width * layer.height);
    }
    (layer.children || []).forEach(walk);
  };
  walk(node);
  return largest > 0 && largest < node.width * node.height * 0.5;
}

export function hasInteractiveChild(node: any): boolean {
  return (node.children || []).some(
    (child: any) =>
      child.visible !== false &&
      ((child.reactions || []).length > 0 ||
        /\b(button|btn|tab|input|toggle|checkbox|radio|switch|link|chip)\b/i.test(child.name) ||
        hasInteractiveChild(child))
  );
}

export function isDefaultName(name: string): boolean {
  return /^(frame|group|rectangle|component|instance|section|property)\s*\d*$/i.test(name.trim());
}

const STYLE_FIELDS = /^(fills|strokes|stroke.*Weight|strokeStyleId|fillStyleId|effects|effectStyleId|opacity|.*[rR]adius)$/;
const LAYOUT_FIELDS = /^(itemSpacing|counterAxisSpacing|padding.*|layout.*|.*AxisAlignItems)$/;
const SIZE_FIELDS = /^(width|height)$/;

// Inside a component instance, keep only what differs per use: texts, icons, nested components and
// overridden layers. The rest is in the component file.
export function instanceContent(nodes: any[], overridden: Map<string, string[]>): any[] {
  const out: any[] = [];
  for (const node of nodes) {
    if (node.typography || node.assetKey || node.component) out.push(node);
    else {
      const fields = overridden.get(node.id) || [];
      const children = instanceContent(node.children || [], overridden);
      if (fields.some((f) => STYLE_FIELDS.test(f) || LAYOUT_FIELDS.test(f) || SIZE_FIELDS.test(f))) {
        out.push({ ...ownOverrides(node, fields), children });
      } else out.push(...children);
    }
  }
  return out;
}

// Drops the styles and layout that the instance did not change.
export function ownOverrides(node: any, fields: string[]): any {
  return {
    ...node,
    styles: fields.some((f) => STYLE_FIELDS.test(f)) ? node.styles : {},
    layout: fields.some((f) => LAYOUT_FIELDS.test(f)) ? node.layout : undefined,
  };
}
