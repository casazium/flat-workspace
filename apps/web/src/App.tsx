import { PricingPage } from "./pricing/PricingPage.tsx";

/** The public tools. One route for now; the import check joins it in phase 2 (docs/design/partner-demo.md). */
export function App({ path, search }: { path: string; search: string }) {
  if (path === "/pricing" || path === "/") return <PricingPage search={search} />;
  return (
    <main className="page">
      <h1>Page not found</h1>
      <p>
        <a href="/pricing">See the pricing calculator</a>
      </p>
    </main>
  );
}
