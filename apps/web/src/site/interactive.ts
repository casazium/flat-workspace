import { HomePage } from "./HomePage.tsx";
import { PricingCalculatorPage } from "./PricingCalculatorPage.tsx";

/**
 * The pages that need the site's script, by their address. The script holds these alone: the others are written by the
 * build and are only read (src/site/pages.tsx).
 */
export const INTERACTIVE = { "/": HomePage, "/pricing": PricingCalculatorPage } as const;
export const isInteractive = (path: string | undefined): path is keyof typeof INTERACTIVE => path !== undefined && Object.hasOwn(INTERACTIVE, path);
