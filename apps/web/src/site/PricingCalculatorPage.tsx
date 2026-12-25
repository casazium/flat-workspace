import { useEffect, useState } from "react";
import { Calculator } from "../pricing/PricingPage.tsx";
import { Chrome, type SiteProps } from "./Chrome.tsx";

/** The pricing calculator, the app's own (src/pricing), on the public site. */
export function PricingCalculatorPage({ appUrl }: SiteProps) {
  // A link can fill the calculator in (?members=25&seat=20). The page was written without one, so it is read once the
  // script has taken the page over: read sooner, what was written wouldn't match.
  const [search, setSearch] = useState("");
  useEffect(() => setSearch(window.location.search), []);
  return (
    <Chrome appUrl={appUrl} path="/pricing">
      <div className="wrap band calculator">
        <Calculator
          key={search}
          search={search}
          note={
            <>
              <strong>The beta is free.</strong> These are the prices we plan for after it, per workspace, per month. Yearly figures are twelve months.
            </>
          }
        />
      </div>
    </Chrome>
  );
}
