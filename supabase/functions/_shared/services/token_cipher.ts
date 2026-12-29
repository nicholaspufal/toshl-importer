// Encrypts the Toshl token before it is stored. AES-GCM with a random IV:
// a database leak alone reveals nothing.
const VERSION = "v1";

export class TokenCipher {
  readonly #key: Promise<CryptoKey>;

  constructor(base64Key: string) {
    const bytes = fromBase64(base64Key.trim());
    if (bytes.length !== 32) {
      throw new Error("SETTINGS_ENCRYPTION_KEY must be 32 bytes in base64 (openssl rand -base64 32)");
    }
    this.#key = crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  async encrypt(token: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      await this.#key,
      new TextEncoder().encode(token),
    );
    return [VERSION, toBase64(iv), toBase64(new Uint8Array(data))].join(".");
  }

  // Null when the value was encrypted with another key.
  async decrypt(value: string): Promise<string | null> {
    const [version, iv, data] = value.split(".");
    if (version !== VERSION || !iv || !data) return null;

    try {
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64(iv) },
        await this.#key,
        fromBase64(data),
      );
      return new TextDecoder().decode(plain);
    } catch {
      return null;
    }
  }
}

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}
