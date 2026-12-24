# 0143: Another model is chosen with the saved key

- Status: accepted
- Date: 2026-12-24
- Follows: [0079](0079-ai-settings-metering-endpoints.md)
- Evidence: "another model with the saved key" in `apps/server/src/ai/route.test.ts`; "another model for the service in use" in `apps/web/src/ai/AiScreen.test.tsx` and `apps/web/e2e/ai.spec.ts`

## What went wrong

A workspace on its own AI service could change its model only by setting the service up again, key and all. The form for that opened when an option under "Where AI runs" was chosen, and the option in use is already chosen, so pressing it did nothing. An admin had to choose another option first and come back.

## Decision

1. **"Change model" beside the model in use.** It lists what the service offers and saves the one chosen. No key is asked for.
2. **The server asks with what it saved.** `GET /api/ai/models` and `PUT /api/ai/model` read the saved key and the saved address together. Neither takes an address, so the saved key can't be sent anywhere it wasn't saved for. The form that takes an address still needs the key typed with it.
3. **A model is saved only if the service offers it then**, and only if the key and address are still those that were asked. If another admin saved others meanwhile, nothing changes and the answer says so.
4. **The same limits as before:** owners and admins only, and both count toward the workspace's 20 checks a minute.
5. **"Change the key", or "Change the address or key", opens the form** for the option in use.

A key's broken mark is cleared when a model is saved this way, because the service has just listed its models with it. A service that lists them without looking at the key can clear the mark on a bad one; the next refused request sets it again.

The form that changes the address or key says the saved key isn't kept, so changing only the address doesn't lose it unnoticed.

## Not done

- `PUT /api/ai/settings` still takes a model name for an own OpenAI key or service without asking the service, as before. The app doesn't use it for those.
