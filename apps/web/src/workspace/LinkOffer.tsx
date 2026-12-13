import { acceptLinkOffer, linkOffer, type LinkOffer } from "@workspace/editor/tiptap";
import { useEffect, useState } from "react";
import { placeAt, useSeen } from "./menuPlace.ts";

type Editor = Parameters<typeof acceptLinkOffer>[0];

const mac = () => typeof navigator !== "undefined" && /Mac|iP(hone|[oa]d)/.test(navigator.platform);

/**
 * The offer to show a pasted link as a card (M1b PR 3). The editor plugin makes and drops the offer (it goes on the
 * next key, or when the editor loses focus) and takes Ctrl+Enter or Cmd+Enter for it; this draws it beside the link,
 * takes the click, and says it, with its shortcut, to a screen reader.
 */
export function LinkOfferButton({ editor }: { editor: Editor }) {
  const [offer, setOffer] = useState<LinkOffer | null>(() => linkOffer(editor.state));
  // Bumped on scroll, so the fixed button follows its link.
  const [, setScrolled] = useState(0);
  useEffect(() => {
    const update = () => setOffer(linkOffer(editor.state));
    editor.on("transaction", update);
    return () => void editor.off("transaction", update);
  }, [editor]);
  useEffect(() => {
    if (offer === null) return;
    const follow = () => setScrolled((n) => n + 1);
    window.addEventListener("scroll", follow, true);
    return () => window.removeEventListener("scroll", follow, true);
  }, [offer]);
  useSeen();
  const shortcut = mac() ? "⌘Enter" : "Ctrl+Enter";
  return (
    <>
      <p className="visually-hidden" aria-live="polite">
        {offer === null ? "" : `Pasted a link. Press ${shortcut} to show it as a card.`}
      </p>
      {offer === null ? null : (
        <button
          type="button"
          className="link-offer"
          style={placeAt(editor, offer.to - 1)}
          title={`Show as card (${shortcut})`}
          aria-keyshortcuts="Control+Enter Meta+Enter"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            acceptLinkOffer(editor);
            editor.view.focus();
          }}
        >
          Show as card
        </button>
      )}
    </>
  );
}
