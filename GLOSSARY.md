# FigStyle

Turns Figma designs into specs that developers and AI agents build from.

## Language

**Screen**:
A visible frame placed directly on a Page or in a Section, that the designer has chosen to export. A Modal is not a Screen.
_Avoid_: page, artboard

**Section**:
A Figma container that groups the Screens of one flow. Sections can hold other Sections.
_Avoid_: container, group

**Modal**:
A frame shown on top of a Screen, including bottom sheets and drawers. It is not itself a Screen.
_Avoid_: popup, dialog, overlay

**Page**:
A Figma page, which groups many Screens.

**Screen Spec**:
The written instructions and layout an AI agent follows to build one Screen.
_Avoid_: AI prompt, design spec

**Component**:
A reusable Figma component or variant set. It is not a Screen.
