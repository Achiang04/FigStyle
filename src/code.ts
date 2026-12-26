/// <reference types="@figma/plugin-typings" />
import {
  collectFlows, describeFrames, findSheet, groupAlike, hasInteractiveChild, hashContent, instanceContent,
  isDefaultName, isEmptyExport, isModalName, isUiAroundPicture, layoutSignature, nameResolver, ownOverrides,
  relativePosition, sanitizeFileName,
} from "./sync";

// Show UI with comfortable dimensions
figma.showUI(__html__, { width: 540, height: 680, themeColors: true });

// Listen to selection changes on the canvas
// Extracting a large selection blocks Figma, so it waits while the Git Sync tab is open.
let gitTabOpen = false;
let selectionSkipped = false;
figma.on("selectionchange", () => {
  if (gitTabOpen) selectionSkipped = true;
  else extractCurrentSelection();
});

// Handle messages from the UI
figma.ui.onmessage = async (msg: { type: string; options?: any }) => {
  if (msg.type === "extract") {
    await extractCurrentSelection(msg.options);
  } else if (msg.type === "git-tab") {
    gitTabOpen = msg.options.open;
    if (!gitTabOpen && selectionSkipped) {
      selectionSkipped = false;
      await extractCurrentSelection();
    }
  } else if (msg.type === "scan-screens") {
    await scanScreens(msg.options);
  } else if (msg.type === "get-containers") {
    await sendContainers(msg.options.pageId);
  } else if (msg.type === "get-pages") {
    figma.ui.postMessage({
      type: "pages-loaded",
      source: figma.root.name,
      pages: figma.root.children.map((p) => ({ id: p.id, name: p.name })),
    });
  } else if (msg.type === "get-git-settings") {
    try {
      const settings = await figma.clientStorage.getAsync("figstyle_git_settings");
      figma.ui.postMessage({ type: "git-settings-loaded", settings: settings || null });
    } catch (e: any) {
      figma.ui.postMessage({ type: "git-settings-loaded", settings: null });
    }
  } else if (msg.type === "save-git-settings") {
    try {
      await figma.clientStorage.setAsync("figstyle_git_settings", msg.options);
      figma.ui.postMessage({ type: "git-settings-saved" });
      figma.notify("GitHub settings saved!", { timeout: 1500 });
    } catch (e: any) {
      figma.notify(`Failed to save settings: ${e?.message || e}`);
    }
  } else if (msg.type === "export-asset-png") {
    try {
      const node = await figma.getNodeByIdAsync(msg.options?.nodeId);
      if (node && "exportAsync" in node) {
        const bytes = await (node as SceneNode).exportAsync({
          format: "PNG",
          constraint: {
            type: "SCALE",
            value: msg.options?.scale || 2,
          },
        });
        const base64 = uint8ArrayToBase64(bytes);
        figma.ui.postMessage({
          type: "asset-png-exported",
          requestId: msg.options?.requestId,
          base64: base64,
          name: node.name,
        });
      } else {
        figma.ui.postMessage({
          type: "asset-png-error",
          requestId: msg.options?.requestId,
          error: "Node not found or not exportable",
        });
      }
    } catch (e: any) {
      figma.ui.postMessage({
        type: "asset-png-error",
        requestId: msg.options?.requestId,
        error: e?.message || String(e),
      });
    }
  } else if (msg.type === "notify") {
    figma.notify(msg.options?.message || "Notification", {
      timeout: msg.options?.timeout || 2000,
    });
  } else if (msg.type === "resize") {
    figma.ui.resize(msg.options.width, msg.options.height);
  }
};

interface ColorRGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

interface ExtractedTextSegment {
  text: string;
  fontFamily: string;
  fontWeight: string | number;
  fontSize: number;
  lineHeight?: string;
  letterSpacing?: string;
  color?: string;
}

interface ExtractedNode {
  id: string;
  name: string;
  cleanName: string;
  type: string;
  visible: boolean;
  width: number;
  height: number;
  layout?: {
    mode: "NONE" | "ROW" | "COLUMN";
    wrap: boolean;
    gap: number;
    padding: { top: number; right: number; bottom: number; left: number };
    justifyContent: string;
    alignItems: string;
    horizontalSizing: string;
    verticalSizing: string;
    isAbsolute: boolean;
  };
  absolutePosition?: {
    top?: number;
    left?: number;
    right?: number;
    bottom?: number;
  };
  styles: {
    backgroundColor?: string;
    gradient?: string;
    borderRadius?: number | string;
    border?: string;
    boxShadow?: string;
    opacity?: number;
    overflow?: string;
  };
  typography?: {
    characters: string;
    segments: ExtractedTextSegment[];
    textAlign?: string;
  };
  assetKey?: string;
  component?: { name: string; file: string; properties?: Record<string, string | boolean>; hidden?: string[] };
  children?: ExtractedNode[];
}

interface ExtractedAsset {
  id?: string;
  name: string;
  type: "vector" | "image";
  width: number;
  height: number;
  svg: string;
  dataUri?: string;
  png?: Uint8Array; // full-size bytes, screen sync only
}

interface AssetMap {
  [key: string]: ExtractedAsset;
}

