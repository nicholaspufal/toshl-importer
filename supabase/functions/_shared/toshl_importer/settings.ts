import type { Owner, Settings } from "./models.ts";
import { asciiEqual, strip } from "./support/text.ts";

export function ownerForAccount(settings: Settings, account: string): Owner | undefined {
  return settings.owners.find((owner) => owner.accounts.includes(account));
}

// Matches an owner's name as a whole word in a statement's file name.
export function ownerFromFilename(settings: Settings, name: string): Owner | undefined {
  return settings.owners.find((owner) => {
    const escaped = owner.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "iu").test(name);
  });
}

// Income entries carry the tag of the person who received them.
export function withOwnerTag(settings: Settings, tags: string[], ownerName?: string): string[] {
  const name = strip(ownerName);
  if (!name) return tags;

  const owner = settings.owners.find((entry) => asciiEqual(entry.name, name));
  const tag = owner ? strip(owner.income_tag) || owner.name.toLowerCase() : name.toLowerCase();

  return tags.some((existing) => asciiEqual(existing, tag)) ? tags : [...tags, tag];
}
