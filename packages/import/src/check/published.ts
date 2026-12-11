// Written by `pnpm --filter @workspace/import fidelity --write-baseline`; the fidelity test fails when it's out of date.
import type { Published } from "../fidelity/scores.ts";

export const PUBLISHED: Published = {
  "formats": {
    "markdown": {
      "score": 0.8514,
      "fixtures": 12
    },
    "html": {
      "score": 0.7396,
      "fixtures": 6
    },
    "csv": {
      "score": 0.8309,
      "fixtures": 45
    }
  },
  "csvColumns": {
    "right": 45,
    "total": 45
  }
};
