# Technical Specification & Feasibility Plan: Figma Component to Git Sync

> **Superseded.** Git Sync now exports every screen and modal and opens one pull request (see `README.md`
> and `GLOSSARY.md`). The text below is the earlier, component-only proposal, kept for history.

## 1. Executive Summary & Feasibility Assessment

### "Would this roughly work?"
**Yes, absolutely.** The proposed workflow is not only feasible, but it is also the industry-standard blueprint for modern **Design Systems as Code** (similar to tools like Tokens Studio, Supernova, and GitHub Figma Sync).

```
┌────────────────────────────────┐
│         Figma Canvas           │
│  Components & Component Sets   │
└───────────────┬────────────────┘
                │ 1. Recursive Traversal
                ▼
┌────────────────────────────────┐
│   FigStyle Plugin (code.ts)    │
│  Normalize & Strip Noise       │
└───────────────┬────────────────┘
                │ 2. postMessage
                ▼
┌────────────────────────────────┐
│   Plugin UI (ui.html)          │
│   Diff Preview & Auth Token    │
└───────────────┬────────────────┘
                │ 3. GitHub REST API (Octokit/fetch)
                ▼
┌────────────────────────────────┐
│         Git Repository         │
│  - components/{Name}.json      │
│  - tokens/                     │
│  - CHANGELOG.md & PR           │
└────────────────────────────────┘
```

By adding Git sync capabilities, **FigStyle** evolves from a passive copy-paste spec extractor into an **active Design-to-Code pipeline** that bridges design and development teams.

---

## 2. Technical Feasibility & Architectural Constraints

Before implementation, there are 4 critical technical constraints within the Figma Plugin environment that dictate the architecture:

| Figma Constraint | Challenge | Solution |
| :--- | :--- | :--- |
| **No File System / Native Git CLI** | Figma plugins run in a secure browser/web sandbox and cannot execute local `git commit` or `git push` commands directly. | Use the **GitHub REST API** (or GitHub GraphQL API) directly from `ui.html` using a Personal Access Token (PAT) or OAuth. Files and commits are created via API without requiring local git. |
| **Sandbox Network Isolation** | `code.ts` has zero network access. `ui.html` can make network requests only if explicitly declared. | Update `manifest.json` with `"networkAccess": { "allowedDomains": ["https://api.github.com"] }`. `code.ts` sends extracted data to `ui.html`, which handles API communication. |
| **Git Diff Noise** | Raw Figma node trees contain internal IDs (`123:456`), arbitrary floating-point coordinates, and non-deterministic object key ordering that cause massive git diffs even when nothing visually changed. | **Deterministic JSON Normalization**: Sort all object keys, strip canvas-level absolute positions and session IDs, and output clean design token semantics. |
| **Repository File Organization** | Dumping all components into a single massive `all_components.json` causes merge conflicts and unreadable diffs. | **Modular Folder Structure**: Export each component into its own file (e.g., `components/Button.json`, `components/Input.json`) and shared tokens into `tokens/`. |

---

## 3. High-Level Architecture & End-to-End Workflow

```mermaid
sequenceDiagram
    autonumber
    actor Designer
    participant Canvas as Figma Canvas
    participant Sandbox as code.ts (Sandbox)
    participant UI as ui.html (Plugin UI)
    participant GitHub as GitHub API
    actor Developer

    Designer->>UI: Clicks "Sync Components"
    UI->>Sandbox: postMessage({ type: "extract-components", scope: "page" })
    Sandbox->>Canvas: Find all COMPONENT and COMPONENT_SET nodes
    Sandbox->>Sandbox: Normalize properties (AutoLayout, Typography, Variants, Colors)
    Sandbox->>UI: postMessage({ type: "components-extracted", payload })
    
    UI->>GitHub: Fetch current tree / file hashes from target branch
    UI->>UI: Calculate client-side diff (Added / Modified / Unchanged / Deleted)
    UI-->>Designer: Displays Staging Review (e.g., "2 modified, 1 added")
    
    Designer->>UI: Enters commit message & clicks "Commit Changes"
    UI->>GitHub: Create Git Blobs & Tree (Git Data API)
    UI->>GitHub: Create Commit & Update Ref (or create Pull Request)
    GitHub-->>UI: Commit SHA created
    UI-->>Designer: Shows success link to Commit / Pull Request
    
    Developer->>GitHub: Reviews PR / Commit diff & automated Changelog
```

---

## 4. Detailed Component Breakdown

### Step 1: Component Discovery & Traversal (`code.ts`)

Instead of requiring manual layer selection, the plugin should provide flexible scanning scopes:
1. **Selection Only**: Sync only selected components/frames.
2. **Current Page**: Find all components and component sets on the active page.
3. **Entire Document**: Find all components across the entire Figma file.

