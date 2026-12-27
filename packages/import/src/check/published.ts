// Written by `pnpm --filter @workspace/import fidelity --write-baseline`; the fidelity test fails when it's out of date.
import type { Published } from "../fidelity/scores.ts";

export const PUBLISHED: Published = {
  "formats": {
    "markdown": {
      "score": 0.7802,
      "fixtures": 14
    },
    "html": {
      "score": 0.7396,
      "fixtures": 6
    },
    "csv": {
      "score": 0.8214,
      "fixtures": 45
    }
  },
  "csvColumns": {
    "right": 45,
    "total": 45
  }
};
