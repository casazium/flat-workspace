import { browserServices, mountCheck, registerCheckShell } from "../src/check/mount.tsx";
import "../src/styles.css";

// The import check's entry (docs/design/import-check.md, section 5): the check page alone, none of the workspace app.
mountCheck(document, browserServices(window, import.meta.env.VITE_CONTACT_EMAIL as string | undefined, import.meta.env.VITE_PUBLIC_SITE === "1"));
registerCheckShell(navigator, import.meta.env.PROD);
