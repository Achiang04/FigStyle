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

// A dark, see-through fill: what designers put behind a sheet or dialog.
function isDim(layer: Layer): boolean {
  const fills = Array.isArray(layer.fills) ? layer.fills : [];
  return fills.some((f: any) => {
    if (f.type !== "SOLID" || f.visible === false) return false;
    const alpha = (f.opacity ?? 1) * (layer.opacity ?? 1);
    return alpha >= 0.2 && alpha <= 0.9 && f.color.r + f.color.g + f.color.b < 0.9;
  });
}

// A frame drawn as "dimmed screen with a panel on top": the panel sits at the bottom or in the middle.
export function hasSheet(frame: Layer): boolean {
  const screen = frame.absoluteBoundingBox;
  if (!screen) return false;
  const isPanel = (layer: Layer) => {
    const box = layer.absoluteBoundingBox;
    if (layer.visible === false || !box) return false;
    if (box.width < screen.width * 0.6 || box.height < screen.height * 0.15 || box.height > screen.height * 0.92) return false;
    const below = screen.y + screen.height - (box.y + box.height);
    const above = box.y - screen.y;
    return Math.abs(below) <= 40 || Math.abs(above - below) <= screen.height * 0.08;
  };
  const search = (layer: Layer, depth: number): boolean => {
    const children = (layer.children || []).filter((c) => c.visible !== false);
    return children.some((child, i) => {
      const box = child.absoluteBoundingBox;
      const coversScreen = !!box && box.width >= screen.width * 0.95 && box.height >= screen.height * 0.95;
      // The panel is drawn above the dim layer, or inside it.
      if (coversScreen && isDim(child) && [...children.slice(i + 1), ...(child.children || [])].some(isPanel)) return true;
      return depth > 0 && search(child, depth - 1);
    });
  };
  return search(frame, 2);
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

// Per group a title all members share; per frame a few texts no other frame in its section has.
export function describeFrames(frames: { section: string; group: number; texts: { text: string; size: number }[] }[]) {
  const short = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text);
  return frames.map((frame) => {
    const others = new Set(
      frames.filter((f) => f !== frame && f.section === frame.section).flatMap((f) => f.texts.map((t) => t.text))
    );
    const members = frames.filter((f) => f.group === frame.group);
    const title = frame.texts
      .filter((t) => members.every((m) => m.texts.some((x) => x.text === t.text)))
      .sort((a, b) => b.size - a.size)[0];
    const unique = [...new Set(frame.texts.map((t) => t.text).filter((t) => !others.has(t)))];
    return { title: title ? short(title.text) : "", hint: unique.slice(0, 2).map(short).join(" · ") };
  });
}
