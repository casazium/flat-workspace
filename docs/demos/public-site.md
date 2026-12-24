# Demo: the public home page

1. Run `pnpm --filter @workspace/web dev:site` and open `http://localhost:4334`. To have its links open a local app, put `VITE_APP_URL=http://localhost:4320` before the command.
2. Press **Apply** in the chat demonstration: the next steps appear on the page beside it. Press **Start again**, then **Discard**: nothing changes.
3. Drag **People on your team** to 8, then to 120. The plan and its price change at 4, 11 and 101 people.
4. Type `5` as what you pay now, with 11 people: the page says plainly that Decklepad would cost more.
5. Narrow the window to a phone's width: nothing scrolls sideways.

To run its browser tests: `pnpm --filter @workspace/web e2e:site`.
