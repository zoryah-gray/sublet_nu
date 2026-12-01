// Auth/user domain values shared by the frontend and backend.

/** Matches the users.contact_method CHECK constraint. */
export type ContactMethod = 'in_app' | 'email';

export const CONTACT_METHODS: readonly ContactMethod[] = ['in_app', 'email'];

export type AvatarNameParts = {
  givenName?: string | null;
  familyName?: string | null;
  fullName?: string | null;
  displayName: string;
};

/** First character of a trimmed string (a whole code point), or '' when blank. */
function firstCharacter(value: string | null | undefined): string {
  return Array.from((value ?? '').trim())[0] ?? '';
}

/**
 * Avatar initials, derived at read time and never stored.
 *
 * Input: Cognito's given_name / family_name, the full name and the display name.
 * Output, uppercased, from the first source that has it:
 * 1. first letter of given_name + first letter of family_name ("Ally" "Goodman" -> "AG");
 * 2. first letters of full_name's first and last words ("Ally Goodman" -> "AG"; one word -> "A");
 * 3. display_name's first two letters ("allygoodman" -> "AL").
 */
export function avatarInitials({ givenName, familyName, fullName, displayName }: AvatarNameParts): string {
  const given = firstCharacter(givenName);
  const family = firstCharacter(familyName);
  if (given && family) return (given + family).toUpperCase();

  const words = (fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 1) return firstCharacter(words[0]).toUpperCase();
  if (words.length > 1) return (firstCharacter(words[0]) + firstCharacter(words[words.length - 1])).toUpperCase();

  return Array.from(displayName.trim()).slice(0, 2).join('').toUpperCase();
}
