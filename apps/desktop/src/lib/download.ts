import { ApiError } from "@pos/api-client";
import { API_URL, authHooks } from "./api";

/**
 * Downloads a file the API serves (CSV, Tally XML, GSTR-1 JSON): fetches it with the access token (a plain link
 * can't carry the Authorization header) and saves it under the server's file name.
 */
export async function downloadApiFile(path: string, fallbackName: string): Promise<void> {
  const token = await authHooks.getAccessToken();
  const res = await fetch(API_URL + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) {
    let body: { error: string; message?: string } = { error: "internal" };
    try {
      body = await res.json();
    } catch {
      // not JSON
    }
    throw new ApiError(res.status, body as ConstructorParameters<typeof ApiError>[1]);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? fallbackName;
  saveBlob(await res.blob(), name);
}

/** Saves data as a file (the browser's download, or Electron's save dialog). */
export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