// Convert Figma float RGB(0..1) to Hex
function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (n: number) => {
    const hex = Math.round(Math.min(Math.max(n, 0), 1) * 255).toString(16);
    return hex.length === 1 ? "0" + hex : hex;
  };
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`.toUpperCase();
}

// Convert Figma float RGB(0..1) + A(0..1) to RGBA or Hex
function paintToColorString(paint: SolidPaint): string {
  const alpha = paint.opacity !== undefined ? paint.opacity : 1;
  const hex = rgbToHex(paint.color.r, paint.color.g, paint.color.b);
  if (alpha < 1) {
    const r = Math.round(paint.color.r * 255);
    const g = Math.round(paint.color.g * 255);
    const b = Math.round(paint.color.b * 255);
    const a = Math.round(alpha * 100) / 100;
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }
  return hex;
}

// Convert Gradient paint to CSS linear-gradient string
function gradientToCss(paint: GradientPaint): string {
  try {
    const stops = paint.gradientStops.map((stop) => {
      const alpha = stop.color.a !== undefined ? stop.color.a : 1;
      const color =
        alpha < 1
          ? `rgba(${Math.round(stop.color.r * 255)}, ${Math.round(
              stop.color.g * 255
            )}, ${Math.round(stop.color.b * 255)}, ${
              Math.round(alpha * 100) / 100
            })`
          : rgbToHex(stop.color.r, stop.color.g, stop.color.b);
      const pos = Math.round(stop.position * 100);
      return `${color} ${pos}%`;
    });
    return `linear-gradient(180deg, ${stops.join(", ")})`;
  } catch (e) {
    return "";
  }
}

// Sanitize string to clean kebab-case identifier
function sanitizeIdentifier(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, " ").trim() || "element";
  return cleaned.split(/\s+/).map((p) => p.toLowerCase()).join("-");
}

// Map Figma font weight style string to numeric / CSS string
function mapFontWeight(style: string): string | number {
  const s = style.toLowerCase();
  if (s.includes("thin") || s.includes("hairline")) return 100;
  if (s.includes("extra light") || s.includes("ultralight")) return 200;
  if (s.includes("light")) return 300;
  if (s.includes("regular") || s.includes("normal") || s.includes("book")) return 400;
  if (s.includes("medium")) return 500;
  if (s.includes("semi bold") || s.includes("semibold") || s.includes("demi")) return 600;
  if (s.includes("extra bold") || s.includes("extrabold") || s.includes("heavy")) return 800;
  if (s.includes("black")) return 900;
  if (s.includes("bold")) return 700;
  return 400;
}

// Safe UTF-8 decoding without relying on TextDecoder (which does not exist in QuickJS)
function uint8ArrayToUtf8String(bytes: Uint8Array): string {
  if (typeof TextDecoder !== "undefined") {
    try {
      return new TextDecoder("utf-8").decode(bytes);
    } catch (_) {}
  }

  let out = "";
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const c = bytes[i++];
    if (c < 128) {
      out += String.fromCharCode(c);
    } else if (c > 191 && c < 224) {
      out += String.fromCharCode(((c & 31) << 6) | (bytes[i++] & 63));
    } else if (c > 223 && c < 240) {
      out += String.fromCharCode(
        ((c & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63)
      );
    } else if (c > 239 && c < 365) {
      const u =
        (((c & 7) << 18) |
          ((bytes[i++] & 63) << 12) |
          ((bytes[i++] & 63) << 6) |
          (bytes[i++] & 63)) -
        0x10000;
      out += String.fromCharCode(0xd800 + (u >> 10), 0xdc00 + (u & 0x3ff));
    }
  }
  return out;
}

// Convert Uint8Array to base64 string safely across all JS runtimes (including QuickJS)
function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let base64 = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b1 = bytes[i];
    const b2 = i + 1 < len ? bytes[i + 1] : 0;
    const b3 = i + 2 < len ? bytes[i + 2] : 0;

    const enc1 = b1 >> 2;
    const enc2 = ((b1 & 3) << 4) | (b2 >> 4);
    const enc3 = ((b2 & 15) << 2) | (b3 >> 6);
    const enc4 = b3 & 63;

    if (i + 1 >= len) {
      base64 += chars.charAt(enc1) + chars.charAt(enc2) + "==";
    } else if (i + 2 >= len) {
      base64 += chars.charAt(enc1) + chars.charAt(enc2) + chars.charAt(enc3) + "=";
    } else {
      base64 += chars.charAt(enc1) + chars.charAt(enc2) + chars.charAt(enc3) + chars.charAt(enc4);
    }
  }
  return base64;
}

// Timeout helper to guarantee async export calls never hang the plugin
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

// Check if a node has any TEXT descendants with depth limit for performance
function hasTextDescendants(node: SceneNode, maxDepth = 6): boolean {
  if (node.type === "TEXT") return true;
  if (maxDepth <= 0) return false;
  if ("children" in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      if (hasTextDescendants(child, maxDepth - 1)) return true;
    }
  }
  return false;
}

// Check if a node has visible IMAGE fills
function hasImageFill(node: SceneNode): boolean {
  if ("fills" in node && Array.isArray(node.fills)) {
    return (node.fills as ReadonlyArray<Paint>).some(
      (f) => f.type === "IMAGE" && f.visible !== false
    );
  }
  return false;
}

// Check if a node or any of its descendants has visible IMAGE fills
function hasImageFillDeep(node: SceneNode, maxDepth: number = 4): boolean {
  if (hasImageFill(node)) return true;
  if (maxDepth <= 0) return false;
  if ("children" in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      if (hasImageFillDeep(child, maxDepth - 1)) {
        return true;
      }
    }
  }
  return false;
}

// Collection / list keywords - these indicate a container of items rather than a single asset
const COLLECTION_CONTAINER_KEYWORDS = [
  "list", "group", "stack", "row", "col", "column", "grid", "collection", "container",
  "wrapper", "content", "items", "cards", "avatars", "icons"
];

// Keywords indicating standalone illustration or artwork (can be up to 700px)
const ILLUSTRATION_KEYWORDS = [
  "illustration", "illustrations", "illust", "graphic", "mascot", "character",
  "artwork", "banner", "doodle", "drawing", "scene"
];

// Single image asset keywords (e.g. avatar photos)
const IMAGE_ASSET_KEYWORDS = [
  "avatar", "thumb", "ava", "pic", "photo", "profile"
];

// Vector icon keywords (typically <= 160px)
const ICON_KEYWORDS = [
  "icon", "ic_", "ic-", "arrow", "chevron", "caret", "logo", "badge", "btn-icon",
  "close", "cancel", "dismiss", "cross", "search", "magnif", "star", "edit", "pencil",
  "pen", "clock", "time", "schedule", "history", "phone", "call", "whatsapp", "wa",
  "shield", "protect", "safety", "security", "location", "pin", "map", "gps", "marker",
  "sparkle", "sparkles", "calendar", "mail", "email", "chat", "message", "send", "check",
  "tick", "plus", "add", "minus", "trash", "delete", "bin", "filter", "sort", "settings",
  "setting", "gear", "cog", "bell", "notification", "heart", "favorite", "like", "share",
  "info", "help", "alert", "warning", "camera", "refresh", "reload", "sync", "upload",
  "download", "back", "next", "forward", "tab", "nav", "menu", "dots", "more", "eye",
  "lock", "unlock"
];

const ICON_LIBRARY_PREFIXES = [
  "lucide:", "mingcute:", "fluent:", "ph:", "heroicons:", "heroicon:", "tabler:",
  "feather:", "akar-icons:", "bx:", "bxs:", "carbon:", "ant-design:", "solar:",
  "ri:", "material:", "mdi:", "eva:", "akar:"
];

// Check if a container represents a collection of avatars (e.g. Avatar List, Avatar Row)
function isAvatarCollection(node: SceneNode): boolean {
  const nameLower = node.name.toLowerCase();

  // If explicitly named an illustration/graphic/artwork, it is NEVER an avatar collection
  if (ILLUSTRATION_KEYWORDS.some((kw) => nameLower.includes(kw))) {
    return false;
  }

  const isNamedAvatar =
    nameLower.includes("avatar") ||
    nameLower.includes("user") ||
    nameLower.includes("profile") ||
    nameLower.includes("member");

  const isCollectionWord =
    COLLECTION_CONTAINER_KEYWORDS.some((kw) => nameLower.includes(kw)) ||
    nameLower.endsWith("s");

  if (isNamedAvatar && isCollectionWord) return true;

  if ("children" in node && Array.isArray(node.children) && node.children.length > 1) {
    const isAutoLayout =
      "layoutMode" in node &&
      ((node as FrameNode).layoutMode === "HORIZONTAL" ||
        (node as FrameNode).layoutMode === "VERTICAL");

    // If an AutoLayout flex row contains 2 or more image children, it is an avatar row/collection
    if (isAutoLayout) {
      const imageChildrenCount = (node as any).children.filter((c: SceneNode) => hasImageFillDeep(c)).length;
      if (imageChildrenCount >= 2) return true;
    }
  }

  return false;
}

// Check if node is an icon or vector / graphic asset container
function isIconOrAsset(node: SceneNode, isRoot: boolean): boolean {
  if ((node.type as string) === "DOCUMENT" || (node.type as string) === "PAGE") return false;
  if (node.type === "TEXT") return false;

  // Root screen frames/artboards should not be treated as assets
  if (isRoot && (node.width > 140 || node.height > 140)) return false;

  // If it contains text, it is a UI container (button, card, header), not an atomic graphic asset
  if (hasTextDescendants(node, 6)) {
    return false;
  }

  const nameLower = node.name.toLowerCase();

  // 1. If this is an Avatar List / group container, DO NOT collapse it into a single SVG!
  // Keep the container layout and let individual avatar children be extracted.
  if (isAvatarCollection(node)) {
    return false;
  }

  // 2. Standalone Illustrations & Artwork:
  // If the container is named as an illustration/graphic/artwork, ALWAYS keep it as 1 complete asset!
  const matchesIllustration = ILLUSTRATION_KEYWORDS.some((kw) => nameLower.includes(kw));
  if (matchesIllustration && node.width <= 700 && node.height <= 700) {
    return true;
  }

  // 3. Known icon library prefixes (e.g. lucide:home, mingcute:time-line)
  const hasPrefix = ICON_LIBRARY_PREFIXES.some((p) => nameLower.startsWith(p));
  if (hasPrefix && node.width <= 140 && node.height <= 140) {
    return true;
  }

  const childrenCount = "children" in node && Array.isArray(node.children) ? node.children.length : 0;

  // 4. Single Avatar or Photo leaf element (has image fill and <= 1 child)
  if (hasImageFillDeep(node)) {
    // If container has multiple children (e.g. photo + camera badge button),
    // keep it as a UI container so both photo and badge are extracted individually!
    if (childrenCount > 1) {
      return false;
    }
    return true;
  }

  // 5. Direct vector shapes are vector assets
  if (
    node.type === "VECTOR" ||
    node.type === "BOOLEAN_OPERATION" ||
    node.type === "STAR" ||
    node.type === "LINE" ||
    node.type === "POLYGON"
  ) {
    return true;
  }

  // 6. Containers: FRAME, GROUP, COMPONENT, INSTANCE
  if (
    node.type === "FRAME" ||
    node.type === "GROUP" ||
    node.type === "COMPONENT" ||
    node.type === "INSTANCE"
  ) {
    // Figma GROUP with no text is typically an illustration, mascot, or graphic drawing
    if (node.type === "GROUP" && childrenCount > 0 && node.width <= 700 && node.height <= 700) {
      return true;
    }

    // Check if container has AutoLayout with multiple items (flex row/col)
    const isAutoLayoutContainer =
      "layoutMode" in node &&
      ((node as FrameNode).layoutMode === "HORIZONTAL" ||
        (node as FrameNode).layoutMode === "VERTICAL");

    if (isAutoLayoutContainer && childrenCount > 1) {
      // AutoLayout frames with multiple children are layout containers, not single assets
      return false;
    }

    // Check single avatar / photo keywords (e.g. "Avatar", "Photo", "Profile Pic")
    const matchesImageKw = IMAGE_ASSET_KEYWORDS.some((kw) => nameLower.includes(kw));
    if (matchesImageKw && childrenCount <= 1 && node.width <= 160 && node.height <= 160) {
      return true;
    }

    // Check icon keywords
    const matchesIconKw = ICON_KEYWORDS.some((kw) => nameLower.includes(kw));
    if (matchesIconKw && node.width <= 160 && node.height <= 160) {
      return true;
    }

    // Small graphic containers <= 48x48 with no text are almost universally icons/indicators
    if (node.width <= 48 && node.height <= 48) {
      if (hasImageFillDeep(node) && childrenCount > 1) return false;
      return true;
    }

    // Containers up to 72x72 where width == height (square icon containers)
    if (node.width <= 72 && node.height <= 72 && Math.abs(node.width - node.height) <= 4) {
      if (hasImageFillDeep(node) && childrenCount > 1) return false;
      return true;
    }
  }

  return false;
}

// Clean and optimize exported SVG string to be compact, standard, and lightning fast
function optimizeSvg(rawSvg: string): string {
  if (!rawSvg || typeof rawSvg !== "string") return "";

  let svg = rawSvg.trim();

  // 1. Remove XML declaration and DOCTYPE
  svg = svg.replace(/<\?xml[\s\S]*?\?>/gi, "");
  svg = svg.replace(/<!DOCTYPE[\s\S]*?>/gi, "");

  // 2. Remove XML comments
  svg = svg.replace(/<!--[\s\S]*?-->/g, "");

  // 3. Remove metadata, desc, title tags
  svg = svg.replace(/<(metadata|desc|title)[\s\S]*?<\/\1>/gi, "");

  // 4. Remove xmlns:xlink if xlink is not used elsewhere
  if (!svg.includes("xlink:href") && !svg.includes("xlink:title")) {
    svg = svg.replace(/\s+xmlns:xlink="[^"]*"/gi, "");
  }

  // 5. Remove xml:space="preserve"
  svg = svg.replace(/\s+xml:space="[^"]*"/gi, "");

  // 6. Find all IDs that are referenced in url(#id) or href="#id"
  const referencedIds = new Set<string>();
  const refMatches = svg.matchAll(/url\(#([a-zA-Z0-9_\-]+)\)|href="#([a-zA-Z0-9_\-]+)"/g);
  for (const m of refMatches) {
    if (m[1]) referencedIds.add(m[1]);
    if (m[2]) referencedIds.add(m[2]);
  }

  // Strip unreferenced id attributes to eliminate verbose Figma layer IDs
  svg = svg.replace(/\s+id="([^"]+)"/g, (match, idVal) => {
    return referencedIds.has(idVal) ? match : "";
  });

  // 7. Remove redundant full-bleed clipPath and wrapping <g clip-path="...">
  const clipPathRegex = /<clipPath\s+id="([^"]+)">\s*<rect\s+([^>]*)\/>\s*<\/clipPath>/gi;
  const redundantClipIds = new Set<string>();
  let clipMatch: RegExpExecArray | null;
  while ((clipMatch = clipPathRegex.exec(svg)) !== null) {
    const clipId = clipMatch[1];
    const rectAttrs = clipMatch[2];
    const hasRadius = /r[xy]=/i.test(rectAttrs);
    const hasTransform = /transform=/i.test(rectAttrs);
    const hasOffset = /x="[1-9]|y="[1-9]/i.test(rectAttrs);
    if (!hasRadius && !hasTransform && !hasOffset) {
      redundantClipIds.add(clipId);
    }
  }

  for (const clipId of redundantClipIds) {
    const cpPattern = new RegExp(`<clipPath\\s+id="${clipId}">[\\s\\S]*?<\\/clipPath>`, "gi");
    svg = svg.replace(cpPattern, "");
    const gPattern = new RegExp(`<g\\s+clip-path="url\\(#${clipId}\\)">([\\s\\S]*?)<\\/g>`, "gi");
    svg = svg.replace(gPattern, "$1");
  }

  // 8. Remove empty <defs></defs> and empty <g></g>
  svg = svg.replace(/<defs>\s*<\/defs>/gi, "");
  svg = svg.replace(/<g>\s*<\/g>/gi, "");

  // 9. Round long floating point numbers (3+ decimal digits) to at most 2 decimals
  svg = svg.replace(/(-?\d+\.\d{3,})/g, (numStr) => {
    const val = parseFloat(numStr);
    if (isNaN(val)) return numStr;
    const rounded = Math.round(val * 100) / 100;
    return rounded.toString();
  });

  // 10. Collapse multiple whitespace and newlines
  svg = svg.replace(/>\s+</g, "><");
  svg = svg.replace(/\s{2,}/g, " ");

  return svg.trim();
}

// Extract and export SVG (with timeout protection so Figma never freezes)
async function exportNodeToSvg(node: SceneNode): Promise<string | null> {
  const exportTask = (async () => {
    // Method 1: Try SVG_STRING directly (fastest, standard in modern Figma Plugin API)
    try {
      const svgString = await (node as any).exportAsync({
        format: "SVG_STRING",
        svgIdAttribute: false,
        svgOutlineText: false,
        svgSimplifyStroke: true,
      });
      if (typeof svgString === "string" && svgString.trim().length > 0) {
        return svgString;
      }
    } catch (_) {}

    // Method 2: Basic SVG_STRING without extra options
    try {
      const svgString = await (node as any).exportAsync({
        format: "SVG_STRING",
      });
      if (typeof svgString === "string" && svgString.trim().length > 0) {
        return svgString;
      }
    } catch (_) {}

    // Method 3: Binary SVG with safe decoding (no TextDecoder dependency)
    try {
      const bytes: Uint8Array = await node.exportAsync({
        format: "SVG",
      });
      if (bytes && bytes.length > 0) {
        return uint8ArrayToUtf8String(bytes);
      }
    } catch (e3) {
      console.warn(`Failed to export SVG for node ${node.name}:`, e3);
    }

    return null;
  })();

  return withTimeout(exportTask, 6000, null);
}

async function exportUnclippedSvg(node: SceneNode): Promise<{ svg?: string; why?: string }> {
  let copy: SceneNode | undefined;
  try {
    copy = node.clone(); // lands on the current page
    const svg = await exportNodeToSvg(copy);
    if (!svg) return { why: "its copy could not be exported" };
    return isEmptyExport(svg) ? { why: "its copy is empty too" } : { svg: optimizeSvg(svg) };
  } catch (e: any) {
    return { why: `copy failed: ${e?.message || e}` }; // e.g. view-only access
  } finally {
    copy?.remove();
  }
}

// Extract image asset as lightweight PNG & base64 dataUri
async function exportNodeToImage(
  node: SceneNode,
  maxDimension: number = 360
): Promise<{ dataUri: string; svgPreview: string } | null> {
  const exportTask = (async () => {
    try {
      const maxSide = Math.max(node.width, node.height);
      const scale = maxSide > maxDimension ? Math.round((maxDimension / maxSide) * 100) / 100 : 1;

      const bytes: Uint8Array = await node.exportAsync({
        format: "PNG",
        constraint: {
          type: "SCALE",
          value: Math.max(0.2, scale),
        },
      });

      if (bytes && bytes.length > 0) {
        const base64 = uint8ArrayToBase64(bytes);
        const dataUri = `data:image/png;base64,${base64}`;
        const w = Math.round(node.width);
        const h = Math.round(node.height);
        const isCircle = Math.abs(w - h) <= 4 && w <= 96;
        const radius = isCircle ? Math.round(w / 2) : 6;

        // Clean lightweight SVG vector placeholder (NEVER embed massive base64 in SVG!)
        const svgPreview = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="none" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" rx="${radius}" fill="#334155"/><circle cx="${Math.round(w / 2)}" cy="${Math.round(h * 0.4)}" r="${Math.round(w * 0.18)}" fill="#94A3B8"/><path d="M${Math.round(w * 0.2)} ${Math.round(h * 0.85)}C${Math.round(w * 0.2)} ${Math.round(h * 0.65)} ${Math.round(w * 0.35)} ${Math.round(h * 0.6)} ${Math.round(w * 0.5)} ${Math.round(h * 0.6)}C${Math.round(w * 0.65)} ${Math.round(h * 0.6)} ${Math.round(w * 0.8)} ${Math.round(h * 0.65)} ${Math.round(w * 0.8)} ${Math.round(h * 0.85)}Z" fill="#94A3B8"/></svg>`;

        return { dataUri, svgPreview };
      }
    } catch (err) {
      console.warn(`Failed to export image for node ${node.name}:`, err);
    }
    return null;
  })();

  return withTimeout(exportTask, 6000, null);
}

