import { z } from "zod";
import { signatureHealthEvidenceSchema } from "@/src/application/documents/malware-scan";

export const logCursorSchema = z.object({
  identity: z.string().regex(/^\d+:\d+$/),
  offset: z.number().int().safe().positive(),
  anchor: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type LogCursor = z.infer<typeof logCursorSchema>;

// The checkpoint is a private writer input. The public scan reader only accepts
// a separately published, short-lived health observation.
export const checkpointSchema = z.object({
  format: z.literal(1),
  binding: z.string().regex(/^[a-f0-9]{64}$/),
  updaterCursor: logCursorSchema,
  daemonCursor: logCursorSchema,
  daemonAt: z.number().int().safe().nonnegative(),
  updater: signatureHealthEvidenceSchema.shape.updater,
  disk: signatureHealthEvidenceSchema.shape.disk.shape.components,
}).strict();
export type SignatureCheckpoint = z.infer<typeof checkpointSchema>;
export interface LogCapture {
  binding: string;
  prior: SignatureCheckpoint | null;
  updaterCursor: LogCursor;
  daemonCursor: LogCursor;
  updaterContinued: boolean;
  daemonContinued: boolean;
}
