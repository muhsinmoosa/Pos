import { PosClient } from "@pos/api-client";
import { auth } from "./auth";
import { API_URL } from "./config";

export const api = new PosClient({
  baseUrl: API_URL,
  getAccessToken: () => auth.getAccessToken(),
  onUnauthorized: () => auth.handleUnauthorized(),
});