type ComponentTarget = ComponentNode | ComponentSetNode;

interface SyncContext {
  components: Map<string, { node: ComponentTarget; file: string }>;
  warnings: string[];
  overridden: Map<string, string[]>; // layer id -> fields an instance changed
}

interface ProcessOptions {
  includeHidden?: boolean;
  maxSvgCount?: number;
  sync?: SyncContext;
}

async function exportPng(node: SceneNode, scale: number, ms = 20000): Promise<Uint8Array | null> {
  const task = node
    .exportAsync({ format: "PNG", constraint: { type: "SCALE", value: scale } })
    .catch(() => null);
  return withTimeout<Uint8Array | null>(task, ms, null);
}

async function componentRef(node: InstanceNode, sync: SyncContext): Promise<ExtractedNode["component"]> {
  const main = await node.getMainComponentAsync();
  if (!main) return undefined;
  const target: ComponentTarget = main.parent && main.parent.type === "COMPONENT_SET" ? main.parent : main;
  let entry = sync.components.get(target.id);
  if (!entry) {
    // The id keeps same-named components apart without reading the whole file to find them.
    const id = target.id.replace(/[^a-zA-Z0-9]+/g, "_");
    entry = { node: target, file: `components/${sanitizeFileName(target.name)}-${id}.json` };
    sync.components.set(target.id, entry);
  }
  const properties: Record<string, string | boolean> = {};
  for (const [key, prop] of Object.entries(node.componentProperties)) {
    let value = prop.value;
    if (prop.type === "INSTANCE_SWAP") {
      value = (await figma.getNodeByIdAsync(String(value)))?.name || value;
    }
    properties[key.split("#")[0]] = value;
  }
  // Layers switched off by hand would otherwise come back from the component file.
  const hidden: string[] = [];
  for (const { id, overriddenFields } of node.overrides || []) {
    if (!(overriddenFields as string[]).includes("visible")) continue;
    const layer = (await figma.getNodeByIdAsync(id)) as SceneNode | null;
    if (layer && !layer.visible) hidden.push(layer.name);
  }
  return { name: target.name, file: entry.file, properties, hidden: hidden.length ? hidden : undefined };
}

