/**
 * A line over every screen that says which copy of the app this is, such as "Staging: test data only", so nobody takes a
 * test copy for the real one (decision 0137). Nothing where none is set, as in production.
 */
export function EnvironmentNotice({ text }: { text: string | undefined }) {
  const words = text?.trim() ?? "";
  if (words === "") return null;
  return (
    <p className="environment-notice" role="note">
      {words}
    </p>
  );
}
