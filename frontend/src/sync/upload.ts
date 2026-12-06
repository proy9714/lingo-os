// A file upload from a paired phone: the form (text fields and files) as one encrypted call carries it. The computer's
// Wi-Fi listener turns it back into the multipart form its API takes (backend/app/sync/listener.py, _multipart).
import { toBase64 } from "./crypto.ts";

export interface RpcForm {
  fields: Record<string, string>;
  /** each file's name, type and bytes (standard base64) */
  files: Record<string, { name: string; type: string; b64: string }>;
}

export class UploadTooBig extends Error {}

/** The form as a message; refuses one whose files pass `maxBytes` (the file is held in memory while it's sent). */
export async function formMessage(form: FormData, maxBytes: number): Promise<RpcForm> {
  const out: RpcForm = { fields: {}, files: {} };
  let size = 0;
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") {
      out.fields[key] = value;
      continue;
    }
    size += value.size;
    if (size > maxBytes) throw new UploadTooBig(`files up to ${Math.floor(maxBytes / 1024 / 1024)} MB`);
    out.files[key] = { name: value.name || key, type: value.type || "application/octet-stream", b64: toBase64(new Uint8Array(await value.arrayBuffer())) };
  }
  return out;
}
