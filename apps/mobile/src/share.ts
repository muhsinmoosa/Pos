// Files the API serves (sales CSV, Tally XML, journal CSV, GSTR-1 JSON) on the phone: fetched with the access token,
// written to the cache folder (expo-file-system, part of the Expo SDK) and handed to the share sheet (expo-sharing),
// so they can be mailed to the accountant or saved to Files / Drive.
import { ApiError } from "@pos/api-client";
import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { auth } from "./auth";
import { API_URL } from "./config";

/** Fetches an API file path and opens the share sheet with it, named as the server names it. */
export async function shareApiFile(path: string, fallbackName: string, mimeType: string): Promise<void> {
  const get = async () => {
    const token = await auth.getAccessToken();
    return fetch(API_URL + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  };
  let res = await get();
  if (res.status === 401 && (await auth.handleUnauthorized())) res = await get(); // token refreshed: once more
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
  await shareText(await res.text(), name, mimeType);
}

/** Writes text to a file in the cache folder and opens the share sheet with it. */
export async function shareText(text: string, name: string, mimeType: string): Promise<void> {
  if (!(await Sharing.isAvailableAsync())) throw new Error("Sharing files isn't available on this device.");
  const file = new File(Paths.cache, name.replace(/[^\w.\-]+/g, "_"));
  if (file.exists) file.delete();
  file.create();
  await file.write(text);
  await Sharing.shareAsync(file.uri, { mimeType, dialogTitle: name });
}