// An image fill on a container that stays a container (e.g. a photo behind text).
async function addImageFill(node: SceneNode, hash: string, assets: AssetMap, sync: SyncContext) {
  try {
    const bytes = await figma.getImageByHash(hash)!.getBytesAsync();
    const key = `${sanitizeIdentifier(node.name)}-fill-${hash.slice(0, 8)}`;
    assets[key] = {
      name: node.name,
      type: "image",
      width: Math.round(node.width),
      height: Math.round(node.height),
      svg: "",
      png: bytes,
    };
    return key;
  } catch (_) {
    sync.warnings.push(`Image fill not exported: ${node.name}`);
    return undefined;
  }
}

// Recursively traverse scene nodes
async function processNode(
  node: SceneNode,
  assets: AssetMap,
  options: ProcessOptions,
  isRoot: boolean = true
): Promise<ExtractedNode | null> {
  if (!options.includeHidden && !node.visible) {
    return null;
  }

  const cleanName = sanitizeIdentifier(node.name);
  const extracted: ExtractedNode = {
    id: node.id,
    name: node.name,
    cleanName,
    type: node.type,
    visible: node.visible,
    width: Math.round(node.width * 10) / 10,
    height: Math.round(node.height * 10) / 10,
    styles: {},
  };

  // Position is only implied by auto layout; everywhere else it has to be written down.
  const parent = node.parent as any;
  if (
    !isRoot &&
    parent &&
    "width" in parent &&
    ((node as any).layoutPositioning === "ABSOLUTE" ||
      (parent.layoutMode !== "HORIZONTAL" && parent.layoutMode !== "VERTICAL"))
  ) {
    extracted.absolutePosition = relativePosition(node, parent);
  }

  const isImg = hasImageFillDeep(node);
  const isAsset = !(options.sync && isRoot) && isIconOrAsset(node, isRoot) && !(options.sync && isUiAroundPicture(node));
  if (options.sync && node.type === "INSTANCE") {
    for (const { id, overriddenFields } of node.overrides || []) {
      options.sync.overridden.set(id, [...(options.sync.overridden.get(id) || []), ...(overriddenFields as string[])]);
    }
  }

  // Check if this node is an icon/vector/image asset container
  if (isAsset && Object.keys(assets).length < (options.maxSvgCount || 80)) {
    // Generate clean, readable asset key (cleanName + short ID)
    const rawId = node.id.replace(/[^a-zA-Z0-9]/g, "");
    const shortId = rawId.slice(-6) || "0";
    let assetKey = `${cleanName}-${shortId}`;
    let counter = 2;
    while (assets[assetKey]) {
      assetKey = `${cleanName}-${shortId}-${counter++}`;
    }

    let svgCode: string | null = null;
    let dataUri: string | undefined = undefined;
    let finalType: "vector" | "image" = isImg ? "image" : "vector";

    if (!isImg) {
      // Vector icon or illustration: export real SVG
      svgCode = await exportNodeToSvg(node);

      // Check if Figma embedded a base64 raster image inside the SVG
      if (svgCode && (svgCode.includes("<image") || svgCode.includes("data:image/"))) {
        finalType = "image";
        const imgRes = await exportNodeToImage(node);
        if (imgRes) {
          svgCode = imgRes.svgPreview;
          dataUri = imgRes.dataUri;
        } else {
          svgCode = optimizeSvg(svgCode.replace(/<image[\s\S]*?\/>/gi, ""));
        }
      } else if (svgCode) {
        svgCode = optimizeSvg(svgCode);
      } else {
        // Fallback: if SVG export failed on container, try image export
        const imgRes = await exportNodeToImage(node);
        if (imgRes) {
          finalType = "image";
          svgCode = imgRes.svgPreview;
          dataUri = imgRes.dataUri;
        }
      }
    } else {
      // Real image / photo / avatar: export crisp thumbnail PNG & vector placeholder
      const imgRes = await exportNodeToImage(node);
      if (imgRes) {
        svgCode = imgRes.svgPreview;
        dataUri = imgRes.dataUri;
      } else {
        const radius = Math.round(node.width <= 64 ? node.width / 2 : 6);
        svgCode = `<svg width="${Math.round(node.width)}" height="${Math.round(node.height)}" viewBox="0 0 ${Math.round(node.width)} ${Math.round(node.height)}" fill="none"><rect width="100%" height="100%" rx="${radius}" fill="#E2E8F0"/><text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" font-family="sans-serif" font-size="10" font-weight="600" fill="#64748B">IMAGE</text></svg>`;
      }
    }

    let png: Uint8Array | undefined;
    if (options.sync && finalType === "image") {
      png = (await exportPng(node, 2)) || undefined;
      // Never ship the grey placeholder as if it were the real image.
      if (!png) {
        options.sync.warnings.push(`Image not exported: ${node.name}`);
        svgCode = null;
      }
    } else if (options.sync && !svgCode) {
      options.sync.warnings.push(`Icon not exported: ${node.name}`);
    }
    // Figma renders nothing for a layer outside its frame's clip; a copy on the page is not clipped.
    // Not limited to "vector": a failed SVG export falls back to a 1x1 PNG, which counts as "image".
    let why = "";
    if (options.sync && svgCode && !isImg && isEmptyExport(png || svgCode)) {
      const copy = await exportUnclippedSvg(node);
      if (copy.svg) {
        svgCode = copy.svg;
        finalType = "vector";
        png = dataUri = undefined;
      } else why = `; ${copy.why}`;
    }
    // An empty export is not an asset: describe the layer itself instead.
    if (options.sync && svgCode && isEmptyExport(png || svgCode)) {
      options.sync.warnings.push(`Empty export, asset left out: ${node.name} (${node.type} ${extracted.width}x${extracted.height}${why})`);
      svgCode = null;
    }

    if (svgCode) {
      assets[assetKey] = {
        id: node.id,
        name: node.name,
        type: finalType,
        width: Math.round(node.width),
        height: Math.round(node.height),
        svg: svgCode,
        dataUri,
        png,
      };
      extracted.assetKey = assetKey;
      if (finalType === "image") {
        extracted.styles.backgroundColor = `[Image Asset: ${node.name}]`;
      }
      if (options.sync && hasInteractiveChild(node)) {
        options.sync.warnings.push(`Flattened into one asset, its controls can't be tapped separately: ${node.name}`);
      }
      return extracted;
    }
  }

  // Fills (background & color - skip TEXT nodes since their fills represent font color)
  if (node.type !== "TEXT" && "fills" in node && Array.isArray(node.fills) && node.fills.length > 0) {
    const visibleFills = (node.fills as ReadonlyArray<Paint>).filter((f) => f.visible !== false);
    for (const fill of visibleFills) {
      if (fill.type === "SOLID") {
        extracted.styles.backgroundColor = paintToColorString(fill);
        break;
      } else if (
        fill.type === "GRADIENT_LINEAR" ||
        fill.type === "GRADIENT_RADIAL"
      ) {
        extracted.styles.gradient = gradientToCss(fill);
        break;
      } else if (fill.type === "IMAGE") {
        if (options.sync && fill.imageHash) {
          extracted.assetKey = await addImageFill(node, fill.imageHash, assets, options.sync);
        }
        extracted.styles.backgroundColor = "[Image fill]";
        break;
      }
    }
  }

  // Strokes (borders)
  if (
    "strokes" in node &&
    Array.isArray(node.strokes) &&
    node.strokes.length > 0 &&
    "strokeWeight" in node &&
    typeof node.strokeWeight === "number" &&
    node.strokeWeight > 0
  ) {
    const visibleStrokes = node.strokes.filter((s) => s.visible !== false);
    if (visibleStrokes.length > 0 && visibleStrokes[0].type === "SOLID") {
      const strokeColor = paintToColorString(visibleStrokes[0]);
      extracted.styles.border = `${node.strokeWeight}px solid ${strokeColor}`;
    }
  }

  // Corner radius
  if ("cornerRadius" in node) {
    if (typeof node.cornerRadius === "number" && node.cornerRadius > 0) {
      extracted.styles.borderRadius = node.cornerRadius;
    } else if (typeof node.cornerRadius === "symbol") {
      // Mixed corner radius
      const tl = (node as any).topLeftRadius || 0;
      const tr = (node as any).topRightRadius || 0;
      const br = (node as any).bottomRightRadius || 0;
      const bl = (node as any).bottomLeftRadius || 0;
      extracted.styles.borderRadius = `${tl}px ${tr}px ${br}px ${bl}px`;
    }
  }

  // Effects (shadows, blurs)
  if ("effects" in node && Array.isArray(node.effects)) {
    const shadows: string[] = [];
    for (const effect of node.effects) {
      if (effect.visible !== false && effect.type === "DROP_SHADOW") {
        const c = effect.color;
        const color = `rgba(${Math.round(c.r * 255)}, ${Math.round(
          c.g * 255
        )}, ${Math.round(c.b * 255)}, ${Math.round(c.a * 100) / 100})`;
        shadows.push(
          `${effect.offset.x}px ${effect.offset.y}px ${effect.radius}px ${
            effect.spread || 0
          }px ${color}`
        );
      }
    }
    if (shadows.length > 0) {
      extracted.styles.boxShadow = shadows.join(", ");
    }
  }

  // Opacity
  if ("opacity" in node && typeof node.opacity === "number" && node.opacity < 1) {
    extracted.styles.opacity = Math.round(node.opacity * 100) / 100;
  }

  // Layout & AutoLayout properties
  if ("layoutMode" in node) {
    const frame = node as FrameNode;
    let mode: "NONE" | "ROW" | "COLUMN" = "NONE";
    if (frame.layoutMode === "HORIZONTAL") mode = "ROW";
    if (frame.layoutMode === "VERTICAL") mode = "COLUMN";

    const isWrap = (frame as any).layoutWrap === "WRAP";

    const primaryAlign = frame.primaryAxisAlignItems || (frame as any).primaryAxisAlignment;
    let justifyContent = "flex-start";
    if (primaryAlign === "CENTER") justifyContent = "center";
    if (primaryAlign === "MAX") justifyContent = "flex-end";
    if (primaryAlign === "SPACE_BETWEEN")
      justifyContent = "space-between";

    const counterAlign = frame.counterAxisAlignItems || (frame as any).counterAxisAlignment;
    let alignItems = "flex-start";
    if (counterAlign === "CENTER") alignItems = "center";
    if (counterAlign === "MAX") alignItems = "flex-end";
    if (counterAlign === "BASELINE") alignItems = "baseline";

    extracted.layout = {
      mode,
      wrap: isWrap,
      gap: frame.itemSpacing || 0,
      padding: {
        top: frame.paddingTop || 0,
        right: frame.paddingRight || 0,
        bottom: frame.paddingBottom || 0,
        left: frame.paddingLeft || 0,
      },
      justifyContent,
      alignItems,
      horizontalSizing: frame.layoutSizingHorizontal || "FIXED",
      verticalSizing: frame.layoutSizingVertical || "FIXED",
      isAbsolute: (node as any).layoutPositioning === "ABSOLUTE",
    };

    if (frame.clipsContent) {
      extracted.styles.overflow = "hidden";
    }
  }

  // Typography for TEXT nodes
  if (node.type === "TEXT") {
    const textNode = node as TextNode;
    const segments: ExtractedTextSegment[] = [];

    try {
      if (typeof textNode.getStyledTextSegments === "function") {
        const rawSegments = textNode.getStyledTextSegments([
          "fontSize",
          "fontName",
          "lineHeight",
          "letterSpacing",
          "fills",
        ]);

        for (const seg of rawSegments) {
          let segColor: string | undefined;
          if (Array.isArray(seg.fills) && seg.fills.length > 0) {
            const f = seg.fills[0];
            if (f.type === "SOLID") {
              segColor = paintToColorString(f);
            }
          }

          let segLineHeight: string | undefined;
          if (seg.lineHeight && typeof seg.lineHeight === "object") {
            if (seg.lineHeight.unit === "PIXELS") {
              segLineHeight = `${Math.round(seg.lineHeight.value)}px`;
            } else if (seg.lineHeight.unit === "PERCENT") {
              segLineHeight = `${Math.round(seg.lineHeight.value)}%`;
            }
          }

          let segLetterSpacing: string | undefined;
          if (seg.letterSpacing && typeof seg.letterSpacing === "object") {
            if (seg.letterSpacing.unit === "PIXELS") {
              segLetterSpacing = `${Math.round(seg.letterSpacing.value * 10) / 10}px`;
            } else if (seg.letterSpacing.unit === "PERCENT") {
              segLetterSpacing = `${Math.round(seg.letterSpacing.value)}%`;
            }
          }

          segments.push({
            text: seg.characters,
            fontFamily: seg.fontName.family,
            fontWeight: mapFontWeight(seg.fontName.style),
            fontSize: Math.round(seg.fontSize),
            lineHeight: segLineHeight,
            letterSpacing: segLetterSpacing,
            color: segColor,
          });
        }
      }
    } catch (err) {
      // Fallback if getStyledTextSegments fails
      const font =
        typeof textNode.fontName === "object" ? textNode.fontName : null;
      let fallbackColor: string | undefined;
      if ("fills" in textNode && Array.isArray(textNode.fills) && textNode.fills.length > 0) {
        const firstVisibleFill = (textNode.fills as ReadonlyArray<Paint>).find((f) => f.visible !== false);
        if (firstVisibleFill && firstVisibleFill.type === "SOLID") {
          fallbackColor = paintToColorString(firstVisibleFill);
        }
      }
      segments.push({
        text: textNode.characters,
        fontFamily: font ? font.family : "Inter",
        fontWeight: font ? mapFontWeight(font.style) : 400,
        fontSize:
          typeof textNode.fontSize === "number"
            ? Math.round(textNode.fontSize)
            : 16,
        color: fallbackColor,
      });
    }

    let textAlign = "left";
    if (textNode.textAlignHorizontal === "CENTER") textAlign = "center";
    if (textNode.textAlignHorizontal === "RIGHT") textAlign = "right";
    if (textNode.textAlignHorizontal === "JUSTIFIED") textAlign = "justify";

    extracted.typography = {
      characters: textNode.characters,
      segments,
      textAlign,
    };
  }

  // Recursively process children
  if ("children" in node && Array.isArray(node.children)) {
    extracted.children = [];
    for (const child of node.children) {
      const processedChild = await processNode(child, assets, options, false);
      if (processedChild) {
        extracted.children.push(processedChild);
      }
    }
  }

  if (options.sync && node.type === "INSTANCE" && !isRoot) {
    extracted.component = await componentRef(node, options.sync);
    if (extracted.component) {
      const { overridden } = options.sync;
      extracted.children = instanceContent(extracted.children || [], overridden);
      return ownOverrides(extracted, overridden.get(node.id) || []);
    }
  }

  return extracted;
}

