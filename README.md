# FigStyles 🚀
> **1-Click Deep Design Spec and SVG Asset Extractor for Figma & AI Coding Agents**

[![Figma Community Plugin](https://img.shields.io/badge/Figma_Community-FigStyles-blue?logo=figma)](https://www.figma.com/community/plugin/1679731265518955958/figstyles-ai-css-extractor)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

🔗 **Figma Community:** [https://www.figma.com/community/plugin/1679731265518955958/figstyles-ai-css-extractor](https://www.figma.com/community/plugin/1679731265518955958/figstyles-ai-css-extractor)

![FigStyles Banner](assets/cover-art.jpg)

When you copy CSS in Figma natively, it only copies the outermost parent node, ignoring all child wrappers, typography, padding/gaps, and vector icons. 

**FigStyles** solves this by recursively traversing the selected screen, extracting exact AutoLayout spacing tokens, rich typography segments, and exporting raw `<svg>` code for all vector icons on the screen in **one single copy action**.

---

## 🌟 Key Features

1. **🤖 AI-Optimized Spec (Prompt + JSON Tree)**
   - Formatted specifically for AI coding agents (**Google Antigravity**, **Cursor**, **Claude**).
   - Contains the full hierarchical tree with exact AutoLayout properties (`gap`, `padding`, `flexDirection`, `alignItems`, `justifyContent`).
   - Every text node has exact font family, weight, size, line-height, and color.
   - Embeds raw `<svg>` code for every icon found in the screen.
   - **Eliminates the 15–20% gap** where AI agents hallucinate spacing or use generic icon libraries.

2. **📦 SVGs & Asset Gallery**
   - Visual preview cards for all vector icons and shapes on the screen.
   - 1-click **"Copy SVG"** for individual icons.
   - **"Copy All SVGs (JSON)"** to export all screen icons as a structured dictionary.

3. **🐙 Git Sync (all screens at once)**
   - Open a page, tick its Sections and click **Scan screens**: each frame in them becomes a spec with a screenshot.
   - Modals (prototype overlays, or names starting `Modal/`, `Sheet/`, `Drawer/`) get their own specs.
   - Components used by those screens, color and text styles, icons and images are pushed alongside.
   - Tell your agent **"Follow BUILD.md"**: it is written with `index.md` (screens grouped with their states),
     `components.md`, `flows.md` (prototype interactions) and `warnings.md` (export problems).
   - **Download ZIP** needs no account: nothing leaves your computer.
   - Optionally connect GitHub to review added, changed and deleted screens and create one pull request.

---

## ⚡ Install & Run from Figma (1 Click)

You can now use **FigStyles** directly inside Figma without any manual file setups:

### Option 1: Via Figma Community (Direct Link)
1. Open the [**FigStyles on Figma Community**](https://www.figma.com/community/plugin/1679731265518955958/figstyles-ai-css-extractor) listing:
   👉 **[https://www.figma.com/community/plugin/1679731265518955958/figstyles-ai-css-extractor](https://www.figma.com/community/plugin/1679731265518955958/figstyles-ai-css-extractor)**
2. Click **Open in...** or **Save** to add it to your Figma workspace.

### Option 2: Directly inside any Figma Design File
1. Open any Figma file or project.
2. Press `Shift + I` (or click the **Resources** icon in the toolbar) and switch to the **Plugins** tab.
3. Search for **`FigStyles`** (or **`FigStyles - AI & CSS Extractor`**).
4. Click **Run** (you can also click the bookmark icon to save it to your favorites).

> 💡 **Quick Launch Shortcut:** After running it once, you can re-launch it anytime by pressing `Option + Cmd + P` (Mac) or `Alt + Ctrl + P` (Windows).

---

## 💻 How to Use With Your AI Agent

1. In Figma, select any **Screen**, **Frame**, or **Component**.
2. Run the plugin (**Plugins ➔ Development ➔ FigStyles**).
3. Click the primary button: **"Copy AI Spec"**.
4. In your AI agent chat prompt, simply paste the copied text:
   > *"Build this screen in React / React Native. Here is the screenshot (attached) and here is the exact Figma Design Spec & SVGs: [PASTE]"*
5. The AI agent will use the exact tokens and raw SVGs, resulting in 100% pixel-perfect implementation!

---

## 🧑‍💻 Local Development & Rebuilding

If you make modifications to the plugin:

```bash
# Install dependencies
npm install

# Build for production
npm run build

# Watch mode for rapid UI development
npm run watch
```

In Figma, right-click canvas ➔ **Plugins** ➔ **Development** ➔ **FigStyles** (or hit `Option + Cmd + P` to re-run the last plugin).
