/** Limits from the design (section 8). Deterministic, so outcomes don't depend on machine load. */
export const LIMITS = {
  files: 5_000,
  totalBytes: 500 * 1024 * 1024,
  markdownBytes: 1024 * 1024,
  htmlBytes: 10 * 1024 * 1024,
  fallbackBytes: 1024 * 1024,
  htmlElements: 400_000,
  csvBytes: 50 * 1024 * 1024,
  csvRows: 200_000,
  csvColumns: 1_000,
  csvCells: 2_000_000,
  importCells: 5_000_000,
  tableCells: 100_000,
  span: 1_000,
  blocksPerPage: 100_000,
  /** Table cells on one page, counted after padding. */
  pageCells: 200_000,
  /** Characters a file may add by repeating a reference or YAML alias. */
  expandedChars: 4 * 1024 * 1024,
  /** Estimated memory of parsed output held in the parent, across one import and for one file. */
  importOutputCost: 300 * 1024 * 1024,
  fileOutputCost: 128 * 1024 * 1024,
  pathChars: 1024,
  pathSegments: 64,
  folders: 20_000,
  containerDepth: 200,
  inlineDelimiters: 20_000,
  /** Blank-line-separated Markdown blocks: a deterministic limit below what the parser can hold in a worker. */
  markdownBlocks: 40_000,
  /** Deepest block we build; past it, content is flattened to paragraphs. parseDoc allows 100. */
  buildDepth: 90,
  /** Deepest source tree a reader walks recursively; past it, the text is extracted iteratively. */
  walkDepth: 120,
  workerMemoryMb: 512,
  workerStackMb: 8,
  workerDeadlineMs: 10_000,
} as const;

/**
 * How much a host takes on (import-check plan, section 3). A browser can't stop a runaway parse the way a Node worker's
 * memory limit can, so it reads less, holds less, parses in one worker and never reads attachments.
 */
export type SizeProfile = { totalBytes: number; outputBytes: number; workers: number; readAttachments: boolean };
export const PROFILES = {
  node: { totalBytes: LIMITS.totalBytes, outputBytes: LIMITS.importOutputCost, workers: 2, readAttachments: true },
  browser: { totalBytes: 200 * 1024 * 1024, outputBytes: 100 * 1024 * 1024, workers: 1, readAttachments: false },
} as const satisfies Record<string, SizeProfile>;