// assetRef turns an asset key into the fields that point at it.
function specTree(node: ExtractedNode, assetRef: (key: string) => object): any {
  const item: any = {
    layer: node.name,
    type: node.type,
    size: `${node.width}x${node.height}`,
  };

  if (node.component) {
    item.component = node.component;
  }
  if (node.assetKey) {
    Object.assign(item, assetRef(node.assetKey));
  }
  if (node.absolutePosition) {
    item.absolutePosition = node.absolutePosition;
  }
  // A collapsed icon or image has nothing else to describe.
  if (node.assetKey && !node.children) {
    return item;
  }

  if (node.layout && node.layout.mode !== "NONE") {
    item.layout = {
      direction: node.layout.mode === "ROW" ? "row" : "column",
      gap: `${node.layout.gap}px`,
      padding: `${node.layout.padding.top}px ${node.layout.padding.right}px ${node.layout.padding.bottom}px ${node.layout.padding.left}px`,
      wrap: node.layout.wrap || undefined,
      justifyContent: node.layout.justifyContent,
      alignItems: node.layout.alignItems,
      sizing: `H:${node.layout.horizontalSizing} V:${node.layout.verticalSizing}`,
    };
  }

  if (Object.keys(node.styles).length > 0) {
    item.styles = node.styles;
  }

  if (node.typography) {
    item.typography = {
      text: node.typography.characters,
      textAlign: node.typography.textAlign,
      segments: node.typography.segments.map((s) => ({
        font: `${s.fontFamily} ${s.fontWeight} ${s.fontSize}px`,
        lineHeight: s.lineHeight || "normal",
        letterSpacing: s.letterSpacing,
        color: s.color || "inherit",
        text: s.text.length > 50 ? s.text.slice(0, 47) + "..." : s.text,
      })),
    };
  }

  if (node.children && node.children.length > 0) {
    item.children = node.children.map((c) => specTree(c, assetRef));
  }

  return item;
}

