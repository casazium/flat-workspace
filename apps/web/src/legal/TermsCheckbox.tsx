import { PRIVACY_PATH, TERMS_PATH } from "./LegalPage.tsx";

/** "I agree", with links to what's agreed to, opened in a new tab so the form keeps what was typed (decision 0107). */
export function TermsCheckbox({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="agree">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        I agree to the{" "}
        <a href={TERMS_PATH} target="_blank" rel="noopener">
          beta terms
        </a>{" "}
        and the{" "}
        <a href={PRIVACY_PATH} target="_blank" rel="noopener">
          privacy notice
        </a>
        .
      </span>
    </label>
  );
}
