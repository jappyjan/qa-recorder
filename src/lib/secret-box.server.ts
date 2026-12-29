/** Encrypts secrets before they are stored, so the database alone never reveals them. */

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

async function encryptionKey(): Promise<CryptoKey> {
  const secret = process.env["APP_ENCRYPTION_KEY"];
  if (!secret) throw new Error("APP_ENCRYPTION_KEY is not set");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** `purpose` ties the result to its owner: it can't be opened for anyone or anything else. */
const cipher = (iv: Uint8Array<ArrayBuffer>, purpose: string) => ({
  name: "AES-GCM",
  iv,
  additionalData: new TextEncoder().encode(purpose),
});

export async function seal(text: string, purpose: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    cipher(iv, purpose),
    await encryptionKey(),
    new TextEncoder().encode(text),
  );
  return `v1.${toBase64(iv)}.${toBase64(new Uint8Array(data))}`;
}

export async function unseal(sealed: string, purpose: string): Promise<string> {
  const [version, iv, data] = sealed.split(".");
  if (version !== "v1" || !iv || !data) throw new Error("Unknown secret format");
  const text = await crypto.subtle.decrypt(
    cipher(fromBase64(iv), purpose),
    await encryptionKey(),
    fromBase64(data),
  );
  return new TextDecoder().decode(text);
}