// Generate AI Prompt & Hierarchical Spec
function generateAiSpec(root: ExtractedNode, assets: AssetMap): string {
  const aiTree = specTree(root, (key) =>
    assets[key] && assets[key].type === "image" ? { imageAssetKey: key } : { iconAssetKey: key }
  );

  const assetList: { [key: string]: any } = {};
  for (const [key, val] of Object.entries(assets)) {
    if (val.type === "image") {
      assetList[key] = {
        type: "image",
        name: val.name,
        width: val.width,
        height: val.height,
        assetPath: `assets/${key}.png`,
      };
    } else {
      assetList[key] = val.svg;
    }
  }

  const totalAssetsCount = Object.keys(assets).length;
  const aiPrompt = `### FIGMA DESIGN SPECIFICATION (PIXEL-PERFECT IMPLEMENTATION)
Use this exact hierarchical spec and assets to build the component/screen.
DO NOT guess spacing, font sizes, or colors. Use the exact values below.
DESIGN SYSTEM PRIORITY: If the codebase has synced design tokens or component JSON files (e.g. components/*.json, tokens/*.json), prioritize reusing those existing components, color tokens, and typography styles instead of hardcoding raw values.
For all icons, render the provided clean SVG code directly. For image assets, use the real image file at the listed asset path (export it from the plugin); never substitute a stock or placeholder photo.

---
#### 1. SCREEN HIERARCHY & STYLES (JSON Tree)
\`\`\`json
${JSON.stringify(aiTree, null, 2)}
\`\`\`

---
#### 2. EXTRACTED SVG ICONS & ASSETS (${totalAssetsCount} found)
${
  totalAssetsCount === 0
    ? "_No vector icons or image assets found in selection._"
    : `\`\`\`json\n${JSON.stringify(assetList, null, 2)}\n\`\`\``
}
`;

  return aiPrompt;
}

// Screen sync: every screen and modal on the chosen pages, plus what they use.
interface SyncFile {
  path: string; // relative to the configured base directory
  name: string;
  kind: "screen" | "modal" | "shared";
  content: string | Uint8Array;
  nodeId?: string;
  pageId?: string;
  page?: string;
  notes?: object; // recorded in .figstyle.json, so root files cover screens synced earlier
}

interface TopFrame {
  node: FrameNode | ComponentNode;
  page: PageNode;
  containerId: string; // the section holding it directly, or the page
}

function sortKeys(obj: any): any {
  if (obj === null || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(sortKeys);
  const sorted: any = {};
  for (const key of Object.keys(obj).sort()) {
    sorted[key] = sortKeys(obj[key]);
  }
  return sorted;
}

function topFrames(parent: PageNode | SectionNode, page: PageNode): TopFrame[] {
  const out: TopFrame[] = [];
  for (const node of parent.children) {
    if (!node.visible) continue;
    if (node.type === "SECTION") out.push(...topFrames(node, page));
    else if (node.type === "FRAME" || node.type === "COMPONENT") out.push({ node, page, containerId: parent.id });
  }
  return out;
}

function cleanSpecForGit(extracted: ExtractedNode): any {
  const result: any = {
    name: extracted.name,
    type: extracted.type,
    width: extracted.width,
    height: extracted.height,
  };
  if (extracted.layout && extracted.layout.mode !== "NONE") {
    result.layout = {
      mode: extracted.layout.mode,
      wrap: extracted.layout.wrap,
      gap: extracted.layout.gap,
      padding: extracted.layout.padding,
      alignItems: extracted.layout.alignItems,
      justifyContent: extracted.layout.justifyContent,
      horizontalSizing: extracted.layout.horizontalSizing,
      verticalSizing: extracted.layout.verticalSizing,
    };
  }
  if (extracted.styles && Object.keys(extracted.styles).length > 0) {
    result.styles = extracted.styles;
  }
  if (extracted.typography) {
    result.typography = extracted.typography;
  }
  if (extracted.absolutePosition) {
    result.absolutePosition = extracted.absolutePosition;
  }
  if (extracted.component) {
    result.component = extracted.component;
  }
  if (extracted.assetKey) {
    result.assetKey = extracted.assetKey;
  }
  if (extracted.children && extracted.children.length > 0) {
    result.children = extracted.children.map(cleanSpecForGit);
  }
  return result;
}

// Moves extracted assets into shared files and returns how to point at them from "../" * depth.
function storeAssets(assets: AssetMap, depth: number, files: Map<string, SyncFile>) {
  const paths: Record<string, string> = {};
  for (const [key, asset] of Object.entries(assets)) {
    const content = asset.png || asset.svg;
    const jpg = asset.png && asset.png[0] === 0xff;
    const ext = !asset.png ? "svg" : jpg ? "jpg" : asset.png[0] === 0x47 ? "gif" : "png";
    const path = `assets/${sanitizeIdentifier(asset.name)}-${hashContent(content)}.${ext}`;
    files.set(path, { path, name: asset.name, kind: "shared", content });
    paths[key] = "../".repeat(depth) + path;
  }
  return (key: string) => ({ asset: paths[key] });
}

// Adds asset paths to a component tree already cleaned for git.
function cleanWithAssets(node: ExtractedNode, assetRef: (key: string) => object): any {
  const result = cleanSpecForGit(node);
  if (node.assetKey) Object.assign(result, assetRef(node.assetKey));
  delete result.assetKey;
  if (node.children) result.children = node.children.map((c) => cleanWithAssets(c, assetRef));
  return result;
}

type Progress = (message: string, done?: number, total?: number) => Promise<void>;

async function componentFiles(sync: SyncContext, files: Map<string, SyncFile>, progress: Progress) {
  const info: Record<string, object> = {};
  let done = 0;
  // The map grows while we walk it: components can use other components.
  for (const { node, file } of sync.components.values()) {
    await progress(`Step 3 of 4: Reading component "${node.name}"`, ++done, sync.components.size);
    // A component can live on a page that is not loaded yet.
    let owner: BaseNode | null = node;
    while (owner && owner.type !== "PAGE") owner = owner.parent;
    if (owner) await owner.loadAsync();
    const assets: AssetMap = {};
    const options = { sync, maxSvgCount: Infinity };
    const variants = node.type === "COMPONENT_SET" ? node.children : [node];
    const specs: { name: string; spec: ExtractedNode }[] = [];
    const before = sync.warnings.length;
    for (const variant of variants) {
      if (variant.type !== "COMPONENT") continue;
      const spec = await processNode(variant, assets, options, true);
      if (spec) specs.push({ name: variant.name, spec });
    }
    const assetRef = storeAssets(assets, 1, files);
    const data = {
      name: node.name,
      description: node.description || "",
      type: node.type,
      variants: specs.map((v) => ({ variantName: v.name, spec: cleanWithAssets(v.spec, assetRef) })),
    };
    files.set(file, { path: file, name: node.name, kind: "shared", content: JSON.stringify(sortKeys(data), null, 2) });

    let definitions: ComponentPropertyDefinitions = {};
    try {
      definitions = node.componentPropertyDefinitions || {};
    } catch (_) {} // Figma throws for some broken component sets.
    const properties = Object.entries(definitions).map(([key, def]) =>
      `${key.split("#")[0]}: ${def.type === "VARIANT" ? (def.variantOptions || []).join(" | ") : def.type.toLowerCase().replace("_", " ")}`
    );
    const warnings = sync.warnings.slice(before);
    const unnamed = [node.name, ...Object.keys(definitions).map((k) => k.split("#")[0])].filter(isDefaultName);
    if (unnamed.length) warnings.push(`Default names in component "${node.name}": ${unnamed.join(", ")}`);
    sync.warnings.splice(before, Infinity, ...warnings);
    const uses = new Set<string>();
    const collect = (n: ExtractedNode) => {
      if (n.component) uses.add(n.component.file);
      (n.children || []).forEach(collect);
    };
    specs.forEach((v) => collect(v.spec));
    info[file] = { name: node.name, variants: specs.map((v) => v.name), properties, uses: [...uses].sort(), warnings: [...new Set(warnings)] };
  }
  return info;
}

async function tokenFiles(): Promise<SyncFile[]> {
  const files: SyncFile[] = [];
  const paintStyles = await figma.getLocalPaintStylesAsync();
  const colorTokens: Record<string, any> = {};
  for (const style of paintStyles) {
    if (style.paints && style.paints.length > 0) {
      const first = style.paints[0];
      if (first.type === "SOLID") {
        colorTokens[style.name] = {
          value: paintToColorString(first),
          description: style.description || "",
        };
      } else if (first.type.startsWith("GRADIENT_")) {
        colorTokens[style.name] = {
          value: gradientToCss(first as GradientPaint),
          description: style.description || "",
        };
      }
    }
  }
  if (Object.keys(colorTokens).length > 0) {
    files.push({
      kind: "shared",
      path: "tokens/colors.json",
      name: "Color Tokens",
      content: JSON.stringify(sortKeys(colorTokens), null, 2),
    });
  }

  const textStyles = await figma.getLocalTextStylesAsync();
  const typographyTokens: Record<string, any> = {};
  for (const style of textStyles) {
    typographyTokens[style.name] = {
      fontFamily: style.fontName.family,
      fontStyle: style.fontName.style,
      fontSize: style.fontSize,
      lineHeight:
        style.lineHeight.unit === "PIXELS"
          ? `${style.lineHeight.value}px`
          : style.lineHeight.unit,
      letterSpacing:
        style.letterSpacing.unit === "PIXELS"
          ? `${style.letterSpacing.value}px`
          : `${style.letterSpacing.value}%`,
      description: style.description || "",
    };
  }
  if (Object.keys(typographyTokens).length > 0) {
    files.push({
      kind: "shared",
      path: "tokens/typography.json",
      name: "Typography Tokens",
      content: JSON.stringify(sortKeys(typographyTokens), null, 2),
    });
  }

  return files;
}

// Lists a page's sections for the picker, without reading what is inside the screens.
async function sendContainers(pageId: string) {
  const page = figma.root.children.find((p) => p.id === pageId);
  if (!page) return;
  // The pause lets the loading bar paint before Figma blocks on a large page.
  await new Promise((resolve) => setTimeout(resolve, 50));
  await page.loadAsync();
  const frames = topFrames(page, page);
  const countIn = (id: string) => frames.filter((f) => f.containerId === id).length;
  const containers: { id: string; name: string; depth: number; count: number }[] = [];
  const walk = (parent: PageNode | SectionNode, depth: number): number => {
    let total = 0;
    const sections = parent.children.filter((n): n is SectionNode => n.type === "SECTION" && n.visible);
    // Reading order on the canvas, not layer order.
    for (const section of sections.sort((a, b) => a.y - b.y || a.x - b.x)) {
      const row = { id: section.id, name: section.name, depth, count: 0 };
      const at = containers.push(row);
      row.count = countIn(section.id) + walk(section, depth + 1);
      if (!row.count) containers.splice(at - 1);
      total += row.count;
    }
    return total;
  };
  walk(page, 0);
  if (countIn(page.id)) {
    containers.push({ id: page.id, name: "Not in a section", depth: 0, count: countIn(page.id) });
  }
  figma.ui.postMessage({ type: "containers-loaded", pageId, containers });
}

async function scanScreens(options: {
  pageIds: string[];
  containerIds: string[];
  overrides?: Record<string, "screen" | "modal">;
}) {
  // The pause lets the message reach the UI before the next heavy, blocking call.
  const progress: Progress = async (message, done, total) => {
    figma.ui.postMessage({ type: "git-scanning", message, done, total });
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  try {
    await progress("Step 1 of 4: Opening pages");
    const overrides = options.overrides || {};
    const pages = figma.root.children.filter((p) => options.pageIds.includes(p.id));
    for (const page of pages) await page.loadAsync();
    await progress("Step 1 of 4: Finding screens and modals");
    const all: TopFrame[] = [];
    for (const page of pages) all.push(...topFrames(page, page));
    const ticked = new Set(options.containerIds);
    // Only ticked sections are read. Prototype links never cross pages.
    // shortcut: a modal opened only from an unticked section is found by its name or the Screen/Modal switch.
    const flows = new Map(all.filter((f) => ticked.has(f.containerId)).map((f) => [f.node.id, collectFlows(f.node)]));
    const overlayTargets = new Set([...flows.values()].flat().filter((f) => f.action === "overlay").map((f) => f.to));
    const kindOf = (f: TopFrame): "screen" | "modal" =>
      overrides[f.node.id] ||
      (overlayTargets.has(f.node.id) || isModalName(f.node.name) || findSheet<SceneNode>(f.node) ? "modal" : "screen");
    // A top-level component is only a screen or modal when it is used as one.
    const frames = all.filter((f) => f.node.type === "FRAME" || kindOf(f) === "modal");

    // Names count every frame on the page, so paths do not depend on which sections are ticked.
    const pageName = nameResolver(figma.root.children.map((p) => ({ id: p.id, name: p.name })));
    const names = new Map(
      pages.map((p) => [p.id, nameResolver(frames.filter((f) => f.page === p).map((f) => ({ id: f.node.id, name: f.node.name })))])
    );
    const basePath = (f: TopFrame) =>
      `${kindOf(f) === "modal" ? "modals" : "screens"}/${pageName(f.page.id, f.page.name)}/${names.get(f.page.id)!(f.node.id, f.node.name)}`;

    const sync: SyncContext = { components: new Map(), warnings: [], overridden: new Map() };
    // Canvas reading order within each section; frames a little out of line still count as one row.
    const row = (f: TopFrame) => Math.round(f.node.y / 200);
    const targets = frames
      .filter((f) => ticked.has(f.containerId))
      .sort((a, b) => a.containerId.localeCompare(b.containerId) || row(a) - row(b) || a.node.x - b.node.x);
    const read: { nodeId: string; name: string; section: string; kind: string; signature: Set<string>; texts: { text: string; size: number }[] }[] = [];
    // Specs are written after all frames are read, because a state's name depends on its neighbours.
    const specs: ((info: { group: string; states: number; title: string; hint: string }) => void)[] = [];
    const files = new Map<string, SyncFile>();

    for (let i = 0; i < targets.length; i++) {
      const frame = targets[i];
      const { node, page } = frame;
      await progress(`Step 2 of 4: Reading screen "${node.name}"`, i + 1, targets.length);
      const kind = kindOf(frame);
      const base = basePath(frame);
      const depth = base.split("/").length - 1;
      const up = "../".repeat(depth);

      const assets: AssetMap = {};
      const before = sync.warnings.length;
      const extracted = await processNode(node, assets, { sync, maxSvgCount: Infinity }, true);
      if (!extracted) continue;
      const tree = specTree(extracted, storeAssets(assets, depth, files));
      const texts: { text: string; size: number }[] = [];
      const collectTexts = (n: ExtractedNode) => {
        const text = n.typography?.characters.trim();
        if (text) texts.push({ text, size: n.typography!.segments[0]?.fontSize || 0 });
        (n.children || []).forEach(collectTexts);
      };
      collectTexts(extracted);
      const section = frame.containerId === page.id ? "" : node.parent!.name;
      // Modals are compared by their panel: the screen behind it would make different sheets look alike.
      const panelId = kind === "modal" ? findSheet<SceneNode>(node)?.id : undefined;
      const findNode = (n: ExtractedNode): ExtractedNode | undefined =>
        n.id === panelId ? n : (n.children || []).map(findNode).find(Boolean);
      const panel = findNode(extracted);
      // A sheet's heading names it better than its frame ("Frame 1000002929") does.
      let heading = { text: "", size: 0 };
      const findHeading = (n: ExtractedNode) => {
        const size = n.typography?.segments[0]?.fontSize || 0;
        if (size > heading.size) heading = { text: n.typography!.characters.trim(), size };
        (n.children || []).forEach(findHeading);
      };
      if (panel) findHeading(panel);
      const signature = layoutSignature(panel || extracted);
      read.push({ nodeId: node.id, name: heading.text || node.name, section: `${frame.containerId}|${section}`, kind, signature, texts });
      const png = await exportPng(node, 1, 30000);
      // Stopping here is safer than a sync that would delete the old screenshot.
      if (!png) throw new Error(`Could not export a screenshot of "${node.name}".`);

      const used = new Map<string, string>();
      const collect = (n: ExtractedNode) => {
        if (n.component) used.set(n.component.file, n.component.name);
        (n.children || []).forEach(collect);
      };
      collect(extracted);
      const links: { layer: string; trigger: string; action: string; to?: string; toName?: string }[] = [];
      for (const flow of flows.get(node.id) || []) {
        const isUrl = !!flow.to && flow.action === "url";
        const target = flow.to && !isUrl ? await figma.getNodeByIdAsync(flow.to) : null;
        links.push({ ...flow, toName: isUrl ? flow.to : target?.name });
      }
      if (isDefaultName(node.name)) sync.warnings.push(`Default frame name: ${node.name}`);
      const warnings = [...new Set(sync.warnings.slice(before))];
      const image = `${base.split("/").pop()}.png`;

      specs.push(({ group, states, title, hint }) => {
        const state = [title, hint].filter(Boolean).join(" · ");
        const interactions = links.map((link) => {
          const target = frames.find((f) => f.node.id === link.to);
          const to = target ? `[${target.node.name}](${encodeURI(up + basePath(target) + ".md")})` : link.toName;
          return `- ${link.trigger} "${link.layer}": ${link.action}${to ? ` → ${to}` : ""}`;
        });
        const content = `# ${kind === "modal" ? "Modal" : "Screen"}: ${node.name}${state ? ` — ${state}` : ""} (${extracted.width}x${extracted.height})
