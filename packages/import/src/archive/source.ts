/** Random access to an archive's bytes, so a ZIP is read a piece at a time rather than whole. */
export type ByteSource = { size: number; read(offset: number, length: number): Promise<Uint8Array> };
/** The part of a `Blob` (a dropped `File`) a source uses. */
export type BlobLike = { size: number; slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> } };

export const bytesSource = (bytes: Uint8Array): ByteSource => ({ size: bytes.length, read: async (offset, length) => bytes.subarray(offset, offset + length) });

export const blobSource = (blob: BlobLike): ByteSource => ({
  size: blob.size,
  read: async (offset, length) => new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()),
});
