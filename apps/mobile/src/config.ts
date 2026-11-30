import { Platform } from "react-native";

/** Base URL of the POS API. Set EXPO_PUBLIC_API_URL at build/start time. */
export const API_URL: string =
  process.env.EXPO_PUBLIC_API_URL ||
  (Platform.OS === "android" ? "http://10.0.2.2:8080" : "http://localhost:8080");

/** Must match the redirect URI registered for the mobile client in Hydra. */
export const DEFAULT_REDIRECT_URI = "posapp://callback";