${states > 1 ? `\nOne of ${states} look-alike states of one ${kind}. See ${up}index.md.\n` : ""}
Build this ${kind} using the project's existing framework and conventions. Start from ${up}BUILD.md.
- Use the values in this spec exactly. Don't guess spacing, fonts or colors.
- A layer with a \`component\` is built from that component's file. Only what differs here (texts, icons,
  nested components, overridden styles or size) is listed under it.
- Use the icon and image files at the given \`asset\` paths. No placeholders.
${kind === "modal" ? "- This is a modal or bottom sheet: build the panel. If no screen in index.md matches what is dimmed behind it, build that screen too.\n" : ""}- Compare your result with [${image}](${encodeURI(image)}). If they disagree, this spec wins for
  values; report the difference.

## Components
${[...used].map(([file, name]) => `- [${name}](${encodeURI(up + file)})`).join("\n") || "None."}

## Interactions
${interactions.join("\n") || "None in the prototype. Ask what each control does; don't guess."}

## Layout
\`\`\`json
${JSON.stringify(tree, null, 2)}
\`\`\`
`;
        const meta = { name: node.name, kind, nodeId: node.id, pageId: page.id, page: page.name };
        const notes = { section, group, title, hint, components: [...used.keys()].sort(), flows: links, warnings };
        files.set(`${base}.md`, { ...meta, path: `${base}.md`, content, notes });
        files.set(`${base}.png`, { ...meta, path: `${base}.png`, content: png });
      });
    }

    // Look-alikes are only compared within one section and one kind.
    const groups = groupAlike(read.map((f) => ({ key: `${f.section}|${f.kind}`, name: f.name, signature: f.signature })));
    const described = describeFrames(read.map((f, i) => ({ section: f.section, group: groups[i], texts: f.texts })));
    const frameInfo = Object.fromEntries(
      read.map((f, i) => [f.nodeId, { section: f.section.split("|")[1], group: groups[i], ...described[i] }])
    );
    // A group is stored by its first frame's id, which stays the same when other sections are synced.
    specs.forEach((write, i) => {
      const members = read.filter((_, at) => groups[at] === groups[i]);
      write({ group: members[0].nodeId, states: members.length, ...described[i] });
    });

    const components = await componentFiles(sync, files, progress);
    await progress("Step 3 of 4: Reading color and text styles");
    for (const file of await tokenFiles()) files.set(file.path, file);

    figma.ui.postMessage({
      type: "screens-scanned",
      data: {
        source: figma.root.name,
        pageIds: options.pageIds,
        // Screens that exist but were not read, so their files are not mistaken for removed ones.
        unscanned: frames.filter((f) => !ticked.has(f.containerId)).map((f) => f.node.id),
        files: [...files.values()],
        frames: frameInfo,
        components,
        warnings: [...new Set(sync.warnings)],
      },
    });
  } catch (err: any) {
    console.error("Screen scan error:", err);
    figma.ui.postMessage({ type: "git-scan-error", message: err?.message || String(err) });
  }
}

