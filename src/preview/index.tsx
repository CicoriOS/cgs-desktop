import { createRoot } from "react-dom/client";
import "../ui/styles/base.css";
import { ImagePreviewApp } from "./main";

createRoot(document.getElementById("root")!).render(<ImagePreviewApp />);