#### Traversal Logic
```typescript
// Example traversal query in code.ts
const components = figma.currentPage.findAllWithCriteria({
  types: ['COMPONENT', 'COMPONENT_SET']
});
```

#### Handling Component Sets (Variants)
In Figma, variants are wrapped inside a `COMPONENT_SET`. 
- The parent `COMPONENT_SET` defines the component name (e.g. `Button`) and variant properties (`size`, `variant`, `state`).
- Each child `COMPONENT` represents a specific variant configuration (`variant=primary, size=large, state=default`).
- FigStyle should represent component sets as a single canonical component file containing its variant matrix.

---

### Step 2: Canonical JSON Schema (`components/{Name}.json`)

To ensure clean git diffs, the JSON format must be clean, human-readable, and deterministic:

```json
{
  "$schema": "https://figstyle.dev/schema/v1/component.json",
  "name": "Button",
  "description": "Primary interactive button component",
  "variants": {
    "properties": {
      "variant": ["primary", "secondary", "ghost"],
      "size": ["small", "medium", "large"],
      "state": ["default", "hover", "disabled"]
    },
    "definitions": [
      {
        "id": "variant=primary, size=medium, state=default",
        "layout": {
          "mode": "ROW",
          "padding": { "top": 10, "right": 16, "bottom": 10, "left": 16 },
          "gap": 8,
          "alignItems": "CENTER",
          "justifyContent": "CENTER",
          "borderRadius": 8
        },
        "styles": {
          "backgroundColor": "#2563EB",
          "border": null,
          "boxShadow": "0 1px 2px rgba(0, 0, 0, 0.05)"
        },
        "typography": {
          "fontFamily": "Inter",
          "fontWeight": 600,
          "fontSize": 14,
          "lineHeight": "20px",
          "color": "#FFFFFF"
        }
      }
    ]
  },
  "assets": {
    "icon-arrow-right": "<svg width='16' height='16' ...>...</svg>"
  }
}
```

#### Diff-Optimization Rules
1. **Sorted Keys**: Use a deterministic JSON serializer (`json-stable-stringify` or custom replacer) so key order is always alphabetical.
2. **Ignore Volatile Coordinates**: Omit canvas coordinates `x`, `y`, `absoluteTransform` unless relevant for absolute positioning inside the component.
3. **Ignore Node IDs**: Node IDs can regenerate on copy/paste. Rely on the component name or variant signature for file naming and identity.

---

### Step 3: Git Repository File Structure

When committed, the repository repository structure will look like:

```text
my-design-system-repo/
├── .figstyle/
│   └── config.json                  # Sync configuration & last synced commit SHA
├── components/
│   ├── Button.json                  # Button specs and variant matrix
│   ├── Card.json                    # Card component spec
│   ├── Input.json                   # Input spec
│   └── Modal.json                   # Modal spec
├── tokens/
│   ├── colors.json                  # Extracted color tokens
│   ├── typography.json              # Extracted font & text styles
│   └── spacing.json                 # Extracted spacing/radii tokens
├── assets/
│   └── icons/                       # Exported SVGs if stored as files
├── CHANGELOG.md                     # Auto-updated or commit-driven log
└── package.json                     # (Optional) For automated token build steps
```

---

### Step 4: Designer Commit Experience (Plugin UI)

Designers should not have to understand git commands (`rebase`, `cherry-pick`, `merge conflict`). The UI should feel like a polished, simple review step:

1. **Authentication & Settings Modal**:
   - GitHub Personal Access Token (stored encrypted or locally in `figma.clientStorage`).
   - Repository Target: `owner/repo-name`.
   - Branch: Default `main` or a dedicated branch like `design/sync-components`.
   - Target Folder: e.g. `design-system/` or root `/`.