// Main execution function when selection changes or extract is requested
async function extractCurrentSelection(options: any = {}) {
  try {
    const selection = figma.currentPage.selection;
    if (!selection || selection.length === 0) {
      figma.ui.postMessage({
        type: "empty-selection",
        message: "Please select a Frame, Screen, or Component on the canvas.",
      });
      return;
    }

    figma.ui.postMessage({
      type: "loading",
      message: `Scanning ${selection.length} selected layer(s)...`,
    });
    await new Promise((resolve) => setTimeout(resolve, 50)); // let the message paint

    const assets: AssetMap = {};
    const extractedNodes: ExtractedNode[] = [];

    for (const node of selection) {
      const extracted = await processNode(
        node,
        assets,
        {
          includeHidden: options.includeHidden || false,
          maxSvgCount: options.maxSvgCount || 60,
        },
        true
      );
      if (extracted) {
        extractedNodes.push(extracted);
      }
    }

    if (extractedNodes.length === 0) {
      figma.ui.postMessage({
        type: "empty-selection",
        message: "No visible layers found in selection.",
      });
      return;
    }

    const root = extractedNodes[0];
    const aiSpec = generateAiSpec(root, assets);

    figma.ui.postMessage({
      type: "extraction-complete",
      data: {
        rootName: root.name,
        nodeType: root.type,
        width: root.width,
        height: root.height,
        totalAssets: Object.keys(assets).length,
        aiSpec,
        assets,
      },
    });
  } catch (err: any) {
    console.error("Extraction error:", err);
    figma.ui.postMessage({
      type: "empty-selection",
      message: `Extraction error: ${err?.message || String(err)}`,
    });
  }
}

// Initial run on startup
extractCurrentSelection();
