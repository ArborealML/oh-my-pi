import { createRoot } from "react-dom/client";
import { App } from "./app";
import { installCollabMermaid } from "./lib/mermaid-runtime";
import "./styles/tokens.css";
import "./styles/base.css";

installCollabMermaid();

const root = document.getElementById("root");
if (!root) throw new Error("missing #root element");
createRoot(root).render(<App />);
