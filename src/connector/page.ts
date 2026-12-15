/**
 * The connector page: the wallet as a dApp's page sees it, framed on the wallet's origin. It answers the shim's calls
 * (`./bridge.ts`) and draws the wallet's own screens (the words, the approvals) in `#connector` when a call needs one.
 * Opened outside a frame it only says what it is for.
 */

import "@fontsource/outfit/latin-300.css";
import "@fontsource/outfit/latin-400.css";
import "@fontsource/outfit/latin-500.css";
import "@fontsource/outfit/latin-600.css";

import { startBridge } from "./bridge.js";
import { connectorMethods } from "./methods.js";

startBridge({ window, methods: connectorMethods() });

if (window.parent === window) {
  const main = document.createElement("main");
  const note = document.createElement("p");
  note.className = "hint";
  note.textContent = "This is the wallet's connector page: a dApp's page shows it in a frame. Open the wallet itself at /.";
  main.append(note);
  document.getElementById("connector")?.append(main);
}
