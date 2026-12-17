import { avatarInitials } from '@sublet-nu/shared/utils';

describe('avatarInitials', () => {
  it('uses the first letters of given_name and family_name', () => {
    expect(avatarInitials({ givenName: 'Ally', familyName: 'Goodman', fullName: 'Someone Else', displayName: 'x' })).toBe('AG');
  });

  it('trims and uppercases the claims', () => {
    expect(avatarInitials({ givenName: '  ally ', familyName: ' goodman', displayName: 'x' })).toBe('AG');
  });

  it('falls back to full_name\'s first and last words when either claim is missing or blank', () => {
    expect(avatarInitials({ givenName: 'Ally', familyName: ' ', fullName: 'Ally May Goodman', displayName: 'x' })).toBe('AG');
    expect(avatarInitials({ givenName: null, familyName: 'Goodman', fullName: 'ally goodman', displayName: 'x' })).toBe('AG');
  });

  it('uses one letter for a one-word full_name', () => {
    expect(avatarInitials({ fullName: 'Cher', displayName: 'x' })).toBe('C');
  });

  it('falls back to display_name\'s first two letters when there is no name at all', () => {
    expect(avatarInitials({ givenName: '', familyName: '', fullName: '  ', displayName: 'allygoodman2' })).toBe('AL');
    expect(avatarInitials({ displayName: 'a' })).toBe('A');
  });

  it('keeps whole characters outside the Basic Multilingual Plane', () => {
    expect(avatarInitials({ givenName: '𝒜lly', familyName: 'Goodman', displayName: 'x' })).toBe('𝒜G');
  });
});