2. **Staging / Diff Review Modal**:
   - Visual list of detected changes:
     - 🟢 **Added (2)**: `Badge.json`, `Avatar.json`
     - 🟡 **Modified (1)**: `Button.json` (Show summary: *e.g., Background color changed from #1E40AF to #2563EB*)
     - ⚪ **Unchanged (14)**: Skipped
   - Preview raw JSON diff side-by-side or collapsible.

3. **Commit Action**:
   - Commit Message Input (default pre-filled: `feat(design): update Button styles & add Badge`).
   - Option A: **Direct Commit** (Push to designated branch).
   - Option B: **Create Pull Request** (Recommended! Lets developers review design updates before merging into production code).

---

### Step 5: How Developers Consume the Changes & Changelog

1. **Git Commit History & GitHub PR Diffs**:
   - Developers inspect the PR diff directly in GitHub. Because each component is an isolated JSON file, reviewing changes is as clean as:
     ```diff
     - "backgroundColor": "#1E40AF",
     + "backgroundColor": "#2563EB",
     - "borderRadius": 4,
     + "borderRadius": 8
     ```

2. **Automated Changelog Generation**:
   - A simple GitHub Action can trigger on commit/PR to parse the JSON changes and update a `CHANGELOG.md` file:
     ```markdown
     ### [2026-10-12] Design System Update
     - **Button**: Updated `backgroundColor` (`#2563EB`) and `borderRadius` (`8px`).
     - **Badge**: Added new component spec with 3 variants.
     ```

3. **Downstream Automation (CI/CD)**:
   - When the PR is merged into `main`, GitHub Actions can:
     - Run **Style Dictionary** to compile JSON into CSS variables, SCSS, or Tailwind config tokens.
     - Automatically ping Slack/Discord developer channels.
     - Generate a new version tag (e.g. `@company/design-tokens@1.4.0`).

---

## 5. GitHub API Integration Mechanics

Figma plugins cannot use Node's `child_process` to call `git`. Instead, the plugin interacts with the **GitHub Git Data API**:

### Option 1: High-level Contents API (For single or few files)
- Endpoint: `PUT /repos/{owner}/{repo}/contents/{path}`
- Simple, but creates one commit per file.

### Option 2: Git Data API (Atomic Multi-File Commit — Recommended)
To commit 10 modified components in a **single clean commit**:
1. Get the latest commit SHA of the base branch (`GET /repos/{owner}/{repo}/git/ref/heads/{branch}`).
2. Get the tree SHA associated with that commit.
3. Post Blobs for each changed file (`POST /repos/{owner}/{repo}/git/blobs`).
4. Create a new Tree containing the blobs and their paths (`POST /repos/{owner}/{repo}/git/trees`).
5. Create a new Commit pointing to the new Tree and parent commit (`POST /repos/{owner}/{repo}/git/commits`).
6. Update the branch reference (`PATCH /repos/{owner}/{repo}/git/refs/heads/{branch}`) or create a new branch + PR.

This entire sequence runs in ~1.5 seconds over HTTPS directly from `ui.html`.

---

## 6. Edge Cases & Practical Solutions

| Challenge | Impact | Recommended Solution |
| :--- | :--- | :--- |
| **Token Security** | Personal Access Tokens (PAT) could be leaked if shared. | Store PATs using `figma.clientStorage` (isolated per user on their local Figma client). Never hardcode tokens in repo or plugin build. Support fine-grained PATs with scoped `Contents: Write` permissions only. |
| **Component Name Clashes & Slashes** | In Figma, components often use slashes like `Button/Primary/Large`. | Sanitize component names: map `/` to subfolders or replace with dashes (`Button-Primary-Large.json`). |
| **Vector / SVG Assets Bloat** | Huge icon sets can make JSON files heavy. | Save SVGs as separate `.svg` files under `assets/icons/{name}.svg` or store clean, minified SVGs in the JSON asset map. |
| **Merge Conflicts** | Multiple designers editing the same component in different Figma files. | Commit to feature branches (`design/feature-name`) and open Pull Requests rather than committing directly to `main`. |
| **Rate Limiting** | GitHub API allows 5,000 requests/hour for authenticated requests. | The Git Data API approach batches all changes into 3–5 API calls per sync, staying well below rate limits. |

---

## 7. Phased Implementation Roadmap

### Phase 1: Foundation & Component Scanner
- [ ] Implement `scanAllComponents()` in `code.ts` to discover `COMPONENT` and `COMPONENT_SET` nodes.
- [ ] Build component serializer that strips transient IDs and produces deterministic JSON.
- [ ] Add a new **"Git Sync"** tab in `src/ui.html`.

### Phase 2: GitHub API Client & Local Diff Engine
- [ ] Update `manifest.json` `networkAccess.allowedDomains` with `https://api.github.com`.
- [ ] Implement GitHub API client in `ui.html` (Authentication, Repo fetching, Git Data API commit pipeline).
- [ ] Save repository configuration (repo, branch, PAT) in `figma.clientStorage`.
- [ ] Implement client-side diff generator comparing Figma components against current GitHub repository tree.

### Phase 3: Staging UI & Commit Flow
- [ ] Build the **Staging Review UI** in the plugin (list modified, added, deleted components).
- [ ] Add commit message box and "Commit to Branch" / "Create Pull Request" buttons.
- [ ] Add visual feedback and direct link to the resulting GitHub commit/PR.

### Phase 4: Developer Ecosystem & Changelog
- [ ] Create a starter GitHub Action template that automatically writes `CHANGELOG.md` upon PR creation.
- [ ] Provide sample code/integration for importing the generated JSON into React, Vue, or Tailwind.

---

## 8. Conclusion

The senior's proposal is **sound, highly practical, and provides huge real-world value**. 

FigStyle already possesses the most complex part of the puzzle: **deep, recursive extraction of AutoLayout, typography, and styling**. Adding the GitHub API commit layer turns FigStyle from a developer copy-paste utility into a complete **Design System Single Source of Truth**.
