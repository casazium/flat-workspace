import { useEffect, useRef, useState } from "react";

/** What chat proposes in the demonstration. Sample text of our own: nothing is sent, and no model answers. */
const STEPS = ["Confirm the photo studio by Friday", "Send the second draft to the client", "Agree the launch date"];

type Choice = "open" | "applied" | "discarded";
const OUTCOME = { applied: "Applied to the page.", discarded: "Discarded. The page is as it was." } as const;

/** The app's rule for chat, to try: a proposed change waits, and only Apply puts it on the page. */
export function ChatDemo() {
  const [choice, setChoice] = useState<Choice>("open");
  const apply = useRef<HTMLButtonElement>(null);
  const again = useRef<HTMLButtonElement>(null);
  // The button pressed goes away with the choice, so the keyboard's place moves to the one that takes its spot. Not on
  // the first render: the page mustn't scroll here by itself.
  const pressed = useRef(false);
  useEffect(() => {
    if (pressed.current) (choice === "open" ? apply : again).current?.focus();
  }, [choice]);
  const choose = (next: Choice) => {
    pressed.current = true;
    setChoice(next);
  };
  const steps = (
    <ul>
      {STEPS.map((step) => (
        <li key={step}>{step}</li>
      ))}
    </ul>
  );
  return (
    <div className="demo" role="group" aria-label="Try chat's proposal">
      <div className="demo-page" data-testid="demo-page">
        <h3>Spring campaign</h3>
        <p>A launch campaign for a client’s new range. Two weeks of work, one big day, and everything in one place.</p>
        <h4>Open questions</h4>
        <ul>
          <li>Which studio has Thursday free?</li>
          <li>Who signs off the second draft?</li>
          <li>Is the launch date fixed?</li>
        </ul>
        {choice === "applied" && (
          <div className="demo-added">
            <h4>Next steps</h4>
            {steps}
          </div>
        )}
      </div>
      <div className="demo-chat">
        <p className="demo-asked">What should we do next? Add it to the page.</p>
        <p>Here are three next steps, taken from the open questions.</p>
        <div className="demo-card">
          <p className="demo-title">Add to “Spring campaign”</p>
          <p className="demo-heading">Next steps</p>
          {steps}
          <p role="status" className="demo-outcome">{choice === "open" ? "" : OUTCOME[choice]}</p>
          <div className="demo-buttons">
            {choice === "open" ? (
              <>
                <button ref={apply} type="button" className="demo-apply" onClick={() => choose("applied")}>Apply</button>
                <button type="button" onClick={() => choose("discarded")}>Discard</button>
              </>
            ) : (
              <button ref={again} type="button" onClick={() => choose("open")}>Start again</button>
            )}
          </div>
        </div>
        <p className="demo-note">A demonstration with sample text. In the app, use our AI at cost plus 10%, your own key, or your own model.</p>
      </div>
    </div>
  );
}
