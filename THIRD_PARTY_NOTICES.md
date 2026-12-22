# Third-party notices

## React Bits

The ForgeWeb platform frontend includes locally adapted interaction patterns inspired by React Bits, including FloatingLines and GooeyNav.

- Project: <https://github.com/DavidHDev/react-bits>
- Copyright: David Haz and contributors
- License: MIT + Commons Clause License Condition v1.0
- License text: <https://github.com/DavidHDev/react-bits/blob/main/LICENSE.md>

These components are used only as part of the ForgeWeb application. They are not included in applications generated or exported by ForgeWeb.

## React Flow (@xyflow/react)

Renders the interactive Visual Code Map canvas (zoom, pan, mini-map and controls) in the generated-project workspace.

- Project: <https://reactflow.dev/> · <https://github.com/xyflow/xyflow>
- Copyright: webkid GmbH
- License: MIT
- License text: <https://github.com/xyflow/xyflow/blob/main/LICENSE>
- Bundled dependencies of React Flow: `@xyflow/system`, `zustand`, `classcat`, `react-compiler-runtime` (MIT); `d3-zoom`, `d3-drag`, `d3-selection`, `d3-transition`, `d3-interpolate`, `d3-color`, `d3-dispatch`, `d3-timer` (ISC, Copyright Mike Bostock); `d3-ease` (BSD-3-Clause, Copyright 2010-2026 Mike Bostock and Copyright 2001 Robert Penner). Their licence texts ship in each package's `LICENSE` file under `node_modules`.

The Visual Code Map's idea of code cards on a canvas was informed by Code-Canvas (<https://github.com/Sayan-995/Code-Canvas>, MIT). No Code-Canvas source code is included.

## Motion

Motion for React is used for interface transitions and reduced-motion-aware component animation.

- Project: <https://motion.dev/>

## GSAP

GSAP is used for the structural graph demonstration timeline.

- Project: <https://gsap.com/>

## Anime.js

Anime.js is used for the hero's SVG morphing symbol and split-text entrance sequence.

- Project: <https://animejs.com/>
- Documentation: <https://animejs.com/documentation/>

## Three.js

Three.js powers the single shared WebGL renderer used by the FloatingLines background.

- Project: <https://threejs.org/>
- License: MIT
- License text: <https://github.com/mrdoob/three.js/blob/dev/LICENSE>
