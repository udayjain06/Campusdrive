import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { HttpError } from "./http";
import { CONFIG } from "./config";

let adminClient: SupabaseClient | null = null;
const authOptions = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };

function keyRole(key: string): string | undefined {
  if (key.startsWith("sb_secret_")) return "service_role";
  if (key.startsWith("sb_publishable_")) return "anon";
  try {
    return JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString()).role;
  } catch {
    return undefined;
  }
}

function getUrl(): string {
  const url = process.env.SUPABASE_URL || "";
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password && !parsed.search && !parsed.hash &&
      parsed.pathname === "/" && (parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname)))) {
      return url.replace(/\/+$/, "");
    }
  } catch { /* Report configuration without exposing values. */ }
  throw new HttpError(500, "Supabase URL is not configured correctly.");
}

function getPublicKey(): string {
  const key = process.env.SUPABASE_ANON_KEY || "";
  if (keyRole(key) !== "anon") {
    throw new HttpError(500, "Supabase public key is not configured correctly.");
  }
  return key;
}

/** This client never receives a user session or Authorization header. */
export function getSupabaseAdmin(): SupabaseClient {
  if (adminClient) return adminClient;
  if (CONFIG.storageBucket !== "campusdrive-files") {
    throw new HttpError(500, "Supabase storage bucket is not configured correctly.");
  }
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (keyRole(key) !== "service_role") {
    throw new HttpError(500, "Supabase server key is not configured correctly.");
  }
  adminClient = createClient(getUrl(), key, { auth: authOptions });
  return adminClient;
}

/** A request-local client. Never share a user's authorization with the admin client. */
export function getSupabaseForToken(token: string): SupabaseClient {
  return createClient(getUrl(), getPublicKey(), {
    auth: authOptions,
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
}

export function getPublicSupabaseConfig() {
  try {
    if (keyRole(process.env.SUPABASE_SERVICE_ROLE_KEY || "") !== "service_role" ||
      CONFIG.storageBucket !== "campusdrive-files") throw new Error("Invalid configuration");
    return { configured: true, supabaseUrl: getUrl(), supabaseAnonKey: getPublicKey() };
  } catch {
    return { configured: false, supabaseUrl: "", supabaseAnonKey: "" };
  }
}
