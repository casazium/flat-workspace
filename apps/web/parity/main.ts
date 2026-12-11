import { checkDrop, importFiles, journal } from "@workspace/import/browser";

/**
 * The parity harness (docs/design/import-check.md, section 2): runs files through the browser importer, or a whole
 * check of a dropped export, and returns the result as JSON for parity.spec.ts to compare with Node's. Files arrive as
 * base64, since bytes don't cross Playwright's evaluate.
 */
type Sent = { path: string; base64: string };
const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

Object.assign(window, {
  runImport: async (files: Sent[]): Promise<string> => JSON.stringify(await importFiles(files.map((f) => ({ path: f.path, bytes: fromBase64(f.base64) })))),
  /**
   * A whole check, journalled in this tab's session storage. `reloadOn` reloads the page as that file starts, which is
   * what a tab crash looks like to the next page: the journal is left naming the file.
   */
  runCheck: async (files: Sent[], options: { skip?: string | null; reloadOn?: string } = {}): Promise<string> => {
    const stored = journal(sessionStorage);
    const watched = {
      ...stored,
      begin: (path: string) => {
        stored.begin(path);
        if (path === options.reloadOn) {
          location.reload();
          // Nothing after the "crash" may run on this page.
          throw new Error("reloading");
        }
      },
    };
    const dropped = files.map((f) => ({ path: f.path, file: new Blob([fromBase64(f.base64) as Uint8Array<ArrayBuffer>]) }));
    return JSON.stringify(await checkDrop(dropped, { journal: watched, skip: options.skip ?? null }));
  },
  interrupted: (): string | null => journal(sessionStorage).interrupted(),
});
document.body.dataset["ready"] = "true";
