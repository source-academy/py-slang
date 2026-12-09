import { z } from "zod";

const positionSchema = z.object({
  line: z.number().int().nonnegative(),
  character: z.number().int().nonnegative(),
});

const diagnosticSchema = z.object({
  range: z.object({ start: positionSchema, end: positionSchema }),
  severity: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
  code: z.union([z.string(), z.number()]).optional(),
  message: z.string(),
  source: z.string().optional(),
});

export type LspDiagnostic = z.infer<typeof diagnosticSchema>;

export const messageSchema = z.object({
  jsonrpc: z.literal("2.0").optional(),
  id: z.union([z.number().int(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
  type: z.string().optional(),
  port: z.unknown().optional(),
  initialData: z.unknown().optional(),
});

export type Message = z.infer<typeof messageSchema>;

export const workerRequestSchema = z.object({
  port: z.custom<Transferable>(
    value =>
      typeof value === "object" &&
      value !== null &&
      "postMessage" in value &&
      typeof value.postMessage === "function",
  ),
  initialData: z.unknown(),
});

export const publicationSchema = z.object({
  uri: z.string(),
  version: z.number().int().nonnegative().optional(),
  diagnostics: z.array(diagnosticSchema),
});

export type PublishDiagnostics = z.infer<typeof publicationSchema>;

export const configurationSchema = z.object({ items: z.array(z.unknown()).optional() }).nullish();
